import { execFile } from 'node:child_process';
import { buildGitSubprocessEnv } from './git-env.js';
import {
  ContextGovernanceDecisionSchema,
  HandoffPacketSchema,
  type ContextGovernanceDecision,
  type ForwardedAttachmentsSummary,
  type HandoffPacket,
  type PmPreferences,
  type TaskMutationClass
} from '../contracts/office-panel.schema.js';
import { assertValidContract } from '../contracts/validator.js';
import type { PmStore, WorkspaceDescriptor } from '../storage/pm-store.js';
import { sendPromptWithPmAttachments } from './attachment-forwarder.js';
import type {
  HostAgentsService,
  HostContext,
  HostSession,
  HostSessionControllerService,
  HostSessionEvent,
  HostSessionsService,
  HostTokenMeterService
} from './dsh-types.js';
import type { WorktreeOrchestrator } from './worktree-orchestrator.js';

export const SESSION_GOVERNANCE_DEFAULTS = {
  deskIdleOffMs: 20 * 60_000,
  workRoundGapMs: 5 * 60 * 60_000,
  roundSweepGraceMs: 30 * 60_000,
  handoffRatioThreshold: 0.8,
  pmStuckRatioThreshold: 0.9,
  pmMinTurnsForOffwork: 4,
  emptyShellMinAgeMs: 10 * 60_000,
  pmDisposeDelayMs: 30_000,
  pmBackoffMs: [2 * 60_000, 10 * 60_000, 30 * 60_000] as const
} as const;

export interface ContextSignalInput {
  readonly pressureTokens: number;
  readonly contextWindow: number;
  /** DSH compaction count read from the session log. */
  readonly compactionCount?: number;
  /** Legacy alias for compactionCount (kept for call-site clarity). */
  readonly consecutiveCompactions?: number;
  /** True when recent tool calls are repeatedly failing in a loop. */
  readonly toolErrorLoop?: boolean;
}

export interface SessionLogMetrics {
  readonly compactionCount: number;
  readonly lastCompactionFailed: boolean;
  readonly lastCompactionSeq: number;
  readonly effectiveTurns: number;
  readonly toolErrorLoop: boolean;
  readonly recentConclusions: readonly string[];
  readonly latestUserSeq: number;
  readonly latestSeq: number;
}

export interface SessionContextObservation {
  readonly handoffSuggested: boolean;
  readonly ratio: number;
  readonly compactionCount: number;
  readonly toolErrorLoop: boolean;
  readonly updatedAt: number;
}

export interface WorkerHandoffResult {
  readonly ok: boolean;
  readonly newSessionId?: string;
  readonly title?: string;
  readonly usedWorktree?: boolean;
  readonly worktreeBranch?: string;
  readonly packet?: HandoffPacket;
  readonly forwardedAttachments?: ForwardedAttachmentsSummary;
  readonly error?: string;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const rec = block as Record<string, unknown>;
    if (rec['type'] === 'text' && typeof rec['text'] === 'string') {
      parts.push(rec['text']);
    }
  }
  return parts.join('\n').trim();
}

function isFailedCompactionEvent(ev: HostSessionEvent): boolean {
  const data = ev.data ?? {};
  if (data['ok'] === false) return true;
  if (data['error'] !== undefined && data['error'] !== null) return true;
  const status = typeof data['status'] === 'string' ? data['status'].toLowerCase() : '';
  const outcome = typeof data['outcome'] === 'string' ? data['outcome'].toLowerCase() : '';
  return (
    status === 'failed' ||
    status === 'error' ||
    status === 'aborted' ||
    outcome === 'failed' ||
    outcome === 'error' ||
    outcome === 'aborted'
  );
}

function isToolErrorEvent(ev: HostSessionEvent): boolean {
  const data = ev.data ?? {};
  if (data['isError'] === true || data['ok'] === false || data['failed'] === true) return true;
  if (data['error'] !== undefined && data['error'] !== null) return true;
  const status = typeof data['status'] === 'string' ? data['status'].toLowerCase() : '';
  return status === 'error' || status === 'failed';
}

