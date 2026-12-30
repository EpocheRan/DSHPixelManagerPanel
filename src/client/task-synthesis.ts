import type {
  OfficeTask,
  PmLeader,
  PmPreferences,
  TaskStatus,
  TaskTimerState
} from '../contracts/office-panel.schema.js';
import { cleanRealSessionTitle, formatFallbackSessionTitle } from '../contracts/session-title.js';
import type { CompactSessionList, CompactSessionStatusList } from './session-selectors.js';
import type { ActiveTarget } from './types.js';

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
    optimisticRunningStarts
  } = input;
  const leaderByWsId = new Map(leaders.map((leader) => [leader.workspaceId, leader]));
  const hostTaskById = new Map(hostTasks.map((task) => [task.sessionId ?? task.id, task]));
  const archivedSet = new Set(workspaces.archivedSessionIds ?? []);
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

  const subagentsByParent = new Map<string, number>();
  for (const summary of Object.values(sessions.byId)) {
    if (summary.origin === 'subagent' && summary.parentId && summary.running) {
      subagentsByParent.set(summary.parentId, (subagentsByParent.get(summary.parentId) ?? 0) + 1);
    }
  }

  const liveTasks: OfficeTask[] = [];
  for (const ws of workspaces.items) {
    const leader = leaderByWsId.get(ws.workspaceId);
    if (!leader) continue;

    for (const sid of ws.sessionIds) {
      if (archivedSet.has(sid) || hiddenSessions.has(sid)) continue;
      const summary = sessions.byId[sid];
      if (!summary || summary.blank) continue;
      if (summary.origin === 'subagent' || summary.origin === 'side') continue;

      const st = statuses?.byId[sid];
      const hostMatch = hostTaskById.get(sid);
      const isError = Boolean(st?.failed);
      const isConfirm = Boolean(st?.pending);
      const isRunning = Boolean(st?.running ?? summary.running);
      const isDoneUnread = Boolean(st?.unread) && !readSet.has(sid);
      const isSelectedDesk = activeTarget?.type === 'task' && activeTarget.taskId === sid;
      const lifecycle = leader.sessionLifecycles?.[sid];
      const isHostAckStandby = Boolean(hostMatch?.read && hostMatch.acknowledgedAt);
      const deskIdleOffMs =
        (leader.prefOverrides?.deskIdleOffMinutes ?? globalPreferences?.deskIdleOffMinutes ?? 20) * 60_000;
      const isLifecycleAckStandby = (() => {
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

      liveTasks.push({
        id: sid,
        pmId: leader.id,
        title: taskTitle ?? clientTitle ?? hostTitle ?? fallbackTitle,
        ...(taskTitle ? { taskTitle } : {}),
        ...(typeof seatOrder === 'number' && Number.isFinite(seatOrder) ? { seatOrder } : {}),
        status,
        progress: isError
          ? '执行出错，待重试或排障'
          : isConfirm
            ? '等待用户确认或审批'
            : isRunning
              ? '正在执行任务...'
              : isReadDone
                ? '已读，在工位安静待命'
                : '任务已完成，等待查看',
        subagents: subagentsByParent.get(sid) ?? 0,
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
    if (hostTask.status === 'done' && readSet.has(sid)) continue;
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
    liveTasks.push({
      ...hostTask,
      title: resolvedTitle,
      ...(taskTitle ? { taskTitle } : {})
    });
  }

  return liveTasks;
}
