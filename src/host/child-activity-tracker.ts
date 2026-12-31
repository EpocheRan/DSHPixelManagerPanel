import type {
  ActiveChildRun,
  ChildActivityStopReason,
  PmMeta,
  SessionChildActivity
} from '../contracts/office-panel.schema.js';
import type { PmStore } from '../storage/pm-store.js';
import type {
  HostAgentsService,
  HostContext,
  HostJobEvent,
  HostJobView,
  HostJobsService,
  HostSessionEvent,
  HostSessionSummary,
  HostSessionsService,
  HostSubagentRunEndInfo,
  HostSubagentRunInfo,
  HostSubagentsService
} from './dsh-types.js';

export const DEFAULT_POST_CHILD_WAKE_GRACE_MS = 450;
export const DEFAULT_LOCAL_AGENT_MISSING_GRACE_MS = 15_000;
export const DEFAULT_ORPHAN_INACTIVITY_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_ORPHAN_PAUSED_TIMEOUT_MS = 60 * 60_000;
export const DEFAULT_RECONCILE_INTERVAL_MS = 30_000;

const MAX_ANCESTOR_DEPTH = 16;
const MAX_PERSISTED_ACTIVE_RUNS = 32;
const MAX_INBOX_WAIT_EXTENSIONS = 5;

export interface ChildActivityTrackerOptions {
  readonly wakeGraceMs?: number;
  readonly localMissingGraceMs?: number;
  readonly orphanInactivityMs?: number;
  readonly orphanPausedMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly now?: () => number;
  readonly resolveArchiveId?: (sessionId: string) => string | null;
  readonly isParentRunning?: (sessionId: string) => boolean;
  /** Returns true when a parent session has already finished/acknowledged/merged past `runStartedAtMs`, meaning lingering background jobs are abandoned orphans rather than active turn blockers. */
  readonly isParentSessionSettledAfter?: (rootSessionId: string, runStartedAtMs: number) => boolean;
  readonly onChildActivated?: (rootSessionId: string) => void;
  readonly onReadyToSettle?: (rootSessionId: string, resolution: ChildSettlementResolution) => void;
  readonly onStateChanged?: (rootSessionId: string) => void;
}

export interface ChildSettlementResolution {
  readonly outcome: 'completed' | 'error';
  readonly errorMsg?: string;
  readonly summary?: string;
  readonly trigger: 'wake_grace_expired' | 'reconcile_orphan' | 'parent_turn_end';
}

interface TrackedChildRun {
  readonly runId: string;
  readonly kind: 'subagent' | 'job';
  readonly childId: string;
  readonly parentSessionId: string;
  readonly rootSessionId: string;
  readonly provider?: string;
  readonly local?: boolean;
  readonly depth: number;
  paused: boolean;
  readonly startedAtMs: number;
  lastActivityAtMs: number;
}

interface RootChildState {
  readonly rootSessionId: string;
  readonly activeRuns: Map<string, TrackedChildRun>;
  waitingForChildren: boolean;
  awaitingParentWake: boolean;
  parentWokeAfterChildren: boolean;
  parentDidRecoveryToolCall: boolean;
  inboxWaitExtensions: number;
  settledCompleted: number;
  settledFailed: number;
  settledAborted: number;
  settledOrphaned: number;
  lastAbnormalReason?: ChildActivityStopReason;
  lastAbnormalDetail?: string;
  updatedAt: string;
}

function normalizeSubagentStopReason(raw: unknown): ChildActivityStopReason {
  switch (raw) {
    case 'completed':
      return 'completed';
    case 'aborted':
      return 'aborted';
    case 'max-tokens':
      return 'max-tokens';
    case 'refusal':
      return 'refusal';
    case 'error':
      return 'error';
    default:
      return 'error';
  }
}

function normalizeJobStopReason(status: HostJobView['status']): ChildActivityStopReason {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'killed':
      return 'killed';
    case 'failed':
      return 'failed';
    default:
      return 'error';
  }
}

function describeAbnormalStopReason(
  reason: ChildActivityStopReason,
  kind: 'subagent' | 'job',
  childId: string,
  detail?: string
): string {
  const shortId = childId.replace(/^session-/, '').slice(0, 8);
  const subject = kind === 'job' ? `后台任务 ${shortId}` : `子 Agent ${shortId}`;
  const suffix = detail ? `：${detail.slice(0, 120)}` : '';
  switch (reason) {
    case 'aborted':
      return `${subject} 已被中止${suffix}`;
    case 'killed':
      return `${subject} 已被强制终止${suffix}`;
    case 'max-tokens':
      return `${subject} 达到输出 token 上限未完成${suffix}`;
    case 'refusal':
      return `${subject} 拒绝执行任务${suffix}`;
    case 'orphaned':
      return `${subject} 长时间无响应或已失联（孤儿回收）${suffix}`;
    case 'failed':
    case 'error':
    default:
      return `${subject} 执行失败${suffix}`;
  }
}

export function formatChildActivityProgress(activity: SessionChildActivity | undefined | null): string | null {
  if (!activity) return null;
  const subagents = activity.activeSubagents ?? 0;
  const jobs = activity.activeJobs ?? 0;
  const paused = activity.pausedSubagents ?? 0;
  if (paused > 0) {
    return subagents > 1
      ? `子 Agent 待确认（共 ${subagents} 个子任务）`
      : '子 Agent 等待人工确认或审批';
  }
  if (subagents > 0 && jobs > 0) {
    return `子 Agent（${subagents}）与后台任务（${jobs}）运行中...`;
  }
  if (subagents > 0) {
    return `子 Agent 运行中（${subagents} 个）...`;
  }
  if (jobs > 0) {
    return `后台任务运行中（${jobs} 个）...`;
  }
  if (activity.awaitingParentWake) {
    return '子 Agent 已完成，等待主会话汇总...';
  }
  return null;
}

export function formatChildActivitySummary(activity: SessionChildActivity | undefined | null): string | undefined {
  if (!activity) return undefined;
  const completed = activity.settledCompleted ?? 0;
  const failed = activity.settledFailed ?? 0;
  const aborted = activity.settledAborted ?? 0;
  const orphaned = activity.settledOrphaned ?? 0;
  const total = completed + failed + aborted + orphaned;
  if (total === 0) return undefined;
  const parts: string[] = [];
  if (completed > 0) parts.push(`完成 ${completed} 个`);
  if (failed > 0) parts.push(`失败 ${failed} 个`);
  if (aborted > 0) parts.push(`中止 ${aborted} 个`);
  if (orphaned > 0) parts.push(`失联回收 ${orphaned} 个`);
  const detail = activity.lastAbnormalDetail ? `（${activity.lastAbnormalDetail}）` : '';
  return `子任务终态：${parts.join('、')}${detail}`;
}

