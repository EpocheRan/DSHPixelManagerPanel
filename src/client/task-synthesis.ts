import type {
  OfficeTask,
  PmLeader,
  PmPreferences,
  SessionChildActivity,
  TaskStatus,
  TaskTimerState
} from '../contracts/office-panel.schema.js';
import { cleanRealSessionTitle, formatFallbackSessionTitle } from '../contracts/session-title.js';
import type { CompactSessionList, CompactSessionStatusList } from './session-selectors.js';
import type { ActiveTarget } from './types.js';

function formatClientChildProgress(
  activeSubagents: number,
  activeJobs: number,
  childActivity?: SessionChildActivity
): string {
  const paused = childActivity?.pausedSubagents ?? 0;
  if (paused > 0) {
    return activeSubagents > 1
      ? `子 Agent 待确认（共 ${activeSubagents} 个子任务）`
      : '子 Agent 等待人工确认或审批';
  }
  if (activeSubagents > 0 && activeJobs > 0) {
    return `子 Agent（${activeSubagents}）与后台任务（${activeJobs}）运行中...`;
  }
  if (activeSubagents > 0) {
    return `子 Agent 运行中（${activeSubagents} 个）...`;
  }
  if (activeJobs > 0) {
    return `后台任务运行中（${activeJobs} 个）...`;
  }
  if (childActivity?.awaitingParentWake) {
    return '子 Agent 已完成，等待主会话汇总...';
  }
  return '正在执行任务...';
}

interface WorkspacesSnapshotForTasks {
  readonly phase: 'pending' | 'ready';
  readonly items: readonly {
    readonly workspaceId: string;
    readonly sessionIds: readonly string[];
  }[];
  readonly archivedSessionIds?: readonly string[];
}

export interface SynthesizeDeskTasksInput {
  readonly leaders: readonly PmLeader[];
  readonly hostTasks: readonly OfficeTask[];
  readonly workspaces: WorkspacesSnapshotForTasks;
  readonly sessions: CompactSessionList;
  readonly statuses: CompactSessionStatusList | null;
  readonly locallyReadIds: readonly string[];
  readonly activeTarget: ActiveTarget | null;
  readonly globalPreferences?: PmPreferences;
  /** Optional local start epoch ms (server-calibrated) for desks that flipped to running before Host SSE arrived. */
  readonly optimisticRunningStarts?: ReadonlyMap<string, number>;
  /** Session IDs whose manual retry request is currently in flight or awaiting DSH running confirmation. */
  readonly retryingTaskIds?: readonly string[];
}

/**
 * Build the seated-worker list from live DSH client hooks. A result is unread
 * only while DSH's shared completion reminder is active and neither the local
 * optimistic state nor the Host-persisted read set acknowledges it. Read
 * selected desks remain mounted (so their conversation stays open) but are
 * flagged `read`, which suppresses the green completion hand.
 */
