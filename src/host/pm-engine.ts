import type {
  ChatMessage,
  OfficeTask,
  PendingNoteTarget,
  PmLeader,
  PmMeta
} from '../contracts/office-panel.schema.js';
import { loadManagedPrompt } from '../prompts/loader.js';
import type { PmStore, WorkspaceDescriptor } from '../storage/pm-store.js';
import {
  sendPromptWithPmAttachments,
  type ForwardedAttachmentsSummary
} from './attachment-forwarder.js';
import type {
  HostAgentDefaultModelService,
  HostContext,
  HostLlmService,
  HostSessionControllerService,
  HostSessionsService,
  WorkspaceRegistryService
} from './dsh-types.js';
import {
  applyModelSelectionToNewSession,
  resolveCurrentPmModelSelection,
  resolveTaskModelForDispatch,
  type ResolvedModelSelection
} from './model-catalog.js';
import type { WorktreeIsolationResult, WorktreeOrchestrator } from './worktree-orchestrator.js';

export interface RouteDecision {
  readonly route: 'quick_qa' | 'coding_desk';
  readonly reason: string;
  readonly suggestedTitle: string;
}

export type IsolationOverride = 'worktree' | 'shared';

export type CodingDispatchResult =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly usedWorktree: boolean;
      readonly worktreeBranch?: string;
      readonly worktreeReused?: boolean;
      readonly appliedModel?: ResolvedModelSelection;
      readonly modelSource?: 'follow_pm' | 'custom' | 'fallback_pm';
      readonly modelWarning?: string;
      readonly forwardedAttachments?: ForwardedAttachmentsSummary;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly error: string;
      readonly hint: string;
      readonly needsConfirmation?: boolean;
    };

type ActiveTasksProvider = readonly OfficeTask[] | (() => readonly OfficeTask[]);

const OCCUPIED_DESK_STATUSES = new Set<OfficeTask['status']>(['running', 'confirm', 'done', 'error']);
const INFLIGHT_DISPATCH_WINDOW_MS = 10 * 60_000;

function resolveActiveTasks(source: ActiveTasksProvider): readonly OfficeTask[] {
  return typeof source === 'function' ? source() : source;
}

function collectOtherOccupiedDeskIds(
  activeTasks: readonly OfficeTask[],
  meta: PmMeta | null,
  wsSessionIds: readonly string[] | undefined,
  excludeSessionId?: string
): readonly string[] {
  const occupied = new Set<string>();
  for (const task of activeTasks) {
    if (!OCCUPIED_DESK_STATUSES.has(task.status)) continue;
    const sid = task.sessionId ?? task.id;
    if (!sid || sid === excludeSessionId) continue;
    occupied.add(sid);
  }

  // Also cover freshly dispatched coding desks during the brief window before DSH emits api-session/status
  if (meta?.dispatchedSessions) {
    const readSet = new Set(meta.readCompletedSessionIds);
    const liveWsSet = wsSessionIds ? new Set(wsSessionIds) : null;
    const now = Date.now();
    for (const [sid, rec] of Object.entries(meta.dispatchedSessions)) {
      if (rec.kind !== 'desk' || !rec.awaitingReport) continue;
      if (sid === excludeSessionId || readSet.has(sid)) continue;
      if (liveWsSet && !liveWsSet.has(sid)) continue;
      const ts = Date.parse(rec.dispatchedAt);
      if (Number.isFinite(ts) && now - ts > INFLIGHT_DISPATCH_WINDOW_MS) continue;
      occupied.add(sid);
    }
  }

  return [...occupied];
}

const CODING_INTENT_RE =
  /(实现|开发|重构|修复|修\s*bug|改代码|新增|接入|编写|单测|测试|部署|迁移|拆分|优化|提交|合并|refactor|fix|implement|build|add|create|update|migrate)/i;
const QUICK_QA_RE =
  /(是什么|怎么|为什么|解释|总结|帮我看|查一下|多少|哪里|区别|原理|说明|what|how|why|explain|summarize)/i;
