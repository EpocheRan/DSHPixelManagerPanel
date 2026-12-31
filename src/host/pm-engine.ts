import type {
  ChatMessage,
  ForwardedAttachmentsSummary,
  IsolationMode,
  OfficeTask,
  PendingNoteTarget,
  PmLeader,
  PmMeta,
  PmPreferences,
  TaskDispatchDuplicateRef,
  TaskMutationClass,
  WorkspaceGitCapability
} from '../contracts/office-panel.schema.js';
import { cleanRealSessionTitle, summarizePromptAsTempTitle } from '../contracts/session-title.js';
import { loadManagedPrompt } from '../prompts/loader.js';
import type { PmStore, WorkspaceDescriptor } from '../storage/pm-store.js';
import { sendPromptWithPmAttachments } from './attachment-forwarder.js';
import type { ContextGovernor } from './context-governor.js';
import {
  appendAntiDuplicateHint,
  buildTaskFingerprint,
  type DispatchDedupGovernor,
  type DispatchGateDecision
} from './dispatch-dedup-governor.js';
import type {
  HostAgentsService,
  HostAgentDefaultModelService,
  HostContext,
  HostLlmService,
  HostSessionControllerService,
  HostSessionEvent,
  HostSessionsService,
  WorkspaceRegistryService
} from './dsh-types.js';
import {
  applyModelSelectionToNewSession,
  resolveCurrentPmModelSelection,
  resolveTaskModelForDispatch,
  type ResolvedModelSelection
} from './model-catalog.js';
import {
  MERGE_CLOSURE_ESCALATION_MARKER,
  type MergeClosureDispatchRequest
} from './merge-closure-delegate.js';
import type {
  MergeBlockerKind,
  WorktreeIsolationResult,
  WorktreeOrchestrator
} from './worktree-orchestrator.js';

export interface RouteDecision {
  readonly route: 'quick_qa' | 'coding_desk';
  readonly reason: string;
  readonly suggestedTitle: string;
}

export type IsolationOverride = IsolationMode;

export interface QuickQaGuardHooks {
  readonly ensureReadOnlySessionLive?: (sessionId: string) => Promise<boolean>;
  readonly liftReadOnlyGuard?: (sessionId: string) => (() => void) | undefined;
}

export type CodingDispatchResult =
  | {
      readonly ok: true;
      readonly sessionId: string;
      /** True when a conflict-resolution flow for this branch was already in flight (idempotent no-op). */
      readonly alreadyResolving?: true;
      readonly requestedSessionId?: string;
      readonly handoffRedirected?: true;
      readonly handedOffToContinuation?: true;
      readonly unarchived?: true;
      readonly title?: string;
      readonly promotedFromQa?: true;
      readonly promptSent?: boolean;
      readonly alreadyDesk?: true;
      readonly usedWorktree: boolean;
      readonly worktreeBranch?: string;
      readonly worktreeReused?: boolean;
      readonly gitCapability?: WorkspaceGitCapability;
      readonly mutationClass?: TaskMutationClass;
      readonly appliedModel?: ResolvedModelSelection;
      readonly modelSource?: 'follow_pm' | 'custom' | 'fallback_pm';
      readonly modelWarning?: string;
      readonly forwardedAttachments?: ForwardedAttachmentsSummary;
      /** Task fingerprint the engine-level dedup gate judged this dispatch by. */
      readonly taskFingerprint?: string;
      /** True when this dispatch re-dispatches a task that already had earlier attempts. */
      readonly isRedispatch?: boolean;
      /** Automatic re-dispatch ordinal (1 = first re-dispatch) when `isRedispatch`. */
      readonly redispatchCount?: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly error: string;
      readonly hint: string;
      readonly needsConfirmation?: boolean;
      /** Existing desk that makes this dispatch a duplicate (engine-level dedup gate). */
      readonly duplicateOf?: TaskDispatchDuplicateRef;
      /** Task fingerprint the gate judged this dispatch by. */
      readonly taskFingerprint?: string;
      /** Automatic re-dispatches already recorded for this fingerprint. */
      readonly redispatchCount?: number;
    };

/** Optional dedup / redispatch-gate inputs shared by every coding dispatch entry. */
export interface DispatchDedupOptions {
  /** Explicit task identity; authoritative on its own. */
  readonly taskKey?: string;
  /** Expected artifact path (relative to the workspace) whose existence blocks a duplicate dispatch. */
  readonly artifactPath?: string;
  /** Target branch whose existence blocks a duplicate dispatch. */
  readonly branch?: string;
  /** True only after the user explicitly approved a re-dispatch past a human-confirmable block. */
  readonly confirmRedispatch?: boolean;
  /** Internal flows with their own retry policy (e.g. merge closure) bypass the gate. */
  readonly skipDedupGate?: boolean;
}

type ActiveTasksProvider = readonly OfficeTask[] | (() => readonly OfficeTask[]);

const EXPLICIT_NO_CODE_MUTATION_RE =
  /(不改代码|不修改代码|不改产品代码|不修改任何代码|不改动产品源码|仅写报告|纯报告|仅产出.{0,12}报告|只产出.{0,12}报告|纯可视化报告|只读分析|纯只读)/i;
const EXPLICIT_CODE_OVERRIDE_RE =
  /(改产品代码|修改源码|改代码|代码改造|实现|开发|重构|修复|修\s*bug|提交\s*git|合并分支|implement|refactor|\bfix\b)/i;
const ARTIFACT_OUTPUT_RE = /(写|产出|生成|输出|落盘|制作|绘制|html|报告|文档|清单|表格|ppt)/i;

function resolveTaskMutationClass(
  explicit: TaskMutationClass | undefined,
  promptText: string
): TaskMutationClass {
  if (explicit === 'readonly' || explicit === 'independent_artifact' || explicit === 'repo_mutation') {
    return explicit;
  }
  const text = promptText.trim();
  if (text && EXPLICIT_NO_CODE_MUTATION_RE.test(text)) {
    const stripped = text.replace(new RegExp(EXPLICIT_NO_CODE_MUTATION_RE.source, 'gi'), '');
    if (!EXPLICIT_CODE_OVERRIDE_RE.test(stripped)) {
      return ARTIFACT_OUTPUT_RE.test(text) ? 'independent_artifact' : 'readonly';
    }
  }
  return 'repo_mutation';
}

function resolveActiveTasks(source: ActiveTasksProvider): readonly OfficeTask[] {
  return typeof source === 'function' ? source() : source;
}

type WorktreeSchedulingDecision =
  | { readonly action: 'reuse_existing' }
  | { readonly action: 'shared' }
  | { readonly action: 'create_worktree' }
  | { readonly action: 'fail_non_git' };

function appendAutoMergeWorktreeGuidance(
  promptText: string,
  usedWorktree: boolean,
  mergePolicy: PmPreferences['mergePolicy']
): string {
  if (!usedWorktree || mergePolicy !== 'auto_green') {
    return promptText;
  }
  return [
    promptText,
    '',
    '【自动合并交付要求】当前工作区已开启「自动合并」：完成后请运行项目测试/校验；若存在仅在 git commit 时触发的门禁测试，请在当前 Worktree 分支直接执行正常 git commit（勿用 --no-verify）并确保全部通过且工作区干净，系统会在你完成后自动合回主分支。'
  ].join('\n');
}

