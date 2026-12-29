import { randomUUID } from 'node:crypto';
import type {
  ChatMessage,
  OfficeTask,
  PendingNoteTarget,
  PmLeader
} from '../contracts/office-panel.schema.js';
import { loadManagedPrompt } from '../prompts/loader.js';
import type { PmStore, WorkspaceDescriptor } from '../storage/pm-store.js';
import type {
  HostAgentDefaultModelService,
  HostContext,
  HostLlmService,
  HostSessionControllerService,
  HostSessionsService
} from './dsh-types.js';
import type { WorktreeOrchestrator } from './worktree-orchestrator.js';

export interface RouteDecision {
  readonly route: 'quick_qa' | 'coding_desk';
  readonly reason: string;
  readonly suggestedTitle: string;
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
  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly worktreeOrchestrator: WorktreeOrchestrator
  ) {}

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
    activeTasks: readonly OfficeTask[]
  ): Promise<{ readonly sessionId: string; readonly usedWorktree: boolean } | null> {
    const sessionController = this.ctx.get<HostSessionControllerService>('sessionController');
    if (!sessionController) return null;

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
    const prefs = this.store.resolveEffectivePreferences(archiveId);
    const hasParallelActive = activeTasks.some((t) => t.status === 'running' || t.status === 'confirm');
    if (prefs.isolation === 'worktree' && hasParallelActive) {
      const sessions = this.ctx.get<HostSessionsService>('sessions');
      const liveSession = sessions?.get(created.sessionId);
      if (liveSession) {
        usedWorktree = await this.worktreeOrchestrator.requestIsolatedWorktreeForSession(
          liveSession,
          title,
          controller.signal
        );
      }
    }

    await sessionController.prompt(
      {
        requestId: randomUUID(),
        sessionId: created.sessionId,
        content: [{ type: 'text', text: promptText }],
        mode: 'queue'
      },
      controller.signal
    );

    this.store.trackDispatchedSession(archiveId, created.sessionId, 'desk', title);
    return { sessionId: created.sessionId, usedWorktree };
  }

  public async dispatchReadOnlyResearchSession(
    ws: WorkspaceDescriptor,
    archiveId: string,
    title: string,
    question: string
  ): Promise<{ readonly sessionId: string; readonly title: string } | null> {
    const sessionController = this.ctx.get<HostSessionControllerService>('sessionController');
    if (!sessionController) return null;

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

    await sessionController.prompt(
      {
        requestId: randomUUID(),
        sessionId: created.sessionId,
        content: [{ type: 'text', text: researchPrompt }],
        mode: 'queue'
      },
      controller.signal
    );

    return { sessionId: created.sessionId, title: cleanTitle };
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
    if (dispatched) {
      const wtLabel = dispatched.usedWorktree ? '（已自动分配独立 Git Worktree 隔离）' : '';
      const reply = `已为「${decision.suggestedTitle}」派发工作区一级开发会话 \`${dispatched.sessionId.slice(0, 8)}\`${wtLabel}，可在像素工位或原生侧边栏随时查看进展。`;
      this.store.appendPmMessage(archiveId, ws.name, { role: 'ai', text: reply }, prefs.pmRollover);
      this.store.appendToManagedFile(archiveId, 'project.md', '当前主线', `推进：${decision.suggestedTitle}`);
      return { reply, dispatchedSessionId: dispatched.sessionId, routedTo: 'coding_desk' };
    }

    const reply = await this.generateManagementReply(ws, archiveId, activeTasks, clean);
    this.store.appendPmMessage(archiveId, ws.name, { role: 'ai', text: reply }, prefs.pmRollover);
    return { reply, routedTo: 'pm_only' };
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
    activeTasks: readonly OfficeTask[],
    onLiftReadOnlyGuard?: (sessionId: string) => void
  ): Promise<{ readonly sessionId: string | null; readonly title: string }> {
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
    if (isFirstClassWorkspaceSession && existingQaSid && sessionController) {
      onLiftReadOnlyGuard?.(existingQaSid);
      this.store.setQuickQa(archiveId, null);
      this.store.setQuickQaSessionId(archiveId, null);
      this.store.trackDispatchedSession(archiveId, existingQaSid, 'desk', qa.title);
      const ac = new AbortController();
      await sessionController
        .prompt(
          {
            requestId: randomUUID(),
            sessionId: existingQaSid,
            content: [{ type: 'text', text: '已由只读调研转入正式开发工位，现解除只读限制，请基于以上调研继续落地实施。' }],
            mode: 'queue'
          },
          ac.signal
        )
        .catch(() => undefined);
      targetSessionId = existingQaSid;
    } else {
      const transcript = qa.logs
        .map((m) => `${m.role === 'user' ? '用户' : '问答'}：${m.text}`)
        .join('\n');
      const promptText = `由桌旁「简单问答」升格为正式开发工位。\n主题：${qa.title}\n\n背景对话：\n${transcript}\n\n请基于以上讨论继续在工作区落地实施。`;
      const dispatched = await this.dispatchCodingSession(ws, archiveId, qa.title, promptText, activeTasks);
      this.store.setQuickQa(archiveId, null);
      targetSessionId = dispatched?.sessionId ?? null;
    }

    const prefs = this.store.resolveEffectivePreferences(archiveId);
    this.store.appendPmMessage(
      archiveId,
      ws.name,
      {
        role: 'sys',
        text: targetSessionId
          ? `只读调研「${qa.title}」已转入正式开发工位 \`${targetSessionId.slice(0, 8)}\`。`
          : `只读调研「${qa.title}」已关闭。`
      },
      prefs.pmRollover
    );
    return { sessionId: targetSessionId, title: qa.title };
  }

  public async commitPendingNote(
    ws: WorkspaceDescriptor,
    archiveId: string,
    noteId: string,
    targetOverride: PendingNoteTarget | undefined,
    activeTasks: readonly OfficeTask[]
  ): Promise<{ readonly action: PendingNoteTarget; readonly sessionId?: string }> {
    const note = this.store.removePendingNote(archiveId, noteId);
    if (!note) {
      throw new Error(`待定口径不存在：${noteId}`);
    }
    const target = targetOverride ?? note.target;
    const prefs = this.store.resolveEffectivePreferences(archiveId);

    if (target === 'memory.md') {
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
    this.store.appendPmMessage(
      archiveId,
      ws.name,
      {
        role: 'sys',
        text: dispatched
          ? `已派发正式规范变更任务 \`${dispatched.sessionId.slice(0, 8)}\`（按 OpenSpec 流程推进，未直接修改规范文件）：${note.text}`
          : `已记录规范变更意图（请手动在工作区发起 OpenSpec Change）：${note.text}`
      },
      prefs.pmRollover
    );
    return { action: 'change_task', sessionId: dispatched?.sessionId };
  }
}