const EXPLICIT_RULE_RE = /(以后|一律|禁止|必须|约定|不要改|默认|保持|统一用)/;
const UNCERTAIN_SPEC_RE = /(需求|规格|字段|列顺序|接口|协议|规范|spec|adr)/i;

function fallbackRoute(text: string): RouteDecision {
  const clean = text.trim();
  const title = clean.replace(/\s+/g, ' ').slice(0, 16) || '新任务';
  if (CODING_INTENT_RE.test(clean)) {
    return {
      route: 'coding_desk',
      reason: '涉及代码修改或研发交付，分配正式工位推进',
      suggestedTitle: title
    };
  }
  if (QUICK_QA_RE.test(clean) && clean.length < 160) {
    return {
      route: 'quick_qa',
      reason: '只读解释与快查问题，隔离至桌旁简单问答',
      suggestedTitle: title
    };
  }
  return {
    route: 'coding_desk',
    reason: '边界存在改动可能，按规范优先归入正式工位',
    suggestedTitle: title
  };
}

function extractChunkText(chunk: { readonly text?: string; readonly delta?: string; readonly content?: string }): string {
  return chunk.text ?? chunk.delta ?? chunk.content ?? '';
}

export class PmEngine {
  private readonly workspaceDispatchChains = new Map<string, Promise<unknown>>();

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly worktreeOrchestrator: WorktreeOrchestrator
  ) {}

  private async withWorkspaceLock<T>(archiveId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.workspaceDispatchChains.get(archiveId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.workspaceDispatchChains.set(archiveId, tail);
    void tail.then(() => {
      if (this.workspaceDispatchChains.get(archiveId) === tail) {
        this.workspaceDispatchChains.delete(archiveId);
      }
    });
    return next;
  }

  private async archiveAbandonedSession(sessionId: string): Promise<void> {
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    if (wsReg && typeof wsReg.archiveSession === 'function') {
      await wsReg.archiveSession(sessionId, { stopActivity: true }).catch(() => undefined);
    }
  }

  private async runLlmSingleTurn(
    system: string,
    messages: readonly { readonly role: 'user' | 'assistant'; readonly text: string }[],
    maxTokens = 800
  ): Promise<string | null> {
    const llm = this.ctx.get<HostLlmService>('llm');
    const defaultModel = this.ctx.get<HostAgentDefaultModelService>('agentDefaultModel');
    const selection = defaultModel?.currentSelection();
    if (!llm || !selection?.provider || !selection?.model) {
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      let acc = '';
      const stream = llm.stream({
        provider: selection.provider,
        model: selection.model,
        system,
        messages: messages.map((m) => ({
          role: m.role,
          content: [{ type: 'text', text: m.text }]
        })),
        maxTokens,
        signal: controller.signal
      });
      for await (const chunk of stream) {
        acc += extractChunkText(chunk);
      }
      return acc.trim() || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  public async classifyRoute(text: string): Promise<RouteDecision> {
    const routerPrompt = loadManagedPrompt('quick-qa-router');
    const raw = await this.runLlmSingleTurn(routerPrompt, [{ role: 'user', text }], 220);
    if (raw) {
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]) as Partial<RouteDecision>;
          if (
            (parsed.route === 'quick_qa' || parsed.route === 'coding_desk') &&
            typeof parsed.suggestedTitle === 'string' &&
            parsed.suggestedTitle.trim()
          ) {
            return {
              route: parsed.route,
              reason: typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : '模型路由判定',
              suggestedTitle: parsed.suggestedTitle.trim().slice(0, 16)
            };
          }
        } catch {
          // Fall through to deterministic classifier
        }
      }
    }
    return fallbackRoute(text);
  }

  public async dispatchCodingSession(
    ws: WorkspaceDescriptor,
    archiveId: string,
    title: string,
    promptText: string,
    activeTasks: ActiveTasksProvider,
    options?: {
      readonly isolationOverride?: IsolationOverride;
      readonly forwardPmAttachments?: boolean;
    }
  ): Promise<CodingDispatchResult> {
    return this.withWorkspaceLock(archiveId, async () => {
      const sessionController = this.ctx.get<HostSessionControllerService>('sessionController');
      if (!sessionController) {
        return {
          ok: false,
          code: 'SESSION_CONTROLLER_UNAVAILABLE',
          error: 'DSH sessionController 服务不可用，无法创建工位会话',
          hint: '请稍后重试或重新加载插件。'
        };
      }

      const prefs = this.store.resolveEffectivePreferences(archiveId);
      const effectivePolicy = options?.isolationOverride ?? prefs.isolation;
      const resolvedTasks = resolveActiveTasks(activeTasks);
      const meta = this.store.getMetaByArchiveId(archiveId);
      const wsEntity = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry')?.get(ws.workspaceId);
      const otherOccupied = collectOtherOccupiedDeskIds(resolvedTasks, meta, wsEntity?.sessionIds);

      if (otherOccupied.length > 0 && effectivePolicy === 'ask') {
        return {
          ok: false,
          code: 'ISOLATION_CONFIRMATION_REQUIRED',
          error: `当前工作区已有 ${otherOccupied.length} 个在岗或待查阅工位，且并行隔离策略为「询问（ask）」，已中止在主工作区启动新任务。`,
          hint: '请向用户确认：使用独立 Git Worktree 隔离（重新派发并指定 isolationMode="worktree"）或显式共享主工作区（指定 isolationMode="shared"）。',
          needsConfirmation: true
        };
      }

      const controller = new AbortController();
      const created = await sessionController.create(
        ws.workspaceId ? { workspaceId: ws.workspaceId } : { cwd: ws.path }
      );

      await sessionController
        .rename({
          sessionId: created.sessionId,
          title: title.slice(0, 60)
        })
        .catch(() => undefined);

      let usedWorktree = false;
      let worktreeBranch: string | undefined;
      let worktreeReused: boolean | undefined;

      if (otherOccupied.length > 0 && effectivePolicy === 'worktree') {
        const sessions = this.ctx.get<HostSessionsService>('sessions');
        const liveSession = sessions?.get(created.sessionId);
        const wtRes: WorktreeIsolationResult =
          await this.worktreeOrchestrator.ensureIsolatedWorktreeForSession(
            created.sessionId,
            liveSession,
            title,
            ws.path,
            controller.signal,
            archiveId
          );
        if (!wtRes.ok) {
          await this.archiveAbandonedSession(created.sessionId);
          return {
            ok: false,
            code: wtRes.code,
            error: wtRes.reason,
            hint: wtRes.hint
          };
        }
        usedWorktree = true;
        worktreeBranch = wtRes.branch;
        worktreeReused = wtRes.reused;
      }

      // Resolve and apply new-task model preference ONLY for newly created coding desk sessions.
      // Never modifies PM's own session model or global DSH default model.
      const modelResolution = await resolveTaskModelForDispatch(this.ctx, meta, prefs.taskModel);
      let appliedModel: ResolvedModelSelection | undefined = modelResolution.selection ?? undefined;
      let modelSource = modelResolution.source;
      let modelWarning = modelResolution.warning;

      if (appliedModel) {
        try {
          await applyModelSelectionToNewSession(this.ctx, created.sessionId, appliedModel);
        } catch (err) {
          if (modelSource === 'custom') {
            const pmFallback = await resolveCurrentPmModelSelection(this.ctx, meta);
            const errMsg = err instanceof Error ? err.message : String(err);
            modelWarning = `新任务模型「${appliedModel.provider} / ${appliedModel.model}」应用失败（${errMsg}），已自动回退为沿用 PM 模型${pmFallback ? `（${pmFallback.provider} / ${pmFallback.model}）` : ''}。`;
            modelSource = 'fallback_pm';
            appliedModel = pmFallback ?? undefined;
            if (appliedModel) {
              await applyModelSelectionToNewSession(this.ctx, created.sessionId, appliedModel).catch(() => undefined);
            }
          }
        }
      }

      let forwardedAttachments: ForwardedAttachmentsSummary | undefined;
      try {
        forwardedAttachments = await sendPromptWithPmAttachments(
          this.ctx,
          sessionController,
          created.sessionId,
          promptText,
          controller.signal,
          {
            pmSessionId: meta?.pmSessionId ?? null,
            forwardAttachments: Boolean(options?.forwardPmAttachments)
          }
        );
      } catch (err) {
        await this.archiveAbandonedSession(created.sessionId);
        return {
          ok: false,
          code: 'SESSION_PROMPT_FAILED',
          error: `工位会话启动失败：${err instanceof Error ? err.message : String(err)}`,
          hint: '请检查目标会话或工作区状态后重试。'
        };
      }

      this.store.trackDispatchedSession(archiveId, created.sessionId, 'desk', title);
      return {
        ok: true,
        sessionId: created.sessionId,
        usedWorktree,
        ...(worktreeBranch ? { worktreeBranch } : {}),
        ...(worktreeReused !== undefined ? { worktreeReused } : {}),
        ...(appliedModel ? { appliedModel } : {}),
        modelSource,
        ...(modelWarning ? { modelWarning } : {}),
        ...(forwardedAttachments ? { forwardedAttachments } : {})
      };
    });
  }

  public async followupCodingSession(
    ws: WorkspaceDescriptor,
    archiveId: string,
    targetSessionId: string,
    promptText: string,
    activeTasks: ActiveTasksProvider,
    options?: {
      readonly title?: string;
      readonly isolationOverride?: IsolationOverride;
      readonly beforePrompt?: () => void;
      readonly forwardPmAttachments?: boolean;
    }
  ): Promise<CodingDispatchResult> {
    return this.withWorkspaceLock(archiveId, async () => {
      const sessionController = this.ctx.get<HostSessionControllerService>('sessionController');
      if (!sessionController) {
        return {
          ok: false,
          code: 'SESSION_CONTROLLER_UNAVAILABLE',
          error: 'DSH sessionController 服务不可用，无法向工位追加指令',
          hint: '请稍后重试或重新加载插件。'
        };
      }

      const prefs = this.store.resolveEffectivePreferences(archiveId);
      const effectivePolicy = options?.isolationOverride ?? prefs.isolation;
      const resolvedTasks = resolveActiveTasks(activeTasks);
      const meta = this.store.getMetaByArchiveId(archiveId);
      const wsEntity = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry')?.get(ws.workspaceId);
      const otherOccupied = collectOtherOccupiedDeskIds(
        resolvedTasks,
        meta,
        wsEntity?.sessionIds,
        targetSessionId
      );

      const sessions = this.ctx.get<HostSessionsService>('sessions');
      const liveSession = sessions?.get(targetSessionId);
      const existingWt = await this.worktreeOrchestrator.inspectSessionWorktreeAsync(
        liveSession,
        ws.path,
        archiveId
      );

      let usedWorktree = Boolean(existingWt);
      let worktreeBranch = existingWt?.branch;
      let worktreeReused = Boolean(existingWt);

      const matchedTask = resolvedTasks.find((t) => (t.sessionId ?? t.id) === targetSessionId);
      const resolvedTitle = options?.title ?? matchedTask?.title ?? promptText.slice(0, 28);
      const controller = new AbortController();

      if (!existingWt && otherOccupied.length > 0) {
        if (effectivePolicy === 'ask') {
          return {
            ok: false,
            code: 'ISOLATION_CONFIRMATION_REQUIRED',
            error: `当前工作区已有 ${otherOccupied.length} 个其他在岗或待查阅工位，且并行隔离策略为「询问（ask）」，已中止向主工作区工位追加编码指令。`,
            hint: '请向用户确认：为该工位补建独立 Git Worktree（重新续接并指定 isolationMode="worktree"）或显式共享主工作区（指定 isolationMode="shared"）。',
            needsConfirmation: true
          };
        }
        if (effectivePolicy === 'worktree') {
          const wtRes = await this.worktreeOrchestrator.ensureIsolatedWorktreeForSession(
            targetSessionId,
            liveSession,
            resolvedTitle,
            ws.path,
            controller.signal,
            archiveId
          );
          if (!wtRes.ok) {
            return {
              ok: false,
              code: wtRes.code,
              error: wtRes.reason,
              hint: wtRes.hint
            };
          }
          usedWorktree = true;
          worktreeBranch = wtRes.branch;
          worktreeReused = wtRes.reused;
        }
      }

      options?.beforePrompt?.();

      let forwardedAttachments: ForwardedAttachmentsSummary | undefined;
      try {
        forwardedAttachments = await sendPromptWithPmAttachments(
          this.ctx,
          sessionController,
          targetSessionId,
          promptText,
          controller.signal,
          {
            pmSessionId: meta?.pmSessionId ?? null,
            forwardAttachments: Boolean(options?.forwardPmAttachments)
          }
        );
      } catch (err) {
        return {
          ok: false,
          code: 'SESSION_PROMPT_FAILED',
          error: `追加工位指令失败：${err instanceof Error ? err.message : String(err)}`,
          hint: '请检查目标会话状态后重试。'
        };
      }

      this.store.trackDispatchedSession(archiveId, targetSessionId, 'desk', resolvedTitle);
      return {
        ok: true,
        sessionId: targetSessionId,
        usedWorktree,
        ...(worktreeBranch ? { worktreeBranch } : {}),
        ...(usedWorktree ? { worktreeReused } : {}),
        ...(forwardedAttachments ? { forwardedAttachments } : {})
      };
    });
  }

  public async dispatchReadOnlyResearchSession(
    ws: WorkspaceDescriptor,
    archiveId: string,
    title: string,
    question: string,
    options?: { readonly forwardPmAttachments?: boolean }
  ): Promise<{
    readonly sessionId: string;
    readonly title: string;
    readonly forwardedAttachments?: ForwardedAttachmentsSummary;
  } | null> {
    const sessionController = this.ctx.get<HostSessionControllerService>('sessionController');
    if (!sessionController) return null;

    const meta = this.store.getMetaByArchiveId(archiveId);
    const cleanTitle = (title.trim() || question.trim() || '只读调研').replace(/\s+/g, ' ').slice(0, 28);
    const controller = new AbortController();
    const created = await sessionController.create(
      ws.workspaceId ? { workspaceId: ws.workspaceId } : { cwd: ws.path }
    );

    await sessionController
      .rename({
        sessionId: created.sessionId,
        title: `[调研] ${cleanTitle}`.slice(0, 60)
      })
      .catch(() => undefined);

    const now = new Date().toISOString();
    this.store.setQuickQaSessionId(archiveId, created.sessionId);
    this.store.setQuickQa(archiveId, {
      title: cleanTitle,
      updatedAt: now,
      status: 'running',
      logs: [{ role: 'user', text: question, timestamp: now }]
    });
    this.store.trackDispatchedSession(archiveId, created.sessionId, 'qa', cleanTitle);

    const researchPrompt = [
      '【只读调研任务】请仅查阅当前工作区源码、文档与事实并给出清晰结论，严禁修改或写入任何仓库文件。',
      '',
      question
    ].join('\n');

    let forwardedAttachments: ForwardedAttachmentsSummary | undefined;
    try {
      forwardedAttachments = await sendPromptWithPmAttachments(
        this.ctx,
        sessionController,
        created.sessionId,
        researchPrompt,
        controller.signal,
        {
          pmSessionId: meta?.pmSessionId ?? null,
          forwardAttachments: Boolean(options?.forwardPmAttachments)
        }
      );
    } catch (err) {
      this.store.markDispatchedSessionReported(archiveId, created.sessionId);
      this.store.setQuickQa(archiveId, {
        title: cleanTitle,
        updatedAt: new Date().toISOString(),
        status: 'error',
        logs: [
          { role: 'user', text: question, timestamp: now },
          {
            role: 'err',
            text: `只读调研派发失败：${err instanceof Error ? err.message : String(err)}`,
            timestamp: new Date().toISOString()
          }
        ]
      });
      throw err;
    }

    return {
      sessionId: created.sessionId,
      title: cleanTitle,
      ...(forwardedAttachments ? { forwardedAttachments } : {})
    };
  }

  public async handlePmMessage(
    ws: WorkspaceDescriptor,
    leader: PmLeader,
    activeTasks: readonly OfficeTask[],
    userText: string
  ): Promise<{ readonly reply: string; readonly dispatchedSessionId?: string; readonly routedTo: 'quick_qa' | 'coding_desk' | 'pm_only' }> {
    const archiveId = leader.archiveId;
    if (!archiveId) {
      throw new Error('PM archive is not bound');
    }

    const prefs = this.store.resolveEffectivePreferences(archiveId);
    const clean = userText.trim();
    this.store.appendPmMessage(archiveId, ws.name, { role: 'user', text: clean }, prefs.pmRollover);

    // Silent background governance of user conventions vs uncertain boundary items
    if (EXPLICIT_RULE_RE.test(clean)) {
      if (UNCERTAIN_SPEC_RE.test(clean)) {
        this.store.addPendingNote(archiveId, clean.slice(0, 140), '刚刚对话 · 边界待定', 'memory.md');
      } else {
        this.store.appendToManagedFile(archiveId, 'memory.md', '协作口径与长期习惯', clean.slice(0, 160));
      }
    }

    const decision = await this.classifyRoute(clean);

    // Pure status inquiry stays inside PM management stream
    const isStatusQuery = /(进度|状态|汇报|目前|汇总|哪些任务|阻塞|待合并)/.test(clean) && !CODING_INTENT_RE.test(clean);
    if (isStatusQuery) {
      const reply = await this.generateManagementReply(ws, archiveId, activeTasks, clean);
      this.store.appendPmMessage(archiveId, ws.name, { role: 'ai', text: reply }, prefs.pmRollover);
      return { reply, routedTo: 'pm_only' };
    }

    if (decision.route === 'quick_qa') {
      const qaAnswer = await this.answerQuickQa(ws, archiveId, clean, decision.suggestedTitle);
      const pmNote = `已将「${decision.suggestedTitle}」分流至桌旁简单问答（不占编码工位），点站立小人即可查看完整回复。`;
      this.store.appendPmMessage(archiveId, ws.name, { role: 'ai', text: pmNote }, prefs.pmRollover);
      return { reply: qaAnswer, routedTo: 'quick_qa' };
    }

    // Dispatch real top-level DSH workspace session
    const dispatched = await this.dispatchCodingSession(ws, archiveId, decision.suggestedTitle, clean, activeTasks);
    if (dispatched.ok) {
      const wtLabel = dispatched.usedWorktree
        ? `（已分配独立 Git Worktree：${dispatched.worktreeBranch ?? '已隔离'}）`
        : '';
      const reply = `已为「${decision.suggestedTitle}」派发工作区一级开发会话 \`${dispatched.sessionId.slice(0, 8)}\`${wtLabel}，可在像素工位或原生侧边栏随时查看进展。`;
      this.store.appendPmMessage(archiveId, ws.name, { role: 'ai', text: reply }, prefs.pmRollover);
      this.store.appendToManagedFile(archiveId, 'project.md', '当前主线', `推进：${decision.suggestedTitle}`);
      return { reply, dispatchedSessionId: dispatched.sessionId, routedTo: 'coding_desk' };
    }

    const blockedReply = `${dispatched.error}\n${dispatched.hint}`;
    this.store.appendPmMessage(archiveId, ws.name, { role: 'ai', text: blockedReply }, prefs.pmRollover);
    return { reply: blockedReply, routedTo: 'pm_only' };
  }

  private async generateManagementReply(
    ws: WorkspaceDescriptor,
    archiveId: string,
    activeTasks: readonly OfficeTask[],
    userText: string
  ): Promise<string> {
    const pmPrompt = loadManagedPrompt('pm-leader');
    const projectMd = this.store.readManagedFile(archiveId, 'project.md');
    const memoryMd = this.store.readManagedFile(archiveId, 'memory.md');
    const taskLines =
      activeTasks.length > 0
        ? activeTasks.map((t) => `- [${t.status}] ${t.title}：${t.progress}`).join('\n')
        : '- 当前无活跃工位任务';

    const contextHeader = [
      `工作区：${ws.name}（${ws.path}）`,
      '--- 活跃工位事实层 ---',
      taskLines,
      '--- project.md ---',
      projectMd.slice(0, 900),
      '--- memory.md ---',
      memoryMd.slice(0, 700)
    ].join('\n');

    const llmReply = await this.runLlmSingleTurn(
      `${pmPrompt}\n\n${contextHeader}`,
      [{ role: 'user', text: userText }],
      600
    );
    if (llmReply) return llmReply;

    const running = activeTasks.filter((t) => t.status === 'running').length;
    const errors = activeTasks.filter((t) => t.status === 'error').length;
    const confirms = activeTasks.filter((t) => t.status === 'confirm').length;
    const done = activeTasks.filter((t) => t.status === 'done').length;
    return `${ws.name} 当前态势：工作中 ${running} 项、待确认 ${confirms} 项、报错 ${errors} 项、刚完成待读 ${done} 项。`;
  }

  public async answerQuickQa(
    ws: WorkspaceDescriptor,
    archiveId: string,
    question: string,
    suggestedTitle?: string
  ): Promise<string> {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const existingQa = meta?.quickQa ?? null;
    const title = existingQa?.title ?? (suggestedTitle || question.slice(0, 16) || '简单问答');
    const projectMd = this.store.readManagedFile(archiveId, 'project.md');
    const memoryMd = this.store.readManagedFile(archiveId, 'memory.md');
    const pmPrompt = loadManagedPrompt('pm-leader');

    const prior: { role: 'user' | 'assistant'; text: string }[] = (existingQa?.logs ?? [])
      .filter((m) => m.role === 'user' || m.role === 'ai')
      .slice(-8)
      .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', text: m.text }));

    const answer =
      (await this.runLlmSingleTurn(
        `${pmPrompt}\n\n当前处于只读「简单问答」模式（禁止改代码，简洁回答）：\n工作区：${ws.name}\n${projectMd.slice(
          0,
          700
        )}\n${memoryMd.slice(0, 500)}`,
        [...prior, { role: 'user', text: question }],
        650
      )) ?? `已收到针对 ${ws.name} 的只读提问「${question.slice(0, 48)}」。当前未检测到可用默认模型，请先在 DSH 模型设置中选定默认模型后重试，或点击「转入工位」由正式开发会话跟进。`;

    const now = new Date().toISOString();
    const logs: ChatMessage[] = [
      ...(existingQa?.logs ?? []),
      { id: `qa-u-${Date.now()}`, role: 'user', text: question, timestamp: now },
      { id: `qa-a-${Date.now() + 1}`, role: 'ai', text: answer, timestamp: now }
    ];

    this.store.setQuickQa(archiveId, {
      title,
      updatedAt: now,
      logs
    });

    return answer;
  }

  public async promoteQuickQaToDesk(
    ws: WorkspaceDescriptor,
    archiveId: string,
    activeTasks: ActiveTasksProvider,
    onLiftReadOnlyGuard?: (sessionId: string) => void
  ): Promise<{ readonly sessionId: string | null; readonly title: string; readonly usedWorktree: boolean }> {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const qa = meta?.quickQa;
    if (!qa) {
      throw new Error('当前无进行中的简单问答');
    }
    const existingQaSid = meta.quickQaSessionId;
    const sessionController = this.ctx.get<HostSessionControllerService>('sessionController');
    const sessions = this.ctx.get<HostSessionsService>('sessions');
    const existingLive = existingQaSid ? sessions?.get(existingQaSid) : undefined;
    const isFirstClassWorkspaceSession = Boolean(
      existingQaSid && existingLive && existingLive.header?.origin !== 'side' && existingLive.header?.origin !== 'subagent'
    );

    let targetSessionId: string | null = null;
    let usedWorktree = false;
    if (isFirstClassWorkspaceSession && existingQaSid && sessionController) {
      const promoted = await this.followupCodingSession(
        ws,
        archiveId,
        existingQaSid,
        '已由只读调研转入正式开发工位，现解除只读限制，请基于以上调研继续落地实施。',
        activeTasks,
        {
          title: qa.title,
          beforePrompt: () => onLiftReadOnlyGuard?.(existingQaSid)
        }
      );
      if (!promoted.ok) {
        throw new Error(`${promoted.error} ${promoted.hint}`);
      }
      this.store.setQuickQa(archiveId, null);
      this.store.setQuickQaSessionId(archiveId, null);
      targetSessionId = promoted.sessionId;
      usedWorktree = promoted.usedWorktree;
    } else {
      const transcript = qa.logs
        .map((m) => `${m.role === 'user' ? '用户' : '问答'}：${m.text}`)
        .join('\n');
      const promptText = `由桌旁「简单问答」升格为正式开发工位。\n主题：${qa.title}\n\n背景对话：\n${transcript}\n\n请基于以上讨论继续在工作区落地实施。`;
      const dispatched = await this.dispatchCodingSession(ws, archiveId, qa.title, promptText, activeTasks);
      if (!dispatched.ok) {
        throw new Error(`${dispatched.error} ${dispatched.hint}`);
      }
      this.store.setQuickQa(archiveId, null);
      this.store.setQuickQaSessionId(archiveId, null);
      targetSessionId = dispatched.sessionId;
      usedWorktree = dispatched.usedWorktree;
    }

    const prefs = this.store.resolveEffectivePreferences(archiveId);
    this.store.appendPmMessage(
      archiveId,
      ws.name,
      {
        role: 'sys',
        text: targetSessionId
          ? `只读调研「${qa.title}」已转入正式开发工位 \`${targetSessionId.slice(0, 8)}\`${usedWorktree ? '（独立 Worktree）' : ''}。`
          : `只读调研「${qa.title}」已关闭。`
      },
      prefs.pmRollover
    );
    return { sessionId: targetSessionId, title: qa.title, usedWorktree };
  }

  public async commitPendingNote(
    ws: WorkspaceDescriptor,
    archiveId: string,
    noteId: string,
    targetOverride: PendingNoteTarget | undefined,
    activeTasks: ActiveTasksProvider
  ): Promise<{ readonly action: PendingNoteTarget; readonly sessionId?: string }> {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const note = meta?.pendingNotes.find((n) => n.id === noteId);
    if (!note) {
      throw new Error(`待定口径不存在：${noteId}`);
    }
    const target = targetOverride ?? note.target;
    const prefs = this.store.resolveEffectivePreferences(archiveId);

    if (target === 'memory.md') {
      this.store.removePendingNote(archiveId, noteId);
      this.store.appendToManagedFile(archiveId, 'memory.md', '协作口径与长期习惯', note.text);
      this.store.appendPmMessage(
        archiveId,
        ws.name,
        { role: 'sys', text: `已沉淀至 \`memory.md\`：${note.text}` },
        prefs.pmRollover
      );
      return { action: 'memory.md' };
    }

    if (target === 'project.md') {
      this.store.removePendingNote(archiveId, noteId);
      this.store.appendToManagedFile(archiveId, 'project.md', '当前主线', note.text);
      this.store.appendPmMessage(
        archiveId,
        ws.name,
        { role: 'sys', text: `已写入 \`project.md\`：${note.text}` },
        prefs.pmRollover
      );
      return { action: 'project.md' };
    }

    // Compliant OpenSpec route: spawn a formal workspace session instead of directly mutating openspec/specs/
    const promptText = `请按项目规范（OpenSpec / ADR 变更流程）发起正式变更提案并同步文档与代码实现：\n\n待沉淀口径：${note.text}\n来源：${note.source}\n\n严禁绕过规范流程裸改 openspec/specs/，请先对齐变更提案再实施。`;
    const dispatched = await this.dispatchCodingSession(
      ws,
      archiveId,
      `规范变更：${note.text.slice(0, 12)}`,
      promptText,
      activeTasks
    );
    if (!dispatched.ok) {
      throw new Error(`${dispatched.error} ${dispatched.hint}`);
    }
    this.store.removePendingNote(archiveId, noteId);
    this.store.appendPmMessage(
      archiveId,
      ws.name,
      {
        role: 'sys',
        text: `已派发正式规范变更任务 \`${dispatched.sessionId.slice(0, 8)}\`（按 OpenSpec 流程推进，未直接修改规范文件）：${note.text}`
      },
      prefs.pmRollover
    );
    return { action: 'change_task', sessionId: dispatched.sessionId };
  }
}