/**
 * Window after a conflict-resolution prompt is sent during which the agent may not yet report
 * `running`; a second trigger inside it is treated as a duplicate of the first dispatch.
 */
const CONFLICT_DISPATCH_STARTUP_GRACE_MS = 10_000;

const MERGE_CLOSURE_BOUNDARY_LINES: readonly string[] = [
  '边界（必须遵守）：',
  '- 严禁 `--no-verify`；严禁 `git push`；严禁改写历史或丢弃已有提交。',
  `- 不得擅自丢弃用户未提交改动；若继续收口必须丢弃改动或执行其它不可逆/破坏性操作，立即停止、不要执行，并在回复最后一行以「${MERGE_CLOSURE_ESCALATION_MARKER}」开头写明原因。`
];

const MERGE_BLOCKER_LABELS: Readonly<Record<MergeBlockerKind, string>> = {
  inflight: '已有合并在执行',
  running: '分支工位仍在运行',
  branch_missing: '分支不存在',
  zero_diff: '分支无可合并提交',
  conflict: '合并冲突',
  dirty_main: '主工作区存在未提交改动或未完成的合并',
  worktree_dirty: '分支工位存在未提交改动',
  gate_failed: '合并被仓库门禁（Git hook）阻断',
  unknown: '其它阻断'
};

/** Task instruction for the agent that autonomously closes a blocked manual merge. */
function buildMergeClosurePrompt(request: MergeClosureDispatchRequest): string {
  const { blocker } = request;
  const listPaths = (title: string, paths: readonly string[] | undefined): string[] =>
    paths && paths.length > 0 ? ['', title, ...paths.map((file) => `- \`${file}\``)] : [];
  return [
    `【合并收口】分支 \`${request.branch}\` 合入 \`${request.baseBranch}\` 被阻断，请你自主收口，让系统随后可以自动完成合并（不要自行执行合入目标基线）。`,
    '',
    `阻断类型：${MERGE_BLOCKER_LABELS[blocker.blocker]}`,
    `阻断详情：${blocker.message}`,
    `主工作区：\`${request.ws.path}\``,
    `分支 Worktree：\`${request.worktreePath}\``,
    ...listPaths('冲突文件：', blocker.conflictFiles),
    ...listPaths('主工作区阻断改动：', blocker.dirtyBlockers),
    ...(request.previousReport ? ['', `你上一轮收口汇报：${request.previousReport.slice(0, 600)}`] : []),
    '',
    '你可以自行判断并执行必要动作：',
    '1. 主工作区未提交改动：逐项判断归属并规范提交（保留全部改动内容，不丢任何内容）；仅当你能确认某项与本次合并无关且可安全还原时才可还原。',
    `2. 合并冲突：在分支 Worktree 同步 \`${request.baseBranch}\` 并逐一解决冲突，必须保留双方完整功能。`,
    '3. 门禁或校验不通过：修复问题，按项目规范重建 dist、运行项目校验直至通过。',
    '4. 收口完成后确保相关工作树干净（`git status` 无未提交改动），并简要汇报你做了什么与验证结果。',
    '',
    ...MERGE_CLOSURE_BOUNDARY_LINES,
    '',
    `本次为第 ${request.attempt}/${request.maxAttempts} 次收口。`
  ].join('\n');
}

function decideWorktreeScheduling(params: {
  readonly gitCapability: WorkspaceGitCapability;
  readonly mutationClass: TaskMutationClass;
  readonly workspacePref: PmPreferences['isolation'];
  readonly isolationOverride?: IsolationOverride;
  readonly hasExistingWorktree: boolean;
}): WorktreeSchedulingDecision {
  const {
    gitCapability,
    mutationClass,
    workspacePref,
    isolationOverride,
    hasExistingWorktree
  } = params;

  if (hasExistingWorktree) {
    return { action: 'reuse_existing' };
  }
  if (isolationOverride === 'shared') {
    return { action: 'shared' };
  }
  if (isolationOverride === 'worktree') {
    if (gitCapability === 'non_git') {
      return { action: 'fail_non_git' };
    }
    return { action: 'create_worktree' };
  }

  // isolationOverride is undefined or 'auto':
  if (gitCapability === 'non_git') {
    return { action: 'shared' };
  }
  if (mutationClass === 'readonly' || mutationClass === 'independent_artifact') {
    return { action: 'shared' };
  }
  if (workspacePref === 'shared') {
    return { action: 'shared' };
  }
  // workspacePref === 'worktree': Universal Scheduling V2 (Clean Main) —
  // every repo_mutation task in a Git repository enters an isolated Worktree.
  return { action: 'create_worktree' };
}

const CODING_INTENT_RE =
  /(实现|开发|重构|修复|修\s*bug|改代码|新增|接入|编写|单测|测试|部署|迁移|拆分|优化|提交|合并|refactor|fix|implement|build|add|create|update|migrate)/i;
const QUICK_QA_RE =
  /(是什么|怎么|为什么|解释|总结|帮我看|查一下|多少|哪里|区别|原理|说明|what|how|why|explain|summarize)/i;
const EXPLICIT_RULE_RE = /(以后|一律|禁止|必须|约定|不要改|默认|保持|统一用)/;
const UNCERTAIN_SPEC_RE = /(需求|规格|字段|列顺序|接口|协议|规范|spec|adr)/i;

