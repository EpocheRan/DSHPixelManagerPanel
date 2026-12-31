import type {
  ArchiveDigest,
  ArchiveDigestItem,
  PmMeta,
  PmPreferences,
  WorkRoundState,
  WorkspaceSessionLifecycle
} from '../contracts/office-panel.schema.js';
import type { PmStore } from '../storage/pm-store.js';
import {
  type ContextGovernor,
  SESSION_GOVERNANCE_DEFAULTS
} from './context-governor.js';
import type {
  HostContext,
  HostSessionActivity,
  HostSessionActivityRequest,
  WorkspaceRegistryService
} from './dsh-types.js';

export type SessionDebtReason =
  | 'running'
  | 'confirm'
  | 'error'
  | 'unmerged_worktree'
  | 'pinned'
  | 'unacknowledged';

export interface WorkspaceSessionRuntimeView {
  readonly sessionId: string;
  readonly title: string;
  readonly blank: boolean;
  readonly createdAtMs?: number;
  readonly archived: boolean;
  readonly pinned: boolean;
  readonly running: boolean;
  readonly confirm: boolean;
  readonly error: boolean;
  readonly completed: boolean;
  readonly hasUnmergedOrDirtyWorktree: boolean;
}

export interface WorkspaceRuntimeStateProvider {
  readonly resolveSessionArchiveId: (sessionId: string) => string | null;
  readonly getSessionRuntimeView: (archiveId: string, sessionId: string) => WorkspaceSessionRuntimeView | null;
  readonly listWorkspaceSessions: (archiveId: string) => readonly WorkspaceSessionRuntimeView[];
  /** Latest timestamp (ms) at which the user was observed actively viewing the session; 0 when unknown. */
  readonly getSessionLastViewedAtMs?: (sessionId: string) => number;
  readonly onDigestOrArchiveChanged?: () => void;
}

export interface SweepArchiveResult {
  readonly archivedSessionIds: readonly string[];
  readonly suggestedSessionIds: readonly string[];
  readonly debtSessionIds: readonly string[];
  readonly digestCreated: boolean;
}

interface ArchiveSuggestedResult {
  readonly ok: boolean;
  readonly sessionId: string;
  readonly reason?: string;
  readonly blockedBy?:
    | readonly SessionDebtReason[]
    | 'protected_session'
    | 'service_unavailable'
    | 'archive_failed'
    | 'archive_not_found';
  readonly alreadyArchived?: boolean;
  readonly remainingSuggestedCount: number;
}

const DEBT_LABEL_MAP: Record<SessionDebtReason, string> = {
  running: '任务仍在运行中',
  confirm: '任务正在等待你的审批确认',
  error: '任务执行报错，尚未处理',
  unmerged_worktree: '还有未合并分支或未提交改动（Worktree）',
  pinned: '已置顶会话',
  unacknowledged: '任务已完成，结果尚未收悉'
};

export function describeDebtReason(reason: SessionDebtReason): string {
  return DEBT_LABEL_MAP[reason];
}

export function computeSessionDebts(
  meta: PmMeta,
  view: WorkspaceSessionRuntimeView,
  dispatchedByPm: boolean
): SessionDebtReason[] {
  const debts: SessionDebtReason[] = [];
  if (view.running) debts.push('running');
  if (view.confirm) debts.push('confirm');
  if (view.error) debts.push('error');

  const hasPendingReadyCard = meta.readyWorktrees.some(
    (card) => card.status === 'pending' && card.sourceSessionId === view.sessionId
  );
  if (view.hasUnmergedOrDirtyWorktree || hasPendingReadyCard) {
    debts.push('unmerged_worktree');
  }
  if (view.pinned) debts.push('pinned');

  const lifecycle = meta.sessionLifecycles?.[view.sessionId];
  const isAcked = Boolean(lifecycle?.acknowledgedAt) || meta.readCompletedSessionIds.includes(view.sessionId);
  if (dispatchedByPm && view.completed && !isAcked && !view.running && !view.error && !view.confirm) {
    debts.push('unacknowledged');
  }
  return debts;
}

/**
 * Rule 2 · Desk Exit (20 minutes):
 * An acknowledged completed desk stays seated quietly (green check removed) for
 * 20 minutes after ack/touch so the user can follow up in place, then leaves the
 * canvas while remaining in the native sidebar.
 */
export interface WorkScheduleConfig {
  readonly workDays: readonly number[];
  readonly workStartHour: number;
  readonly workEndHour: number;
}

export function resolveWorkSchedule(prefs?: Partial<PmPreferences> | null): WorkScheduleConfig {
  const workDays =
    Array.isArray(prefs?.workDays) && prefs.workDays.length > 0 ? prefs.workDays : [1, 2, 3, 4, 5];
  const workStartHour = typeof prefs?.workStartHour === 'number' ? prefs.workStartHour : 9;
  const rawEnd = typeof prefs?.workEndHour === 'number' ? prefs.workEndHour : 18;
  const workEndHour = rawEnd > workStartHour ? rawEnd : Math.min(24, workStartHour + 1);
  return { workDays, workStartHour, workEndHour };
}

function getLocalIsoWeekday(ms: number): number {
  const day = new Date(ms).getDay();
  return day === 0 ? 7 : day;
}

function getLocalDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function isScheduledWorkDay(ms: number, schedule: WorkScheduleConfig): boolean {
  return schedule.workDays.includes(getLocalIsoWeekday(ms));
}

export function isWithinScheduledWorkHours(ms: number, schedule: WorkScheduleConfig): boolean {
  if (!isScheduledWorkDay(ms, schedule)) return false;
  const d = new Date(ms);
  const hourFloat = d.getHours() + d.getMinutes() / 60;
  return hourFloat >= schedule.workStartHour && hourFloat < schedule.workEndHour;
}

/**
 * Returns true when the user crossed from a previous day into a new scheduled workday
 * (after at least 4h rest so late-night coding across midnight never splits a round).
 */