export function analyzeSessionEvents(
  events: readonly HostSessionEvent[],
  externalCompactionFailed = false
): SessionLogMetrics {
  const seenCompactionIds = new Set<string>();
  let compactionCount = 0;
  let lastCompactionFailed = false;
  let lastCompactionSeq = -1;
  let humanUserMessages = 0;
  let turnEnds = 0;
  let latestUserSeq = -1;
  let latestSeq = -1;
  const toolOutcomes: boolean[] = [];
  const assistantSnippets: string[] = [];

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev) continue;
    const seq = typeof ev.seq === 'number' ? ev.seq : i;
    if (seq > latestSeq) latestSeq = seq;
    const data = ev.data ?? {};

    if (ev.type === 'compaction/end') {
      lastCompactionSeq = seq;
      if (isFailedCompactionEvent(ev)) {
        lastCompactionFailed = true;
      } else {
        lastCompactionFailed = false;
        const cid =
          typeof data['compactionId'] === 'string'
            ? data['compactionId']
            : typeof data['id'] === 'string'
              ? data['id']
              : `seq:${seq}`;
        if (!seenCompactionIds.has(cid)) {
          seenCompactionIds.add(cid);
          compactionCount += 1;
        }
      }
      continue;
    }

    if (ev.type === 'compaction/error' || ev.type === 'compaction/summary-error') {
      lastCompactionFailed = true;
      lastCompactionSeq = seq;
      continue;
    }

    if (ev.type === 'user/message') {
      const source = data['source'] as { readonly kind?: unknown; readonly compactionId?: unknown } | undefined;
      const kind = typeof source?.kind === 'string' ? source.kind : '';
      if (kind === 'compact-checkpoint' || kind === 'compaction') {
        const cid =
          typeof source?.compactionId === 'string'
            ? source.compactionId
            : typeof data['compactionId'] === 'string'
              ? data['compactionId']
              : `cp:${seq}`;
        if (!seenCompactionIds.has(cid)) {
          seenCompactionIds.add(cid);
          compactionCount += 1;
        }
        lastCompactionFailed = false;
        lastCompactionSeq = seq;
        continue;
      }
      if (
        kind !== 'pixel-pm-worker-settled' &&
        kind !== 'pixel-pm-bridge-context' &&
        kind !== 'time-context'
      ) {
        humanUserMessages += 1;
        if (seq > latestUserSeq) latestUserSeq = seq;
      }
      continue;
    }

    if (ev.type === 'turn/end') {
      turnEnds += 1;
      continue;
    }

    if (ev.type === 'tool/result' || ev.type === 'tool/end') {
      toolOutcomes.push(!isToolErrorEvent(ev));
      continue;
    }

    if (ev.type === 'assistant/message' || ev.type === 'message/assistant') {
      const text = extractTextFromContent(data['content'] ?? data['text']);
      if (text) {
        const firstLine = text.replace(/\s+/g, ' ').trim().slice(0, 160);
        if (firstLine) assistantSnippets.push(firstLine);
      }
    }
  }

  // Tool error loop detection: >= 3 consecutive failures at tail OR >= 4 failures with >= 60% failure rate in last 8 calls
  let consecutiveTailErrors = 0;
  for (let i = toolOutcomes.length - 1; i >= 0; i -= 1) {
    if (toolOutcomes[i] === false) consecutiveTailErrors += 1;
    else break;
  }
  const recentWindow = toolOutcomes.slice(-8);
  const recentErrors = recentWindow.filter((ok) => !ok).length;
  const toolErrorLoop =
    consecutiveTailErrors >= 3 || (recentWindow.length >= 5 && recentErrors >= 4 && recentErrors / recentWindow.length >= 0.6);

  return {
    compactionCount,
    lastCompactionFailed: lastCompactionFailed || externalCompactionFailed,
    lastCompactionSeq,
    effectiveTurns: humanUserMessages > 0 ? humanUserMessages : turnEnds,
    toolErrorLoop,
    recentConclusions: assistantSnippets.slice(-3),
    latestUserSeq,
    latestSeq
  };
}

