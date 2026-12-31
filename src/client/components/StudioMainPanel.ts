import type {
  OfficeTask,
  PendingNoteTarget,
  SessionChildActivity,
  StudioSnapshot,
  StudioUiState
} from '../../contracts/office-panel.schema.js';
import * as api from '../api.js';
import {
  loadStudioUiState,
  normalizeStudioScale,
  sanitizePersistedDrawerHeight,
  saveStudioUiState,
  setPmHistorySegmentBannerDismissed,
  subscribeStudioUiState
} from '../studio-ui-state.js';
import {
  compareTasksByStableSeatOrder,
  shouldAcceptSnapshotRevision,
  type DismissingReadTaskEntry
} from '../desk-lifecycle.js';
import type {
  ActiveTarget,
  ClientContext,
  ClientSessionStatusService,
  ClientSessionsService,
  ClientUiWorkspaceService,
  MainPanelSlotProps,
  ReactElementLike,
  ReactRuntime
} from '../types.js';
import {
  compactSessionListEqual,
  compactSessionStatusEqual,
  compactWorkspacesEqual,
  resolveLeaderPmRunning,
  selectCompactSessionList,
  selectCompactSessionStatus,
  selectCompactWorkspaces
} from '../session-selectors.js';
import { markTaskReadEverywhere } from '../read-state.js';
import { getLeaderStandingQuickQas, synthesizeDeskTasks, synthesizeQuickQaTasks } from '../task-synthesis.js';
import {
  createClockAnchor,
  estimateServerNowMs,
  type ClockAnchor,
  type WorkerTimerDisplayMode
} from '../task-timer.js';
import { createPixelStudioCanvas } from './PixelStudioCanvas.js';
import { createPmWorkbench } from './PmWorkbench.js';
import { createTaskDrawer } from './TaskDrawer.js';
import { buildWorktreePaletteMap } from '../worktree-palette.js';

const ACTIVE_TARGET_KEY = 'dsh.pixel-studio.active-target';