export function synthesizeDeskTasks(input: SynthesizeDeskTasksInput): readonly OfficeTask[] {
  const {
    leaders,
    hostTasks,
    workspaces,
    sessions,
    statuses,
    locallyReadIds,
    activeTarget,
    globalPreferences,
    optimisticRunningStarts,
    retryingTaskIds
  } = input;
  const leaderByWsId = new Map(leaders.map((leader) => [leader.workspaceId, leader]));
  const hostTaskById = new Map(hostTasks.map((task) => [task.sessionId ?? task.id, task]));
  const archivedSet = new Set(workspaces.archivedSessionIds ?? []);
  const retryingSet = new Set(retryingTaskIds ?? []);
  const readSet = new Set(locallyReadIds);
  for (const leader of leaders) {
    for (const sid of leader.readCompletedSessionIds ?? []) readSet.add(sid);
  }
  const hiddenSessions = new Set<string>();
  for (const leader of leaders) {
    if (leader.pmSessionId) hiddenSessions.add(leader.pmSessionId);
    if (leader.quickQaSessionId) hiddenSessions.add(leader.quickQaSessionId);
    for (const qa of leader.quickQas ?? []) {
      if (qa.sessionId) hiddenSessions.add(qa.sessionId);
    }
    for (const qaSid of leader.quickQaSessionIds ?? []) hiddenSessions.add(qaSid);
    for (const oldPmSid of leader.archivedPmSessions ?? []) hiddenSessions.add(oldPmSid);
    for (const opt of leader.pmSessionHistory ?? []) hiddenSessions.add(opt.sessionId);
  }

  const resolveRootAncestor = (startId: string): string | null => {
    let cur = sessions.byId[startId];
    const visited = new Set<string>([startId]);
    let steps = 0;
    while (cur && cur.origin === 'subagent' && cur.parentId && steps < 16) {
      const nextId = cur.parentId;
      if (visited.has(nextId)) break;
      visited.add(nextId);
      const nextSummary = sessions.byId[nextId];
      if (!nextSummary) return nextId;
      if (nextSummary.origin !== 'subagent') return nextId;
      cur = nextSummary;
      steps += 1;
    }
    return cur?.parentId ?? null;
  };

  const subagentsByRoot = new Map<string, number>();
  for (const [childSid, summary] of Object.entries(sessions.byId)) {
    if (summary.origin === 'subagent' && summary.parentId && summary.running) {
      const rootId = resolveRootAncestor(childSid) ?? summary.parentId;
      subagentsByRoot.set(rootId, (subagentsByRoot.get(rootId) ?? 0) + 1);
    }
  }

  const liveTasks: OfficeTask[] = [];
  for (const ws of workspaces.items) {
    const leader = leaderByWsId.get(ws.workspaceId);
    if (!leader) continue;

    for (const sid of ws.sessionIds) {
      if (archivedSet.has(sid) || hiddenSessions.has(sid)) continue;
      const summary = sessions.byId[sid];
      const hostMatch = hostTaskById.get(sid);
      if (!summary || (summary.blank && !hostMatch)) continue;
      if (summary.origin === 'subagent' || summary.origin === 'side') continue;

      const st = statuses?.byId[sid];
      const hostChildActivity = hostMatch?.childActivity;
      const activeSubagents = Math.min(
        32,
        Math.max(
          subagentsByRoot.get(sid) ?? 0,
          hostChildActivity?.activeSubagents ?? 0,
          hostMatch?.subagents ?? 0
        )
      );
      const activeJobs = hostChildActivity?.activeJobs ?? 0;
      const hasBlockingChildWork =
        activeSubagents > 0 ||
        activeJobs > 0 ||
        Boolean(hostChildActivity?.awaitingParentWake);
      const isHostTruncContinuing = Boolean(
        hostMatch?.truncation?.truncated && hostMatch.truncation.phase === 'continuing'
      );
      const isHostTruncBlocked = Boolean(
        hostMatch?.truncation?.truncated &&
          (hostMatch.truncation.phase === 'exhausted' || hostMatch.truncation.phase === 'paused')
      );
      const isParentRunning = Boolean(st?.running ?? summary.running);
      const isOptimisticRetrying = retryingSet.has(sid);
      const isActivelyRunning =
        isParentRunning || hasBlockingChildWork || isHostTruncContinuing || isOptimisticRetrying;
      const isConfirm = Boolean(st?.pending);
      // DSH SessionStatusService only updates `failed` on `turn/end`, never on `turn/start`.
      // When the user manually continues or clicks retry, a new turn is already running or
      // awaiting confirmation — never let stale prior-turn `st.failed` or stale truncation
      // keep the task in `'error'` with an expired retry button.
      const isError =
        !isConfirm &&
        !isActivelyRunning &&
        (Boolean(st?.failed) || isHostTruncBlocked || hostMatch?.status === 'error');
      const isRunning = !isError && !isConfirm && isActivelyRunning;
      const isDoneUnread = !isError && !isConfirm && !isRunning && Boolean(st?.unread) && !readSet.has(sid);
      const isSelectedDesk = activeTarget?.type === 'task' && activeTarget.taskId === sid;
      const lifecycle = leader.sessionLifecycles?.[sid];
      const isHostAckStandby = Boolean(hostMatch?.read && hostMatch.acknowledgedAt);
      const deskIdleOffMs =
        (leader.prefOverrides?.deskIdleOffMinutes ?? globalPreferences?.deskIdleOffMinutes ?? 20) * 60_000;
      const isLifecycleAckStandby = (() => {
        if (deskIdleOffMs <= 0) return false;
        if (!lifecycle?.acknowledgedAt || lifecycle.archivedAt) return false;
        const refMs = Math.max(
          Date.parse(lifecycle.acknowledgedAt) || 0,
          Date.parse(lifecycle.lastTouchedAt ?? lifecycle.acknowledgedAt) || 0
        );
        return refMs > 0 && Date.now() - refMs < deskIdleOffMs;
      })();
      const isReadDone =
        (isSelectedDesk || isHostAckStandby || isLifecycleAckStandby) &&
        !isError &&
        !isConfirm &&
        !isRunning &&
        !isDoneUnread;

      if (!isError && !isConfirm && !isRunning && !isDoneUnread && !isReadDone) {
        continue;
      }

      const status: TaskStatus = isError
        ? 'error'
        : isConfirm
          ? 'confirm'
          : isRunning
            ? 'running'
            : 'done';

      const taskTitle = cleanRealSessionTitle(hostMatch?.taskTitle);
      const clientTitle = cleanRealSessionTitle(summary.displayTitle) ?? cleanRealSessionTitle(summary.title);
      const hostTitle = cleanRealSessionTitle(hostMatch?.title);
      const fallbackTitle = formatFallbackSessionTitle(sid);
      const seatOrder = leader.deskSeatOrder?.[sid] ?? hostMatch?.seatOrder;

      let resolvedTimer: TaskTimerState | undefined = hostMatch?.timer;
      if (status === 'running') {
        if (!resolvedTimer || resolvedTimer.runningSinceMs === undefined || resolvedTimer.paused) {
          const optimisticStart = optimisticRunningStarts?.get(sid);
          if (optimisticStart !== undefined) {
            resolvedTimer = {
              startedAtMs: optimisticStart,
              runningSinceMs: optimisticStart,
              accumulatedMs: 0,
              source: 'dispatch'
            };
          }
        }
      } else if (status === 'confirm' && resolvedTimer && !resolvedTimer.paused) {
        resolvedTimer = {
          startedAtMs: resolvedTimer.startedAtMs,
          accumulatedMs: resolvedTimer.accumulatedMs,
          paused: true,
          ...(resolvedTimer.source ? { source: resolvedTimer.source } : {})
        };
      }

      const effectiveChildActivity: SessionChildActivity | undefined =
        hostChildActivity ??
        (activeSubagents > 0
          ? {
              activeSubagents,
              activeJobs: 0,
              waitingForChildren: !isParentRunning,
              updatedAt: new Date().toISOString()
            }
          : undefined);

      const resolvedProgress = isError
        ? hostMatch?.errorMsg ?? hostMatch?.progress ?? '执行出错，待重试或排障'
        : isConfirm
          ? '等待用户确认或审批'
          : isRunning
            ? !isParentRunning && hasBlockingChildWork
              ? formatClientChildProgress(activeSubagents, activeJobs, effectiveChildActivity)
              : isHostTruncContinuing && hostMatch?.progress
                ? hostMatch.progress
                : '正在执行任务...'
            : isReadDone
              ? '已读，在工位安静待命'
              : '任务已完成，等待查看';

      liveTasks.push({
        id: sid,
        pmId: leader.id,
        title: taskTitle ?? clientTitle ?? hostTitle ?? fallbackTitle,
        ...(taskTitle ? { taskTitle } : {}),
        ...(typeof seatOrder === 'number' && Number.isFinite(seatOrder) ? { seatOrder } : {}),
        status,
        progress: resolvedProgress,
        ...(isError && hostMatch?.errorMsg ? { errorMsg: hostMatch.errorMsg } : {}),
        subagents: activeSubagents,
        ...(effectiveChildActivity ? { childActivity: effectiveChildActivity } : {}),
        ...(hostMatch?.truncation ? { truncation: hostMatch.truncation } : {}),
        logs: hostMatch?.logs ?? [],
        sessionId: sid,
        ...(isReadDone ? { read: true } : {}),
        ...(hostMatch?.acknowledgedAt ?? lifecycle?.acknowledgedAt
          ? { acknowledgedAt: hostMatch?.acknowledgedAt ?? lifecycle?.acknowledgedAt ?? undefined }
          : {}),
        ...(hostMatch?.handoffSuggested ? { handoffSuggested: true } : {}),
        ...(hostMatch?.contextRatio !== undefined ? { contextRatio: hostMatch.contextRatio } : {}),
        ...(hostMatch?.compactionCount !== undefined ? { compactionCount: hostMatch.compactionCount } : {}),
        ...(resolvedTimer ? { timer: resolvedTimer } : {}),
        worktree: hostMatch?.worktree
      });
    }
  }

  // Preserve Host-persisted unread/active desks (including QA→desk promotions) when live DSH
  // hooks have not rehydrated their completion state yet after a restart. Always merge any
  // real title already known by DSH client `useSessions()` so preserved tasks never show
  // stale `会话 <id>` placeholders.
  const liveTaskIds = new Set(liveTasks.map((t) => t.id));
  for (const hostTask of hostTasks) {
    const sid = hostTask.sessionId ?? hostTask.id;
    if (liveTaskIds.has(sid)) continue;
    if (hiddenSessions.has(sid) || archivedSet.has(sid)) continue;
    if (
      hostTask.status === 'done' &&
      readSet.has(sid) &&
      !(hostTask.read === true && hostTask.acknowledgedAt)
    ) {
      continue;
    }
    const summary = sessions.byId[sid];
    const st = statuses?.byId[sid];
    // Never resurrect a stale Host `done` task back into an unread green checkmark when
    // live DSH session status already exists for this session and explicitly reports it
    // as read/idle (not unread, running, confirm, or failed) — e.g. after 20-minute
    // standby expires or immediately after a plugin hot reload.
    if (
      hostTask.status === 'done' &&
      hostTask.read !== true &&
      st !== undefined &&
      !st.unread &&
      !st.running &&
      !st.pending &&
      !st.failed
    ) {
      continue;
    }
    if (hostTask.read === true && summary) {
      // Loop 1 already evaluated ack-standby eligibility for this live session.
      continue;
    }
    const taskTitle = cleanRealSessionTitle(hostTask.taskTitle);
    const clientTitle = cleanRealSessionTitle(summary?.displayTitle) ?? cleanRealSessionTitle(summary?.title);
    const hostTitle = cleanRealSessionTitle(hostTask.title);
    const resolvedTitle = taskTitle ?? clientTitle ?? hostTitle ?? formatFallbackSessionTitle(sid);
    liveTaskIds.add(sid);
    const fallbackRunning = Boolean(st?.running ?? summary?.running) || retryingSet.has(sid);
    const fallbackConfirm = Boolean(st?.pending);
    const resolvedStatus: TaskStatus =
      hostTask.status === 'error' && (fallbackConfirm || fallbackRunning)
        ? fallbackConfirm
          ? 'confirm'
          : 'running'
        : hostTask.status;
    liveTasks.push({
      ...hostTask,
      status: resolvedStatus,
      ...(resolvedStatus !== 'error' && hostTask.errorMsg ? { errorMsg: undefined } : {}),
      ...(resolvedStatus === 'running' && hostTask.status === 'error' ? { progress: '正在执行任务...' } : {}),
      ...(resolvedStatus === 'confirm' && hostTask.status === 'error' ? { progress: '等待用户确认或审批' } : {}),
      title: resolvedTitle,
      ...(taskTitle ? { taskTitle } : {})
    });
  }

  return liveTasks;
}