export class ChildActivityTracker {
  private readonly childToParent = new Map<string, string>();
  private readonly runById = new Map<string, TrackedChildRun>();
  private readonly runsByChildId = new Map<string, Set<string>>();
  private readonly rootStates = new Map<string, RootChildState>();
  private readonly wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Run IDs of abandoned/detached background jobs already retired so live scans never re-adopt them. */
  private readonly ignoredAbandonedRunIds = new Set<string>();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private readonly wakeGraceMs: number;
  private readonly localMissingGraceMs: number;
  private readonly orphanInactivityMs: number;
  private readonly orphanPausedMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly now: () => number;
  private disposed = false;

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly options: ChildActivityTrackerOptions = {}
  ) {
    this.wakeGraceMs = options.wakeGraceMs ?? DEFAULT_POST_CHILD_WAKE_GRACE_MS;
    this.localMissingGraceMs = options.localMissingGraceMs ?? DEFAULT_LOCAL_AGENT_MISSING_GRACE_MS;
    this.orphanInactivityMs = options.orphanInactivityMs ?? DEFAULT_ORPHAN_INACTIVITY_TIMEOUT_MS;
    this.orphanPausedMs = options.orphanPausedMs ?? DEFAULT_ORPHAN_PAUSED_TIMEOUT_MS;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  public startPeriodicReconcile(): void {
    if (this.reconcileTimer || this.reconcileIntervalMs <= 0) return;
    this.reconcileTimer = setInterval(() => {
      void this.reconcileStaleRuns();
    }, this.reconcileIntervalMs);
    (this.reconcileTimer as { unref?: () => void }).unref?.();
  }

  public dispose(): void {
    this.disposed = true;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    for (const timer of this.wakeTimers.values()) {
      clearTimeout(timer);
    }
    this.wakeTimers.clear();
  }

  public recordParentLink(childSessionId: string, parentSessionId: string): void {
    if (!childSessionId || !parentSessionId || childSessionId === parentSessionId) return;
    this.childToParent.set(childSessionId, parentSessionId);
  }

  public resolveRootSession(sessionId: string): { readonly rootSessionId: string; readonly depth: number } {
    if (!sessionId) return { rootSessionId: sessionId, depth: 0 };

    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const subagentsSvc = this.ctx.get<HostSubagentsService>('subagents');

    // Compute depth via header / known parent chain (cycle-safe)
    const visited = new Set<string>([sessionId]);
    let cur = sessionId;
    let depth = 0;

    while (depth < MAX_ANCESTOR_DEPTH) {
      let nextParent = this.childToParent.get(cur);
      if (!nextParent) {
        const liveSession = sessionsSvc?.get(cur) ?? agentsSvc?.get(cur)?.session;
        if (liveSession?.header?.origin === 'subagent' && liveSession.header.parentSession) {
          nextParent = liveSession.header.parentSession;
          this.childToParent.set(cur, nextParent);
        }
      }
      if (!nextParent || visited.has(nextParent)) break;
      visited.add(nextParent);
      cur = nextParent;
      depth += 1;
    }

    // Prefer DSH SubagentRuntime.rootOf when a live agent resolves to an authoritative root.
    if (subagentsSvc?.rootOf && agentsSvc) {
      const liveAgent = agentsSvc.get(sessionId);
      if (liveAgent) {
        try {
          const rootAgent = subagentsSvc.rootOf(liveAgent);
          if (rootAgent?.id && rootAgent.id !== sessionId) {
            return { rootSessionId: rootAgent.id, depth: Math.max(1, depth) };
          }
        } catch {
          // Fall back to header / parent-link walk when agent is unmanaged or closing
        }
      }
    }

    return { rootSessionId: cur, depth };
  }

  private isAbandonedJobForRoot(
    rootSessionId: string,
    runId: string,
    startedAtMs: number,
    lastActivityAtMs: number,
    nowMs: number
  ): boolean {
    if (this.ignoredAbandonedRunIds.has(runId)) return true;
    if (this.options.isParentSessionSettledAfter?.(rootSessionId, startedAtMs) === true) {
      return true;
    }
    const effectiveLastActivity = Math.max(startedAtMs, lastActivityAtMs);
    if (effectiveLastActivity > 0 && nowMs - effectiveLastActivity >= this.orphanInactivityMs) {
      return true;
    }
    return false;
  }

  public getEarliestActiveRunStartMs(rootSessionId: string): number | undefined {
    const rootState = this.rootStates.get(rootSessionId);
    if (!rootState || rootState.activeRuns.size === 0) return undefined;
    let earliest: number | undefined;
    for (const run of rootState.activeRuns.values()) {
      if (typeof run.startedAtMs === 'number' && Number.isFinite(run.startedAtMs) && run.startedAtMs > 0) {
        earliest = earliest === undefined ? run.startedAtMs : Math.min(earliest, run.startedAtMs);
      }
    }
    return earliest;
  }

  public hydrateFromMeta(meta: PmMeta): void {
    const persisted = meta.sessionChildActivities;
    if (!persisted) return;
    const nowMs = this.now();
    for (const [rootSessionId, saved] of Object.entries(persisted)) {
      if (!rootSessionId || !saved) continue;
      const runs = saved.activeRuns ?? [];
      if (runs.length === 0 && !saved.waitingForChildren) continue;
      let droppedStale = false;
      const keptRuns: typeof runs = [];
      for (const run of runs) {
        if (!run.runId || !run.childId || !run.parentSessionId) continue;
        if (
          run.kind === 'job' &&
          this.isAbandonedJobForRoot(rootSessionId, run.runId, run.startedAtMs, run.lastActivityAtMs, nowMs)
        ) {
          this.ignoredAbandonedRunIds.add(run.runId);
          droppedStale = true;
          continue;
        }
        keptRuns.push(run);
      }
      if (keptRuns.length === 0) {
        if (droppedStale) {
          this.clearPersistedRootState(rootSessionId);
        }
        continue;
      }
      const rootState = this.ensureRootState(rootSessionId);
      rootState.waitingForChildren = Boolean(saved.waitingForChildren);
      rootState.settledCompleted = saved.settledCompleted ?? 0;
      rootState.settledFailed = saved.settledFailed ?? 0;
      rootState.settledAborted = saved.settledAborted ?? 0;
      rootState.settledOrphaned = saved.settledOrphaned ?? 0;
      if (saved.lastAbnormalReason) rootState.lastAbnormalReason = saved.lastAbnormalReason;
      if (saved.lastAbnormalDetail) rootState.lastAbnormalDetail = saved.lastAbnormalDetail;
      rootState.updatedAt = saved.updatedAt;
      for (const run of keptRuns) {
        if (run.kind === 'subagent') {
          this.recordParentLink(run.childId, run.parentSessionId);
        }
        this.addRunInternal(rootState, {
          runId: run.runId,
          kind: run.kind,
          childId: run.childId,
          parentSessionId: run.parentSessionId,
          rootSessionId,
          ...(run.provider ? { provider: run.provider } : {}),
          ...(run.local !== undefined ? { local: run.local } : {}),
          depth: run.depth ?? 1,
          paused: Boolean(run.paused),
          startedAtMs: run.startedAtMs,
          lastActivityAtMs: run.lastActivityAtMs
        });
      }
      if (droppedStale) {
        this.persistRootState(rootSessionId);
      }
    }
  }

  public hydrateFromLiveRuntime(summaries: readonly HostSessionSummary[] = []): void {
    const nowMs = this.now();
    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const jobsSvc = this.ctx.get<HostJobsService>('jobs');

    // 1. Seed parent links from summaries & live sessions first so nested chains resolve accurately
    for (const summary of summaries) {
      const sid = summary.sessionId ?? summary.id;
      const parentId = summary.parentSession ?? summary.parentSessionId;
      if (sid && parentId && summary.origin === 'subagent') {
        this.recordParentLink(sid, parentId);
      }
    }
    for (const liveSession of sessionsSvc?.list() ?? []) {
      if (liveSession.header?.origin === 'subagent' && liveSession.header.parentSession) {
        this.recordParentLink(liveSession.id, liveSession.header.parentSession);
      }
    }

    const touchedRoots = new Set<string>();

    // 2. Capture active local subagent agents from ctx.agents.list()
    for (const agent of agentsSvc?.list() ?? []) {
      const header = agent.session?.header;
      if (header?.origin !== 'subagent' || !header.parentSession) continue;
      if (agent.status !== 'running' && agent.status !== 'paused' && agent.status !== 'confirm') continue;
      this.recordParentLink(agent.id, header.parentSession);
      const { rootSessionId, depth } = this.resolveRootSession(agent.id);
      if (rootSessionId === agent.id) continue;
      const rootState = this.ensureRootState(rootSessionId);
      const existingRunId = this.findRunIdForChild(agent.id, 'subagent');
      const runId = existingRunId ?? `live:${agent.id}`;
      const existing = this.runById.get(runId);
      this.addRunInternal(rootState, {
        runId,
        kind: 'subagent',
        childId: agent.id,
        parentSessionId: header.parentSession,
        rootSessionId,
        local: true,
        depth: Math.max(1, depth),
        paused: agent.status === 'paused' || agent.status === 'confirm',
        startedAtMs: existing?.startedAtMs ?? nowMs,
        lastActivityAtMs: nowMs
      });
      touchedRoots.add(rootSessionId);
    }

    // 3. Capture running subagent summaries from sessionController.list()
    for (const summary of summaries) {
      const sid = summary.sessionId ?? summary.id;
      const parentId = summary.parentSession ?? summary.parentSessionId;
      if (!sid || !parentId || summary.origin !== 'subagent' || !summary.running) continue;
      if (this.runsByChildId.get(sid)?.size) continue;
      const { rootSessionId, depth } = this.resolveRootSession(sid);
      if (rootSessionId === sid) continue;
      const rootState = this.ensureRootState(rootSessionId);
      this.addRunInternal(rootState, {
        runId: `summary:${sid}`,
        kind: 'subagent',
        childId: sid,
        parentSessionId: parentId,
        rootSessionId,
        local: true,
        depth: Math.max(1, depth),
        paused: false,
        startedAtMs: summary.createdAt ?? nowMs,
        lastActivityAtMs: summary.updatedAt ?? nowMs
      });
      touchedRoots.add(rootSessionId);
    }

    // 4. Capture running/stopping background jobs owned by live sessions or tracked roots
    if (typeof jobsSvc?.list === 'function') {
      const ownersToCheck = new Set<string>();
      for (const liveSession of sessionsSvc?.list() ?? []) ownersToCheck.add(liveSession.id);
      for (const rootId of this.rootStates.keys()) ownersToCheck.add(rootId);
      for (const summary of summaries) {
        const sid = summary.sessionId ?? summary.id;
        if (sid && !summary.archived && !summary.blank) ownersToCheck.add(sid);
      }
      for (const ownerId of ownersToCheck) {
        let jobs: readonly HostJobView[] = [];
        try {
          jobs = jobsSvc.list(ownerId) ?? [];
        } catch {
          continue;
        }
        for (const job of jobs) {
          if (job.owner !== ownerId) continue;
          if (job.status !== 'running' && job.status !== 'stopping') continue;
          const { rootSessionId, depth } = this.resolveRootSession(ownerId);
          const runId = `job:${job.id}`;
          const existing = this.runById.get(runId);
          const jobStartMs = existing?.startedAtMs ?? (job.startedAt || nowMs);
          // Preserve earlier persisted activity timestamp instead of resetting to nowMs on hot-reload!
          const jobLastActivityMs = existing?.lastActivityAtMs ?? (job.startedAt || nowMs);
          if (this.isAbandonedJobForRoot(rootSessionId, runId, jobStartMs, jobLastActivityMs, nowMs)) {
            this.ignoredAbandonedRunIds.add(runId);
            if (existing) {
              this.removeRunInternal(runId);
              const rootState = this.rootStates.get(rootSessionId);
              if (rootState && rootState.activeRuns.size === 0 && !rootState.awaitingParentWake) {
                this.rootStates.delete(rootSessionId);
                this.clearPersistedRootState(rootSessionId);
              } else {
                this.persistRootState(rootSessionId);
              }
            }
            continue;
          }
          const rootState = this.ensureRootState(rootSessionId);
          this.addRunInternal(rootState, {
            runId,
            kind: 'job',
            childId: job.id,
            parentSessionId: ownerId,
            rootSessionId,
            provider: job.kind,
            local: true,
            depth: Math.max(1, depth + 1),
            paused: false,
            startedAtMs: jobStartMs,
            lastActivityAtMs: jobLastActivityMs
          });
          touchedRoots.add(rootSessionId);
        }
      }
    }

    for (const rootId of touchedRoots) {
      this.persistRootState(rootId);
      this.options.onChildActivated?.(rootId);
      this.options.onStateChanged?.(rootId);
    }
  }

  /**
   * Async reconciliation against DSH `subagents.listDescendants` for persisted or awaiting roots
   * after hot reload / restart (catches external subagents and clears stale dead entries).
   */
  public async reconcileRootsWithSubagentsService(candidateRootIds: readonly string[]): Promise<void> {
    if (this.disposed) return;
    const subagentsSvc = this.ctx.get<HostSubagentsService>('subagents');
    if (typeof subagentsSvc?.listDescendants !== 'function') return;

    const uniqueRoots = [...new Set([...this.rootStates.keys(), ...candidateRootIds])].slice(0, 60);
    const nowMs = this.now();

    for (const rootId of uniqueRoots) {
      if (this.disposed) return;
      let entries;
      try {
        entries = await subagentsSvc.listDescendants(rootId);
      } catch {
        continue;
      }
      if (!Array.isArray(entries)) continue;
      const runningChildIds = new Set<string>();
      const inactiveChildIds = new Set<string>();
      for (const entry of entries) {
        if (entry.kind !== 'child') continue;
        this.recordParentLink(entry.id, entry.parentId);
        if (entry.activity === 'running') {
          runningChildIds.add(entry.id);
          const existingRunId = this.findRunIdForChild(entry.id, 'subagent');
          if (!existingRunId) {
            const rootState = this.ensureRootState(rootId);
            this.addRunInternal(rootState, {
              runId: `desc:${entry.id}`,
              kind: 'subagent',
              childId: entry.id,
              parentSessionId: entry.parentId,
              rootSessionId: rootId,
              provider: entry.mode,
              local: entry.mode !== 'external',
              depth: Math.max(1, entry.depth),
              paused: false,
              startedAtMs: nowMs,
              lastActivityAtMs: nowMs
            });
            this.persistRootState(rootId);
            this.options.onChildActivated?.(rootId);
            this.options.onStateChanged?.(rootId);
          } else {
            const run = this.runById.get(existingRunId);
            if (run) run.lastActivityAtMs = nowMs;
          }
        } else if (entry.activity === 'inactive') {
          inactiveChildIds.add(entry.id);
        }
      }

      const state = this.rootStates.get(rootId);
      if (!state) continue;
      for (const run of [...state.activeRuns.values()]) {
        if (run.kind !== 'subagent') continue;
        if (runningChildIds.has(run.childId)) continue;
        if (inactiveChildIds.has(run.childId)) {
          const inferred = this.inferLocalChildStopReason(run.childId) ?? 'orphaned';
          this.finalizeRun(run, inferred, 'reconcile_orphan');
        }
      }
    }
  }

  public onSubagentStart(info: HostSubagentRunInfo): string | null {
    if (this.disposed) return null;
    const parentId = info.parentSessionId ?? info.parentId;
    const childId = info.id ?? info.childId;
    if (!parentId) return null;
    const effectiveChildId = childId || `anon-child-${this.now()}`;
    const runId = info.runId || effectiveChildId;

    this.recordParentLink(effectiveChildId, parentId);
    const parentRes = this.resolveRootSession(parentId);
    const rootSessionId = parentRes.rootSessionId;
    const depth = parentRes.depth + 1;
    const nowMs = this.now();

    const rootState = this.ensureRootState(rootSessionId);
    this.cancelWakeTimer(rootSessionId);
    rootState.awaitingParentWake = false;
    rootState.inboxWaitExtensions = 0;

    this.addRunInternal(rootState, {
      runId,
      kind: 'subagent',
      childId: effectiveChildId,
      parentSessionId: parentId,
      rootSessionId,
      ...(info.provider ? { provider: info.provider } : {}),
      ...(info.local !== undefined ? { local: info.local } : {}),
      depth,
      paused: false,
      startedAtMs: nowMs,
      lastActivityAtMs: nowMs
    });

    this.persistRootState(rootSessionId);
    this.options.onChildActivated?.(rootSessionId);
    this.options.onStateChanged?.(rootSessionId);
    return rootSessionId;
  }

  public onSubagentEnd(info: HostSubagentRunEndInfo): string | null {
    if (this.disposed) return null;
    const parentId = info.parentSessionId ?? info.parentId;
    const childId = info.id ?? info.childId;
    const runId = info.runId;
    const stopReason = normalizeSubagentStopReason(info.stopReason);

    let run: TrackedChildRun | undefined;
    if (runId) {
      run = this.runById.get(runId);
    }
    if (!run && childId) {
      const existingRunId = this.findRunIdForChild(childId, 'subagent');
      if (existingRunId) run = this.runById.get(existingRunId);
    }

    if (run) {
      this.finalizeRun(run, stopReason, 'wake_grace_expired');
      return run.rootSessionId;
    }

    // Even if start was missed (e.g., hot reload race), still resolve root and record abnormal stop reason
    if (!parentId) return null;
    const { rootSessionId } = this.resolveRootSession(parentId);
    const rootState = this.rootStates.get(rootSessionId);
    if (rootState) {
      this.recordStopOutcome(rootState, stopReason, 'subagent', childId ?? runId ?? 'unknown');
      this.maybeTriggerPostChildWake(rootState);
      this.persistRootState(rootSessionId);
      this.options.onStateChanged?.(rootSessionId);
    }
    return rootSessionId;
  }

  public onJobEvent(event: HostJobEvent): string | null {
    if (this.disposed) return null;
    const nowMs = this.now();

    if (event.type === 'output') {
      const run = this.runById.get(`job:${event.id}`);
      if (run) {
        run.lastActivityAtMs = nowMs;
      }
      return run?.rootSessionId ?? null;
    }

    const job = event.job;
    if (!job?.id || !job.owner) return null;
    const runId = `job:${job.id}`;

    if (event.type === 'settled' || event.type === 'removed' || event.type === 'detached') {
      if (event.type === 'detached') {
        this.ignoredAbandonedRunIds.add(runId);
      }
      const existing = this.runById.get(runId);
      if (!existing) return null;
      const stopReason: ChildActivityStopReason =
        event.type === 'settled'
          ? event.cause === 'teardown'
            ? 'aborted'
            : normalizeJobStopReason(job.status)
          : 'completed';
      this.finalizeRun(existing, stopReason, 'wake_grace_expired', job.detail);
      return existing.rootSessionId;
    }

    if (job.status === 'running' || job.status === 'stopping') {
      if (event.type !== 'registered' && this.ignoredAbandonedRunIds.has(runId)) {
        return null;
      }
      if (event.type === 'registered') {
        this.ignoredAbandonedRunIds.delete(runId);
      }
      const { rootSessionId, depth } = this.resolveRootSession(job.owner);
      const existing = this.runById.get(runId);
      const jobStartMs = existing?.startedAtMs ?? job.startedAt ?? nowMs;
      if (
        event.type !== 'registered' &&
        !existing &&
        this.isAbandonedJobForRoot(rootSessionId, runId, jobStartMs, jobStartMs, nowMs)
      ) {
        this.ignoredAbandonedRunIds.add(runId);
        return null;
      }
      const rootState = this.ensureRootState(rootSessionId);
      this.cancelWakeTimer(rootSessionId);
      rootState.awaitingParentWake = false;
      rootState.inboxWaitExtensions = 0;

      this.addRunInternal(rootState, {
        runId,
        kind: 'job',
        childId: job.id,
        parentSessionId: job.owner,
        rootSessionId,
        provider: job.kind,
        local: true,
        depth: Math.max(1, depth + 1),
        paused: false,
        startedAtMs: jobStartMs,
        lastActivityAtMs: nowMs
      });

      const changed = !existing;
      if (changed) {
        this.persistRootState(rootSessionId);
        this.options.onChildActivated?.(rootSessionId);
        this.options.onStateChanged?.(rootSessionId);
      }
      return rootSessionId;
    }

    return null;
  }

  public onSessionEvent(sessionId: string, ev: HostSessionEvent, header?: { readonly origin?: string; readonly parentSession?: string }): void {
    if (this.disposed || !sessionId) return;
    const nowMs = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : this.now();

    // Capture durable parent->child links from `subagent/catalog`
    if (ev.type === 'subagent/catalog') {
      const childId = typeof ev.data?.['childId'] === 'string' ? ev.data['childId'] : '';
      if (childId) {
        this.recordParentLink(childId, sessionId);
      }
    }

    if (header?.origin === 'subagent' && header.parentSession) {
      this.recordParentLink(sessionId, header.parentSession);
    }

    // Refresh heartbeat for active child runs (O(1), no broadcast!)
    const runIds = this.runsByChildId.get(sessionId);
    if (runIds && runIds.size > 0) {
      for (const runId of runIds) {
        const run = this.runById.get(runId);
        if (run) run.lastActivityAtMs = nowMs;
      }
    }

    // Track whether a woken root parent performed concrete tool work (recovery)
    if (ev.type === 'tool/call') {
      const rootState = this.rootStates.get(sessionId);
      if (rootState?.parentWokeAfterChildren) {
        rootState.parentDidRecoveryToolCall = true;
      }
    }
  }

  public onAgentPaused(sessionId: string): string | null {
    const runIds = this.runsByChildId.get(sessionId);
    if (!runIds || runIds.size === 0) return null;
    let affectedRoot: string | null = null;
    const nowMs = this.now();
    for (const runId of runIds) {
      const run = this.runById.get(runId);
      if (!run) continue;
      run.paused = true;
      run.lastActivityAtMs = nowMs;
      affectedRoot = run.rootSessionId;
    }
    if (affectedRoot) {
      this.persistRootState(affectedRoot);
      this.options.onStateChanged?.(affectedRoot);
    }
    return affectedRoot;
  }

  public onAgentResumed(sessionId: string): string | null {
    const runIds = this.runsByChildId.get(sessionId);
    if (!runIds || runIds.size === 0) return null;
    let affectedRoot: string | null = null;
    const nowMs = this.now();
    for (const runId of runIds) {
      const run = this.runById.get(runId);
      if (!run) continue;
      run.paused = false;
      run.lastActivityAtMs = nowMs;
      affectedRoot = run.rootSessionId;
    }
    if (affectedRoot) {
      this.persistRootState(affectedRoot);
      this.options.onStateChanged?.(affectedRoot);
    }
    return affectedRoot;
  }

  public onAgentError(sessionId: string, errorMsg?: string): void {
    const runIds = this.runsByChildId.get(sessionId);
    if (!runIds || runIds.size === 0) return;
    const nowMs = this.now();
    for (const runId of runIds) {
      const run = this.runById.get(runId);
      if (!run) continue;
      run.lastActivityAtMs = nowMs;
      const rootState = this.rootStates.get(run.rootSessionId);
      if (rootState && errorMsg) {
        rootState.lastAbnormalDetail = errorMsg.slice(0, 160);
      }
    }
  }

  /** Called when a root session starts a new turn (may be waking up to synthesize child results). */
  public onParentTurnStart(rootSessionId: string): void {
    const rootState = this.rootStates.get(rootSessionId);
    if (!rootState) return;
    this.cancelWakeTimer(rootSessionId);
    const hadSettledChildren =
      rootState.settledCompleted +
        rootState.settledFailed +
        rootState.settledAborted +
        rootState.settledOrphaned >
      0;
    if (rootState.waitingForChildren || rootState.awaitingParentWake || hadSettledChildren) {
      rootState.parentWokeAfterChildren = true;
      rootState.parentDidRecoveryToolCall = false;
    }
    rootState.waitingForChildren = false;
    rootState.awaitingParentWake = false;
    rootState.inboxWaitExtensions = 0;
    rootState.updatedAt = new Date(this.now()).toISOString();
    if (rootState.activeRuns.size > 0) {
      this.persistRootState(rootSessionId);
    }
  }

  /** Called when a human user / PM starts a fresh task on this root session (clears old settled cycle stats). */
  public onNewUserTask(rootSessionId: string): void {
    const rootState = this.rootStates.get(rootSessionId);
    if (!rootState) return;
    rootState.settledCompleted = 0;
    rootState.settledFailed = 0;
    rootState.settledAborted = 0;
    rootState.settledOrphaned = 0;
    delete rootState.lastAbnormalReason;
    delete rootState.lastAbnormalDetail;
    rootState.parentWokeAfterChildren = false;
    rootState.parentDidRecoveryToolCall = false;
    rootState.updatedAt = new Date(this.now()).toISOString();
    if (rootState.activeRuns.size === 0 && !rootState.awaitingParentWake) {
      this.rootStates.delete(rootSessionId);
      this.clearPersistedRootState(rootSessionId);
    }
  }

  /**
   * Called when a root parent's own turn ends / goes idle.
   * Performs an O(1) tracked-state check plus a fast live-runtime safety check to guarantee
   * active subagents or background jobs NEVER allow premature completion.
   */
  public evaluateParentIdle(rootSessionId: string): {
    readonly blockSettlement: boolean;
    readonly reason?: 'active_children' | 'awaiting_parent_wake';
    readonly resolution?: ChildSettlementResolution;
  } {
    // Safety net: catch any live in-process child or background job not yet indexed
    this.syncLiveChildrenForRoot(rootSessionId);

    const rootState = this.rootStates.get(rootSessionId);
    if (!rootState) {
      return { blockSettlement: false };
    }

    // Retire any abandoned/timed-out background shell jobs whose parent has already moved past them & finished.
    const nowMs = this.now();
    for (const run of [...rootState.activeRuns.values()]) {
      if (
        run.kind === 'job' &&
        this.isAbandonedJobForRoot(rootSessionId, run.runId, run.startedAtMs, run.lastActivityAtMs, nowMs)
      ) {
        this.ignoredAbandonedRunIds.add(run.runId);
        this.removeRunInternal(run.runId);
      }
    }

    if (rootState.activeRuns.size > 0) {
      rootState.waitingForChildren = true;
      rootState.awaitingParentWake = false;
      rootState.updatedAt = new Date(this.now()).toISOString();
      this.persistRootState(rootSessionId);
      return { blockSettlement: true, reason: 'active_children' };
    }

    if (rootState.awaitingParentWake) {
      rootState.waitingForChildren = true;
      return { blockSettlement: true, reason: 'awaiting_parent_wake' };
    }

    // All children have finished and parent has finished its own turn:
    const snapshot = this.buildStateSnapshot(rootState);
    const summary = formatChildActivitySummary(snapshot);
    const abnormalCount =
      rootState.settledFailed + rootState.settledAborted + rootState.settledOrphaned;
    const unresolvedFailure =
      abnormalCount > 0 &&
      rootState.settledCompleted === 0 &&
      !rootState.parentDidRecoveryToolCall;

    // Consume cycle stats and clean up empty root state
    this.rootStates.delete(rootSessionId);
    this.clearPersistedRootState(rootSessionId);

    if (unresolvedFailure) {
      const errorMsg =
        rootState.lastAbnormalDetail ||
        describeAbnormalStopReason(rootState.lastAbnormalReason ?? 'error', 'subagent', rootSessionId);
      return {
        blockSettlement: false,
        resolution: {
          outcome: 'error',
          errorMsg,
          ...(summary ? { summary } : {}),
          trigger: 'parent_turn_end'
        }
      };
    }

    return {
      blockSettlement: false,
      resolution: {
        outcome: 'completed',
        ...(summary ? { summary } : {}),
        trigger: 'parent_turn_end'
      }
    };
  }

  public hasBlockingActivity(rootSessionId: string): boolean {
    const rootState = this.rootStates.get(rootSessionId);
    if (!rootState) return false;
    return rootState.activeRuns.size > 0 || rootState.awaitingParentWake;
  }

  public getActiveSubagentCount(rootSessionId: string): number {
    const rootState = this.rootStates.get(rootSessionId);
    if (!rootState) return 0;
    let count = 0;
    for (const run of rootState.activeRuns.values()) {
      if (run.kind === 'subagent') count += 1;
    }
    return count;
  }

  public getState(rootSessionId: string): SessionChildActivity | undefined {
    const rootState = this.rootStates.get(rootSessionId);
    if (!rootState) return undefined;
    if (rootState.activeRuns.size === 0 && !rootState.awaitingParentWake) {
      return undefined;
    }
    return this.buildStateSnapshot(rootState);
  }

  public clearSession(sessionId: string): void {
    if (!sessionId) return;
    this.cancelWakeTimer(sessionId);

    // 1. If this session is a root, clear all its tracked runs
    const rootState = this.rootStates.get(sessionId);
    if (rootState) {
      for (const runId of [...rootState.activeRuns.keys()]) {
        this.removeRunInternal(runId);
      }
      this.rootStates.delete(sessionId);
      this.clearPersistedRootState(sessionId);
    }

    // 2. If this session is a child, remove its active runs cleanly
    const childRunIds = this.runsByChildId.get(sessionId);
    if (childRunIds) {
      for (const runId of [...childRunIds]) {
        const run = this.runById.get(runId);
        if (run) {
          this.removeRunInternal(runId);
          this.persistRootState(run.rootSessionId);
          this.options.onStateChanged?.(run.rootSessionId);
        }
      }
    }

    this.childToParent.delete(sessionId);
  }

  public async reconcileStaleRuns(nowMs = this.now()): Promise<number> {
    if (this.disposed || this.runById.size === 0) return 0;
    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    const jobsSvc = this.ctx.get<HostJobsService>('jobs');
    const subagentsSvc = this.ctx.get<HostSubagentsService>('subagents');
    let reconciled = 0;

    // Cache live jobs by owner to avoid repeated calls during one sweep
    const liveJobsCache = new Map<string, Map<string, HostJobView>>();
    const getLiveJob = (ownerId: string, jobId: string): HostJobView | undefined => {
      if (typeof jobsSvc?.list !== 'function') return undefined;
      let byId = liveJobsCache.get(ownerId);
      if (!byId) {
        byId = new Map<string, HostJobView>();
        try {
          for (const job of jobsSvc.list(ownerId) ?? []) {
            byId.set(job.id, job);
          }
        } catch {
          // ignore
        }
        liveJobsCache.set(ownerId, byId);
      }
      return byId.get(jobId);
    };

    const runsSnapshot = [...this.runById.values()];
    for (const run of runsSnapshot) {
      if (this.disposed || !this.runById.has(run.runId)) continue;

      if (run.kind === 'job') {
        if (typeof jobsSvc?.list === 'function') {
          const liveJob = getLiveJob(run.parentSessionId, run.childId);
          if (!liveJob) {
            if (nowMs - run.startedAtMs >= this.localMissingGraceMs) {
              this.finalizeRun(run, 'orphaned', 'reconcile_orphan', '后台任务已不在运行列表中');
              reconciled += 1;
            }
            continue;
          }
          if (liveJob.status !== 'running' && liveJob.status !== 'stopping') {
            this.finalizeRun(run, normalizeJobStopReason(liveJob.status), 'reconcile_orphan', liveJob.detail);
            reconciled += 1;
            continue;
          }
          if (this.options.isParentSessionSettledAfter?.(run.rootSessionId, run.startedAtMs) === true) {
            this.ignoredAbandonedRunIds.add(run.runId);
            this.finalizeRun(run, 'completed', 'reconcile_orphan', '所属会话已完工，自动释放残留后台任务');
            reconciled += 1;
            continue;
          }
          // Still running: fall through to orphan inactivity check so hung shell jobs never lock forever!
        }
      }

      if (run.kind === 'subagent' && run.local === true && agentsSvc) {
        const liveAgent = agentsSvc.get(run.childId);
        if (liveAgent) {
          if (liveAgent.status === 'running' || liveAgent.status === 'paused' || liveAgent.status === 'confirm') {
            run.paused = liveAgent.status === 'paused' || liveAgent.status === 'confirm';
            continue;
          }
          const inferred = this.inferLocalChildStopReason(run.childId);
          if (inferred !== null || nowMs - run.startedAtMs >= this.localMissingGraceMs) {
            this.finalizeRun(
              run,
              inferred ?? 'completed',
              'reconcile_orphan',
              inferred === null ? '本地子 Agent 已转为 idle' : undefined
            );
            reconciled += 1;
            continue;
          }
        } else if (nowMs - run.startedAtMs >= this.localMissingGraceMs) {
          const inferred = this.inferLocalChildStopReason(run.childId) ?? 'orphaned';
          this.finalizeRun(
            run,
            inferred,
            'reconcile_orphan',
            inferred === 'orphaned' ? '本地子 Agent 实例已不存在' : undefined
          );
          reconciled += 1;
          continue;
        }
      }

      // Conservative inactivity timeout for external/unobservable runs
      const timeoutMs = run.paused ? this.orphanPausedMs : this.orphanInactivityMs;
      if (nowMs - run.lastActivityAtMs >= timeoutMs) {
        if (run.kind === 'subagent' && typeof subagentsSvc?.listDescendants === 'function') {
          try {
            const entries = await subagentsSvc.listDescendants(run.rootSessionId);
            const match = entries.find((entry) => entry.kind === 'child' && entry.id === run.childId);
            if (match?.activity === 'running') {
              run.lastActivityAtMs = nowMs;
              continue;
            }
          } catch {
            // Fall through to conservative orphan expiration
          }
        }
        if (run.kind === 'job') {
          this.ignoredAbandonedRunIds.add(run.runId);
        }
        this.finalizeRun(
          run,
          'orphaned',
          'reconcile_orphan',
          `超过 ${Math.round(timeoutMs / 60_000)} 分钟无活动`
        );
        reconciled += 1;
      }
    }

    return reconciled;
  }

  private syncLiveChildrenForRoot(rootSessionId: string): void {
    const nowMs = this.now();
    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    const jobsSvc = this.ctx.get<HostJobsService>('jobs');

    for (const agent of agentsSvc?.list() ?? []) {
      if (agent.id === rootSessionId) continue;
      if (agent.status !== 'running' && agent.status !== 'paused' && agent.status !== 'confirm') continue;
      const header = agent.session?.header;
      if (header?.origin !== 'subagent' || !header.parentSession) continue;
      this.recordParentLink(agent.id, header.parentSession);
      const { rootSessionId: resolvedRoot, depth } = this.resolveRootSession(agent.id);
      if (resolvedRoot !== rootSessionId) continue;
      if (this.findRunIdForChild(agent.id, 'subagent')) continue;
      const rootState = this.ensureRootState(rootSessionId);
      this.addRunInternal(rootState, {
        runId: `live:${agent.id}`,
        kind: 'subagent',
        childId: agent.id,
        parentSessionId: header.parentSession,
        rootSessionId,
        local: true,
        depth: Math.max(1, depth),
        paused: agent.status === 'paused' || agent.status === 'confirm',
        startedAtMs: nowMs,
        lastActivityAtMs: nowMs
      });
    }

    if (typeof jobsSvc?.list === 'function') {
      try {
        for (const job of jobsSvc.list(rootSessionId) ?? []) {
          if (job.owner !== rootSessionId) continue;
          if (job.status !== 'running' && job.status !== 'stopping') continue;
          const runId = `job:${job.id}`;
          if (this.runById.has(runId)) continue;
          const jobStartMs = job.startedAt || nowMs;
          if (this.isAbandonedJobForRoot(rootSessionId, runId, jobStartMs, jobStartMs, nowMs)) {
            this.ignoredAbandonedRunIds.add(runId);
            continue;
          }
          const rootState = this.ensureRootState(rootSessionId);
          this.addRunInternal(rootState, {
            runId,
            kind: 'job',
            childId: job.id,
            parentSessionId: rootSessionId,
            rootSessionId,
            provider: job.kind,
            local: true,
            depth: 1,
            paused: false,
            startedAtMs: jobStartMs,
            lastActivityAtMs: jobStartMs
          });
        }
      } catch {
        // Non-fatal
      }
    }
  }

  private inferLocalChildStopReason(childSessionId: string): ChildActivityStopReason | null {
    const liveSession = this.ctx.get<HostSessionsService>('sessions')?.get(childSessionId);
    if (!liveSession || typeof liveSession.snapshotEvents !== 'function') return null;
    try {
      const events = liveSession.snapshotEvents();
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (ev?.type === 'turn/end') {
          const kind = (ev.data?.['reason'] as { readonly kind?: unknown } | undefined)?.kind;
          if (kind === 'completed') return 'completed';
          if (kind === 'aborted' || kind === 'interrupted') return 'aborted';
          if (kind === 'max-tokens') return 'max-tokens';
          if (kind === 'blocked') return 'refusal';
          if (kind === 'error') return 'error';
          return 'error';
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  private finalizeRun(
    run: TrackedChildRun,
    stopReason: ChildActivityStopReason,
    trigger: 'wake_grace_expired' | 'reconcile_orphan',
    detail?: string
  ): void {
    const rootState = this.rootStates.get(run.rootSessionId);
    this.removeRunInternal(run.runId);
    if (!rootState) return;

    this.recordStopOutcome(rootState, stopReason, run.kind, run.childId, detail);

    if (rootState.activeRuns.size > 0) {
      this.persistRootState(run.rootSessionId);
      this.options.onStateChanged?.(run.rootSessionId);
      return;
    }

    if (trigger === 'reconcile_orphan') {
      // Orphan sweep finished the last run: if parent is idle, settle directly without extra grace.
      if (rootState.waitingForChildren && !this.isParentRunning(run.rootSessionId)) {
        this.completePostChildSettlement(rootState, 'reconcile_orphan');
      } else {
        this.persistRootState(run.rootSessionId);
        this.options.onStateChanged?.(run.rootSessionId);
      }
      return;
    }

    this.maybeTriggerPostChildWake(rootState);
    this.persistRootState(run.rootSessionId);
    this.options.onStateChanged?.(run.rootSessionId);
  }

  private maybeTriggerPostChildWake(rootState: RootChildState): void {
    if (rootState.activeRuns.size > 0) return;
    const rootId = rootState.rootSessionId;
    if (!rootState.waitingForChildren || this.isParentRunning(rootId)) {
      rootState.awaitingParentWake = false;
      return;
    }
    rootState.awaitingParentWake = true;
    rootState.updatedAt = new Date(this.now()).toISOString();
    this.scheduleWakeGrace(rootId);
  }

  private scheduleWakeGrace(rootSessionId: string): void {
    this.cancelWakeTimer(rootSessionId);
    const timer = setTimeout(() => {
      this.wakeTimers.delete(rootSessionId);
      if (this.disposed) return;
      const rootState = this.rootStates.get(rootSessionId);
      if (!rootState || !rootState.awaitingParentWake) return;
      if (rootState.activeRuns.size > 0) {
        rootState.awaitingParentWake = false;
        return;
      }
      if (this.isParentRunning(rootSessionId)) {
        rootState.awaitingParentWake = false;
        rootState.waitingForChildren = false;
        return;
      }
      // If DSH already queued the subagent-settled message in parent's inbox, give it a brief extra tick to start.
      const liveAgent = this.ctx.get<HostAgentsService>('agents')?.get(rootSessionId);
      const pendingInbox =
        (liveAgent?.inbox?.nextTurn?.length ?? 0) + (liveAgent?.inbox?.nextStep?.length ?? 0);
      if (pendingInbox > 0 && rootState.inboxWaitExtensions < MAX_INBOX_WAIT_EXTENSIONS) {
        rootState.inboxWaitExtensions += 1;
        this.scheduleWakeGrace(rootSessionId);
        return;
      }

      this.completePostChildSettlement(rootState, 'wake_grace_expired');
    }, this.wakeGraceMs);
    (timer as { unref?: () => void }).unref?.();
    this.wakeTimers.set(rootSessionId, timer);
  }

  private completePostChildSettlement(
    rootState: RootChildState,
    trigger: 'wake_grace_expired' | 'reconcile_orphan'
  ): void {
    const rootId = rootState.rootSessionId;
    this.cancelWakeTimer(rootId);
    const snapshot = this.buildStateSnapshot(rootState);
    const summary = formatChildActivitySummary(snapshot);
    const abnormalCount =
      rootState.settledFailed + rootState.settledAborted + rootState.settledOrphaned;

    this.rootStates.delete(rootId);
    this.clearPersistedRootState(rootId);

    const resolution: ChildSettlementResolution =
      abnormalCount > 0
        ? {
            outcome: 'error',
            errorMsg:
              rootState.lastAbnormalDetail ||
              describeAbnormalStopReason(rootState.lastAbnormalReason ?? 'error', 'subagent', rootId),
            ...(summary ? { summary } : {}),
            trigger
          }
        : {
            outcome: 'completed',
            ...(summary ? { summary } : {}),
            trigger
          };

    this.options.onReadyToSettle?.(rootId, resolution);
    this.options.onStateChanged?.(rootId);
  }

  private recordStopOutcome(
    rootState: RootChildState,
    stopReason: ChildActivityStopReason,
    kind: 'subagent' | 'job',
    childId: string,
    detail?: string
  ): void {
    rootState.updatedAt = new Date(this.now()).toISOString();
    if (stopReason === 'completed') {
      rootState.settledCompleted += 1;
      return;
    }
    if (stopReason === 'aborted' || stopReason === 'killed') {
      rootState.settledAborted += 1;
    } else if (stopReason === 'orphaned') {
      rootState.settledOrphaned += 1;
    } else {
      rootState.settledFailed += 1;
    }
    rootState.lastAbnormalReason = stopReason;
    rootState.lastAbnormalDetail = describeAbnormalStopReason(stopReason, kind, childId, detail);
  }

  private isParentRunning(rootSessionId: string): boolean {
    if (this.options.isParentRunning?.(rootSessionId)) return true;
    const liveAgent = this.ctx.get<HostAgentsService>('agents')?.get(rootSessionId);
    return liveAgent?.status === 'running';
  }

  private cancelWakeTimer(rootSessionId: string): void {
    const existing = this.wakeTimers.get(rootSessionId);
    if (existing) {
      clearTimeout(existing);
      this.wakeTimers.delete(rootSessionId);
    }
  }

  private ensureRootState(rootSessionId: string): RootChildState {
    let state = this.rootStates.get(rootSessionId);
    if (!state) {
      state = {
        rootSessionId,
        activeRuns: new Map<string, TrackedChildRun>(),
        waitingForChildren: false,
        awaitingParentWake: false,
        parentWokeAfterChildren: false,
        parentDidRecoveryToolCall: false,
        inboxWaitExtensions: 0,
        settledCompleted: 0,
        settledFailed: 0,
        settledAborted: 0,
        settledOrphaned: 0,
        updatedAt: new Date(this.now()).toISOString()
      };
      this.rootStates.set(rootSessionId, state);
    }
    return state;
  }

  private addRunInternal(rootState: RootChildState, run: TrackedChildRun): void {
    const prev = this.runById.get(run.runId);
    if (prev && prev.rootSessionId !== run.rootSessionId) {
      this.removeRunInternal(run.runId);
    }
    this.runById.set(run.runId, run);
    rootState.activeRuns.set(run.runId, run);
    let set = this.runsByChildId.get(run.childId);
    if (!set) {
      set = new Set<string>();
      this.runsByChildId.set(run.childId, set);
    }
    set.add(run.runId);
    rootState.updatedAt = new Date(this.now()).toISOString();
  }

  private removeRunInternal(runId: string): void {
    const run = this.runById.get(runId);
    if (!run) return;
    this.runById.delete(runId);
    const rootState = this.rootStates.get(run.rootSessionId);
    rootState?.activeRuns.delete(runId);
    const set = this.runsByChildId.get(run.childId);
    if (set) {
      set.delete(runId);
      if (set.size === 0) this.runsByChildId.delete(run.childId);
    }
  }

  private findRunIdForChild(childId: string, kind: 'subagent' | 'job'): string | undefined {
    const set = this.runsByChildId.get(childId);
    if (!set) return undefined;
    for (const runId of set) {
      const run = this.runById.get(runId);
      if (run && run.kind === kind) return runId;
    }
    return undefined;
  }

  private buildStateSnapshot(rootState: RootChildState): SessionChildActivity {
    let activeSubagents = 0;
    let activeJobs = 0;
    let pausedSubagents = 0;
    const activeRuns: ActiveChildRun[] = [];
    for (const run of rootState.activeRuns.values()) {
      if (run.kind === 'subagent') {
        activeSubagents += 1;
        if (run.paused) pausedSubagents += 1;
      } else {
        activeJobs += 1;
      }
      if (activeRuns.length < MAX_PERSISTED_ACTIVE_RUNS) {
        activeRuns.push({
          runId: run.runId,
          kind: run.kind,
          childId: run.childId,
          parentSessionId: run.parentSessionId,
          rootSessionId: run.rootSessionId,
          ...(run.provider ? { provider: run.provider } : {}),
          ...(run.local !== undefined ? { local: run.local } : {}),
          depth: run.depth,
          ...(run.paused ? { paused: true } : {}),
          startedAtMs: run.startedAtMs,
          lastActivityAtMs: run.lastActivityAtMs
        });
      }
    }
    return {
      activeSubagents,
      activeJobs,
      ...(pausedSubagents > 0 ? { pausedSubagents } : {}),
      waitingForChildren: rootState.waitingForChildren,
      ...(rootState.awaitingParentWake ? { awaitingParentWake: true } : {}),
      ...(activeRuns.length > 0 ? { activeRuns } : {}),
      ...(rootState.settledCompleted > 0 ? { settledCompleted: rootState.settledCompleted } : {}),
      ...(rootState.settledFailed > 0 ? { settledFailed: rootState.settledFailed } : {}),
      ...(rootState.settledAborted > 0 ? { settledAborted: rootState.settledAborted } : {}),
      ...(rootState.settledOrphaned > 0 ? { settledOrphaned: rootState.settledOrphaned } : {}),
      ...(rootState.lastAbnormalReason ? { lastAbnormalReason: rootState.lastAbnormalReason } : {}),
      ...(rootState.lastAbnormalDetail ? { lastAbnormalDetail: rootState.lastAbnormalDetail } : {}),
      updatedAt: rootState.updatedAt
    };
  }

  private persistRootState(rootSessionId: string): void {
    const archiveId = this.options.resolveArchiveId?.(rootSessionId);
    if (!archiveId) return;
    const rootState = this.rootStates.get(rootSessionId);
    if (!rootState || (rootState.activeRuns.size === 0 && !rootState.awaitingParentWake)) {
      this.store.clearSessionChildActivity(archiveId, rootSessionId);
      return;
    }
    this.store.upsertSessionChildActivity(archiveId, rootSessionId, this.buildStateSnapshot(rootState));
  }

  private clearPersistedRootState(rootSessionId: string): void {
    const archiveId = this.options.resolveArchiveId?.(rootSessionId);
    if (!archiveId) return;
    this.store.clearSessionChildActivity(archiveId, rootSessionId);
  }
}