function readSavedActiveTarget(): ActiveTarget | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(ACTIVE_TARGET_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ActiveTarget> | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.pmId !== 'string') return null;
    if (parsed.type === 'leader') return { type: 'leader', pmId: parsed.pmId };
    if (parsed.type === 'qa') return { type: 'qa', pmId: parsed.pmId };
    if (parsed.type === 'task' && typeof (parsed as { taskId?: unknown }).taskId === 'string') {
      return { type: 'task', pmId: parsed.pmId, taskId: (parsed as { taskId: string }).taskId };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

let cachedStudioSnapshot: StudioSnapshot | null = null;
let cachedActiveTarget: ActiveTarget | null = readSavedActiveTarget();

const WB_WIDTH_KEY = 'dsh.pixel-studio.wb-width';
const TIMER_MODE_KEY = 'dsh.pixel-studio.timer-mode';

function readInitialTimerDisplayMode(): WorkerTimerDisplayMode {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(TIMER_MODE_KEY) : null;
    if (raw === 'always' || raw === 'hover' || raw === 'off') {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return 'always';
}

function readInitialWorkbenchWidth(): number {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(WB_WIDTH_KEY) : null;
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed >= 340 && parsed <= 1100) {
      return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return 540;
}

export function createStudioMainPanel(React: ReactRuntime, ctx: ClientContext) {
  const h = React.createElement;
  const rawPixelStudioCanvas = createPixelStudioCanvas(React);
  const PixelStudioCanvas =
    typeof React.memo === 'function' ? React.memo(rawPixelStudioCanvas) : rawPixelStudioCanvas;
  const rawTaskDrawer = createTaskDrawer(React);
  const TaskDrawer = typeof React.memo === 'function' ? React.memo(rawTaskDrawer) : rawTaskDrawer;
  const PmWorkbench = createPmWorkbench(React, ctx);

  return function StudioMainPanel(props: MainPanelSlotProps): ReactElementLike {
    const rootRef = React.useRef<HTMLDivElement>(null);
    const [snapshot, setSnapshot] = React.useState<StudioSnapshot | null>(() => cachedStudioSnapshot);
    const [activeTarget, setActiveTargetState] = React.useState<ActiveTarget | null>(() => cachedActiveTarget);
    const [studioUiState, setStudioUiState] = React.useState<StudioUiState>(() => loadStudioUiState());
    const studioUiStateRef = React.useRef<StudioUiState>(studioUiState);
    studioUiStateRef.current = studioUiState;
    React.useEffect(
      () =>
        subscribeStudioUiState((nextState) => {
          studioUiStateRef.current = nextState;
          setStudioUiState(nextState);
        }),
      []
    );
    const [timerDisplayMode, setTimerDisplayMode] = React.useState<WorkerTimerDisplayMode>(() =>
      readInitialTimerDisplayMode()
    );
    const [showWorkbench, setShowWorkbench] = React.useState<boolean>(true);
    const [workbenchWidth, setWorkbenchWidth] = React.useState<number>(() => readInitialWorkbenchWidth());
    const [rootWidth, setRootWidth] = React.useState<number>(0);
    const [draggingSplit, setDraggingSplit] = React.useState<boolean>(false);
    const [busy, setBusy] = React.useState<boolean>(false);
    const [statusNotice, setStatusNotice] = React.useState<{
      readonly message: string;
      readonly kind: 'sse' | 'error';
    } | null>(null);
    const [sseReconnecting, setSseReconnecting] = React.useState<boolean>(false);
    const setStatusMessage = React.useCallback((message: string | null) => {
      setStatusNotice(message ? { message, kind: 'error' } : null);
    }, []);
    const isMountedRef = React.useRef<boolean>(true);
    React.useEffect(() => {
      isMountedRef.current = true;
      return () => {
        isMountedRef.current = false;
      };
    }, []);
    const [drawerActionError, setDrawerActionError] = React.useState<string | null>(null);
    const [mergeFeedback, setMergeFeedback] = React.useState<{
      readonly kind: 'info' | 'success' | 'error';
      readonly message: string;
    } | null>(null);
    const mergeFeedbackTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const [pendingBranchAction, setPendingBranchAction] = React.useState<{
      readonly pmId: string;
      readonly branch: string;
      readonly kind: 'merge' | 'keep' | 'resolve_conflict';
    } | null>(null);
    const [locallyReadIds, setLocallyReadIds] = React.useState<readonly string[]>([]);
    const [markingReadIds, setMarkingReadIds] = React.useState<readonly string[]>([]);
    const [dismissingReadTasks, setDismissingReadTasks] = React.useState<
      Readonly<Record<string, DismissingReadTaskEntry>>
    >({});
    const markingReadRef = React.useRef<Set<string>>(new Set<string>());
    const dismissingTimersRef = React.useRef<Map<string, ReturnType<typeof setTimeout>>>(
      new Map<string, ReturnType<typeof setTimeout>>()
    );
    const dismissingTasksRef = React.useRef<Readonly<Record<string, DismissingReadTaskEntry>>>({});
    dismissingTasksRef.current = dismissingReadTasks;
    const latestSnapshotMetaRef = React.useRef<{ hostInstanceId?: string; revision: number }>({
      hostInstanceId: cachedStudioSnapshot?.hostInstanceId,
      revision: cachedStudioSnapshot?.revision ?? -1
    });
    const clientSeatOrderRef = React.useRef<Map<string, Map<string, number>>>(
      new Map<string, Map<string, number>>()
    );
    const clockAnchorRef = React.useRef<ClockAnchor | null>(
      cachedStudioSnapshot?.serverTimeMs !== undefined
        ? createClockAnchor(cachedStudioSnapshot.serverTimeMs)
        : null
    );
    const optimisticRunningStartsRef = React.useRef<Map<string, number>>(new Map<string, number>());

    const handleTimerDisplayModeChange = React.useCallback((nextMode: WorkerTimerDisplayMode) => {
      setTimerDisplayMode(nextMode);
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(TIMER_MODE_KEY, nextMode);
        }
      } catch {
        // ignore storage errors
      }
    }, []);

    React.useEffect(() => {
      return () => {
        for (const timer of dismissingTimersRef.current.values()) {
          clearTimeout(timer);
        }
        dismissingTimersRef.current.clear();
      };
    }, []);

    React.useEffect(() => {
      let ro: ResizeObserver | null = null;
      let observed: HTMLDivElement | null = null;
      const syncWidth = () => {
        const el = rootRef.current;
        if (!el) return;
        if (typeof ResizeObserver !== 'undefined' && observed !== el) {
          ro?.disconnect();
          observed = el;
          ro = new ResizeObserver(syncWidth);
          ro.observe(el);
        }
        const measured = Math.round(el.clientWidth || el.getBoundingClientRect().width || 0);
        if (measured > 0) {
          setRootWidth((prev) => (prev === measured ? prev : measured));
        }
      };
      syncWidth();
      window.addEventListener('resize', syncWidth);
      return () => {
        ro?.disconnect();
        window.removeEventListener('resize', syncWidth);
      };
    }, []);

    const effectiveWorkbenchWidth = React.useMemo(() => {
      if (rootWidth <= 0) return workbenchWidth;
      const minLeftCanvas = rootWidth >= 760 ? 240 : rootWidth >= 560 ? 180 : 120;
      const maxAllowed = Math.max(260, rootWidth - minLeftCanvas - 6);
      const hardCap = Math.max(220, rootWidth - 6);
      return Math.min(workbenchWidth, Math.min(maxAllowed, hardCap));
    }, [workbenchWidth, rootWidth]);

    const startHorizontalDrag = (ev: MouseEvent) => {
      ev.preventDefault();
      const startX = ev.clientX;
      const startW = effectiveWorkbenchWidth;
      const rootW = rootRef.current?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1280);
      const minLeft = rootW >= 760 ? 240 : 140;
      const minW = Math.min(340, Math.max(240, rootW - minLeft - 6));
      const maxW = Math.max(minW, rootW - minLeft - 6);
      setDraggingSplit(true);
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';

      let latestW = startW;
      const onMove = (moveEv: MouseEvent) => {
        const delta = startX - moveEv.clientX;
        latestW = Math.max(minW, Math.min(maxW, Math.round(startW + delta)));
        setWorkbenchWidth(latestW);
      };
      const onUp = () => {
        setDraggingSplit(false);
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        try {
          localStorage.setItem(WB_WIDTH_KEY, String(latestW));
        } catch {
          // ignore
        }
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };

    const setActiveTarget = React.useCallback(
      (next: ActiveTarget | null | ((prev: ActiveTarget | null) => ActiveTarget | null)) => {
        setActiveTargetState((prev) => {
          const resolved = typeof next === 'function' ? next(prev) : next;
          if (resolved === prev) return prev;
          cachedActiveTarget = resolved;
          try {
            if (typeof sessionStorage !== 'undefined') {
              if (resolved) sessionStorage.setItem(ACTIVE_TARGET_KEY, JSON.stringify(resolved));
              else sessionStorage.removeItem(ACTIVE_TARGET_KEY);
            }
          } catch {
            // ignore storage errors
          }
          return resolved;
        });
      },
      []
    );

    const wsSnap = props.useWorkspaces
      ? props.useWorkspaces(selectCompactWorkspaces, compactWorkspacesEqual)
      : null;
    const sessSnap = props.useSessions
      ? props.useSessions(selectCompactSessionList, compactSessionListEqual)
      : null;
    const statusSnap = props.useSessionStatus
      ? props.useSessionStatus(selectCompactSessionStatus, compactSessionStatusEqual)
      : null;

    const ensuringPmRef = React.useRef<Set<string>>(new Set<string>());
    const ensuringQaRef = React.useRef<Set<string>>(new Set<string>());
    const verifiedPmSessionRef = React.useRef<Map<string, string>>(new Map<string, string>());
    const verifiedQaSessionRef = React.useRef<Map<string, string>>(new Map<string, string>());
    const [verifiedPmSessions, setVerifiedPmSessions] = React.useState<Record<string, string>>({});
    const [verifiedQaSessions, setVerifiedQaSessions] = React.useState<Record<string, string>>({});
    const latestRevisionRef = React.useRef<number>(-1);
    const actionLocksRef = React.useRef<Set<string>>(new Set<string>());
    const pendingReadIdsRef = React.useRef<Set<string>>(new Set<string>());
    const readClickRevisionRef = React.useRef<Map<string, number>>(new Map<string, number>());
    const retryingTaskIdsRef = React.useRef<Set<string>>(new Set<string>());
    const retryingTimersRef = React.useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
    const [retryingTaskIds, setRetryingTaskIds] = React.useState<readonly string[]>([]);

    const applySnapshot = React.useCallback(
      (next: StudioSnapshot, options?: { readonly allowRevisionReset?: boolean }) => {
        if (
          !shouldAcceptSnapshotRevision(
            latestSnapshotMetaRef.current,
            next,
            Boolean(options?.allowRevisionReset)
          )
        ) {
          return;
        }
        latestSnapshotMetaRef.current = {
          hostInstanceId: next.hostInstanceId,
          revision: next.revision
        };
        if (typeof next.serverTimeMs === 'number' && Number.isFinite(next.serverTimeMs)) {
          clockAnchorRef.current = createClockAnchor(next.serverTimeMs);
        }
        if (typeof next.revision === 'number') latestRevisionRef.current = next.revision;
        cachedStudioSnapshot = next;
        setSnapshot(next);
        setActiveTarget((cur) => {
          if (cur) {
            const matchedLeader = next.leaders.find((l) => l.id === cur.pmId);
            if (matchedLeader) {
              if (cur.type === 'qa') {
                const standingQas = matchedLeader.quickQas ?? [];
                const stillExists = cur.sessionId
                  ? standingQas.some((q) => q.sessionId === cur.sessionId) ||
                    matchedLeader.quickQaSessionId === cur.sessionId
                  : standingQas.length > 0 || Boolean(matchedLeader.quickQa || matchedLeader.quickQaSessionId);
                if (!stillExists) {
                  return { type: 'leader', pmId: matchedLeader.id };
                }
              }
              if (
                cur.type === 'task' &&
                matchedLeader.readCompletedSessionIds?.includes(cur.taskId) &&
                !next.tasks.some((t) => (t.sessionId ?? t.id) === cur.taskId)
              ) {
                return { type: 'leader', pmId: matchedLeader.id };
              }
              return cur;
            }
          }
          const first = next.leaders[0];
          return first ? { type: 'leader', pmId: first.id } : null;
        });
      },
      [setActiveTarget]
    );

    React.useEffect(() => {
      let alive = true;
      void api
        .fetchStudioSnapshot()
        .then((snap) => {
          if (alive) applySnapshot(snap, { allowRevisionReset: true });
        })
        .catch((err: unknown) => {
          if (alive) setStatusMessage(err instanceof Error ? err.message : String(err));
        });

      const unsubscribe = api.subscribeStudioSnapshot(
        (snap) => {
          if (alive) {
            applySnapshot(snap);
          }
        },
        (msg) => {
          if (alive) {
            setSseReconnecting(false);
            setStatusNotice((current) =>
              current && current.kind === 'error' ? current : { message: msg, kind: 'sse' }
            );
          }
        },
        () => {
          if (alive) {
            setSseReconnecting(false);
            setStatusNotice((current) => (current?.kind === 'sse' ? null : current));
          }
        }
      );

      return () => {
        alive = false;
        unsubscribe();
      };
    }, [applySnapshot]);

    const leaders = snapshot?.leaders ?? [];
    const canvasLeaders = React.useMemo(() => {
      let changed = false;
      const next = leaders.map((leader) => {
        const effectivePmRunning = resolveLeaderPmRunning(leader, statusSnap, sessSnap);
        if (Boolean(leader.pmRunning) === effectivePmRunning) return leader;
        changed = true;
        if (effectivePmRunning) {
          return { ...leader, pmRunning: true };
        }
        const { pmRunning: _omitted, ...rest } = leader;
        return rest;
      });
      return changed ? next : leaders;
    }, [leaders, statusSnap, sessSnap]);

    // Clear optimistic read ids when the session starts a new run or when a newer
    // Host snapshot drops the persisted read id with a genuinely newer completion;
    // also cancel active read-exit transitions if a session starts running again.
    React.useEffect(() => {
      if (!sessSnap) return;
      const hostTaskById = new Map((snapshot?.tasks ?? []).map((t) => [t.sessionId ?? t.id, t]));
      const qaChildById = new Map<string, SessionChildActivity>();
      for (const leader of leaders) {
        for (const qa of leader.quickQas ?? []) {
          if (qa.sessionId && qa.childActivity) {
            qaChildById.set(qa.sessionId, qa.childActivity);
          }
        }
      }
      const hasHostBlockingChild = (sid: string): boolean => {
        const ht = hostTaskById.get(sid);
        if (
          ht &&
          ((ht.childActivity?.activeSubagents ?? 0) > 0 ||
            (ht.childActivity?.activeJobs ?? 0) > 0 ||
            ht.childActivity?.awaitingParentWake ||
            ht.subagents > 0)
        ) {
          return true;
        }
        const qaChild = qaChildById.get(sid);
        return Boolean(
          qaChild &&
            (qaChild.activeSubagents > 0 || qaChild.activeJobs > 0 || qaChild.awaitingParentWake)
        );
      };
      if (snapshot && locallyReadIds.length > 0) {
        const hostReadSet = new Set<string>();
        for (const leader of leaders) {
          for (const sid of leader.readCompletedSessionIds ?? []) hostReadSet.add(sid);
        }
        const stillRead = locallyReadIds.filter((sid) => {
          const st = statusSnap?.byId[sid];
          const sum = sessSnap.byId[sid];
          const isRunning = Boolean(st?.running ?? sum?.running) || hasHostBlockingChild(sid);
          if (isRunning) return false;
          if (pendingReadIdsRef.current.has(sid)) return true;
          const clickedRevision = readClickRevisionRef.current.get(sid) ?? -1;
          if (
            st?.unread === true &&
            !hostReadSet.has(sid) &&
            snapshot.revision > clickedRevision
          ) {
            return false;
          }
          return true;
        });
        if (stillRead.length !== locallyReadIds.length) {
          setLocallyReadIds(stillRead);
        }
      }
      const dismissingIds = Object.keys(dismissingReadTasks);
      if (dismissingIds.length > 0) {
        const reactivated = dismissingIds.filter((sid) => {
          const st = statusSnap?.byId[sid];
          const sum = sessSnap.byId[sid];
          return Boolean(st?.running ?? sum?.running) || hasHostBlockingChild(sid);
        });
        if (reactivated.length > 0) {
          for (const sid of reactivated) {
            const timer = dismissingTimersRef.current.get(sid);
            if (timer) {
              clearTimeout(timer);
              dismissingTimersRef.current.delete(sid);
            }
          }
          setDismissingReadTasks((cur) => {
            const next = { ...cur };
            let mutated = false;
            for (const sid of reactivated) {
              if (sid in next) {
                delete next[sid];
                mutated = true;
              }
            }
            return mutated ? next : cur;
          });
        }
      }
    }, [sessSnap, statusSnap, locallyReadIds, dismissingReadTasks, snapshot, leaders]);

    // Authoritative seated workers synthesized from live DSH client hooks with persisted read filtering
    // and deterministic seatOrder stability across status changes, refreshes, and restarts.
    const tasks = React.useMemo<readonly OfficeTask[]>(() => {
      if (!snapshot) return [];
      const leaderIndexById = new Map(leaders.map((l, idx) => [l.id, idx]));

      const resolveSeatOrder = (
        pmId: string,
        sid: string,
        persistedOrderMap?: Readonly<Record<string, number>>,
        hostOrder?: number
      ): number => {
        const persisted = persistedOrderMap?.[sid] ?? hostOrder;
        let pmMap = clientSeatOrderRef.current.get(pmId);
        if (!pmMap) {
          pmMap = new Map<string, number>();
          clientSeatOrderRef.current.set(pmId, pmMap);
        }
        if (typeof persisted === 'number' && Number.isFinite(persisted) && persisted >= 1) {
          pmMap.set(sid, persisted);
          return persisted;
        }
        const existingLocal = pmMap.get(sid);
        if (existingLocal !== undefined) {
          return existingLocal;
        }
        let maxKnown = 0;
        if (persistedOrderMap) {
          for (const val of Object.values(persistedOrderMap)) {
            if (typeof val === 'number' && Number.isFinite(val) && val > maxKnown) {
              maxKnown = val;
            }
          }
        }
        for (const val of pmMap.values()) {
          if (val > maxKnown) maxKnown = val;
        }
        const assigned = maxKnown + 1;
        pmMap.set(sid, assigned);
        return assigned;
      };

      const mergeDismissingAndSort = (baseTasks: OfficeTask[]): OfficeTask[] => {
        const seen = new Set(baseTasks.map((t) => t.id));
        const leaderById = new Map(leaders.map((l) => [l.id, l]));
        for (const [sid, entry] of Object.entries(dismissingReadTasks)) {
          if (seen.has(sid)) continue;
          const leader = leaderById.get(entry.task.pmId);
          const seatOrder =
            entry.task.seatOrder ??
            resolveSeatOrder(entry.task.pmId, sid, leader?.deskSeatOrder, entry.task.seatOrder);
          baseTasks.push({ ...entry.task, seatOrder });
          seen.add(sid);
        }
        baseTasks.sort((a, b) => compareTasksByStableSeatOrder(a, b, leaderIndexById));
        return baseTasks;
      };

      const appendQuickQaTasks = (deskList: OfficeTask[]): OfficeTask[] => {
        const qaList = synthesizeQuickQaTasks({
          leaders,
          sessions: sessSnap,
          statuses: statusSnap,
          locallyReadIds,
          retryingTaskIds,
          existingTaskIds: new Set(deskList.map((t) => t.id))
        });
        return qaList.length > 0 ? [...deskList, ...qaList] : deskList;
      };

      if (!wsSnap || !sessSnap || wsSnap.phase !== 'ready' || sessSnap.phase !== 'ready') {
        const leaderById = new Map(leaders.map((l) => [l.id, l]));
        const fallbackTasks = snapshot.tasks.map((t) => {
          const leader = leaderById.get(t.pmId);
          const seatOrder = resolveSeatOrder(t.pmId, t.id, leader?.deskSeatOrder, t.seatOrder);
          return t.seatOrder === seatOrder ? t : { ...t, seatOrder };
        });
        return appendQuickQaTasks(mergeDismissingAndSort(fallbackTasks));
      }
      const leaderById = new Map(leaders.map((l) => [l.id, l]));
      const hostTaskById = new Map(snapshot.tasks.map((t) => [t.sessionId ?? t.id, t]));
      const optimisticMap = optimisticRunningStartsRef.current;
      const estimatedNowMs = Math.floor(estimateServerNowMs(clockAnchorRef.current));
      for (const [sid, summary] of Object.entries(sessSnap.byId)) {
        const st = statusSnap?.byId[sid];
        const hostTask = hostTaskById.get(sid);
        const hostChildActive = Boolean(
          hostTask &&
            ((hostTask.childActivity?.activeSubagents ?? 0) > 0 ||
              (hostTask.childActivity?.activeJobs ?? 0) > 0 ||
              hostTask.childActivity?.awaitingParentWake ||
              hostTask.subagents > 0)
        );
        const isRunning =
          (Boolean(st?.running ?? summary.running) || hostChildActive || retryingTaskIdsRef.current.has(sid)) &&
          !st?.pending;
        const hostTimer = hostTask?.timer;
        if (isRunning) {
          if (hostTimer && hostTimer.runningSinceMs !== undefined && !hostTimer.paused) {
            optimisticMap.delete(sid);
          } else if (!optimisticMap.has(sid)) {
            optimisticMap.set(sid, estimatedNowMs);
          }
        } else {
          optimisticMap.delete(sid);
        }
      }
      const synthesized = synthesizeDeskTasks({
        leaders,
        hostTasks: snapshot.tasks,
        workspaces: wsSnap,
        sessions: sessSnap,
        statuses: statusSnap,
        locallyReadIds,
        activeTarget,
        globalPreferences: snapshot.globalPreferences,
        optimisticRunningStarts: optimisticMap,
        retryingTaskIds
      }).map((t) => {
        const leader = leaderById.get(t.pmId);
        const seatOrder = resolveSeatOrder(t.pmId, t.id, leader?.deskSeatOrder, t.seatOrder);
        return t.seatOrder === seatOrder ? t : { ...t, seatOrder };
      });
      return appendQuickQaTasks(mergeDismissingAndSort(synthesized));
    }, [snapshot, leaders, wsSnap, sessSnap, statusSnap, locallyReadIds, dismissingReadTasks, activeTarget, retryingTaskIds]);

    const worktreePalettes = React.useMemo(() => buildWorktreePaletteMap(tasks), [tasks]);

    const activeLeader = activeTarget
      ? leaders.find((l) => l.id === activeTarget.pmId) ?? leaders[0] ?? null
      : leaders[0] ?? null;
    const activeTaskId = activeTarget?.type === 'task' ? activeTarget.taskId : '';

    // Merge/ensure errors belong to the target where they happened; don't let
    // them stick to another PM or task after the user switches away.
    // Global SSE reconnect notices MUST survive target switches until SSE recovers.
    React.useEffect(() => {
      setStatusNotice((current) => (current?.kind === 'sse' ? current : null));
    }, [activeLeader?.id, activeTarget?.type, activeTaskId]);

    // Always verify/resume hidden native DSH session for the active PM leader whenever missing or unverified
    // so DSH never auto-resumes a dormant PM session with the default coding-agent preset, and hot-reload never hangs.
    React.useEffect(() => {
      if (!activeLeader) return;
      const pmId = activeLeader.id;
      if (activeLeader.pmSessionId && verifiedPmSessionRef.current.get(pmId) === activeLeader.pmSessionId) {
        return;
      }
      if (ensuringPmRef.current.has(pmId)) return;
      ensuringPmRef.current.add(pmId);
      void api
        .ensurePmSession(pmId)
        .then((res) => {
          if (res.sessionId) {
            verifiedPmSessionRef.current.set(pmId, res.sessionId);
            setVerifiedPmSessions((cur) => (cur[pmId] === res.sessionId ? cur : { ...cur, [pmId]: res.sessionId }));
          }
          if (res.snapshot) applySnapshot(res.snapshot);
        })
        .catch((err: unknown) => {
          setStatusMessage(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          ensuringPmRef.current.delete(pmId);
        });
    }, [activeLeader?.id, activeLeader?.pmSessionId, applySnapshot]);

    // Always verify/resume native DSH session when viewing a specific Quick Q&A assistant
    const activeQaSessionId =
      activeTarget?.type === 'qa'
        ? (activeTarget.sessionId ??
            activeLeader?.quickQas?.[activeLeader.quickQas.length - 1]?.sessionId ??
            activeLeader?.quickQaSessionId ??
            undefined)
        : undefined;
    React.useEffect(() => {
      if (activeTarget?.type !== 'qa' || !activeLeader) return;
      const pmId = activeLeader.id;
      const qaCacheKey = activeQaSessionId ? `${pmId}:${activeQaSessionId}` : pmId;
      if (activeQaSessionId && verifiedQaSessionRef.current.get(qaCacheKey) === activeQaSessionId) {
        return;
      }
      if (ensuringQaRef.current.has(qaCacheKey)) return;
      ensuringQaRef.current.add(qaCacheKey);
      void api
        .ensureQuickQaSession(pmId, false, activeQaSessionId)
        .then((res) => {
          if (res.sessionId) {
            const resolvedKey = activeQaSessionId ? qaCacheKey : `${pmId}:${res.sessionId}`;
            verifiedQaSessionRef.current.set(qaCacheKey, res.sessionId);
            verifiedQaSessionRef.current.set(resolvedKey, res.sessionId);
            setVerifiedQaSessions((cur) =>
              cur[qaCacheKey] === res.sessionId && cur[resolvedKey] === res.sessionId
                ? cur
                : { ...cur, [qaCacheKey]: res.sessionId, [resolvedKey]: res.sessionId }
            );
          }
          if (res.snapshot) applySnapshot(res.snapshot);
        })
        .catch((err: unknown) => {
          setStatusMessage(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          ensuringQaRef.current.delete(qaCacheKey);
        });
    }, [activeTarget?.type, activeLeader?.id, activeQaSessionId, applySnapshot]);

    const runAction = async (
      fn: () => Promise<{ snapshot?: StudioSnapshot; message?: string }>,
      pending?: {
        readonly pmId: string;
        readonly branch: string;
        readonly kind: 'merge' | 'keep' | 'resolve_conflict';
      } | null
    ): Promise<{ readonly ok: boolean; readonly error?: string; readonly message?: string }> => {
      // A React state update is async; a ref blocks double-clicks in the same
      // tick before the disabled button paints.
      const lockKey = pending ? `${pending.kind}:${pending.pmId}:${pending.branch}` : 'other';
      if (actionLocksRef.current.has(lockKey)) return { ok: false };
      actionLocksRef.current.add(lockKey);
      setBusy(true);
      setStatusNotice((current) => (current?.kind === 'sse' ? current : null));
      setPendingBranchAction(pending ?? null);
      try {
        const res = await fn();
        if (res.snapshot) applySnapshot(res.snapshot);
        if (res.message) setStatusMessage(res.message);
        return { ok: true, ...(res.message ? { message: res.message } : {}) };
      } catch (err) {
        if (err && typeof err === 'object' && 'snapshot' in err) {
          const snap = (err as { snapshot?: StudioSnapshot }).snapshot;
          if (snap) applySnapshot(snap);
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        setStatusMessage(errMsg);
        return { ok: false, error: errMsg };
      } finally {
        actionLocksRef.current.delete(lockKey);
        setBusy(false);
        setPendingBranchAction(null);
      }
    };

    const handleDismissStatusMessage = React.useCallback(() => {
      setStatusNotice(null);
    }, []);

    const handleReconnectSse = React.useCallback(() => {
      setSseReconnecting(true);
      void api.reconnectStudioSnapshot().finally(() => {
        if (isMountedRef.current) {
          setSseReconnecting(false);
        }
      });
    }, []);

    const handleOpenNativeSession = (sessionId: string) => {
      const uiWorkspace = ctx.get<ClientUiWorkspaceService>('uiWorkspace');
      if (!uiWorkspace) {
        setStatusMessage('DSH 工作区导航服务暂未就绪，请稍后重试');
        return;
      }
      const sessions = ctx.get<ClientSessionsService>('sessions');
      const openNow = () => {
        try {
          // uiWorkspace.openSession atomically retains mainView and switches layout to conversation only on success.
          uiWorkspace.openSession(sessionId);
        } catch (err: unknown) {
          setStatusMessage(err instanceof Error ? err.message : `无法打开会话 ${sessionId}`);
        }
      };
      if (sessions && !sessions.list.getSnapshot().byId[sessionId] && typeof sessions.refresh === 'function') {
        void sessions
          .refresh()
          .then(() => openNow())
          .catch((err: unknown) => {
            setStatusMessage(err instanceof Error ? err.message : String(err));
          });
        return;
      }
      openNow();
    };

    const handleMarkTaskRead = (pmId: string, taskId: string) => {
      const lockKey = `read:${pmId}:${taskId}`;
      if (
        dismissingTasksRef.current[taskId] ||
        markingReadRef.current.has(taskId) ||
        actionLocksRef.current.has(lockKey)
      ) {
        return;
      }
      const targetTask = tasks.find((t) => t.id === taskId && t.pmId === pmId);
      if (targetTask && targetTask.status !== 'done') {
        const msg = '仅已完成的任务支持标记已读';
        setDrawerActionError(msg);
        setStatusMessage(msg);
        return;
      }
      const targetLeader = leaders.find((l) => l.id === pmId);
      const isQaTarget =
        targetTask?.kind === 'qa' ||
        Boolean(
          !targetTask &&
            targetLeader &&
            (targetLeader.quickQaSessionId === taskId ||
              targetLeader.quickQaSessionIds?.includes(taskId) ||
              getLeaderStandingQuickQas(targetLeader).some((q) => q.sessionId === taskId))
        );
      const targetSessionId = targetTask?.sessionId ?? taskId;
      actionLocksRef.current.add(lockKey);
      markingReadRef.current.add(taskId);
      pendingReadIdsRef.current.add(targetSessionId);
      readClickRevisionRef.current.set(targetSessionId, latestRevisionRef.current);
      setMarkingReadIds((cur) => (cur.includes(taskId) ? cur : [...cur, taskId]));
      setDrawerActionError(null);
      setStatusMessage(null);
      const sessionStatus = ctx.get<ClientSessionStatusService>('uiSession:sessionStatus');

      // Persist read/acknowledgment in both Host meta and DSH shared reading records.
      // v4 Rule 1 & 2: marking read clears the green check ONLY — the desk stays quietly
      // seated for 20 minutes (no immediate kick-off or auto-archive).
      void markTaskReadEverywhere({
        sessionId: targetSessionId,
        sessionStatus,
        persist: () =>
          isQaTarget ? api.markQuickQaRead(pmId, targetSessionId) : api.markTaskRead(pmId, taskId)
      })
        .then((res) => {
          if (res.snapshot && typeof res.snapshot.revision === 'number') {
            readClickRevisionRef.current.set(targetSessionId, res.snapshot.revision);
          }
          setLocallyReadIds((cur) => (cur.includes(targetSessionId) ? cur : [...cur, targetSessionId]));
          if (res.snapshot) {
            applySnapshot(res.snapshot);
          }
          if (res.message) {
            setStatusMessage(res.message);
          }
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          const display = `标记已读失败：${msg}`;
          setLocallyReadIds((cur) => cur.filter((id) => id !== targetSessionId));
          setDrawerActionError(display);
          setStatusMessage(display);
        })
        .finally(() => {
          pendingReadIdsRef.current.delete(targetSessionId);
          markingReadRef.current.delete(taskId);
          actionLocksRef.current.delete(lockKey);
          setMarkingReadIds((cur) => cur.filter((id) => id !== taskId));
        });
    };

    const handleScaleChange = React.useCallback((nextScale: number) => {
      const normalized = normalizeStudioScale(nextScale);
      if (normalized === null) return;
      const current = studioUiStateRef.current;
      if (current.pixelScale === normalized) return;
      const saved = saveStudioUiState(
        { ...current, pixelScale: normalized },
        { syncLegacyDrawerHeight: false }
      );
      studioUiStateRef.current = saved;
      setStudioUiState(saved);
    }, []);

    const handleDrawerLayoutChange = React.useCallback(
      (patch: { readonly expanded: boolean; readonly expandedHeight: number }) => {
        const current = studioUiStateRef.current;
        const nextExpandedHeight =
          sanitizePersistedDrawerHeight(patch.expandedHeight) ?? current.drawerExpandedHeight;
        const saved = saveStudioUiState(
          {
            ...current,
            drawerExpanded: patch.expanded,
            drawerExpandedHeight: nextExpandedHeight
          },
          { syncLegacyDrawerHeight: true }
        );
        studioUiStateRef.current = saved;
        setStudioUiState(saved);
      },
      []
    );

    const handleSetHistorySegmentBannerDismissed = React.useCallback((dismissed: boolean) => {
      const saved = setPmHistorySegmentBannerDismissed(dismissed);
      studioUiStateRef.current = saved;
      setStudioUiState(saved);
    }, []);

    const dismissingReadIds = React.useMemo(
      () => Object.keys(dismissingReadTasks),
      [dismissingReadTasks]
    );

    const handleToggleWorkbench = React.useCallback(() => {
      setShowWorkbench((v) => !v);
    }, []);

    const handleSelectCanvasTarget = React.useCallback(
      (target: ActiveTarget) => {
        setActiveTarget(target);
        setShowWorkbench(true);
        if (target.type === 'task') {
          void api
            .touchTask(target.pmId, target.taskId)
            .then((res) => {
              if (res.snapshot) applySnapshot(res.snapshot);
            })
            .catch(() => undefined);
        }
      },
      [setActiveTarget, applySnapshot]
    );

    const handleDismissDrawerError = React.useCallback(() => {
      setDrawerActionError(null);
    }, []);

    const handleDismissMergeFeedback = React.useCallback(() => {
      if (mergeFeedbackTimerRef.current) {
        clearTimeout(mergeFeedbackTimerRef.current);
        mergeFeedbackTimerRef.current = null;
      }
      setMergeFeedback(null);
    }, []);

    const handleSelectDrawerTask = React.useCallback(
      (task: OfficeTask) => {
        if (task.kind === 'qa') {
          setActiveTarget({
            type: 'qa',
            pmId: task.pmId,
            ...(task.sessionId ? { sessionId: task.sessionId } : {})
          });
          setShowWorkbench(true);
          return;
        }
        setActiveTarget({ type: 'task', taskId: task.id, pmId: task.pmId });
        setShowWorkbench(true);
        void api
          .touchTask(task.pmId, task.id)
          .then((res) => {
            if (res.snapshot) applySnapshot(res.snapshot);
          })
          .catch(() => undefined);
      },
      [setActiveTarget, applySnapshot]
    );

    const clearRetryingTask = React.useCallback((taskId: string) => {
      const timer = retryingTimersRef.current.get(taskId);
      if (timer !== undefined) {
        clearTimeout(timer);
        retryingTimersRef.current.delete(taskId);
      }
      if (!retryingTaskIdsRef.current.delete(taskId)) return;
      setRetryingTaskIds((cur) => (cur.includes(taskId) ? cur.filter((id) => id !== taskId) : cur));
    }, []);

    // Reconcile optimistic retry state once DSH confirms the new turn is running or no longer failed,
    // so if the new turn later fails again its fresh retry button becomes available cleanly.
    React.useEffect(() => {
      if (retryingTaskIds.length === 0) return;
      for (const sid of retryingTaskIds) {
        const st = statusSnap?.byId[sid];
        const summary = sessSnap?.byId[sid];
        if (st?.running || summary?.running || (st !== undefined && !st.failed)) {
          clearRetryingTask(sid);
        }
      }
    }, [retryingTaskIds, statusSnap, sessSnap, clearRetryingTask]);

    React.useEffect(() => {
      return () => {
        for (const timer of retryingTimersRef.current.values()) {
          clearTimeout(timer);
        }
        retryingTimersRef.current.clear();
        retryingTaskIdsRef.current.clear();
        if (mergeFeedbackTimerRef.current) {
          clearTimeout(mergeFeedbackTimerRef.current);
          mergeFeedbackTimerRef.current = null;
        }
      };
    }, []);

    const runActionRef = React.useRef(runAction);
    runActionRef.current = runAction;
    const handleRetryTask = React.useCallback(
      (taskId: string) => {
        if (!taskId || retryingTaskIdsRef.current.has(taskId)) return;
        if (
          typeof document !== 'undefined' &&
          document.activeElement instanceof HTMLElement &&
          document.activeElement.getAttribute('data-pm-task-retry-btn') === 'true'
        ) {
          document.activeElement.blur();
        }
        retryingTaskIdsRef.current.add(taskId);
        setRetryingTaskIds((cur) => (cur.includes(taskId) ? cur : [...cur, taskId]));
        const fallbackTimer = setTimeout(() => {
          clearRetryingTask(taskId);
        }, 2500);
        retryingTimersRef.current.set(taskId, fallbackTimer);
        void runActionRef
          .current(() => api.retryErrorTask(taskId))
          .then((res) => {
            if (!res.ok) {
              clearRetryingTask(taskId);
            }
          });
      },
      [clearRetryingTask]
    );

    const handleFocusMergeBranch = React.useCallback(
      (pmId: string, branch: string) => {
        setActiveTarget({ type: 'leader', pmId });
        setShowWorkbench(true);
        if (mergeFeedbackTimerRef.current) {
          clearTimeout(mergeFeedbackTimerRef.current);
          mergeFeedbackTimerRef.current = null;
        }
        setMergeFeedback(null);
        let delegated = false;
        void runActionRef
          .current(async () => {
            const res = await api.mergeWorktreeBranch(pmId, branch);
            delegated = res.mergeClosureDispatched === true;
            return res;
          }, { pmId, branch, kind: 'merge' })
          .then((res) => {
            if (!isMountedRef.current) return;
            const next = res.ok
              ? {
                  kind: delegated ? ('info' as const) : ('success' as const),
                  message: res.message ?? `已发起 ${branch} 的合并`
                }
              : { kind: 'error' as const, message: `合并未完成：${res.error ?? '未知原因'}` };
            setMergeFeedback(next);
            if (next.kind !== 'error') {
              mergeFeedbackTimerRef.current = setTimeout(() => {
                mergeFeedbackTimerRef.current = null;
                if (isMountedRef.current) setMergeFeedback(null);
              }, 8000);
            }
          });
      },
      [setActiveTarget, isMountedRef]
    );

    return h(
      'div',
      { ref: rootRef, className: 'pm-studio-root' },
      h(
        'div',
        { className: 'pm-studio-left' },
        h(PixelStudioCanvas, {
          leaders: canvasLeaders,
          tasks,
          globalPreferences: snapshot?.globalPreferences,
          dismissingReadTasks,
          worktreePalettes,
          clockAnchor: clockAnchorRef.current,
          timerDisplayMode,
          activeTarget,
          loading: snapshot === null,
          pixelScale: studioUiState.pixelScale,
          showWorkbench,
          onScaleChange: handleScaleChange,
          onTimerDisplayModeChange: handleTimerDisplayModeChange,
          onToggleWorkbench: handleToggleWorkbench,
          onSelectTarget: handleSelectCanvasTarget,
          onOpenNativeSession: handleOpenNativeSession
        }),
        h(TaskDrawer, {
          leaders,
          tasks,
          globalPreferences: snapshot?.globalPreferences,
          worktreePalettes,
          activePmId: activeLeader?.id ?? null,
          drawerExpanded: studioUiState.drawerExpanded,
          drawerExpandedHeight: studioUiState.drawerExpandedHeight,
          onDrawerLayoutChange: handleDrawerLayoutChange,
          markingReadIds,
          dismissingReadTasks,
          retryingTaskIds,
          actionError: drawerActionError,
          onDismissActionError: handleDismissDrawerError,
          pendingMerge:
            pendingBranchAction?.kind === 'merge'
              ? { pmId: pendingBranchAction.pmId, branch: pendingBranchAction.branch }
              : null,
          mergeFeedback,
          onDismissMergeFeedback: handleDismissMergeFeedback,
          onSelectTask: handleSelectDrawerTask,
          onOpenNativeSession: handleOpenNativeSession,
          onMarkRead: handleMarkTaskRead,
          onRetryTask: handleRetryTask,
          onFocusMergeBranch: handleFocusMergeBranch
        })
      ),
      showWorkbench && snapshot
        ? h(
            React.Fragment,
            null,
            h('div', {
              className: `pm-studio-vsplit${draggingSplit ? ' dragging' : ''}`,
              title: '左右拖拽调整画布与工作台宽度',
              onMouseDown: startHorizontalDrag
            }),
            h(
              'div',
              {
                className: 'pm-studio-right-wrap',
                style: { width: `${effectiveWorkbenchWidth}px` }
              },
              h(PmWorkbench, {
                leader: activeLeader,
                tasks,
                activeTarget,
                globalPreferences: snapshot.globalPreferences,
                availableModels: snapshot.availableModels ?? [],
                unboundArchives: snapshot.unboundArchives,
                busy,
                markingReadIds,
                dismissingReadIds,
                retryingTaskIds,
                isPmSessionRunning: Boolean(
                  activeLeader && resolveLeaderPmRunning(activeLeader, statusSnap, sessSnap)
                ),
                isQaSessionRunning: Boolean(
                  activeQaSessionId &&
                    (statusSnap?.byId[activeQaSessionId]?.running ??
                      sessSnap?.byId[activeQaSessionId]?.running)
                ),
                statusMessage: statusNotice?.message ?? null,
                statusKind: statusNotice?.kind,
                sseReconnecting,
                onDismissStatusMessage: handleDismissStatusMessage,
                onReconnectSse: handleReconnectSse,
                pendingBranchAction,
                historySegmentBannerDismissed: Boolean(studioUiState.pmHistorySegmentBannerDismissed),
                onSetHistorySegmentBannerDismissed: handleSetHistorySegmentBannerDismissed,
                verifiedPmSessionId: activeLeader ? (verifiedPmSessions[activeLeader.id] ?? null) : null,
                verifiedQaSessionId: activeLeader
                  ? (verifiedQaSessions[
                      activeQaSessionId ? `${activeLeader.id}:${activeQaSessionId}` : activeLeader.id
                    ] ?? null)
                  : null,
                SessionProvider: props.SessionProvider,
                renderSlot: props.renderSlot,
                onSelectTarget: setActiveTarget,
                onOpenNativeSession: handleOpenNativeSession,
                onSwitchPmSession: (pmId, sessionId) => {
                  void runAction(async () => {
                    const res = await api.switchPmSession(pmId, sessionId);
                    verifiedPmSessionRef.current.delete(pmId);
                    setVerifiedPmSessions((cur) => {
                      if (!(pmId in cur)) return cur;
                      const next = { ...cur };
                      delete next[pmId];
                      return next;
                    });
                    return res;
                  });
                },
                onRecoverPmSession: (pmId) => {
                  ensuringPmRef.current.delete(pmId);
                  verifiedPmSessionRef.current.delete(pmId);
                  void api
                    .ensurePmSession(pmId, false)
                    .then((res) => {
                      if (res.sessionId) {
                        verifiedPmSessionRef.current.set(pmId, res.sessionId);
                        setVerifiedPmSessions((cur) => (cur[pmId] === res.sessionId ? cur : { ...cur, [pmId]: res.sessionId }));
                      }
                      if (res.snapshot) applySnapshot(res.snapshot);
                    })
                    .catch((err: unknown) => {
                      setStatusMessage(err instanceof Error ? err.message : String(err));
                    });
                },
                onRecoverQaSession: (pmId, sessionId) => {
                  const qaCacheKey = sessionId ? `${pmId}:${sessionId}` : pmId;
                  ensuringQaRef.current.delete(qaCacheKey);
                  verifiedQaSessionRef.current.delete(qaCacheKey);
                  void api
                    .ensureQuickQaSession(pmId, false, sessionId)
                    .then((res) => {
                      if (res.sessionId) {
                        verifiedQaSessionRef.current.set(qaCacheKey, res.sessionId);
                        setVerifiedQaSessions((cur) =>
                          cur[qaCacheKey] === res.sessionId ? cur : { ...cur, [qaCacheKey]: res.sessionId }
                        );
                      }
                      if (res.snapshot) applySnapshot(res.snapshot);
                    })
                    .catch((err: unknown) => {
                      setStatusMessage(err instanceof Error ? err.message : String(err));
                    });
                },
                onCloseQuickQa: (pmId, sessionId) => {
                  const qaCacheKey = sessionId ? `${pmId}:${sessionId}` : pmId;
                  ensuringQaRef.current.delete(qaCacheKey);
                  verifiedQaSessionRef.current.delete(qaCacheKey);
                  setVerifiedQaSessions((cur) => {
                    if (!(qaCacheKey in cur)) return cur;
                    const next = { ...cur };
                    delete next[qaCacheKey];
                    return next;
                  });
                  void runAction(async () => {
                    const res = await api.closeQuickQa(pmId, sessionId);
                    const updatedLeader = res.snapshot?.leaders?.find((l) => l.id === pmId);
                    const nextStanding = updatedLeader?.quickQas?.[updatedLeader.quickQas.length - 1];
                    if (nextStanding?.sessionId) {
                      setActiveTarget({ type: 'qa', pmId, sessionId: nextStanding.sessionId });
                    } else {
                      setActiveTarget({ type: 'leader', pmId });
                    }
                    return res;
                  });
                },
                onPromoteQuickQa: (pmId, sessionId) => {
                  const qaCacheKey = sessionId ? `${pmId}:${sessionId}` : pmId;
                  void runAction(async () => {
                    const res = await api.promoteQuickQaToDesk(pmId, sessionId);
                    ensuringQaRef.current.delete(qaCacheKey);
                    verifiedQaSessionRef.current.delete(qaCacheKey);
                    setVerifiedQaSessions((cur) => {
                      if (!(qaCacheKey in cur)) return cur;
                      const next = { ...cur };
                      delete next[qaCacheKey];
                      return next;
                    });
                    const promotedSid = res.promoted?.sessionId || sessionId;
                    setActiveTarget(
                      promotedSid ? { type: 'task', pmId, taskId: promotedSid } : { type: 'leader', pmId }
                    );
                    return res;
                  });
                },
                onSaveManagedFile: (pmId, fileName, content) => {
                  void runAction(() => api.saveManagedFile(pmId, fileName, content));
                },
                onClearMemory: (pmId) => {
                  void runAction(() => api.clearMemoryFile(pmId));
                },
                onAddPendingNote: (pmId, text, target: PendingNoteTarget) => {
                  void runAction(() => api.addPendingNote(pmId, text, target));
                },
                onChangePendingTarget: (pmId, noteId, target: PendingNoteTarget) => {
                  void runAction(() => api.setPendingNoteTarget(pmId, noteId, target));
                },
                onCommitPendingNote: (pmId, noteId, target: PendingNoteTarget) => {
                  void runAction(() => api.commitPendingNote(pmId, noteId, target));
                },
                onDismissPendingNote: (pmId, noteId) => {
                  void runAction(() => api.dismissPendingNote(pmId, noteId));
                },
                onAddRepoSource: (pmId, relPath) => {
                  void runAction(() => api.addRepoSource(pmId, relPath));
                },
                onRemoveRepoSource: (pmId, relPath) => {
                  void runAction(() => api.removeRepoSource(pmId, relPath));
                },
                onSetProjectTaskModel: (pmId, taskModel) => {
                  void runAction(() => api.setProjectTaskModelPreference(pmId, taskModel));
                },
                onRefreshModels: () => {
                  void api
                    .fetchAvailableModels()
                    .then((res) => {
                      if (res.snapshot) applySnapshot(res.snapshot);
                    })
                    .catch(() => undefined);
                },
                onRebindArchive: (pmId, archiveId) => {
                  void runAction(() => api.rebindArchive(pmId, archiveId));
                },
                onMergeBranch: (pmId, branch) => {
                  void runAction(() => api.mergeWorktreeBranch(pmId, branch), {
                    pmId,
                    branch,
                    kind: 'merge'
                  });
                },
                onKeepBranch: (pmId, branch) => {
                  void runAction(() => api.keepWorktreeBranch(pmId, branch), {
                    pmId,
                    branch,
                    kind: 'keep'
                  });
                },
                onResolveConflictBranch: (pmId, branch) => {
                  void runAction(() => api.resolveWorktreeConflict(pmId, branch), {
                    pmId,
                    branch,
                    kind: 'resolve_conflict'
                  });
                },
                onMarkTaskRead: handleMarkTaskRead,
                onRetryTask: handleRetryTask,
                onContinueSession: (sessionId, kind) => {
                  void runAction(() => api.continueTruncatedSession(sessionId, kind));
                },
                onRestoreArchivedSession: (pmId, sessionId) =>
                  runAction(() => api.restoreArchivedSession(pmId, sessionId)),
                onArchiveSuggestedSession: (pmId, sessionId) =>
                  runAction(() => api.archiveSuggestedSession(pmId, sessionId)),
                onArchiveAllSuggestedSessions: (pmId) =>
                  runAction(() => api.archiveAllSuggestedSessions(pmId)),
                onDismissArchiveDigest: (pmId) =>
                  runAction(() => api.dismissArchiveDigest(pmId)),
                onSetAutoArchiveDigestNotice: (notice) =>
                  runAction(() => api.updateGlobalPmPreferences({ autoArchiveDigestNotice: notice }, false)),
                onHandoffTask: (pmId, sessionId, title) => {
                  void runAction(async () => {
                    const res = await api.handoffTask(pmId, sessionId, title);
                    if (res.ok && res.sessionId) {
                      setActiveTarget({ type: 'task', pmId, taskId: res.sessionId });
                    }
                    return res;
                  });
                },
                onOpenDeliverable: (pmId, deliverableId, action) =>
                  api.openDeliverable(pmId, deliverableId, action),
                onPreviewDeliverableContent: (pmId, deliverableId) =>
                  api.previewDeliverable(pmId, deliverableId),
                onClearFeedbackEvents: (pmId, sessionId) => {
                  void runAction(() => api.clearPmFeedbackEvents(pmId, sessionId));
                },
                onDismissDeliverable: (pmId, deliverableId) => {
                  void runAction(() => api.dismissDeliverable(pmId, deliverableId));
                },
                onPreviewDeliverable: (item) => {
                  const sidebarRight = ctx.get<{ openResource?(address: string): void }>('sidebarRight');
                  if (!sidebarRight || typeof sidebarRight.openResource !== 'function') {
                    setStatusMessage('当前环境未提供内置预览服务，请使用「复制路径」后手动打开');
                    return;
                  }
                  const normalizedPath = item.filePath.replace(/\\/g, '/');
                  const encodedPath = normalizedPath
                    .split('/')
                    .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ':'))
                    .join('/');
                  const encodedSid = encodeURIComponent(item.sourceSessionId).replace(/%3A/gi, ':');
                  try {
                    sidebarRight.openResource(`dsh-resource://file/session/${encodedSid}/${encodedPath}`);
                  } catch (err: unknown) {
                    setStatusMessage(err instanceof Error ? err.message : `无法预览 ${item.fileName}`);
                  }
                }
              })
            )
          )
        : null
    );
  };
}
