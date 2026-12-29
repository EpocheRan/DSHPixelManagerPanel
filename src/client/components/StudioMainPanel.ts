import type {
  OfficeTask,
  PendingNoteTarget,
  PmPreferences,
  StudioSnapshot,
  TaskStatus
} from '../../contracts/office-panel.schema.js';
import * as api from '../api.js';
import {
  compareTasksByStableSeatOrder,
  READ_EXIT_CADENCE,
  shouldAcceptSnapshotRevision,
  type DismissingReadTaskEntry
} from '../desk-lifecycle.js';
import type {
  ActiveTarget,
  ClientContext,
  ClientSessionsService,
  ClientUiWorkspaceService,
  MainPanelSlotProps,
  ReactElementLike,
  ReactRuntime
} from '../types.js';
import { createPixelStudioCanvas } from './PixelStudioCanvas.js';
import { createPmWorkbench } from './PmWorkbench.js';
import { createTaskDrawer } from './TaskDrawer.js';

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
  const PixelStudioCanvas = createPixelStudioCanvas(React);
  const TaskDrawer = createTaskDrawer(React);
  const PmWorkbench = createPmWorkbench(React, ctx);

  return function StudioMainPanel(props: MainPanelSlotProps): ReactElementLike {
    const rootRef = React.useRef<HTMLDivElement>(null);
    const [snapshot, setSnapshot] = React.useState<StudioSnapshot | null>(() => cachedStudioSnapshot);
    const [activeTarget, setActiveTargetState] = React.useState<ActiveTarget | null>(() => cachedActiveTarget);
    const [pixelScale, setPixelScale] = React.useState<number>(1.75);
    const [showWorkbench, setShowWorkbench] = React.useState<boolean>(true);
    const [workbenchWidth, setWorkbenchWidth] = React.useState<number>(() => readInitialWorkbenchWidth());
    const [rootWidth, setRootWidth] = React.useState<number>(0);
    const [draggingSplit, setDraggingSplit] = React.useState<boolean>(false);
    const [busy, setBusy] = React.useState<boolean>(false);
    const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
    const [drawerActionError, setDrawerActionError] = React.useState<string | null>(null);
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

    const wsSnap = props.useWorkspaces ? props.useWorkspaces((s) => s) : null;
    const sessSnap = props.useSessions ? props.useSessions((s) => s) : null;
    const statusSnap = props.useSessionStatus ? props.useSessionStatus((s) => s) : null;

    const ensuringPmRef = React.useRef<Set<string>>(new Set<string>());
    const ensuringQaRef = React.useRef<Set<string>>(new Set<string>());
    const verifiedPmSessionRef = React.useRef<Map<string, string>>(new Map<string, string>());
    const verifiedQaSessionRef = React.useRef<Map<string, string>>(new Map<string, string>());
    const [verifiedPmSessions, setVerifiedPmSessions] = React.useState<Record<string, string>>({});
    const [verifiedQaSessions, setVerifiedQaSessions] = React.useState<Record<string, string>>({});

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
        cachedStudioSnapshot = next;
        setSnapshot(next);
        setActiveTarget((cur) => {
          if (cur) {
            const matchedLeader = next.leaders.find((l) => l.id === cur.pmId);
            if (matchedLeader) {
              if (cur.type === 'qa' && !matchedLeader.quickQa && !matchedLeader.quickQaSessionId) {
                return { type: 'leader', pmId: matchedLeader.id };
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
            setStatusMessage(null);
            applySnapshot(snap);
          }
        },
        (msg) => {
          if (alive) setStatusMessage(msg);
        }
      );

      return () => {
        alive = false;
        unsubscribe();
      };
    }, [applySnapshot]);

    const leaders = snapshot?.leaders ?? [];

    // Clear locallyReadIds & cancel active exit transition when a session genuinely starts running again
    React.useEffect(() => {
      if (!sessSnap) return;
      if (locallyReadIds.length > 0) {
        const stillRead = locallyReadIds.filter((sid) => {
          const st = statusSnap?.get(sid);
          const sum = sessSnap.byId[sid];
          const isRunning = Boolean(st?.running ?? sum?.running);
          return !isRunning;
        });
        if (stillRead.length !== locallyReadIds.length) {
          setLocallyReadIds(stillRead);
        }
      }
      const dismissingIds = Object.keys(dismissingReadTasks);
      if (dismissingIds.length > 0) {
        const reactivated = dismissingIds.filter((sid) => {
          const st = statusSnap?.get(sid);
          const sum = sessSnap.byId[sid];
          return Boolean(st?.running ?? sum?.running);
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
    }, [sessSnap, statusSnap, locallyReadIds, dismissingReadTasks]);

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

      if (!wsSnap || !sessSnap || wsSnap.phase !== 'ready' || sessSnap.phase !== 'ready') {
        const leaderById = new Map(leaders.map((l) => [l.id, l]));
        const fallbackTasks = snapshot.tasks.map((t) => {
          const leader = leaderById.get(t.pmId);
          const seatOrder = resolveSeatOrder(t.pmId, t.id, leader?.deskSeatOrder, t.seatOrder);
          return t.seatOrder === seatOrder ? t : { ...t, seatOrder };
        });
        return mergeDismissingAndSort(fallbackTasks);
      }

      const leaderByWsId = new Map(leaders.map((l) => [l.workspaceId, l]));
      const hostTaskById = new Map(snapshot.tasks.map((t) => [t.sessionId ?? t.id, t]));
      const archivedSet = new Set(wsSnap.archivedSessionIds ?? []);
      const persistedReadSet = new Set<string>();
      for (const l of leaders) {
        for (const rid of l.readCompletedSessionIds ?? []) {
          persistedReadSet.add(rid);
        }
      }
      const readSet = new Set<string>([...persistedReadSet, ...locallyReadIds]);
      const hiddenSessions = new Set<string>();
      for (const l of leaders) {
        if (l.pmSessionId) hiddenSessions.add(l.pmSessionId);
        if (l.quickQaSessionId) hiddenSessions.add(l.quickQaSessionId);
      }

      const subagentsByParent = new Map<string, number>();
      for (const sum of Object.values(sessSnap.byId)) {
        if (sum.origin === 'subagent' && sum.parentId && sum.running) {
          subagentsByParent.set(sum.parentId, (subagentsByParent.get(sum.parentId) ?? 0) + 1);
        }
      }

      const liveTasks: OfficeTask[] = [];
      for (const ws of wsSnap.items) {
        const leader = leaderByWsId.get(ws.workspaceId);
        if (!leader) continue;

        for (const sid of ws.sessionIds) {
          if (archivedSet.has(sid) || hiddenSessions.has(sid)) continue;
          const sum = sessSnap.byId[sid];
          if (!sum || sum.blank) continue;
          if (sum.origin === 'subagent' || sum.origin === 'side') continue;

          const st = statusSnap?.get(sid);
          const hostMatch = hostTaskById.get(sid);
          const isError = Boolean(st?.completionFailed) || hostMatch?.status === 'error';
          const isConfirm = Boolean(st?.pendingInteraction) || hostMatch?.status === 'confirm';
          const isRunning =
            Boolean(st?.running ?? sum.running) ||
            (hostMatch?.status === 'running' && hostMatch.progress === '正在创建独立 Worktree');
          const isMarkedRead = readSet.has(sid);
          const isDoneUnread = (Boolean(st?.completionUnread) || hostMatch?.status === 'done') && !isMarkedRead;
          const isSelectedDesk =
            activeTarget?.type === 'task' && activeTarget.taskId === sid && !isMarkedRead;

          if (!isError && !isConfirm && !isRunning && !isDoneUnread && !isSelectedDesk) {
            continue;
          }

          const status: TaskStatus = isError
            ? 'error'
            : isConfirm
              ? 'confirm'
              : isRunning
                ? 'running'
                : 'done';

          const cleanTitle = (sum.displayTitle || sum.title || '').trim();
          const fallbackTitle = `会话 ${sid.replace(/^session-/, '').slice(0, 8)}`;
          const taskTitle = hostMatch?.taskTitle?.trim();
          const seatOrder = resolveSeatOrder(leader.id, sid, leader.deskSeatOrder, hostMatch?.seatOrder);

          liveTasks.push({
            id: sid,
            pmId: leader.id,
            title: taskTitle || cleanTitle || fallbackTitle,
            ...(taskTitle ? { taskTitle } : {}),
            seatOrder,
            status,
            progress: isError
              ? (hostMatch?.errorMsg ?? '执行出错，待重试或排障')
              : isConfirm
                ? '等待用户确认或审批'
                : isRunning
                  ? (hostMatch?.progress === '正在创建独立 Worktree' ? hostMatch.progress : '正在执行任务...')
                  : '任务已完成，等待查看',
            ...(isError && hostMatch?.errorMsg ? { errorMsg: hostMatch.errorMsg } : {}),
            ...(isConfirm && hostMatch?.question ? { question: hostMatch.question } : {}),
            subagents: subagentsByParent.get(sid) ?? 0,
            logs: hostMatch?.logs ?? [],
            sessionId: sid,
            updatedAt: sum.updatedAt
              ? new Date(sum.updatedAt).toISOString()
              : hostMatch?.updatedAt ?? new Date().toISOString(),
            worktree: hostMatch?.worktree
          });
        }
      }

      return mergeDismissingAndSort(liveTasks);
    }, [snapshot, leaders, wsSnap, sessSnap, statusSnap, locallyReadIds, dismissingReadTasks, activeTarget]);

    const activeLeader = activeTarget
      ? leaders.find((l) => l.id === activeTarget.pmId) ?? leaders[0] ?? null
      : leaders[0] ?? null;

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

    // Always verify/resume hidden native DSH session when viewing Quick Q&A
    React.useEffect(() => {
      if (activeTarget?.type !== 'qa' || !activeLeader) return;
      const pmId = activeLeader.id;
      if (activeLeader.quickQaSessionId && verifiedQaSessionRef.current.get(pmId) === activeLeader.quickQaSessionId) {
        return;
      }
      if (ensuringQaRef.current.has(pmId)) return;
      ensuringQaRef.current.add(pmId);
      void api
        .ensureQuickQaSession(pmId)
        .then((res) => {
          if (res.sessionId) {
            verifiedQaSessionRef.current.set(pmId, res.sessionId);
            setVerifiedQaSessions((cur) => (cur[pmId] === res.sessionId ? cur : { ...cur, [pmId]: res.sessionId }));
          }
          if (res.snapshot) applySnapshot(res.snapshot);
        })
        .catch((err: unknown) => {
          setStatusMessage(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          ensuringQaRef.current.delete(pmId);
        });
    }, [activeTarget?.type, activeLeader?.id, activeLeader?.quickQaSessionId, applySnapshot]);

    const runAction = async (fn: () => Promise<{ snapshot?: StudioSnapshot; message?: string }>) => {
      setBusy(true);
      setStatusMessage(null);
      try {
        const res = await fn();
        if (res.snapshot) applySnapshot(res.snapshot);
        if (res.message) setStatusMessage(res.message);
      } catch (err) {
        setStatusMessage(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    };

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
      if (dismissingTasksRef.current[taskId] || markingReadRef.current.has(taskId)) {
        return;
      }
      const targetTask = tasks.find((t) => t.id === taskId && t.pmId === pmId);
      if (targetTask && targetTask.status !== 'done') {
        const msg = '仅已完成的任务支持标记已读';
        setDrawerActionError(msg);
        setStatusMessage(msg);
        return;
      }
      markingReadRef.current.add(taskId);
      setMarkingReadIds((cur) => (cur.includes(taskId) ? cur : [...cur, taskId]));
      setDrawerActionError(null);
      setStatusMessage(null);

      void api
        .markTaskRead(pmId, taskId)
        .then((res) => {
          const startedAt = Date.now();
          if (targetTask) {
            const existingTimer = dismissingTimersRef.current.get(taskId);
            if (existingTimer) clearTimeout(existingTimer);
            const entry: DismissingReadTaskEntry = {
              task: { ...targetTask },
              startedAt,
              expiresAt: startedAt + READ_EXIT_CADENCE.totalMs
            };
            setDismissingReadTasks((cur) => ({ ...cur, [taskId]: entry }));
            const timer = setTimeout(() => {
              dismissingTimersRef.current.delete(taskId);
              setDismissingReadTasks((cur) => {
                if (!(taskId in cur)) return cur;
                const next = { ...cur };
                delete next[taskId];
                return next;
              });
            }, READ_EXIT_CADENCE.totalMs);
            dismissingTimersRef.current.set(taskId, timer);
          }
          setLocallyReadIds((cur) => (cur.includes(taskId) ? cur : [...cur, taskId]));
          setActiveTarget((cur) =>
            cur && cur.type === 'task' && cur.taskId === taskId
              ? { type: 'leader', pmId: cur.pmId }
              : cur
          );
          if (res.snapshot) {
            applySnapshot(res.snapshot);
          }
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          const display = `标记已读失败：${msg}`;
          setDrawerActionError(display);
          setStatusMessage(display);
        })
        .finally(() => {
          markingReadRef.current.delete(taskId);
          setMarkingReadIds((cur) => cur.filter((id) => id !== taskId));
        });
    };

    const dismissingReadIds = React.useMemo(
      () => Object.keys(dismissingReadTasks),
      [dismissingReadTasks]
    );

    return h(
      'div',
      { ref: rootRef, className: 'pm-studio-root' },
      h(
        'div',
        { className: 'pm-studio-left' },
        h(PixelStudioCanvas, {
          leaders,
          tasks,
          dismissingReadTasks,
          activeTarget,
          loading: snapshot === null,
          pixelScale,
          showWorkbench,
          onScaleChange: setPixelScale,
          onToggleWorkbench: () => setShowWorkbench((v) => !v),
          onSelectTarget: (target) => {
            setActiveTarget(target);
            setShowWorkbench(true);
          },
          onOpenNativeSession: handleOpenNativeSession
        }),
        h(TaskDrawer, {
          leaders,
          tasks,
          activePmId: activeLeader?.id ?? null,
          markingReadIds,
          dismissingReadTasks,
          actionError: drawerActionError,
          onDismissActionError: () => setDrawerActionError(null),
          onSelectTask: (task) => {
            setActiveTarget({ type: 'task', taskId: task.id, pmId: task.pmId });
            setShowWorkbench(true);
          },
          onOpenNativeSession: handleOpenNativeSession,
          onMarkRead: handleMarkTaskRead,
          onRetryTask: (taskId) => {
            void runAction(() => api.retryErrorTask(taskId));
          },
          onFocusMergeBranch: (pmId) => {
            setActiveTarget({ type: 'leader', pmId });
            setShowWorkbench(true);
          }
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
                statusMessage,
                verifiedPmSessionId: activeLeader ? (verifiedPmSessions[activeLeader.id] ?? null) : null,
                verifiedQaSessionId: activeLeader ? (verifiedQaSessions[activeLeader.id] ?? null) : null,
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
                onRecoverQaSession: (pmId) => {
                  ensuringQaRef.current.delete(pmId);
                  verifiedQaSessionRef.current.delete(pmId);
                  void api
                    .ensureQuickQaSession(pmId, false)
                    .then((res) => {
                      if (res.sessionId) {
                        verifiedQaSessionRef.current.set(pmId, res.sessionId);
                        setVerifiedQaSessions((cur) => (cur[pmId] === res.sessionId ? cur : { ...cur, [pmId]: res.sessionId }));
                      }
                      if (res.snapshot) applySnapshot(res.snapshot);
                    })
                    .catch((err: unknown) => {
                      setStatusMessage(err instanceof Error ? err.message : String(err));
                    });
                },
                onCloseQuickQa: (pmId) => {
                  ensuringQaRef.current.delete(pmId);
                  verifiedQaSessionRef.current.delete(pmId);
                  setVerifiedQaSessions((cur) => {
                    if (!(pmId in cur)) return cur;
                    const next = { ...cur };
                    delete next[pmId];
                    return next;
                  });
                  void runAction(async () => {
                    const res = await api.closeQuickQa(pmId);
                    setActiveTarget({ type: 'leader', pmId });
                    return res;
                  });
                },
                onPromoteQuickQa: (pmId) => {
                  ensuringQaRef.current.delete(pmId);
                  verifiedQaSessionRef.current.delete(pmId);
                  setVerifiedQaSessions((cur) => {
                    if (!(pmId in cur)) return cur;
                    const next = { ...cur };
                    delete next[pmId];
                    return next;
                  });
                  void runAction(async () => {
                    const res = await api.promoteQuickQaToDesk(pmId);
                    setActiveTarget({ type: 'leader', pmId });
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
                onSetPref: <K extends keyof PmPreferences>(pmId: string, key: K, value: PmPreferences[K]) => {
                  void runAction(() => api.setPmPreferences(pmId, { [key]: value }));
                },
                onSaveGlobalPrefs: (pmId) => {
                  void runAction(() => api.setGlobalPmPreferences(pmId));
                },
                onResetPrefs: (pmId) => {
                  void runAction(() => api.resetPmPreferences(pmId));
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
                  void runAction(() => api.mergeWorktreeBranch(pmId, branch));
                },
                onKeepBranch: (pmId, branch) => {
                  void runAction(() => api.keepWorktreeBranch(pmId, branch));
                },
                onMarkTaskRead: handleMarkTaskRead,
                onRetryTask: (taskId) => {
                  void runAction(() => api.retryErrorTask(taskId));
                }
              })
            )
          )
        : null
    );
  };
}