export function hasCrossedOffworkToNewWorkday(
  prevMs: number,
  nowMs: number,
  schedule: WorkScheduleConfig
): boolean {
  if (nowMs - prevMs < 4 * 60 * 60_000) return false;
  if (getLocalDateKey(prevMs) === getLocalDateKey(nowMs)) return false;
  if (!isScheduledWorkDay(nowMs, schedule)) return false;
  const nowHour = new Date(nowMs).getHours();
  return nowHour >= Math.max(0, schedule.workStartHour - 1);
}

export function isAcknowledgedDeskStillSeated(
  lifecycle: WorkspaceSessionLifecycle | undefined,
  nowMs = Date.now(),
  deskIdleOffMs = SESSION_GOVERNANCE_DEFAULTS.deskIdleOffMs
): boolean {
  if (deskIdleOffMs <= 0) return false;
  if (!lifecycle?.acknowledgedAt) return false;
  if (lifecycle.archivedAt) return false;
  const ackMs = Date.parse(lifecycle.acknowledgedAt);
  const touchMs = lifecycle.lastTouchedAt ? Date.parse(lifecycle.lastTouchedAt) : NaN;
  const refMs = Number.isFinite(touchMs) && Number.isFinite(ackMs)
    ? Math.max(ackMs, touchMs)
    : Number.isFinite(touchMs)
      ? touchMs
      : ackMs;
  if (!Number.isFinite(refMs)) return false;
  return nowMs - refMs < deskIdleOffMs;
}