const sessionLogMetricsCache = new WeakMap<
  HostSession,
  { readonly seq: number; readonly externalCompactionFailed: boolean; readonly metrics: SessionLogMetrics }
>();

export async function inspectSessionLogMetrics(
  session: HostSession | undefined,
  externalCompactionFailed = false
): Promise<SessionLogMetrics> {
  if (!session) {
    return {
      compactionCount: 0,
      lastCompactionFailed: externalCompactionFailed,
      lastCompactionSeq: -1,
      effectiveTurns: 0,
      toolErrorLoop: false,
      recentConclusions: [],
      latestUserSeq: -1,
      latestSeq: -1
    };
  }
  const currentSeq = typeof session.seq === 'number' && Number.isFinite(session.seq) ? session.seq : -1;
  if (currentSeq >= 0) {
    const cached = sessionLogMetricsCache.get(session);
    if (cached && cached.seq === currentSeq && cached.externalCompactionFailed === externalCompactionFailed) {
      return cached.metrics;
    }
  }
  let events: readonly HostSessionEvent[] = [];
  try {
    if (typeof session.snapshotEvents === 'function') {
      events = session.snapshotEvents() ?? [];
    } else if (typeof session.readEvents === 'function') {
      events = (await session.readEvents()) ?? [];
    }
  } catch {
    events = [];
  }
  const metrics = analyzeSessionEvents(events, externalCompactionFailed);
  if (currentSeq >= 0) {
    sessionLogMetricsCache.set(session, { seq: currentSeq, externalCompactionFailed, metrics });
  }
  return metrics;
}

/**
 * v4 Context Governance Decision:
 * - DSH owns all compaction (`compactIfNeeded`). The plugin NEVER calls `compactNow`.
 * - Plugin only decides whether to open a fresh `（续）` session when DSH has already
 *   compacted at least once and pressure is still >= 80%, or to warn on a tool error loop.
 */
export function evaluateContextGovernance(input: ContextSignalInput): ContextGovernanceDecision {
  const ratio = input.contextWindow > 0 ? input.pressureTokens / input.contextWindow : 0;
  const compactions = Math.max(0, Math.trunc(input.compactionCount ?? input.consecutiveCompactions ?? 0));

  if (compactions >= 1 && ratio >= SESSION_GOVERNANCE_DEFAULTS.handoffRatioThreshold) {
    return assertValidContract(
      ContextGovernanceDecisionSchema,
      {
        action: 'handoff',
        ratio,
        reason: `DSH 已压缩 ${compactions} 次且当前水位仍达 ${Math.round(ratio * 100)}%，建议开「（续）」换新会话`
      },
      'ContextGovernanceDecision'
    );
  }

  if (input.toolErrorLoop) {
    return assertValidContract(
      ContextGovernanceDecisionSchema,
      {
        action: 'warn',
        ratio,
        reason: '检测到工具连续报错原地打转，可由 PM 提议开新会话（需用户同意）'
      },
      'ContextGovernanceDecision'
    );
  }

  return assertValidContract(
    ContextGovernanceDecisionSchema,
    {
      action: 'none',
      ratio,
      reason:
        ratio >= SESSION_GOVERNANCE_DEFAULTS.handoffRatioThreshold
          ? '水位较高，交由 DSH 自动压缩，插件不主动干预'
          : '水位正常'
    },
    'ContextGovernanceDecision'
  );
}

function runGitCmdAsync(cwd: string, args: string[], timeoutMs = 2500): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        env: buildGitSubprocessEnv({ optionalLocks: true })
      },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const trimmed = String(stdout ?? '').trim();
        resolve(trimmed || null);
      }
    );
  });
}