function buildPromotionPrompt(instruction: string): string {
  const clean = instruction.trim();
  const transition =
    '【转入正式工位】只读调研已结束，本会话现转为正式开发工位，先前的只读限制已解除。';
  return [
    transition,
    '请在保留并利用本会话既有调研上下文的前提下，直接继续执行以下改造任务：',
    '',
    clean
  ].join('\n');
}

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
  private readonly conflictDispatchInFlight = new Map<string, Promise<CodingDispatchResult>>();
  private readonly conflictDispatchGuard = new Map<
    string,
    { readonly sessionId: string; readonly dispatchedAt: number }
  >();

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly worktreeOrchestrator: WorktreeOrchestrator,
    private readonly contextGovernor?: ContextGovernor,
    private readonly onBeforePrompt?: (sessionId: string) => void,
    private readonly dispatchGovernor?: DispatchDedupGovernor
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

  private async evaluateDispatchGate(
    ws: WorkspaceDescriptor,
    archiveId: string,
    title: string,
    promptText: string,
    mutationClass: TaskMutationClass,
    options?: DispatchDedupOptions
  ): Promise<DispatchGateDecision | null> {
    if (!this.dispatchGovernor || options?.skipDedupGate) return null;
    const fingerprint = buildTaskFingerprint({
      ...(options?.taskKey ? { taskKey: options.taskKey } : {}),
      title,
      text: promptText,
      mutationClass,
      ...(options?.artifactPath ? { artifactPath: options.artifactPath } : {}),
      ...(options?.branch ? { branch: options.branch } : {})
    });
    return this.dispatchGovernor.evaluate({
      archiveId,
      wsPath: ws.path,
      fingerprint,
      ...(options?.artifactPath ? { artifactPath: options.artifactPath } : {}),
      ...(options?.branch ? { branch: options.branch } : {}),
      confirmRedispatch: options?.confirmRedispatch === true
    });
  }

  /** Evaluate the dedup / redispatch gate without dispatching (used before background queueing). */
  public async preflightDispatchGate(
    ws: WorkspaceDescriptor,
    archiveId: string,
    title: string,
    promptText: string,
    options?: { readonly mutationClass?: TaskMutationClass } & DispatchDedupOptions
  ): Promise<DispatchGateDecision | null> {
    const mutationClass = resolveTaskMutationClass(options?.mutationClass, promptText);
    return this.evaluateDispatchGate(ws, archiveId, title, promptText, mutationClass, options);
  }

  /**
   * Clears the conflict-resolution single-flight guard of a session whose turn just settled,
   * so the host may legitimately dispatch the next resolution attempt for that branch.
   */
  public noteSessionSettled(sessionId: string): void {
    for (const [key, entry] of this.conflictDispatchGuard) {
      if (entry.sessionId === sessionId) this.conflictDispatchGuard.delete(key);
    }
  }

  /** True while a conflict-resolution agent for this branch is running or still starting up. */
  private isConflictResolutionActive(key: string, sessionId: string): boolean {
    const status = this.ctx.get<HostAgentsService>('agents')?.get(sessionId)?.status;
    if (status === 'running' || status === 'confirm' || status === 'paused') return true;
    const prior = this.conflictDispatchGuard.get(key);
    return prior !== undefined && Date.now() - prior.dispatchedAt < CONFLICT_DISPATCH_STARTUP_GRACE_MS;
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
      readonly mutationClass?: TaskMutationClass;
      readonly forwardPmAttachments?: boolean;
    } & DispatchDedupOptions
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
      const mutationClass = resolveTaskMutationClass(options?.mutationClass, promptText);
      const gitCapability = await this.worktreeOrchestrator.probeWorkspaceGitCapabilityAsync(ws.path);
      const meta = this.store.getMetaByArchiveId(archiveId);
      void activeTasks;

      const gate = await this.evaluateDispatchGate(ws, archiveId, title, promptText, mutationClass, options);
      if (gate && !gate.allowed) {
        return {
          ok: false,
          code: gate.code,
          error: gate.error,
          hint: gate.hint,
          ...(gate.needsConfirmation ? { needsConfirmation: true } : {}),
          ...(gate.duplicateOf ? { duplicateOf: gate.duplicateOf } : {}),
          taskFingerprint: gate.fingerprint.key
        };
      }

      const decision = decideWorktreeScheduling({
        gitCapability,
        mutationClass,
        workspacePref: prefs.isolation,
        isolationOverride: options?.isolationOverride,
        hasExistingWorktree: false
      });

      if (decision.action === 'fail_non_git') {
        return {
          ok: false,
          code: 'WORKTREE_NOT_A_GIT_REPO',
          error: `当前工作区不是 Git 仓库（${ws.path}），无法按显式要求创建独立 Git Worktree。`,
          hint: '普通文件夹工作区请使用默认 isolationMode="auto" 或 "shared" 直接执行。'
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

      if (decision.action === 'create_worktree') {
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
        this.onBeforePrompt?.(created.sessionId);
        forwardedAttachments = await sendPromptWithPmAttachments(
          this.ctx,
          sessionController,
          created.sessionId,
          appendAntiDuplicateHint(appendAutoMergeWorktreeGuidance(promptText, usedWorktree, prefs.mergePolicy)),
          controller.signal,
          {
            pmSessionId: meta?.pmSessionId ?? null,
            archiveId,
            store: this.store,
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

      this.store.trackDispatchedSession(archiveId, created.sessionId, 'desk', title, mutationClass);
      if (gate?.allowed && this.dispatchGovernor) {
        this.dispatchGovernor.recordDispatch({
          archiveId,
          fingerprint: gate.fingerprint,
          title,
          mutationClass,
          sessionId: created.sessionId,
          ...(worktreeBranch ? { branch: worktreeBranch } : {}),
          ...(options?.artifactPath ? { artifactPaths: [options.artifactPath] } : {}),
          ...(gate.previousSessionId ? { redispatchOf: gate.previousSessionId } : {}),
          ...(gate.previousFailureReason ? { redispatchReason: gate.previousFailureReason } : {})
        });
      }
      return {
        ok: true,
        sessionId: created.sessionId,
        usedWorktree,
        gitCapability,
        mutationClass,
        ...(gate?.allowed ? { taskFingerprint: gate.fingerprint.key } : {}),
        ...(gate?.allowed && gate.isRedispatch ? { isRedispatch: true, redispatchCount: gate.redispatchCount + 1 } : {}),
        ...(worktreeBranch ? { worktreeBranch } : {}),
        ...(worktreeReused !== undefined ? { worktreeReused } : {}),
        ...(appliedModel ? { appliedModel } : {}),
        modelSource,
        ...(modelWarning ? { modelWarning } : {}),
        ...(forwardedAttachments ? { forwardedAttachments } : {})
      };
    });
  }

  private resolveHandoffTargetSessionId(
    meta: PmMeta | null,
    requestedSessionId: string
  ): { readonly sessionId: string; readonly redirected: boolean } {
    if (!meta?.sessionLifecycles) {
      return { sessionId: requestedSessionId, redirected: false };
    }
    let current = requestedSessionId;
    const visited = new Set<string>([current]);
    for (let hop = 0; hop < 10; hop++) {
      const child = meta.sessionLifecycles[current]?.handoffChildSessionId;
      if (!child || visited.has(child)) break;
      visited.add(child);
      current = child;
    }
    return { sessionId: current, redirected: current !== requestedSessionId };
  }

  private async ensureSessionUnarchivedIfNeeded(
    ws: WorkspaceDescriptor,
    archiveId: string,
    sessionId: string
  ): Promise<boolean> {
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const meta = this.store.getMetaByArchiveId(archiveId);
    const archivedInLifecycle = Boolean(meta?.sessionLifecycles?.[sessionId]?.archivedAt);
    const wsEntity = wsReg?.get(ws.workspaceId);
    const missingFromActiveWs = Boolean(
      wsEntity &&
        !wsEntity.sessionIds.includes(sessionId) &&
        meta &&
        this.store.isSessionDispatchedByPm(meta, sessionId)
    );
    if (!archivedInLifecycle && !missingFromActiveWs) {
      return false;
    }
    if (wsReg && typeof wsReg.unarchiveSession === 'function') {
      await wsReg.unarchiveSession(sessionId).catch(() => undefined);
    }
    const nowIso = new Date().toISOString();
    this.store.upsertSessionLifecycle(archiveId, sessionId, {
      archivedAt: null,
      archivedBy: null,
      lastTouchedAt: nowIso,
      ...(meta?.workRound?.roundId ? { lastTouchedRoundId: meta.workRound.roundId } : {})
    });
    return true;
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
      readonly mutationClass?: TaskMutationClass;
      readonly forwardPmAttachments?: boolean;
      readonly quickQaHooks?: QuickQaGuardHooks;
    }
  ): Promise<CodingDispatchResult> {
    const beforeLockMeta = this.store.getMetaByArchiveId(archiveId);
    const resolvedBeforeLock = this.resolveHandoffTargetSessionId(beforeLockMeta, targetSessionId);
    const effectiveInitialTargetId = resolvedBeforeLock.sessionId;
    const handoffRedirected = resolvedBeforeLock.redirected;

    if (beforeLockMeta && this.isQuickQaSessionTarget(beforeLockMeta, effectiveInitialTargetId)) {
      return this.promoteQuickQaToDesk(ws, archiveId, activeTasks, {
        sessionId: effectiveInitialTargetId,
        text: promptText,
        title: options?.title,
        isolationOverride: options?.isolationOverride,
        mutationClass: options?.mutationClass,
        forwardPmAttachments: options?.forwardPmAttachments,
        ensureReadOnlySessionLive: options?.quickQaHooks?.ensureReadOnlySessionLive,
        liftReadOnlyGuard: options?.quickQaHooks?.liftReadOnlyGuard
      });
    }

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

      const meta = this.store.getMetaByArchiveId(archiveId);
      const resolvedInLock = this.resolveHandoffTargetSessionId(meta, effectiveInitialTargetId);
      const effectiveTargetId = resolvedInLock.sessionId;
      const wasRedirected = handoffRedirected || resolvedInLock.redirected;
      const unarchived = await this.ensureSessionUnarchivedIfNeeded(ws, archiveId, effectiveTargetId);

      const prefs = this.store.resolveEffectivePreferences(archiveId);
      const resolvedTasks = resolveActiveTasks(activeTasks);
      const matchedTask = resolvedTasks.find((t) => (t.sessionId ?? t.id) === effectiveTargetId);
      // A follow-up continues the same task: the original PM dispatch title always wins over
      // any closure/fixup label, so engine follow-ups can never rename the desk.
      const stableTitle = cleanRealSessionTitle(meta?.dispatchedSessions?.[effectiveTargetId]?.title);
      const resolvedTitle =
        stableTitle ??
        cleanRealSessionTitle(matchedTask?.title) ??
        cleanRealSessionTitle(options?.title) ??
        summarizePromptAsTempTitle(promptText, 28) ??
        '开发任务';
      const mutationClass = resolveTaskMutationClass(options?.mutationClass, promptText);
      const gitCapability = await this.worktreeOrchestrator.probeWorkspaceGitCapabilityAsync(ws.path);

      const sessions = this.ctx.get<HostSessionsService>('sessions');
      const liveSession = sessions?.get(effectiveTargetId);
      const existingWt = await this.worktreeOrchestrator.inspectSessionWorktreeAsync(
        liveSession,
        ws.path,
        archiveId
      );

      let usedWorktree = Boolean(existingWt);
      let worktreeBranch = existingWt?.branch;
      let worktreeReused = Boolean(existingWt);

      const controller = new AbortController();

      // v4 Worker Handoff (Section 2): ALWAYS check BEFORE PM dispatches follow-up.
      // If DSH already compacted >= 1 time AND context pressure is still >= 80%,
      // open a fresh「标题（续）」session, inherit the source Worktree via worktrees.enter,
      // and send a real git-diff handoff packet instead of piling onto the saturated session.
      if (this.contextGovernor) {
        const handoffCheck = await this.contextGovernor.evaluateWorkerFollowupHandoff(effectiveTargetId);
        if (handoffCheck.shouldHandoff) {
          const handoff = await this.contextGovernor.executeWorkerHandoff({
            ws,
            archiveId,
            sourceSessionId: effectiveTargetId,
            title: resolvedTitle,
            followupPrompt: promptText,
            mutationClass,
            worktreeOrchestrator: this.worktreeOrchestrator,
            pmSessionId: meta?.pmSessionId ?? null,
            forwardPmAttachments: Boolean(options?.forwardPmAttachments),
            signal: controller.signal
          });
          if (handoff.ok && handoff.newSessionId) {
            return {
              ok: true,
              sessionId: handoff.newSessionId,
              requestedSessionId: targetSessionId,
              ...(wasRedirected ? { handoffRedirected: true } : {}),
              handedOffToContinuation: true,
              ...(unarchived ? { unarchived: true } : {}),
              title: handoff.title ?? resolvedTitle,
              usedWorktree: Boolean(handoff.usedWorktree),
              gitCapability,
              mutationClass,
              ...(handoff.worktreeBranch ? { worktreeBranch: handoff.worktreeBranch } : {}),
              worktreeReused: Boolean(handoff.usedWorktree),
              ...(handoff.forwardedAttachments ? { forwardedAttachments: handoff.forwardedAttachments } : {})
            };
          }
        }
      }

      const decision = decideWorktreeScheduling({
        gitCapability,
        mutationClass,
        workspacePref: prefs.isolation,
        isolationOverride: options?.isolationOverride,
        hasExistingWorktree: Boolean(existingWt)
      });

      if (decision.action === 'fail_non_git') {
        return {
          ok: false,
          code: 'WORKTREE_NOT_A_GIT_REPO',
          error: `当前工作区不是 Git 仓库（${ws.path}），无法按显式要求补建独立 Git Worktree。`,
          hint: '普通文件夹工作区请使用默认 isolationMode="auto" 或 "shared" 续接。'
        };
      }

      if (decision.action === 'create_worktree') {
        const wtRes = await this.worktreeOrchestrator.ensureIsolatedWorktreeForSession(
          effectiveTargetId,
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

      const baselineUserSeq = await this.readLatestHumanUserSeq(effectiveTargetId);
      let forwardedAttachments: ForwardedAttachmentsSummary | undefined;
      try {
        this.onBeforePrompt?.(effectiveTargetId);
        forwardedAttachments = await sendPromptWithPmAttachments(
          this.ctx,
          sessionController,
          effectiveTargetId,
          appendAntiDuplicateHint(promptText),
          controller.signal,
          {
            pmSessionId: meta?.pmSessionId ?? null,
            archiveId,
            store: this.store,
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

      this.store.trackDispatchedSession(archiveId, effectiveTargetId, 'desk', resolvedTitle, mutationClass, {
        ...(baselineUserSeq !== undefined ? { reportAfterUserSeq: baselineUserSeq } : {}),
        clearLastMergedCommit: true
      });
      return {
        ok: true,
        sessionId: effectiveTargetId,
        requestedSessionId: targetSessionId,
        title: resolvedTitle,
        ...(wasRedirected ? { handoffRedirected: true } : {}),
        ...(unarchived ? { unarchived: true } : {}),
        usedWorktree,
        gitCapability,
        mutationClass,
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
    options?: {
      readonly forwardPmAttachments?: boolean;
      readonly onSessionCreated?: (sessionId: string) => void;
    }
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
    this.store.upsertQuickQa(archiveId, created.sessionId, {
      sessionId: created.sessionId,
      title: cleanTitle,
      updatedAt: now,
      status: 'running',
      logs: [{ role: 'user', text: question, timestamp: now }]
    });
    this.store.trackDispatchedSession(archiveId, created.sessionId, 'qa', cleanTitle);
    if (typeof sessionController.resolveAgent === 'function') {
      try {
        await sessionController.resolveAgent(created.sessionId);
      } catch {
        // Best-effort materialization so the read-only guard can attach before the first prompt.
      }
    }
    options?.onSessionCreated?.(created.sessionId);

    const researchPrompt = [
      '【只读调研任务】请仅查阅当前工作区源码、文档与事实并给出清晰结论，严禁修改或写入任何仓库文件。',
      '',
      question
    ].join('\n');

    let forwardedAttachments: ForwardedAttachmentsSummary | undefined;
    try {
      this.onBeforePrompt?.(created.sessionId);
        forwardedAttachments = await sendPromptWithPmAttachments(
          this.ctx,
          sessionController,
          created.sessionId,
          appendAntiDuplicateHint(researchPrompt),
          controller.signal,
        {
          pmSessionId: meta?.pmSessionId ?? null,
          archiveId,
          store: this.store,
          forwardAttachments: Boolean(options?.forwardPmAttachments)
        }
      );
    } catch (err) {
      this.store.markDispatchedSessionReported(archiveId, created.sessionId);
      this.store.upsertQuickQa(archiveId, created.sessionId, {
        sessionId: created.sessionId,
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

    const clean = userText.trim();
    this.store.appendPmMessage(archiveId, ws.name, { role: 'user', text: clean });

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
      this.store.appendPmMessage(archiveId, ws.name, { role: 'ai', text: reply });
      return { reply, routedTo: 'pm_only' };
    }

    if (decision.route === 'quick_qa') {
      const qaAnswer = await this.answerQuickQa(ws, archiveId, clean, decision.suggestedTitle);
      const pmNote = `已将「${decision.suggestedTitle}」分流至桌旁简单问答（不占编码工位），点站立小人即可查看完整回复。`;
      this.store.appendPmMessage(archiveId, ws.name, { role: 'ai', text: pmNote });
      return { reply: qaAnswer, routedTo: 'quick_qa' };
    }

    // Dispatch real top-level DSH workspace session
    const dispatched = await this.dispatchCodingSession(ws, archiveId, decision.suggestedTitle, clean, activeTasks);
    if (dispatched.ok) {
      const wtLabel = dispatched.usedWorktree
        ? `（已分配独立 Git Worktree：${dispatched.worktreeBranch ?? '已隔离'}）`
        : '';
      const reply = `已为「${decision.suggestedTitle}」派发工作区一级开发会话 \`${dispatched.sessionId.slice(0, 8)}\`${wtLabel}，可在像素工位或原生侧边栏随时查看进展。`;
      this.store.appendPmMessage(archiveId, ws.name, { role: 'ai', text: reply });
      this.store.appendToManagedFile(archiveId, 'project.md', '当前主线', `推进：${decision.suggestedTitle}`);
      return { reply, dispatchedSessionId: dispatched.sessionId, routedTo: 'coding_desk' };
    }

    const blockedReply = `${dispatched.error}\n${dispatched.hint}`;
    this.store.appendPmMessage(archiveId, ws.name, { role: 'ai', text: blockedReply });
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

  private isQuickQaSessionTarget(meta: PmMeta | null, sessionId: string): boolean {
    if (!meta) return false;
    return this.store.isQuickQaSession(meta, sessionId);
  }

  private async readLatestHumanUserSeq(sessionId: string): Promise<number | undefined> {
    const sessions = this.ctx.get<HostSessionsService>('sessions');
    const agentSession = this.ctx.get<HostAgentsService>('agents')?.get(sessionId)?.session;
    const liveSession = sessions?.get(sessionId) ?? agentSession;
    if (!liveSession) return undefined;
    let events: readonly HostSessionEvent[] = [];
    try {
      if (typeof liveSession.readEvents === 'function') {
        const seq = typeof liveSession.seq === 'number' && Number.isFinite(liveSession.seq) ? liveSession.seq : undefined;
        if (seq !== undefined && seq > 240) {
          const tail = await liveSession.readEvents(Math.max(0, seq - 240), seq);
          if (tail.some((ev) => ev.type === 'user/message')) {
            events = tail;
          } else {
            events = await liveSession.readEvents();
          }
        } else {
          events = await liveSession.readEvents();
        }
      } else if (typeof liveSession.snapshotEvents === 'function') {
        events = liveSession.snapshotEvents();
      }
    } catch {
      return undefined;
    }
    let latest: number | undefined;
    for (const ev of events) {
      if (ev.type !== 'user/message') continue;
      const source = ev.data?.['source'] as { readonly kind?: unknown } | undefined;
      if (source?.kind !== undefined && source.kind !== 'user') continue;
      if (typeof ev.seq !== 'number' || ev.seq < 0) continue;
      latest = latest === undefined ? ev.seq : Math.max(latest, ev.seq);
    }
    return latest;
  }

  public async promoteQuickQaToDesk(
    ws: WorkspaceDescriptor,
    archiveId: string,
    activeTasks: ActiveTasksProvider,
    options?: {
      readonly sessionId?: string;
      readonly text?: string;
      readonly title?: string;
      readonly isolationOverride?: IsolationOverride;
      readonly mutationClass?: TaskMutationClass;
      readonly forwardPmAttachments?: boolean;
    } & QuickQaGuardHooks
  ): Promise<CodingDispatchResult> {
    return this.withWorkspaceLock(archiveId, async () => {
      const fail = (
        code: string,
        error: string,
        hint: string,
        needsConfirmation = false
      ): CodingDispatchResult => ({
        ok: false,
        code,
        error,
        hint,
        ...(needsConfirmation ? { needsConfirmation: true } : {})
      });

      const sessionController = this.ctx.get<HostSessionControllerService>('sessionController');
      if (!sessionController) {
        return fail(
          'SESSION_CONTROLLER_UNAVAILABLE',
          'DSH sessionController 服务不可用，无法原位转正只读调研会话',
          '请稍后重试或重新加载插件。'
        );
      }

      const meta = this.store.getMetaByArchiveId(archiveId);
      if (!meta) {
        return fail('ARCHIVE_NOT_FOUND', 'PM 项目档案不存在，无法转正调研会话', '请重新绑定项目档案后重试。');
      }
      const requestedSid = options?.sessionId?.trim() ?? '';
      const cleanInstruction = options?.text?.trim() ?? '';
      const hasInstruction = cleanInstruction.length > 0;
      const standingList = this.store.getStandingQuickQas(meta);
      const targetSid =
        requestedSid ||
        standingList[standingList.length - 1]?.sessionId ||
        meta.quickQaSessionId ||
        '';
      if (!targetSid) {
        return fail(
          'QA_SESSION_NOT_FOUND',
          '当前没有可转正的只读调研会话',
          '请先发起只读调研；已有正式工位请直接用 followup_desk 续接。'
        );
      }
      const isQa = this.store.isQuickQaSession(meta, targetSid);
      const tracked = meta.dispatchedSessions?.[targetSid];
      if (!isQa) {
        if (tracked?.kind === 'desk' || meta.sessionLifecycles?.[targetSid]?.role === 'desk') {
          // Pure promotion without a new instruction is idempotent when called repeatedly for the
          // same already-promoted desk session (e.g. UI double-click or retry): never duplicate
          // desks, worktrees, or sessions, and never send a prompt.
          if (!hasInstruction && requestedSid) {
            const existingLive =
              this.ctx.get<HostSessionsService>('sessions')?.get(targetSid) ??
              this.ctx.get<HostAgentsService>('agents')?.get(targetSid)?.session;
            const existingWt = existingLive
              ? await this.worktreeOrchestrator
                  .inspectSessionWorktreeAsync(existingLive, ws.path, archiveId)
                  .catch(() => null)
              : null;
            return {
              ok: true,
              sessionId: targetSid,
              title: tracked?.title ?? cleanRealSessionTitle(options?.title),
              promotedFromQa: true,
              alreadyDesk: true,
              promptSent: false,
              usedWorktree: Boolean(existingWt),
              ...(existingWt?.branch ? { worktreeBranch: existingWt.branch } : {}),
              ...(existingWt ? { worktreeReused: true } : {})
            };
          }
          return fail(
            'TARGET_ALREADY_DESK',
            '目标会话已经是正式工位，无需重复转正',
            '请直接用 followup_desk 向该工位追加指令。'
          );
        }
        return fail(
          'TARGET_NOT_QUICK_QA',
          '目标会话不属于只读调研记录，无法转正',
          '请从当前桌旁调研或历史只读调研记录中选择目标会话。'
        );
      }

      await this.ensureSessionUnarchivedIfNeeded(ws, archiveId, targetSid);

      if (options?.ensureReadOnlySessionLive) {
        let liveReady = false;
        try {
          liveReady = await options.ensureReadOnlySessionLive(targetSid);
        } catch {
          liveReady = false;
        }
        if (!liveReady) {
          return fail(
            'QA_SESSION_UNAVAILABLE',
            '原只读调研会话无法恢复为可执行会话，已中止转正且未创建替代空会话',
            '请确认该会话未被删除或在 DSH 侧栏打开原会话后重试；也可重新发起只读调研。'
          );
        }
      }

      const agents = this.ctx.get<HostAgentsService>('agents');
      const sessions = this.ctx.get<HostSessionsService>('sessions');
      const liveSession = sessions?.get(targetSid) ?? agents?.get(targetSid)?.session;
      if (!liveSession) {
        return fail(
          'QA_SESSION_UNAVAILABLE',
          '找不到原只读调研会话的活跃实例，无法原位转正',
          '请重新加载插件或从 DSH 侧栏打开原会话后重试，不会另建空会话。'
        );
      }
      const origin = liveSession.header?.origin;
      if (liveSession.header?.parentSession || origin === 'side' || origin === 'subagent') {
        return fail(
          'QA_SESSION_NOT_FIRST_CLASS',
          '该只读调研会话不是工作区一级会话，无法在不丢上下文的前提下转为工位',
          '请保留该会话为只读历史，并基于新调研会话使用 start_quick_qa 后转正。'
        );
      }
      const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
      const wsEntity = wsReg?.get(ws.workspaceId);
      if (wsEntity && !wsEntity.sessionIds.includes(targetSid)) {
        return fail(
          'QA_SESSION_NOT_IN_WORKSPACE',
          '原只读调研会话不在当前工作区的会话列表中，转正后无法成为可见工位',
          '请确认工作区绑定，或在当前工作区重新发起只读调研。'
        );
      }

      const matchedStandingQa = standingList.find((q) => q.sessionId === targetSid);
      const configuredTitle = options?.title?.trim();
      const title = (
        (matchedStandingQa
          ? matchedStandingQa.title?.trim() || configuredTitle || tracked?.title?.trim()
          : configuredTitle || tracked?.title?.trim()) || '开发任务'
      ).slice(0, 60);
      const promptText = hasInstruction ? buildPromotionPrompt(cleanInstruction) : null;
      const baselineUserSeq = await this.readLatestHumanUserSeq(targetSid);

      const prefs = this.store.resolveEffectivePreferences(archiveId);
      const mutationClass = resolveTaskMutationClass(options?.mutationClass, cleanInstruction);
      const gitCapability = await this.worktreeOrchestrator.probeWorkspaceGitCapabilityAsync(ws.path);
      void activeTasks;
      const existingWt = await this.worktreeOrchestrator.inspectSessionWorktreeAsync(
        liveSession,
        ws.path,
        archiveId
      );
      let usedWorktree = Boolean(existingWt);
      let worktreeBranch = existingWt?.branch;
      let worktreeReused = Boolean(existingWt);
      const controller = new AbortController();

      const decision = decideWorktreeScheduling({
        gitCapability,
        mutationClass,
        workspacePref: prefs.isolation,
        isolationOverride: options?.isolationOverride,
        hasExistingWorktree: Boolean(existingWt)
      });

      if (decision.action === 'fail_non_git') {
        return fail(
          'WORKTREE_NOT_A_GIT_REPO',
          `当前工作区不是 Git 仓库（${ws.path}），无法按显式要求创建独立 Git Worktree。`,
          '普通文件夹工作区请使用默认 isolationMode="auto" 或 "shared" 转正。 调研会话保持只读且未发送任何编码指令。'
        );
      }

      if (decision.action === 'create_worktree') {
        const wtRes = await this.worktreeOrchestrator.ensureIsolatedWorktreeForSession(
          targetSid,
          liveSession,
          title,
          ws.path,
          controller.signal,
          archiveId
        );
        if (!wtRes.ok) {
          return fail(
            wtRes.code,
            wtRes.reason,
            `${wtRes.hint} 调研会话保持只读且未发送任何编码指令。`
          );
        }
        usedWorktree = true;
        worktreeBranch = wtRes.branch;
        worktreeReused = wtRes.reused;
      }

      let transition: ReturnType<PmStore['promoteQuickQaToDesk']>;
      try {
        transition = this.store.promoteQuickQaToDesk(archiveId, targetSid, {
          title,
          mutationClass,
          silentStandby: !hasInstruction,
          ...(baselineUserSeq !== undefined ? { reportAfterUserSeq: baselineUserSeq } : {})
        });
      } catch (err) {
        return fail(
          'QA_PROMOTION_PERSIST_FAILED',
          `转正状态持久化失败：${err instanceof Error ? err.message : String(err)}`,
          '未发送任何编码指令，只读调研会话保持原身份；请检查归档目录写权限后重试。'
        );
      }

      let restoreReadOnlyGuard: (() => void) | undefined;
      try {
        restoreReadOnlyGuard = options?.liftReadOnlyGuard?.(targetSid);
      } catch (err) {
        try {
          this.store.rollbackQuickQaPromotion(archiveId, targetSid, transition.previous);
        } catch {
          // keep desk role if rollback itself fails; do not mount both roles
        }
        return fail(
          'READONLY_GUARD_RELEASE_FAILED',
          `解除只读限制失败：${err instanceof Error ? err.message : String(err)}`,
          '未发送任何编码指令；请检查会话 guard 状态后重试。'
        );
      }

      // Pure promotion (no text and no explicit title) MUST NOT rewrite or overwrite the session title.
      if (hasInstruction || Boolean(configuredTitle)) {
        await sessionController
          .rename({ sessionId: targetSid, title: title.slice(0, 60) })
          .catch(() => undefined);
      }

      let forwardedAttachments: ForwardedAttachmentsSummary | undefined;
      if (promptText !== null) {
        try {
          this.onBeforePrompt?.(targetSid);
          forwardedAttachments = await sendPromptWithPmAttachments(
            this.ctx,
            sessionController,
            targetSid,
            appendAntiDuplicateHint(promptText),
            controller.signal,
            {
              pmSessionId: meta.pmSessionId ?? null,
              archiveId,
              store: this.store,
              forwardAttachments: Boolean(options?.forwardPmAttachments)
            }
          );
        } catch (err) {
          let rolledBack = true;
          try {
            this.store.rollbackQuickQaPromotion(archiveId, targetSid, transition.previous);
          } catch {
            rolledBack = false;
          }
          let guardRestored = true;
          if (rolledBack) {
            try {
              restoreReadOnlyGuard?.();
            } catch {
              guardRestored = false;
            }
            await sessionController
              .rename({ sessionId: targetSid, title: `[调研] ${title}`.slice(0, 60) })
              .catch(() => undefined);
          }
          return fail(
            'SESSION_PROMPT_FAILED',
            `转正后发送改造指令失败：${err instanceof Error ? err.message : String(err)}`,
            !rolledBack
              ? '元数据回滚失败，系统保留工位记录；请检查归档状态后重试，避免重复转正。'
              : !guardRestored
                ? '已回滚为只读调研元数据，但只读限制恢复失败；请重新加载插件后继续查看该调研。'
                : '已回滚为只读调研会话，原上下文未丢失；请检查目标会话状态后重试。'
          );
        }
      }

      this.store.appendPmMessage(
        archiveId,
        ws.name,
        {
          role: 'sys',
          text: `只读调研「${title}」已原位转入正式开发工位 \`${targetSid.slice(0, 8)}\`${usedWorktree ? '（独立 Worktree）' : ''}${hasInstruction ? '' : '（安静待命，未自动发送提示词）'}。`
        }
      );
      return {
        ok: true,
        sessionId: targetSid,
        title,
        promotedFromQa: true,
        promptSent: hasInstruction,
        usedWorktree,
        gitCapability,
        mutationClass,
        ...(worktreeBranch ? { worktreeBranch } : {}),
        ...(worktreeReused !== undefined ? { worktreeReused } : {}),
        ...(forwardedAttachments ? { forwardedAttachments } : {})
      };
    });
  }

  /**
   * User-authorized one-click conflict resolution dispatch (V2 Decision 4 = A):
   * sends a targeted sync-base & conflict-resolution instruction to the original
   * worktree desk session (or spawns a replacement desk bound to the exact same
   * worktree if the original session is unavailable).
   */
  public async dispatchConflictResolution(
    ws: WorkspaceDescriptor,
    archiveId: string,
    branch: string,
    activeTasks: ActiveTasksProvider
  ): Promise<CodingDispatchResult> {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const card = meta?.readyWorktrees.find((w) => w.branch === branch);
    if (!card) {
      return {
        ok: false,
        code: 'WORKTREE_CARD_NOT_FOUND',
        error: `未找到待验收分支 ${branch}`,
        hint: '请刷新面板确认分支状态。'
      };
    }
    // Single-flight: one conflict-resolution flow per branch at a time (no duplicate prompts).
    const guardKey = `${archiveId}:${branch}`;
    const inflight = this.conflictDispatchInFlight.get(guardKey);
    if (inflight) {
      const res = await inflight;
      return res.ok ? { ...res, alreadyResolving: true } : res;
    }
    const activeSessionId =
      this.conflictDispatchGuard.get(guardKey)?.sessionId ?? card.conflictResolveSessionId ?? undefined;
    if (activeSessionId && this.isConflictResolutionActive(guardKey, activeSessionId)) {
      return {
        ok: true,
        sessionId: activeSessionId,
        alreadyResolving: true,
        usedWorktree: true,
        worktreeBranch: branch,
        worktreeReused: true,
        mutationClass: 'repo_mutation'
      };
    }
    const run = this.runConflictResolutionDispatch(ws, archiveId, branch, card, activeTasks, guardKey);
    this.conflictDispatchInFlight.set(guardKey, run);
    try {
      return await run;
    } finally {
      if (this.conflictDispatchInFlight.get(guardKey) === run) {
        this.conflictDispatchInFlight.delete(guardKey);
      }
    }
  }

  private async runConflictResolutionDispatch(
    ws: WorkspaceDescriptor,
    archiveId: string,
    branch: string,
    card: PmMeta['readyWorktrees'][number],
    activeTasks: ActiveTasksProvider,
    guardKey: string
  ): Promise<CodingDispatchResult> {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const preflight = await this.worktreeOrchestrator.preflightMergeAsync(
      ws.path,
      branch,
      card.baseBranch
    );
    const baseBranch = preflight.baseBranch || card.baseBranch;
    const conflictFiles =
      preflight.conflictFiles && preflight.conflictFiles.length > 0
        ? preflight.conflictFiles
        : (card.conflictFiles ?? []);
    const conflictListText =
      conflictFiles.length > 0 ? conflictFiles.map((f) => `- \`${f}\``).join('\n') : '（请以 `git merge` 实际输出为准）';
    const promptText = [
      `【一键同步主线解冲突】分支 \`${branch}\` 在合并回 \`${baseBranch}\` 时检测到代码冲突，请你直接在当前 Worktree 分支中完成同步与解冲突：`,
      '',
      `目标基线分支：\`${baseBranch}\``,
      `已知冲突文件：`,
      conflictListText,
      '',
      `执行步骤：`,
      `1. 在当前 Worktree（分支 \`${branch}\`）执行 \`git merge ${baseBranch}\`（不要在主仓执行）；`,
      `2. 保留 \`${baseBranch}\` 最新改动与本分支功能语义，逐一解决上述冲突；`,
      `3. 运行项目校验/测试确保全部通过，并干净提交（确保 \`git status\` 无未提交改动）；`,
      `4. 完成后简要汇报解决要点与验证结果。`,
      '',
      ...MERGE_CLOSURE_BOUNDARY_LINES
    ].join('\n');
    const title = `解冲突：${branch.replace(/^pm\//, '').slice(0, 32)}`;
    // The closure is a step of the original task, never a rename: keep the original task title.
    const originalTaskTitle = cleanRealSessionTitle(card.titles[0]) ?? title;

    // Prefer continuing in the original desk session to preserve full context.
    const preferredSessionId =
      card.sourceSessionId ?? this.worktreeOrchestrator.findSessionIdForBranch(branch);
    if (preferredSessionId) {
      const sessions = this.ctx.get<HostSessionsService>('sessions');
      const agents = this.ctx.get<HostAgentsService>('agents');
      const hasOriginal = Boolean(sessions?.get(preferredSessionId) || agents?.get(preferredSessionId));
      if (hasOriginal) {
        this.worktreeOrchestrator.markBranchConflictResolving(archiveId, branch, preferredSessionId);
        const res = await this.followupCodingSession(ws, archiveId, preferredSessionId, promptText, activeTasks, {
          title: originalTaskTitle,
          isolationOverride: 'worktree',
          mutationClass: 'repo_mutation'
        });
        if (res.ok) {
          this.worktreeOrchestrator.markBranchConflictResolving(archiveId, branch, res.sessionId);
          this.conflictDispatchGuard.set(guardKey, { sessionId: res.sessionId, dispatchedAt: Date.now() });
          return res;
        }
        this.worktreeOrchestrator.markBranchConflictResolving(archiveId, branch, null);
      }
    }

    // Fallback: create a fresh desk session bound directly to the existing worktree.
    const fallback = await this.withWorkspaceLock<CodingDispatchResult>(archiveId, async () => {
      const sessionController = this.ctx.get<HostSessionControllerService>('sessionController');
      if (!sessionController) {
        return {
          ok: false,
          code: 'SESSION_CONTROLLER_UNAVAILABLE',
          error: 'DSH sessionController 服务不可用，无法派发解冲突任务',
          hint: '请稍后重试或重新加载插件。'
        };
      }
      const controller = new AbortController();
      const created = await sessionController.create(
        ws.workspaceId ? { workspaceId: ws.workspaceId } : { cwd: ws.path }
      );
      await sessionController
        .rename({ sessionId: created.sessionId, title: originalTaskTitle.slice(0, 60) })
        .catch(() => undefined);

      const bindRes = await this.worktreeOrchestrator.bindExistingWorktreeToSession(
        created.sessionId,
        card.worktreePath,
        branch,
        ws.path,
        controller.signal
      );
      if (!bindRes.ok) {
        await this.archiveAbandonedSession(created.sessionId);
        return {
          ok: false,
          code: bindRes.code,
          error: bindRes.reason,
          hint: bindRes.hint
        };
      }

      const prefs = this.store.resolveEffectivePreferences(archiveId);
      const modelResolution = await resolveTaskModelForDispatch(this.ctx, meta, prefs.taskModel);
      if (modelResolution.selection) {
        await applyModelSelectionToNewSession(this.ctx, created.sessionId, modelResolution.selection).catch(
          () => undefined
        );
      }

      try {
        this.onBeforePrompt?.(created.sessionId);
        await sendPromptWithPmAttachments(
          this.ctx,
          sessionController,
          created.sessionId,
          appendAntiDuplicateHint(promptText),
          controller.signal,
          { pmSessionId: meta?.pmSessionId ?? null, forwardAttachments: false }
        );
      } catch (err) {
        await this.archiveAbandonedSession(created.sessionId);
        return {
          ok: false,
          code: 'SESSION_PROMPT_FAILED',
          error: `派发解冲突指令失败：${err instanceof Error ? err.message : String(err)}`,
          hint: '请检查目标 Worktree 状态后重试。'
        };
      }

      this.store.upsertReadyWorktree(archiveId, {
        ...card,
        sourceSessionId: created.sessionId,
        conflictResolving: true,
        conflictResolveSessionId: created.sessionId,
        conflictResolveStartedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
      this.store.trackDispatchedSession(
        archiveId,
        created.sessionId,
        'desk',
        originalTaskTitle,
        'repo_mutation'
      );
      // Traceability: the replacement desk continues the original task in the same Worktree.
      if (preferredSessionId && preferredSessionId !== created.sessionId) {
        const nowIso = new Date().toISOString();
        const lifecycle = this.store.getMetaByArchiveId(archiveId)?.sessionLifecycles?.[preferredSessionId];
        this.store.upsertSessionLifecycle(archiveId, preferredSessionId, {
          dispatchedByPm: true,
          acknowledgedAt: lifecycle?.acknowledgedAt ?? nowIso,
          lastTouchedAt: nowIso,
          missionEnded: 'handed_off',
          handoffChildSessionId: created.sessionId
        });
      }
      return {
        ok: true,
        sessionId: created.sessionId,
        title: originalTaskTitle,
        usedWorktree: true,
        worktreeBranch: branch,
        worktreeReused: true,
        mutationClass: 'repo_mutation'
      };
    });
    if (fallback.ok) {
      this.conflictDispatchGuard.set(guardKey, { sessionId: fallback.sessionId, dispatchedAt: Date.now() });
    }
    return fallback;
  }

  public async dispatchCommitGateFixup(
    ws: WorkspaceDescriptor,
    archiveId: string,
    branch: string,
    sessionId: string,
    commitError: string,
    activeTasks: ActiveTasksProvider
  ): Promise<CodingDispatchResult> {
    const promptText = [
      `【自动合并提交门禁未通过】分支 \`${branch}\` 在自动合并前执行 \`git commit\`（触发提交门禁测试）失败：`,
      '',
      '```',
      commitError.slice(0, 1200),
      '```',
      '',
      '请直接在当前 Worktree 分支修复上述测试/门禁问题，运行校验并通过正常 `git commit`（勿用 `--no-verify`）提交干净后汇报；通过后系统将自动完成合回主分支。'
    ].join('\n');
    return this.followupCodingSession(ws, archiveId, sessionId, promptText, activeTasks, {
      title: `修复提交门禁：${branch.replace(/^pm\//, '').slice(0, 28)}`,
      isolationOverride: 'worktree',
      mutationClass: 'repo_mutation'
    });
  }

  /**
   * Dispatches the agent that autonomously closes a blocked manual merge: conflicts continue
   * in the branch Worktree desk, main-workspace blockers get a main-directory desk, and other
   * blockers continue in the desk that owns the branch when it is still available.
   */
  public async dispatchMergeClosureAgent(request: MergeClosureDispatchRequest): Promise<CodingDispatchResult> {
    if (request.blocker.blocker === 'conflict') {
      return this.dispatchConflictResolution(
        request.ws,
        request.archiveId,
        request.branch,
        request.activeTasks
      );
    }
    const promptText = buildMergeClosurePrompt(request);
    const meta = this.store.getMetaByArchiveId(request.archiveId);
    const card = meta?.readyWorktrees.find((w) => w.branch === request.branch);
    // A newly spawned closure desk keeps the original task title so the task stays recognizable.
    const title =
      cleanRealSessionTitle(card?.titles[0]) ?? `合并收口：${request.branch.replace(/^pm\//, '').slice(0, 28)}`;
    if (request.blocker.blocker !== 'dirty_main') {
      const preferredSessionId =
        card?.sourceSessionId ?? this.worktreeOrchestrator.findSessionIdForBranch(request.branch);
      if (preferredSessionId) {
        const sessions = this.ctx.get<HostSessionsService>('sessions');
        const agents = this.ctx.get<HostAgentsService>('agents');
        if (sessions?.get(preferredSessionId) || agents?.get(preferredSessionId)) {
          return this.followupCodingSession(
            request.ws,
            request.archiveId,
            preferredSessionId,
            promptText,
            request.activeTasks,
            {
              title,
              isolationOverride: 'worktree',
              mutationClass: 'repo_mutation'
            }
          );
        }
      }
    }
    return this.dispatchCodingSession(request.ws, request.archiveId, title, promptText, request.activeTasks, {
      isolationOverride: 'shared',
      mutationClass: 'repo_mutation',
      skipDedupGate: true
    });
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

    if (target === 'memory.md') {
      this.store.removePendingNote(archiveId, noteId);
      this.store.appendToManagedFile(archiveId, 'memory.md', '协作口径与长期习惯', note.text);
      this.store.appendPmMessage(
        archiveId,
        ws.name,
        { role: 'sys', text: `已沉淀至 \`memory.md\`：${note.text}` }
      );
      return { action: 'memory.md' };
    }

    if (target === 'project.md') {
      this.store.removePendingNote(archiveId, noteId);
      this.store.appendToManagedFile(archiveId, 'project.md', '当前主线', note.text);
      this.store.appendPmMessage(
        archiveId,
        ws.name,
        { role: 'sys', text: `已写入 \`project.md\`：${note.text}` }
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
      }
    );
    return { action: 'change_task', sessionId: dispatched.sessionId };
  }
}