export class WorkspaceArchiveGovernor {
  private readonly internalArchivingSessions = new Set<string>();
  private readonly archiveLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly contextGovernor?: ContextGovernor
  ) {}

  public async withArchiveLock<T>(archiveId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.archiveLocks.get(archiveId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.archiveLocks.set(archiveId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.archiveLocks.get(archiveId) === chained) {
        this.archiveLocks.delete(archiveId);
      }
    }
  }

  /**
   * Advance the work-round clock on any real user message in the workspace (PM or desk).
   * - Gap < 5 hours (lunch, meeting, short break): stays in the same round.
   * - Gap >= 5 hours (overnight, weekend, leave): next user message starts a NEW round
   *   with a 30-minute grace window before untouched previous-round sessions are archived.
   */
  public recordUserMessage(
    archiveId: string,
    nowMs = Date.now(),
    gapMs?: number
  ): { readonly round: WorkRoundState; readonly startedNewRound: boolean } {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const nowIso = new Date(nowMs).toISOString();
    if (!meta) {
      const fresh: WorkRoundState = {
        roundId: `round-${nowMs}`,
        roundStartedAt: nowIso,
        lastUserMessageAt: nowIso,
        sweptAt: null
      };
      return { round: fresh, startedNewRound: true };
    }
    const prefs = this.store.resolveEffectivePreferences(archiveId);
    const schedule = resolveWorkSchedule(prefs);
    const resolvedGapMs =
      gapMs ??
      (prefs.workRoundGapHours !== undefined
        ? prefs.workRoundGapHours * 60 * 60_000
        : SESSION_GOVERNANCE_DEFAULTS.workRoundGapMs);

    const prev = meta.workRound;
    const prevLastMsgMs = prev?.lastUserMessageAt ? Date.parse(prev.lastUserMessageAt) : NaN;
    const crossedNewWorkday =
      Number.isFinite(prevLastMsgMs) && hasCrossedOffworkToNewWorkday(prevLastMsgMs, nowMs, schedule);
    if (!prev || !Number.isFinite(prevLastMsgMs) || nowMs - prevLastMsgMs >= resolvedGapMs || crossedNewWorkday) {
      const nextRound: WorkRoundState = {
        roundId: `round-${nowMs}`,
        roundStartedAt: nowIso,
        lastUserMessageAt: nowIso,
        sweptAt: null
      };
      this.store.updateWorkRound(archiveId, nextRound);
      return { round: nextRound, startedNewRound: true };
    }

    const updated: WorkRoundState = {
      ...prev,
      lastUserMessageAt: nowIso
    };
    this.store.updateWorkRound(archiveId, updated, { deferFlush: true });
    return { round: updated, startedNewRound: false };
  }

  public recordSessionTouch(
    archiveId: string,
    sessionId: string,
    nowMs = Date.now(),
    options?: { readonly dispatchedByPm?: boolean; readonly acknowledge?: boolean }
  ): void {
    const meta = this.store.getMetaByArchiveId(archiveId);
    if (!meta) return;
    const nowIso = new Date(nowMs).toISOString();
    const existing = meta.sessionLifecycles?.[sessionId];
    const roundId = meta.workRound?.roundId;
    this.store.upsertSessionLifecycle(
      archiveId,
      sessionId,
      {
        ...(options?.dispatchedByPm !== undefined ? { dispatchedByPm: options.dispatchedByPm } : {}),
        ...(options?.acknowledge ? { acknowledgedAt: existing?.acknowledgedAt ?? nowIso } : {}),
        lastTouchedAt: nowIso,
        ...(roundId ? { lastTouchedRoundId: roundId } : {})
      },
      { deferFlush: !options?.acknowledge }
    );
  }

  public recordSessionAcknowledged(archiveId: string, sessionId: string, nowMs = Date.now()): void {
    this.recordSessionTouch(archiveId, sessionId, nowMs, { acknowledge: true });
  }

  public markMissionEnded(
    archiveId: string,
    sessionId: string,
    missionEnded: 'merged' | 'handed_off' | 'qa_done',
    nowMs = Date.now(),
    handoffChildSessionId?: string
  ): void {
    const meta = this.store.getMetaByArchiveId(archiveId);
    if (!meta) return;
    const nowIso = new Date(nowMs).toISOString();
    const existing = meta.sessionLifecycles?.[sessionId];
    this.store.upsertSessionLifecycle(archiveId, sessionId, {
      acknowledgedAt: existing?.acknowledgedAt ?? nowIso,
      lastTouchedAt: nowIso,
      ...(meta.workRound?.roundId ? { lastTouchedRoundId: meta.workRound.roundId } : {}),
      missionEnded,
      ...(handoffChildSessionId ? { handoffChildSessionId } : {})
    });
  }

  /**
   * Sweep one workspace archive according to v4 work-round + mission-ended rules.
   * - Never touches sessions while user is away (requires active round + 30m elapsed).
   * - Never auto-archives any session with any of the 6 debts.
   * - Never auto-archives user-opened (manual) sessions (lists them as suggested).
   * - `archivePolicy === 'manual'` never auto-archives (lists candidates as suggested).
   */
  public async sweepArchive(
    archiveId: string,
    provider: WorkspaceRuntimeStateProvider,
    nowMs = Date.now()
  ): Promise<SweepArchiveResult> {
    return this.withArchiveLock(archiveId, async () => {
      this.store.flushDeferredWrites();
      const meta = this.store.getMetaByArchiveId(archiveId);
      if (!meta) {
        return { archivedSessionIds: [], suggestedSessionIds: [], debtSessionIds: [], digestCreated: false };
      }

      const prefs = this.store.resolveEffectivePreferences(archiveId);
      const schedule = resolveWorkSchedule(prefs);
      const graceMs =
        prefs.roundSweepGraceMinutes !== undefined
          ? prefs.roundSweepGraceMinutes * 60_000
          : SESSION_GOVERNANCE_DEFAULTS.roundSweepGraceMs;
      const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
      const sessions = provider.listWorkspaceSessions(archiveId);
      const nowIso = new Date(nowMs).toISOString();
      const round = meta.workRound;
      const roundStartedMs = round?.roundStartedAt ? Date.parse(round.roundStartedAt) : NaN;
      // Pause automatic round sweeps on scheduled rest days (e.g., Sunday for 996, Sat/Sun for Mon-Fri).
      const onWorkDay = isScheduledWorkDay(nowMs, schedule);
      const roundSweepDue = Boolean(
        onWorkDay &&
          round &&
          !round.sweptAt &&
          Number.isFinite(roundStartedMs) &&
          nowMs - roundStartedMs >= graceMs
      );

      const archivedItems: ArchiveDigestItem[] = [];
      const suggestedItems: ArchiveDigestItem[] = [];
      const debtItems: ArchiveDigestItem[] = [];
      const archivedIds: string[] = [];
      const suggestedIds: string[] = [];
      const debtIds: string[] = [];

      const hiddenPmSet = new Set<string>(
        [
          meta.pmSessionId,
          ...(meta.previousPmSessionIds ?? []),
          ...(meta.archivedPmSessions ?? [])
        ].filter((id): id is string => Boolean(id))
      );

      for (const view of sessions) {
        if (view.archived || hiddenPmSet.has(view.sessionId)) continue;
        const lifecycle = meta.sessionLifecycles?.[view.sessionId];
        if (lifecycle?.archivedAt) continue;

        const dispatchedByPm = this.store.isSessionDispatchedByPm(meta, view.sessionId);
        const debts = computeSessionDebts(meta, view, dispatchedByPm);

        if (debts.length > 0) {
          if (roundSweepDue && (debts.includes('error') || debts.includes('unmerged_worktree'))) {
            debtIds.push(view.sessionId);
            debtItems.push({
              sessionId: view.sessionId,
              title: view.title,
              reason: debts.includes('error') ? '报错待处理' : '未合并分支',
              kind: dispatchedByPm ? 'desk' : 'manual'
            });
          }
          continue;
        }

        // Empty shell (0-turn blank session created > 10m ago)
        const isOldEmptyShell =
          view.blank &&
          typeof view.createdAtMs === 'number' &&
          nowMs - view.createdAtMs >= SESSION_GOVERNANCE_DEFAULTS.emptyShellMinAgeMs;

        if (isOldEmptyShell) {
          if (prefs.archivePolicy === 'rounds' && wsReg) {
            const ok = await this.softArchiveOne(archiveId, view.sessionId, 'rounds', nowIso, wsReg);
            if (ok) {
              archivedIds.push(view.sessionId);
              archivedItems.push({
                sessionId: view.sessionId,
                title: view.title || '空白会话 · 0 轮',
                reason: '空壳',
                kind: 'empty'
              });
            }
          }
          continue;
        }

        const lastTouchMs = lifecycle?.lastTouchedAt ? Date.parse(lifecycle.lastTouchedAt) : NaN;
        const ackMs = lifecycle?.acknowledgedAt ? Date.parse(lifecycle.acknowledgedAt) : NaN;
        const hasMergedWorktreeCard = meta.readyWorktrees.some(
          (card) => card.status === 'merged' && card.sourceSessionId === view.sessionId
        );
        const effectiveMissionEnded: 'merged' | 'handed_off' | 'qa_done' | null =
          lifecycle?.missionEnded ?? (hasMergedWorktreeCard ? 'merged' : null);

        // Rule A: Mission-ended PM-dispatched sessions (merged, handed_off, or qa_done, including
        // readyWorktrees.status === 'merged' fallback) -> auto-archive after graceMs untouched.
        if (
          dispatchedByPm &&
          (effectiveMissionEnded === 'merged' ||
            effectiveMissionEnded === 'handed_off' ||
            effectiveMissionEnded === 'qa_done')
        ) {
          const baseRefMs = Number.isFinite(lastTouchMs)
            ? lastTouchMs
            : Number.isFinite(ackMs)
              ? ackMs
              : NaN;
          // A read-only Quick Q&A session the user is actively reading must never be archived
          // underneath them: viewing extends the same countdown as a real touch. Desks are
          // intentionally unaffected so their existing exit/archival cadence stays identical.
          const viewedMs = this.store.isQuickQaSession(meta, view.sessionId)
            ? (provider.getSessionLastViewedAtMs?.(view.sessionId) ?? 0)
            : 0;
          const refMs =
            Number.isFinite(viewedMs) && viewedMs > 0
              ? Number.isFinite(baseRefMs)
                ? Math.max(baseRefMs, viewedMs)
                : viewedMs
              : baseRefMs;
          const untouchedMs = Number.isFinite(refMs) ? nowMs - refMs : graceMs;
          if (untouchedMs >= graceMs) {
            const isQaDone = effectiveMissionEnded === 'qa_done';
            const missionLabel =
              effectiveMissionEnded === 'merged'
                ? '已合并'
                : effectiveMissionEnded === 'handed_off'
                  ? '已被（续）接棒'
                  : '调研已完结';
            const itemKind = isQaDone ? 'qa' : 'desk';
            if (prefs.archivePolicy === 'rounds' && wsReg) {
              const ok = await this.softArchiveOne(archiveId, view.sessionId, 'mission', nowIso, wsReg);
              if (ok) {
                archivedIds.push(view.sessionId);
                archivedItems.push({
                  sessionId: view.sessionId,
                  title: `${view.title}（${missionLabel}）`,
                  reason: isQaDone ? '调研已完结' : '使命结束',
                  kind: itemKind
                });
              }
            } else if (roundSweepDue) {
              if (!this.store.isArchiveSuggestionDismissed(meta, view.sessionId)) {
                suggestedIds.push(view.sessionId);
                suggestedItems.push({
                  sessionId: view.sessionId,
                  title: `${view.title}（${missionLabel}）`,
                  reason: isQaDone ? '调研已完结 · 建议归档' : '使命结束 · 建议归档',
                  kind: itemKind
                });
              }
            }
          }
          continue;
        }

        // Rule B: Per-session post-completion auto-archive for completed & acknowledged debt-free
        // PM-dispatched sessions (independent of continuous PM conversation or rest-day schedule).
        const isCompletedAckedPmSession =
          dispatchedByPm &&
          view.completed &&
          (Boolean(lifecycle?.acknowledgedAt) || meta.readCompletedSessionIds.includes(view.sessionId));
        if (isCompletedAckedPmSession && prefs.archivePolicy === 'rounds' && wsReg) {
          const refMs =
            Number.isFinite(lastTouchMs) && Number.isFinite(ackMs)
              ? Math.max(lastTouchMs, ackMs)
              : Number.isFinite(lastTouchMs)
                ? lastTouchMs
                : ackMs;
          if (Number.isFinite(refMs) && nowMs - refMs >= graceMs) {
            const ok = await this.softArchiveOne(archiveId, view.sessionId, 'rounds', nowIso, wsReg);
            if (ok) {
              archivedIds.push(view.sessionId);
              archivedItems.push({
                sessionId: view.sessionId,
                title: view.title,
                reason: '完结超期',
                kind: lifecycle?.role === 'qa' ? 'qa' : 'desk'
              });
            }
            continue;
          }
        }

        // Rule 3: New work round sweep (30m grace elapsed, untouched in current round)
        if (!roundSweepDue || !round) continue;
        const touchedThisRound = lifecycle?.lastTouchedRoundId === round.roundId;
        if (touchedThisRound) continue;

        if (!dispatchedByPm) {
          // Exception 3: User-opened manual sessions are NEVER auto-archived, only suggested
          // Respect durable per-session dismissal so ignored manual sessions never re-pop.
          if (!this.store.isArchiveSuggestionDismissed(meta, view.sessionId)) {
            suggestedIds.push(view.sessionId);
            suggestedItems.push({
              sessionId: view.sessionId,
              title: view.title,
              reason: '你手开的旧会话 · 建议归档',
              kind: 'manual'
            });
          }
          continue;
        }

        if (prefs.archivePolicy === 'manual') {
          if (!this.store.isArchiveSuggestionDismissed(meta, view.sessionId)) {
            suggestedIds.push(view.sessionId);
            suggestedItems.push({
              sessionId: view.sessionId,
              title: view.title,
              reason: '上一轮没碰 · 建议归档',
              kind: 'desk'
            });
          }
          continue;
        }

        if (wsReg) {
          const ok = await this.softArchiveOne(archiveId, view.sessionId, 'rounds', nowIso, wsReg);
          if (ok) {
            archivedIds.push(view.sessionId);
            archivedItems.push({
              sessionId: view.sessionId,
              title: view.title,
              reason: '上一轮没碰',
              kind: 'desk'
            });
          }
        }
      }

      if (roundSweepDue && round) {
        this.store.updateWorkRound(archiveId, {
          ...round,
          sweptAt: nowIso
        });
      }

      if (archivedItems.length > 0) {
        this.store.recordRecentAutoArchivedItems(archiveId, archivedItems, nowIso);
      }

      const suppressAutoArchiveReceipt = this.store.isAutoArchiveDigestSuppressed(archiveId);
      const visibleArchivedIds = suppressAutoArchiveReceipt ? [] : archivedIds;
      const visibleArchivedItems = suppressAutoArchiveReceipt ? [] : archivedItems;

      const latestMeta = this.store.getMetaByArchiveId(archiveId);
      const existingDigest = latestMeta?.archiveDigest ?? null;
      const sessionById = new Map<string, WorkspaceSessionRuntimeView>(
        sessions.map((view) => [view.sessionId, view])
      );
      const newlyArchivedSet = new Set<string>(archivedIds);
      const isWorkspaceRegistered =
        !wsReg ||
        typeof wsReg.get !== 'function' ||
        !meta.workspaceId ||
        Boolean(wsReg.get(meta.workspaceId));

      const isSessionArchivedOrMissing = (sid: string): boolean => {
        if (newlyArchivedSet.has(sid)) return true;
        if (latestMeta?.sessionLifecycles?.[sid]?.archivedAt) return true;
        const listedView = sessionById.get(sid);
        if (listedView) return listedView.archived;
        const directView = provider.getSessionRuntimeView(archiveId, sid);
        if (directView?.archived) return true;
        if (isWorkspaceRegistered) return true;
        return false;
      };
      const isStillSuggestible = (sid: string): boolean => {
        if (this.store.isArchiveSuggestionDismissed(latestMeta, sid)) return false;
        if (isSessionArchivedOrMissing(sid)) return false;
        return true;
      };
      const isStillDebt = (sid: string): boolean => !isSessionArchivedOrMissing(sid);
      const isVisibleExistingArchived = (sid: string): boolean => {
        if (suppressAutoArchiveReceipt) return false;
        const lc = latestMeta?.sessionLifecycles?.[sid];
        const listedView = sessionById.get(sid);
        if (lc && lc.archivedAt === null && !listedView?.archived) return false;
        return true;
      };

      let digestCreated = false;
      let digestReconciled = false;
      if (visibleArchivedIds.length > 0 || suggestedIds.length > 0 || debtIds.length > 0) {
        const sameRoundActiveDigest =
          existingDigest &&
          !existingDigest.dismissedAt &&
          existingDigest.roundId === (round?.roundId ?? existingDigest.roundId) &&
          !roundSweepDue;

        const mergedArchivedIds = suppressAutoArchiveReceipt
          ? []
          : sameRoundActiveDigest
            ? [
                ...new Set([
                  ...existingDigest.archivedSessionIds.filter(isVisibleExistingArchived),
                  ...visibleArchivedIds
                ])
              ]
            : visibleArchivedIds;
        const mergedSuggestedIds = (
          sameRoundActiveDigest
            ? [...new Set([...existingDigest.suggestedSessionIds, ...suggestedIds])]
            : suggestedIds
        ).filter(isStillSuggestible);
        const mergedDebtIds = (
          sameRoundActiveDigest
            ? [...new Set([...existingDigest.debtSessionIds, ...debtIds])]
            : debtIds
        ).filter(isStillDebt);
        const mergedArchivedItems = suppressAutoArchiveReceipt
          ? []
          : sameRoundActiveDigest
            ? [
                ...(existingDigest.archivedItems ?? []).filter((item) =>
                  isVisibleExistingArchived(item.sessionId)
                ),
                ...visibleArchivedItems.filter(
                  (item) => !(existingDigest.archivedItems ?? []).some((e) => e.sessionId === item.sessionId)
                )
              ]
            : visibleArchivedItems;
        const mergedSuggestedItems = (
          sameRoundActiveDigest
            ? [
                ...(existingDigest.suggestedItems ?? []),
                ...suggestedItems.filter(
                  (item) => !(existingDigest.suggestedItems ?? []).some((e) => e.sessionId === item.sessionId)
                )
              ]
            : suggestedItems
        ).filter((item) => isStillSuggestible(item.sessionId));
        const mergedDebtItems = (
          sameRoundActiveDigest
            ? [
                ...(existingDigest.debtItems ?? []),
                ...debtItems.filter(
                  (item) => !(existingDigest.debtItems ?? []).some((e) => e.sessionId === item.sessionId)
                )
              ]
            : debtItems
        ).filter((item) => isStillDebt(item.sessionId));

        if (
          mergedArchivedIds.length > 0 ||
          mergedSuggestedIds.length > 0 ||
          mergedDebtIds.length > 0
        ) {
          const digest: ArchiveDigest = {
            roundId: round?.roundId ?? `round-${nowMs}`,
            archivedSessionIds: mergedArchivedIds,
            suggestedSessionIds: mergedSuggestedIds,
            debtSessionIds: mergedDebtIds,
            archivedItems: mergedArchivedItems,
            suggestedItems: mergedSuggestedItems,
            debtItems: mergedDebtItems,
            createdAt: nowIso,
            dismissedAt: null
          };
          this.store.setArchiveDigest(archiveId, digest);
          digestCreated = true;
          provider.onDigestOrArchiveChanged?.();
        } else if (existingDigest && !existingDigest.dismissedAt) {
          const collapsed: ArchiveDigest = {
            ...existingDigest,
            archivedSessionIds: [],
            suggestedSessionIds: [],
            debtSessionIds: [],
            archivedItems: [],
            suggestedItems: [],
            debtItems: [],
            dismissedAt: nowIso
          };
          this.store.setArchiveDigest(archiveId, collapsed);
          digestReconciled = true;
          provider.onDigestOrArchiveChanged?.();
        }
      } else if (existingDigest && !existingDigest.dismissedAt) {
        const nextArchivedIds = existingDigest.archivedSessionIds.filter(isVisibleExistingArchived);
        const nextArchivedItems =
          existingDigest.archivedItems !== undefined
            ? existingDigest.archivedItems.filter((item) => isVisibleExistingArchived(item.sessionId))
            : undefined;
        const nextSuggestedIds = existingDigest.suggestedSessionIds.filter(isStillSuggestible);
        const nextSuggestedItems =
          existingDigest.suggestedItems !== undefined
            ? existingDigest.suggestedItems.filter((item) => isStillSuggestible(item.sessionId))
            : undefined;
        const nextDebtIds = existingDigest.debtSessionIds.filter(isStillDebt);
        const nextDebtItems =
          existingDigest.debtItems !== undefined
            ? existingDigest.debtItems.filter((item) => isStillDebt(item.sessionId))
            : undefined;

        const hasRemainingVisible =
          (nextArchivedItems !== undefined ? nextArchivedItems.length > 0 : nextArchivedIds.length > 0) ||
          (nextSuggestedItems !== undefined ? nextSuggestedItems.length > 0 : nextSuggestedIds.length > 0) ||
          (nextDebtItems !== undefined ? nextDebtItems.length > 0 : nextDebtIds.length > 0);

        const changed =
          nextArchivedIds.length !== existingDigest.archivedSessionIds.length ||
          (nextArchivedItems !== undefined &&
            nextArchivedItems.length !== (existingDigest.archivedItems?.length ?? 0)) ||
          nextSuggestedIds.length !== existingDigest.suggestedSessionIds.length ||
          (nextSuggestedItems !== undefined &&
            nextSuggestedItems.length !== (existingDigest.suggestedItems?.length ?? 0)) ||
          nextDebtIds.length !== existingDigest.debtSessionIds.length ||
          (nextDebtItems !== undefined &&
            nextDebtItems.length !== (existingDigest.debtItems?.length ?? 0)) ||
          !hasRemainingVisible;

        if (changed) {
          const externallyArchivedIds = new Set<string>();
          for (const sid of [
            ...existingDigest.suggestedSessionIds,
            ...(existingDigest.suggestedItems ?? []).map((item) => item.sessionId),
            ...existingDigest.debtSessionIds,
            ...(existingDigest.debtItems ?? []).map((item) => item.sessionId)
          ]) {
            if (!sid || newlyArchivedSet.has(sid)) continue;
            if (latestMeta?.sessionLifecycles?.[sid]?.archivedAt) continue;
            const listedView = sessionById.get(sid);
            const isArchivedInDsh = listedView
              ? listedView.archived
              : Boolean(provider.getSessionRuntimeView(archiveId, sid)?.archived);
            if (isArchivedInDsh) {
              externallyArchivedIds.add(sid);
            }
          }
          for (const sid of externallyArchivedIds) {
            this.store.upsertSessionLifecycle(archiveId, sid, {
              archivedAt: nowIso,
              archivedBy: 'user'
            });
          }
          const reconciled: ArchiveDigest = {
            ...existingDigest,
            archivedSessionIds: nextArchivedIds,
            suggestedSessionIds: nextSuggestedIds,
            debtSessionIds: nextDebtIds,
            ...(nextArchivedItems !== undefined ? { archivedItems: nextArchivedItems } : {}),
            ...(nextSuggestedItems !== undefined ? { suggestedItems: nextSuggestedItems } : {}),
            ...(nextDebtItems !== undefined ? { debtItems: nextDebtItems } : {}),
            dismissedAt: hasRemainingVisible ? null : nowIso
          };
          this.store.setArchiveDigest(archiveId, reconciled);
          digestReconciled = true;
          provider.onDigestOrArchiveChanged?.();
        }
      }

      if (archivedIds.length > 0 && !digestCreated && !digestReconciled) {
        // Silent background archival still notifies listeners so snapshots & recentAutoArchivedItems stay current.
        provider.onDigestOrArchiveChanged?.();
      }

      return {
        archivedSessionIds: archivedIds,
        suggestedSessionIds: suggestedIds,
        debtSessionIds: debtIds,
        digestCreated
      };
    });
  }

  public async dismissArchiveDigest(
    archiveId: string,
    nowIso = new Date().toISOString()
  ): Promise<PmMeta> {
    return this.withArchiveLock(archiveId, async () => {
      this.store.flushDeferredWrites();
      return this.store.dismissArchiveDigest(archiveId, nowIso);
    });
  }

  private async softArchiveOneDetailed(
    archiveId: string,
    sessionId: string,
    archivedBy: 'rounds' | 'mission' | 'user' | 'migration',
    nowIso: string,
    wsReg: WorkspaceRegistryService
  ): Promise<{ readonly ok: boolean; readonly error?: string }> {
    this.internalArchivingSessions.add(sessionId);
    try {
      await wsReg.archiveSession(sessionId, { stopActivity: false });
      this.store.markDispatchedSessionReported(archiveId, sessionId);
      const currentMeta = this.store.getMetaByArchiveId(archiveId);
      if (
        currentMeta &&
        (currentMeta.quickQaSessionId === sessionId ||
          currentMeta.quickQas?.some((q) => q.sessionId === sessionId))
      ) {
        this.store.removeQuickQa(archiveId, sessionId);
      }
      this.store.upsertSessionLifecycle(archiveId, sessionId, {
        archivedAt: nowIso,
        archivedBy
      });
      return { ok: true };
    } catch (err: unknown) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    } finally {
      this.internalArchivingSessions.delete(sessionId);
    }
  }

  public async softArchiveOne(
    archiveId: string,
    sessionId: string,
    archivedBy: 'rounds' | 'mission' | 'user' | 'migration',
    nowIso: string,
    wsReg: WorkspaceRegistryService
  ): Promise<boolean> {
    const res = await this.softArchiveOneDetailed(archiveId, sessionId, archivedBy, nowIso, wsReg);
    return res.ok;
  }

  /**
   * Restore a previously archived session from the ArchiveDigest or UI.
   * Calls DSH `unarchiveSession`, resets its lifecycle activity so it isn't immediately re-archived,
   * and evaluates whether it is already compacted & >= 80% to surface `handoffSuggested`.
   */
  public async restoreArchivedSession(
    archiveId: string,
    sessionId: string,
    nowMs = Date.now()
  ): Promise<{ readonly ok: boolean; readonly handoffSuggested: boolean }> {
    return this.withArchiveLock(archiveId, async () => {
      this.store.flushDeferredWrites();
      const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
      if (wsReg) {
        await wsReg.unarchiveSession(sessionId);
      }
      const handoffSuggested = await this.onSessionUnarchived(archiveId, sessionId, nowMs);
      return { ok: true, handoffSuggested };
    });
  }

  public async archiveSuggestedSession(
    archiveId: string,
    sessionId: string,
    provider?: WorkspaceRuntimeStateProvider,
    nowMs = Date.now()
  ): Promise<ArchiveSuggestedResult> {
    return this.withArchiveLock(archiveId, async () => {
      this.store.flushDeferredWrites();
      const meta = this.store.getMetaByArchiveId(archiveId);
      const currentRemaining = () => {
        const latest = this.store.getMetaByArchiveId(archiveId);
        return latest?.archiveDigest?.suggestedItems?.length ?? latest?.archiveDigest?.suggestedSessionIds.length ?? 0;
      };
      if (!meta) {
        return {
          ok: false,
          sessionId,
          blockedBy: 'archive_not_found',
          reason: '未找到对应工作区档案，无法归档。',
          remainingSuggestedCount: 0
        };
      }

      const nowIso = new Date(nowMs).toISOString();
      const isProtectedPm =
        meta.pmSessionId === sessionId ||
        Boolean(meta.previousPmSessionIds?.includes(sessionId)) ||
        Boolean(meta.archivedPmSessions?.includes(sessionId));
      const isRunningQuickQa =
        (meta.quickQaSessionId === sessionId && meta.quickQa?.status === 'running') ||
        Boolean(meta.quickQas?.some((q) => q.sessionId === sessionId && q.status === 'running'));
      if (isProtectedPm || isRunningQuickQa) {
        return {
          ok: false,
          sessionId,
          blockedBy: 'protected_session',
          reason: isProtectedPm
            ? '无法归档：该会话属于受保护的 PM 主会话/历史分段。'
            : '无法归档：该快速问答会话仍在运行中。',
          remainingSuggestedCount: currentRemaining()
        };
      }

      const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
      const wsEntity =
        wsReg && typeof wsReg.get === 'function' && meta.workspaceId
          ? wsReg.get(meta.workspaceId)
          : undefined;
      const missingInWorkspace = Boolean(wsEntity && !wsEntity.sessionIds.includes(sessionId));
      const view = provider?.getSessionRuntimeView(archiveId, sessionId) ?? null;
      if (view?.archived || meta.sessionLifecycles?.[sessionId]?.archivedAt || missingInWorkspace) {
        this.store.pruneSuggestedSessionFromDigest(archiveId, sessionId, nowIso);
        return {
          ok: true,
          sessionId,
          alreadyArchived: true,
          remainingSuggestedCount: currentRemaining()
        };
      }

      const dispatchedByPm = this.store.isSessionDispatchedByPm(meta, sessionId);
      if (view) {
        const debts = computeSessionDebts(meta, view, dispatchedByPm);
        if (debts.length > 0) {
          return {
            ok: false,
            sessionId,
            blockedBy: debts,
            reason: `无法归档：${debts.map(describeDebtReason).join('、')}，请先处理后再试。`,
            remainingSuggestedCount: currentRemaining()
          };
        }
      } else if (
        meta.readyWorktrees.some((card) => card.status === 'pending' && card.sourceSessionId === sessionId)
      ) {
        return {
          ok: false,
          sessionId,
          blockedBy: ['unmerged_worktree'],
          reason: `无法归档：${describeDebtReason('unmerged_worktree')}，请先处理后再试。`,
          remainingSuggestedCount: currentRemaining()
        };
      }

      if (!wsReg) {
        return {
          ok: false,
          sessionId,
          blockedBy: 'service_unavailable',
          reason: '归档失败：工作区归档服务暂不可用，请稍后重试。',
          remainingSuggestedCount: currentRemaining()
        };
      }

      const archived = await this.softArchiveOneDetailed(archiveId, sessionId, 'user', nowIso, wsReg);
      if (!archived.ok) {
        return {
          ok: false,
          sessionId,
          blockedBy: 'archive_failed',
          reason: archived.error
            ? `归档失败：${archived.error}`
            : '归档失败：底层归档服务未能完成操作，请稍后重试。',
          remainingSuggestedCount: currentRemaining()
        };
      }

      this.store.pruneSuggestedSessionFromDigest(archiveId, sessionId, nowIso);
      return {
        ok: true,
        sessionId,
        remainingSuggestedCount: currentRemaining()
      };
    });
  }

  public async archiveAllSuggestedSessions(
    archiveId: string,
    provider?: WorkspaceRuntimeStateProvider,
    nowMs = Date.now()
  ): Promise<{
    readonly ok: boolean;
    readonly totalCount: number;
    readonly archivedCount: number;
    readonly alreadyArchivedCount: number;
    readonly blockedCount: number;
    readonly failedCount: number;
    readonly remainingSuggestedCount: number;
    readonly reason?: string;
  }> {
    return this.withArchiveLock(archiveId, async () => {
      this.store.flushDeferredWrites();
      const meta = this.store.getMetaByArchiveId(archiveId);
      const currentRemaining = () => {
        const latest = this.store.getMetaByArchiveId(archiveId);
        return latest?.archiveDigest?.suggestedItems?.length ?? latest?.archiveDigest?.suggestedSessionIds.length ?? 0;
      };
      if (!meta) {
        return {
          ok: false,
          totalCount: 0,
          archivedCount: 0,
          alreadyArchivedCount: 0,
          blockedCount: 0,
          failedCount: 0,
          remainingSuggestedCount: 0,
          reason: '未找到对应工作区档案，无法归档。'
        };
      }

      const digest = meta.archiveDigest;
      const seen = new Set<string>();
      const candidateIds: string[] = [];
      for (const item of digest?.suggestedItems ?? []) {
        if (item.sessionId && !seen.has(item.sessionId)) {
          seen.add(item.sessionId);
          candidateIds.push(item.sessionId);
        }
      }
      for (const sid of digest?.suggestedSessionIds ?? []) {
        if (sid && !seen.has(sid)) {
          seen.add(sid);
          candidateIds.push(sid);
        }
      }
      if (candidateIds.length === 0) {
        return {
          ok: true,
          totalCount: 0,
          archivedCount: 0,
          alreadyArchivedCount: 0,
          blockedCount: 0,
          failedCount: 0,
          remainingSuggestedCount: 0
        };
      }

      const nowIso = new Date(nowMs).toISOString();
      const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
      const pruneIds: string[] = [];
      let archivedCount = 0;
      let alreadyArchivedCount = 0;
      let blockedCount = 0;
      let failedCount = 0;
      const failureDetails: string[] = [];

      for (const sessionId of candidateIds) {
        const freshMeta = this.store.getMetaByArchiveId(archiveId) ?? meta;
        const isProtectedPm =
          freshMeta.pmSessionId === sessionId ||
          Boolean(freshMeta.previousPmSessionIds?.includes(sessionId)) ||
          Boolean(freshMeta.archivedPmSessions?.includes(sessionId));
        const isRunningQuickQa =
          (freshMeta.quickQaSessionId === sessionId && freshMeta.quickQa?.status === 'running') ||
          Boolean(freshMeta.quickQas?.some((q) => q.sessionId === sessionId && q.status === 'running'));
        if (isProtectedPm || isRunningQuickQa) {
          blockedCount += 1;
          failureDetails.push(
            isProtectedPm ? '受保护的 PM 主会话/历史分段' : '快速问答会话仍在运行中'
          );
          continue;
        }

        const wsEntity =
          wsReg && typeof wsReg.get === 'function' && freshMeta.workspaceId
            ? wsReg.get(freshMeta.workspaceId)
            : undefined;
        const missingInWorkspace = Boolean(wsEntity && !wsEntity.sessionIds.includes(sessionId));
        const view = provider?.getSessionRuntimeView(archiveId, sessionId) ?? null;
        if (view?.archived || freshMeta.sessionLifecycles?.[sessionId]?.archivedAt || missingInWorkspace) {
          pruneIds.push(sessionId);
          alreadyArchivedCount += 1;
          continue;
        }

        const dispatchedByPm = this.store.isSessionDispatchedByPm(freshMeta, sessionId);
        if (view) {
          const debts = computeSessionDebts(freshMeta, view, dispatchedByPm);
          if (debts.length > 0) {
            blockedCount += 1;
            failureDetails.push(debts.map(describeDebtReason).join('、'));
            continue;
          }
        } else if (
          freshMeta.readyWorktrees.some((card) => card.status === 'pending' && card.sourceSessionId === sessionId)
        ) {
          blockedCount += 1;
          failureDetails.push(describeDebtReason('unmerged_worktree'));
          continue;
        }

        if (!wsReg) {
          failedCount += 1;
          failureDetails.push('工作区归档服务暂不可用');
          continue;
        }

        const archived = await this.softArchiveOneDetailed(archiveId, sessionId, 'user', nowIso, wsReg);
        if (!archived.ok) {
          failedCount += 1;
          failureDetails.push(archived.error || '底层归档服务未能完成操作');
          continue;
        }

        pruneIds.push(sessionId);
        archivedCount += 1;
      }

      if (pruneIds.length > 0) {
        this.store.pruneSuggestedSessionsFromDigest(archiveId, pruneIds, nowIso);
      }

      const remainingSuggestedCount = currentRemaining();
      const unarchivedCount = blockedCount + failedCount;
      if (unarchivedCount === 0) {
        return {
          ok: true,
          totalCount: candidateIds.length,
          archivedCount,
          alreadyArchivedCount,
          blockedCount: 0,
          failedCount: 0,
          remainingSuggestedCount
        };
      }

      const uniqueReasons = [...new Set(failureDetails)].slice(0, 3).join('；');
      const doneCount = archivedCount + alreadyArchivedCount;
      const summary =
        doneCount > 0
          ? `已归档 ${doneCount} 个旧会话，另有 ${unarchivedCount} 个未能归档（${uniqueReasons}），已保留在列表中可处理后重试。`
          : `未能归档 ${unarchivedCount} 个旧会话（${uniqueReasons}），请先处理后再试。`;
      return {
        ok: false,
        totalCount: candidateIds.length,
        archivedCount,
        alreadyArchivedCount,
        blockedCount,
        failedCount,
        remainingSuggestedCount,
        reason: summary
      };
    });
  }

  public async onSessionUnarchived(
    archiveId: string,
    sessionId: string,
    nowMs = Date.now()
  ): Promise<boolean> {
    const meta = this.store.getMetaByArchiveId(archiveId);
    if (!meta) return false;
    const nowIso = new Date(nowMs).toISOString();
    this.store.upsertSessionLifecycle(archiveId, sessionId, {
      archivedAt: null,
      archivedBy: null,
      lastTouchedAt: nowIso,
      ...(meta.workRound?.roundId ? { lastTouchedRoundId: meta.workRound.roundId } : {})
    });
    this.store.removeArchivedSessionFromHistoryAndDigest(archiveId, sessionId, nowIso);
    if (this.contextGovernor) {
      const check = await this.contextGovernor.evaluateWorkerFollowupHandoff(sessionId);
      return check.shouldHandoff;
    }
    return false;
  }

  /**
   * Register DSH native lifecycle hooks (G-08):
   * - `workspace/session-activity`: surfaces plugin debts when user clicks native Archive.
   * - `workspace/session-unarchiving`: clears archived state, resets round activity, checks handoff.
   * - `workspace/session-archived`: syncs external manual archival & clears awaitingReport.
   */
  public registerNativeHooks(provider: WorkspaceRuntimeStateProvider): () => void {
    const disposers: (() => void)[] = [];
    const register = (event: string, listener: (...args: unknown[]) => unknown) => {
      try {
        disposers.push(this.ctx.on(event, listener));
      } catch {
        // Event unsupported in test/minimal harness
      }
    };

    register('workspace/session-activity', async (rawReq: unknown, rawNext: unknown) => {
      const req = rawReq as HostSessionActivityRequest | undefined;
      const next = rawNext as (() => Promise<readonly HostSessionActivity[]>) | undefined;
      const rest = typeof next === 'function' ? await next() : [];
      const sid = req?.sessionId;
      if (!sid) return rest;

      const archiveId = provider.resolveSessionArchiveId(sid);
      if (!archiveId) return rest;
      const meta = this.store.getMetaByArchiveId(archiveId);
      if (!meta) return rest;
      const view = provider.getSessionRuntimeView(archiveId, sid);
      if (!view) return rest;

      const dispatchedByPm = this.store.isSessionDispatchedByPm(meta, sid);
      const debts = computeSessionDebts(meta, view, dispatchedByPm).filter(
        (reason) => reason !== 'pinned'
      );
      if (debts.length === 0) return rest;

      const activity: HostSessionActivity = {
        kind: 'pixel-pm-debt',
        items: debts.map((reason) => ({
          id: `${sid}:${reason}`,
          label: describeDebtReason(reason)
        }))
      };
      return [activity, ...rest];
    });

    register('workspace/session-unarchiving', async (rawReq: unknown) => {
      const req = rawReq as HostSessionActivityRequest | undefined;
      const sid = req?.sessionId;
      if (!sid) return;
      const archiveId = provider.resolveSessionArchiveId(sid);
      if (!archiveId) return;
      await this.onSessionUnarchived(archiveId, sid);
      provider.onDigestOrArchiveChanged?.();
    });

    register('workspace/session-archived', (rawReq: unknown) => {
      const req = rawReq as
        | { readonly sessionId?: string; readonly sessionIds?: readonly string[] }
        | undefined;
      const sids: string[] = [];
      if (typeof req?.sessionId === 'string' && req.sessionId) sids.push(req.sessionId);
      if (Array.isArray(req?.sessionIds)) {
        for (const id of req.sessionIds) {
          if (typeof id === 'string' && id && !sids.includes(id)) sids.push(id);
        }
      }
      if (sids.length === 0) return;
      const nowIso = new Date().toISOString();
      let changed = false;
      for (const sid of sids) {
        if (this.internalArchivingSessions.has(sid)) continue;
        const archiveId = provider.resolveSessionArchiveId(sid);
        if (!archiveId) continue;
        this.store.markDispatchedSessionReported(archiveId, sid);
        this.store.upsertSessionLifecycle(archiveId, sid, {
          archivedAt: nowIso,
          archivedBy: 'user'
        });
        this.store.pruneSuggestedSessionFromDigest(archiveId, sid, nowIso);
        changed = true;
      }
      if (changed) {
        provider.onDigestOrArchiveChanged?.();
      }
    });

    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
    };
  }
}