export async function readRealGitHandoffSnapshot(cwd: string): Promise<{
  readonly gitRef: string;
  readonly statusShort: string | null;
  readonly diffStat: string | null;
}> {
  const [branch, shortSha, statusShort, diffStat] = await Promise.all([
    runGitCmdAsync(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGitCmdAsync(cwd, ['rev-parse', '--short', 'HEAD']),
    runGitCmdAsync(cwd, ['status', '--short']),
    runGitCmdAsync(cwd, ['diff', '--stat'])
  ]);
  const gitRef = branch && shortSha ? `${branch}@${shortSha}` : 'workspace-untracked';
  return { gitRef, statusShort, diffStat };
}

function stripContinuationSuffix(title: string): string {
  return title.replace(/(?:（续）|\(续\))+$/u, '').trim() || '开发任务';
}

export function formatContinuationTitle(title: string): string {
  const base = stripContinuationSuffix(title);
  const suffix = '（续）';
  const maxBase = Math.max(1, 60 - suffix.length);
  return `${base.slice(0, maxBase)}${suffix}`;
}

export function formatHandoffPacketMarkdown(packet: HandoffPacket): string {
  const valid = assertValidContract(HandoffPacketSchema, packet, 'HandoffPacket');
  const lines = [
    '# 会话交接单（续）',
    `- 目标：${valid.goal}`,
    `- Git 锚点：${valid.gitRef}`,
    `- 原会话：${valid.sourceSessionId}`,
    '## 进展与现状',
    ...valid.completed.map((c) => `- ${c}`),
    '## 已定结论',
    ...valid.decisions.map((d) => `- ${d}`),
    '## 下一步',
    ...valid.nextSteps.map((n) => `- ${n}`)
  ];
  const full = lines.join('\n');
  return full.length > 1200 ? `${full.slice(0, 1185)}\n...(已截断)` : full;
}

export class ContextGovernor {
  private readonly lastUserTouch = new Map<string, number>();
  private readonly observations = new Map<string, SessionContextObservation>();
  private readonly compactionFailedSessions = new Set<string>();
  private readonly notifiedLoopSessions = new Set<string>();
  private readonly inFlightHandoffs = new Set<string>();

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore
  ) {}

  public recordUserTouch(sessionId: string, nowMs = Date.now()): void {
    this.lastUserTouch.set(sessionId, nowMs);
  }

  public getLastUserTouch(sessionId: string): number {
    return this.lastUserTouch.get(sessionId) ?? 0;
  }

  public recordCompactionFailure(sessionId: string): void {
    this.compactionFailedSessions.add(sessionId);
  }

  public clearCompactionFailure(sessionId: string): void {
    this.compactionFailedSessions.delete(sessionId);
  }

  public hasCompactionFailure(sessionId: string): boolean {
    return this.compactionFailedSessions.has(sessionId);
  }

  public getSessionObservation(sessionId: string): SessionContextObservation | undefined {
    return this.observations.get(sessionId);
  }

  public clearSessionObservation(sessionId: string): void {
    this.observations.delete(sessionId);
    this.notifiedLoopSessions.delete(sessionId);
    this.compactionFailedSessions.delete(sessionId);
    this.lastUserTouch.delete(sessionId);
  }

  public readContextPressure(session: HostSession | undefined): {
    readonly pressureTokens: number;
    readonly contextWindow: number;
    readonly ratio: number;
  } {
    if (!session) return { pressureTokens: 0, contextWindow: 0, ratio: 0 };
    const tokenMeter = this.ctx.get<HostTokenMeterService>('tokenMeter');
    const pressure = tokenMeter?.contextPressure?.(session);
    const pressureTokens = typeof pressure?.pressureTokens === 'number' ? pressure.pressureTokens : 0;
    const contextWindow = typeof pressure?.contextWindow === 'number' ? pressure.contextWindow : 0;
    const ratio = contextWindow > 0 ? pressureTokens / contextWindow : 0;
    return { pressureTokens, contextWindow, ratio };
  }

  /**
   * Read-only silent observation on turn settle.
   * v4 invariant (TC-WK-01): NEVER invokes `compactNow`, NEVER auto-creates a handoff
   * session while nobody is following up (zero extra tokens). Only refreshes desk card
   * `handoffSuggested` state and proposes handoff to PM if a tool error loop is detected.
   */
  public async inspectSessionSilently(
    sessionId: string,
    archiveId: string,
    _workspaceId: string,
    workspaceName: string,
    _workspacePath: string,
    title: string,
    prefs: PmPreferences
  ): Promise<SessionContextObservation | null> {
    const sessions = this.ctx.get<HostSessionsService>('sessions');
    const session: HostSession | undefined = sessions?.get(sessionId);
    if (!session) return null;

    const { pressureTokens, contextWindow, ratio } = this.readContextPressure(session);
    const metrics = await inspectSessionLogMetrics(session, this.compactionFailedSessions.has(sessionId));
    const decision = evaluateContextGovernance({
      pressureTokens,
      contextWindow,
      compactionCount: metrics.compactionCount,
      toolErrorLoop: metrics.toolErrorLoop
    });

    const obs: SessionContextObservation = {
      handoffSuggested: decision.action === 'handoff',
      ratio,
      compactionCount: metrics.compactionCount,
      toolErrorLoop: metrics.toolErrorLoop,
      updatedAt: Date.now()
    };
    this.observations.set(sessionId, obs);

    if (metrics.toolErrorLoop && !this.notifiedLoopSessions.has(sessionId)) {
      this.notifiedLoopSessions.add(sessionId);
      this.store.appendPmMessage(
        archiveId,
        workspaceName,
        {
          role: 'sys',
          text: `工位「${title}」近期工具连续报错打转，建议由你决定是否开新会话「${formatContinuationTitle(title)}」接棒继续。`
        },
        prefs.pmRollover
      );
    }

    return obs;
  }

  /**
   * Evaluate right before PM sends a follow-up to an existing worker desk.
   * Returns `shouldHandoff = true` ONLY when DSH has already compacted >= 1 time AND ratio >= 80%.
   */
  public async evaluateWorkerFollowupHandoff(sessionId: string): Promise<{
    readonly shouldHandoff: boolean;
    readonly ratio: number;
    readonly compactionCount: number;
    readonly recentConclusions: readonly string[];
    readonly toolErrorLoop: boolean;
  }> {
    const sessions = this.ctx.get<HostSessionsService>('sessions');
    const session = sessions?.get(sessionId);
    const { pressureTokens, contextWindow, ratio } = this.readContextPressure(session);
    const metrics = await inspectSessionLogMetrics(session, this.compactionFailedSessions.has(sessionId));
    const decision = evaluateContextGovernance({
      pressureTokens,
      contextWindow,
      compactionCount: metrics.compactionCount,
      toolErrorLoop: metrics.toolErrorLoop
    });
    const obs: SessionContextObservation = {
      handoffSuggested: decision.action === 'handoff',
      ratio,
      compactionCount: metrics.compactionCount,
      toolErrorLoop: metrics.toolErrorLoop,
      updatedAt: Date.now()
    };
    this.observations.set(sessionId, obs);
    return {
      shouldHandoff: decision.action === 'handoff',
      ratio,
      compactionCount: metrics.compactionCount,
      recentConclusions: metrics.recentConclusions,
      toolErrorLoop: metrics.toolErrorLoop
    };
  }

  public async buildRealHandoffPacket(params: {
    readonly cwd: string;
    readonly sourceSessionId: string;
    readonly goal: string;
    readonly recentConclusions: readonly string[];
    readonly followupPrompt?: string;
    readonly worktreeBranch?: string;
  }): Promise<HandoffPacket> {
    const git = await readRealGitHandoffSnapshot(params.cwd);
    const completed: string[] = [];
    if (git.statusShort) {
      const statusLines = git.statusShort.split(/\r?\n/).filter(Boolean);
      completed.push(
        `未提交改动（${statusLines.length} 项）：${statusLines.slice(0, 6).join('；')}`
      );
    } else {
      completed.push('工作区当前无未提交改动（git status clean）');
    }
    if (git.diffStat) {
      const diffLines = git.diffStat.split(/\r?\n/).filter(Boolean);
      completed.push(`git diff --stat：${diffLines.slice(-4).join(' | ').slice(0, 260)}`);
    }
    const decisions =
      params.recentConclusions.length > 0
        ? params.recentConclusions.map((c) => c.slice(0, 150))
        : ['沿用原会话已确认方案与当前工作区规范'];
    const nextSteps = params.followupPrompt?.trim()
      ? [params.followupPrompt.trim().slice(0, 320)]
      : ['基于当前分支与代码现状继续推进并验证'];
    const gitRef = params.worktreeBranch && !git.gitRef.startsWith(params.worktreeBranch)
      ? `${params.worktreeBranch} (${git.gitRef})`
      : git.gitRef;

    return assertValidContract(
      HandoffPacketSchema,
      {
        goal: params.goal.slice(0, 120) || '继续原工位任务',
        gitRef,
        completed,
        decisions,
        nextSteps,
        sourceSessionId: params.sourceSessionId
      },
      'HandoffPacket'
    );
  }

  /**
   * 4-step worker handoff「标题（续）」:
   * 1. Create a new top-level workspace session named「原标题（续）」.
   * 2. Bind the source session's Worktree via `worktrees.enter` BEFORE prompting so uncommitted edits follow intact.
   * 3. Deliver real handoff packet (`git status`, `git diff --stat`, conclusions, next instruction, <= 1200 chars).
   * 4. Mark source session `missionEnded: 'handed_off'`, `handoffChildSessionId: newSessionId`, `awaitingReport: false`.
   */
  public async executeWorkerHandoff(params: {
    readonly ws: WorkspaceDescriptor;
    readonly archiveId: string;
    readonly sourceSessionId: string;
    readonly title: string;
    readonly followupPrompt?: string;
    readonly mutationClass?: TaskMutationClass;
    readonly worktreeOrchestrator?: WorktreeOrchestrator;
    readonly pmSessionId?: string | null;
    readonly forwardPmAttachments?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<WorkerHandoffResult> {
    if (this.inFlightHandoffs.has(params.sourceSessionId)) {
      return { ok: false, error: '该工位正在执行交接换新，请稍候' };
    }
    const sessionController = this.ctx.get<HostSessionControllerService>('sessionController');
    if (!sessionController) {
      return { ok: false, error: 'sessionController 服务不可用，无法创建续接会话' };
    }

    this.inFlightHandoffs.add(params.sourceSessionId);
    try {
      const controller = params.signal ? null : new AbortController();
      const signal = params.signal ?? controller!.signal;
      const sessions = this.ctx.get<HostSessionsService>('sessions');
      const sourceSession = sessions?.get(params.sourceSessionId);
      const existingWt = params.worktreeOrchestrator
        ? await params.worktreeOrchestrator.inspectSessionWorktreeAsync(
            sourceSession,
            params.ws.path,
            params.archiveId
          )
        : undefined;
      const effectiveCwd = existingWt?.path ?? sourceSession?.header?.cwd ?? params.ws.path;

      const metrics = await inspectSessionLogMetrics(
        sourceSession,
        this.compactionFailedSessions.has(params.sourceSessionId)
      );
      const nextTitle = formatContinuationTitle(params.title);

      // Step 1: Create new top-level workspace session
      const created = await sessionController.create(
        params.ws.workspaceId ? { workspaceId: params.ws.workspaceId } : { cwd: effectiveCwd }
      );
      const newSessionId = created.sessionId;
      await sessionController
        .rename({ sessionId: newSessionId, title: nextTitle })
        .catch(() => undefined);

      // Step 2: Inherit existing Worktree BEFORE prompting (uncommitted edits stay intact)
      let usedWorktree = false;
      let worktreeBranch: string | undefined;
      if (existingWt && params.worktreeOrchestrator) {
        const agents = this.ctx.get<HostAgentsService>('agents');
        if (!agents?.get(newSessionId) && typeof sessionController.resolveAgent === 'function') {
          await sessionController.resolveAgent(newSessionId).catch(() => undefined);
        }
        const bound = await params.worktreeOrchestrator.bindExistingWorktreeToSession(
          newSessionId,
          existingWt.path,
          existingWt.branch,
          params.ws.path,
          signal
        );
        if (!bound.ok) {
          return {
            ok: false,
            error: `新会话接管原 Worktree（${existingWt.branch}）失败：${bound.reason}`
          };
        }
        usedWorktree = true;
        worktreeBranch = bound.branch;
      }

      // Step 3: Build real handoff packet (<= 1200 chars) and deliver to new session
      const packet = await this.buildRealHandoffPacket({
        cwd: effectiveCwd,
        sourceSessionId: params.sourceSessionId,
        goal: stripContinuationSuffix(params.title),
        recentConclusions: metrics.recentConclusions,
        followupPrompt: params.followupPrompt,
        worktreeBranch
      });
      const handoffText = formatHandoffPacketMarkdown(packet);
      const metaBeforePrompt = this.store.getMetaByArchiveId(params.archiveId);
      const forwardedAttachments = await sendPromptWithPmAttachments(
        this.ctx,
        sessionController,
        newSessionId,
        handoffText,
        signal,
        {
          pmSessionId: params.pmSessionId ?? metaBeforePrompt?.pmSessionId ?? null,
          archiveId: params.archiveId,
          store: this.store,
          forwardAttachments: Boolean(params.forwardPmAttachments)
        }
      );

      // Step 4: Mark old session handed_off (enters mission-ended 30m archive path) & register new session
      const nowIso = new Date().toISOString();
      const meta = this.store.getMetaByArchiveId(params.archiveId);
      this.store.markDispatchedSessionReported(params.archiveId, params.sourceSessionId);
      this.store.upsertSessionLifecycle(params.archiveId, params.sourceSessionId, {
        dispatchedByPm: true,
        acknowledgedAt: meta?.sessionLifecycles?.[params.sourceSessionId]?.acknowledgedAt ?? nowIso,
        lastTouchedAt: nowIso,
        ...(meta?.workRound?.roundId ? { lastTouchedRoundId: meta.workRound.roundId } : {}),
        missionEnded: 'handed_off',
        handoffChildSessionId: newSessionId
      });
      this.store.trackDispatchedSession(
        params.archiveId,
        newSessionId,
        'desk',
        nextTitle,
        params.mutationClass
      );
      this.clearSessionObservation(params.sourceSessionId);

      const prefs = this.store.resolveEffectivePreferences(params.archiveId);
      this.store.appendPmMessage(
        params.archiveId,
        params.ws.name,
        {
          role: 'sys',
          text: `「${params.title}」已压过且水位较高，已开新工位「${nextTitle}」${worktreeBranch ? `（已接管分支 ${worktreeBranch}）` : ''}接棒续跑，原会话已标为「已接棒」。`
        },
        prefs.pmRollover
      );

      return {
        ok: true,
        newSessionId,
        title: nextTitle,
        usedWorktree,
        ...(worktreeBranch ? { worktreeBranch } : {}),
        packet,
        ...(forwardedAttachments ? { forwardedAttachments } : {})
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    } finally {
      this.inFlightHandoffs.delete(params.sourceSessionId);
    }
  }
}
