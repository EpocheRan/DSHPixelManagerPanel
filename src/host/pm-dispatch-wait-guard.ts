import type { PmAwaitingDispatch } from '../contracts/office-panel.schema.js';
import type { PmStore } from '../storage/pm-store.js';

export type PmDispatchAction = 'dispatch_desk' | 'followup_desk' | 'start_quick_qa' | 'promote_quick_qa';
type PmTurnTrigger = 'user' | 'auto_return' | 'unknown';
type PmWaitGuardCode =
  | 'PM_TURN_DISPATCH_SEALED'
  | 'PM_AWAITING_WORKER_RETURN'
  | 'PM_DUPLICATE_AWAITING_DISPATCH';

export type PmWaitGuardDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: PmWaitGuardCode;
      readonly reason: string;
      readonly awaitingSessions: readonly PmAwaitingDispatch[];
      readonly awaitingSessionIds: readonly string[];
      readonly blockedCount: number;
    };

export interface PmGuardLogEntry {
  readonly timestamp: string;
  readonly event:
    | 'dispatch_sealed'
    | 'tool_denied'
    | 'session_unlocked'
    | 'turn_started'
    | 'turn_ended'
    | 'reconciled';
  readonly archiveId: string;
  readonly pmId?: string;
  readonly pmSessionId?: string;
  readonly sessionId?: string;
  readonly awaitingSessionIds?: readonly string[];
  readonly action?: string;
  readonly code?: PmWaitGuardCode;
  readonly reason?: string;
  readonly blockedCount?: number;
}

interface InternalAwaitingEntry extends PmAwaitingDispatch {
  readonly archiveId: string;
  readonly pmId: string;
  readonly dispatchedAtMs: number;
  readonly fingerprint?: string;
}

interface ActivePmTurnState {
  active: boolean;
  pmSessionId?: string;
  turnId: number;
  trigger: PmTurnTrigger;
  sealedByDispatch: boolean;
  sealedSessions: string[];
  sealedAction?: PmDispatchAction;
  sealedAt?: string;
  blockedCount: number;
}

interface PmDispatchWaitGuardOptions {
  readonly now?: () => number;
  readonly awaitingTimeoutMs?: number;
  readonly staleNonRunningGraceMs?: number;
  readonly maxBlockedCallsPerSealedTurn?: number;
  readonly maxLogEntries?: number;
}

const DEFAULT_AWAITING_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_STALE_NON_RUNNING_GRACE_MS = 60_000;
const DEFAULT_MAX_BLOCKED_CALLS_PER_SEALED_TURN = 3;
const DEFAULT_MAX_LOG_ENTRIES = 120;

const POLLING_ACTIONS = new Set(['snapshot', 'read_file']);
const DISPATCH_ACTIONS = new Set<string>(['dispatch_desk', 'followup_desk', 'start_quick_qa', 'promote_quick_qa']);
/** PM stop-loss controls: never polling, so they stay available inside a sealed turn and while awaiting. */
const CONTROL_ACTIONS = new Set<string>(['stop_session', 'revoke_desk']);

function normalizeDispatchText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 240);
}

function buildDispatchFingerprint(action: PmDispatchAction, args?: Record<string, unknown>): string | undefined {
  if (!args) return undefined;
  const text = normalizeDispatchText(args['text'] ?? args['title']);
  if (!text) return undefined;
  const targetSessionId =
    action === 'followup_desk' || action === 'promote_quick_qa'
      ? String(args['sessionId'] ?? '').trim()
      : '';
  return `${action}::${targetSessionId}::${text}`;
}

function formatAwaitingSummary(entries: readonly PmAwaitingDispatch[]): string {
  if (entries.length === 0) return '无';
  return entries
    .map((entry) => {
      const shortId = entry.sessionId.replace(/^session-/, '').slice(0, 8);
      return `${shortId}（${entry.title}）`;
    })
    .join('、');
}

function toPublicEntry(entry: InternalAwaitingEntry): PmAwaitingDispatch {
  return {
    sessionId: entry.sessionId,
    kind: entry.kind,
    action: entry.action,
    title: entry.title,
    dispatchedAt: entry.dispatchedAt
  };
}

export class PmDispatchWaitGuard {
  private readonly now: () => number;
  private readonly awaitingTimeoutMs: number;
  private readonly staleNonRunningGraceMs: number;
  private readonly maxBlockedCallsPerSealedTurn: number;
  private readonly maxLogEntries: number;
  private readonly awaitingByArchive = new Map<string, Map<string, InternalAwaitingEntry>>();
  private readonly archiveByWorkerSession = new Map<string, string>();
  private readonly turnByArchive = new Map<string, ActivePmTurnState>();
  private readonly logs: PmGuardLogEntry[] = [];
  private syntheticTurnSeq = 0;

  constructor(
    private readonly store: PmStore,
    options?: PmDispatchWaitGuardOptions
  ) {
    this.now = options?.now ?? (() => Date.now());
    this.awaitingTimeoutMs = options?.awaitingTimeoutMs ?? DEFAULT_AWAITING_TIMEOUT_MS;
    this.staleNonRunningGraceMs = options?.staleNonRunningGraceMs ?? DEFAULT_STALE_NON_RUNNING_GRACE_MS;
    this.maxBlockedCallsPerSealedTurn =
      options?.maxBlockedCallsPerSealedTurn ?? DEFAULT_MAX_BLOCKED_CALLS_PER_SEALED_TURN;
    this.maxLogEntries = options?.maxLogEntries ?? DEFAULT_MAX_LOG_ENTRIES;
  }

  private pushLog(entry: Omit<PmGuardLogEntry, 'timestamp'>): void {
    this.logs.push({
      timestamp: new Date(this.now()).toISOString(),
      ...entry
    });
    if (this.logs.length > this.maxLogEntries) {
      this.logs.splice(0, this.logs.length - this.maxLogEntries);
    }
  }

  public getRecentLogs(archiveId?: string): readonly PmGuardLogEntry[] {
    if (!archiveId) return [...this.logs];
    return this.logs.filter((entry) => entry.archiveId === archiveId);
  }

  public onPmTurnStart(
    archiveId: string,
    pmSessionId: string,
    options?: { readonly turnId?: number; readonly trigger?: PmTurnTrigger }
  ): void {
    const existing = this.turnByArchive.get(archiveId);
    const incomingTurnId = options?.turnId;
    const incomingTrigger = options?.trigger ?? 'unknown';

    // Same active turn (e.g. turn/start followed by agent/inbox/claimed or pre-step step=1):
    // preserve seal state and only refine trigger metadata.
    if (
      existing &&
      existing.active &&
      existing.pmSessionId === pmSessionId &&
      incomingTurnId !== undefined &&
      existing.turnId === incomingTurnId
    ) {
      if (existing.trigger === 'unknown' && incomingTrigger !== 'unknown') {
        existing.trigger = incomingTrigger;
      }
      return;
    }

    const nextTurnId =
      incomingTurnId !== undefined ? incomingTurnId : ++this.syntheticTurnSeq;
    this.turnByArchive.set(archiveId, {
      active: true,
      pmSessionId,
      turnId: nextTurnId,
      trigger: incomingTrigger,
      sealedByDispatch: false,
      sealedSessions: [],
      blockedCount: 0
    });
    this.pushLog({
      event: 'turn_started',
      archiveId,
      pmSessionId,
      reason: `turn=${nextTurnId} trigger=${incomingTrigger}`
    });
  }

  public updateActiveTurnTrigger(archiveId: string, pmSessionId: string, trigger: PmTurnTrigger): void {
    if (trigger === 'unknown') return;
    const existing = this.turnByArchive.get(archiveId);
    if (!existing || !existing.active || existing.pmSessionId !== pmSessionId) {
      this.onPmTurnStart(archiveId, pmSessionId, { trigger });
      return;
    }
    if (existing.trigger === 'unknown') {
      existing.trigger = trigger;
    }
  }

  public onPmTurnEnd(archiveId: string, pmSessionId?: string, reason = 'turn_end'): void {
    const existing = this.turnByArchive.get(archiveId);
    if (!existing) return;
    if (pmSessionId && existing.pmSessionId && existing.pmSessionId !== pmSessionId) {
      return;
    }
    const wasSealed = existing.sealedByDispatch;
    existing.active = false;
    existing.sealedByDispatch = false;
    existing.sealedSessions = [];
    existing.sealedAction = undefined;
    existing.sealedAt = undefined;
    existing.blockedCount = 0;
    if (wasSealed) {
      this.pushLog({
        event: 'turn_ended',
        archiveId,
        ...(existing.pmSessionId ? { pmSessionId: existing.pmSessionId } : {}),
        reason
      });
    }
  }

  public recordDispatchSuccess(input: {
    readonly archiveId: string;
    readonly pmId: string;
    readonly pmSessionId?: string;
    readonly sessionId: string;
    readonly kind: 'desk' | 'qa';
    readonly action: PmDispatchAction;
    readonly title: string;
    readonly args?: Record<string, unknown>;
    readonly sealTurn: boolean;
  }): readonly PmAwaitingDispatch[] {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let archiveMap = this.awaitingByArchive.get(input.archiveId);
    if (!archiveMap) {
      archiveMap = new Map();
      this.awaitingByArchive.set(input.archiveId, archiveMap);
    }

    const entry: InternalAwaitingEntry = {
      archiveId: input.archiveId,
      pmId: input.pmId,
      sessionId: input.sessionId,
      kind: input.kind,
      action: input.action,
      title: input.title.trim().slice(0, 120) || (input.kind === 'qa' ? '只读调研' : '开发任务'),
      dispatchedAt: nowIso,
      dispatchedAtMs: nowMs,
      fingerprint: buildDispatchFingerprint(input.action, input.args)
    };
    archiveMap.set(input.sessionId, entry);
    this.archiveByWorkerSession.set(input.sessionId, input.archiveId);

    const existingTurn = this.turnByArchive.get(input.archiveId);
    if (input.sealTurn || existingTurn?.active) {
      const turn =
        existingTurn ??
        ({
          active: true,
          pmSessionId: input.pmSessionId,
          turnId: ++this.syntheticTurnSeq,
          trigger: 'user',
          sealedByDispatch: false,
          sealedSessions: [],
          blockedCount: 0
        } satisfies ActivePmTurnState);
      const wasSealed = turn.sealedByDispatch;
      turn.active = true;
      if (input.pmSessionId) turn.pmSessionId = input.pmSessionId;
      turn.sealedByDispatch = true;
      if (!turn.sealedSessions.includes(input.sessionId)) {
        turn.sealedSessions.push(input.sessionId);
      }
      turn.sealedAction = input.action;
      turn.sealedAt = nowIso;
      if (!wasSealed) {
        turn.blockedCount = 0;
      }
      this.turnByArchive.set(input.archiveId, turn);
    }

    const awaiting = this.listAwaiting(input.archiveId);
    this.pushLog({
      event: 'dispatch_sealed',
      archiveId: input.archiveId,
      pmId: input.pmId,
      ...(input.pmSessionId ? { pmSessionId: input.pmSessionId } : {}),
      sessionId: input.sessionId,
      awaitingSessionIds: awaiting.map((item) => item.sessionId),
      action: input.action,
      reason: input.sealTurn || existingTurn?.active ? 'sealed_turn_and_awaiting' : 'awaiting_registered'
    });
    return awaiting;
  }

  public unlockSession(
    sessionId: string,
    reason: string,
    options?: { readonly archiveId?: string; readonly clearPersisted?: boolean }
  ): boolean {
    const knownArchiveId =
      options?.archiveId ??
      this.archiveByWorkerSession.get(sessionId) ??
      this.store.findDispatchedSession(sessionId)?.meta.archiveId;

    let removed = false;
    if (knownArchiveId) {
      const archiveMap = this.awaitingByArchive.get(knownArchiveId);
      if (archiveMap?.delete(sessionId)) {
        removed = true;
        if (archiveMap.size === 0) {
          this.awaitingByArchive.delete(knownArchiveId);
        }
      }
    }
    this.archiveByWorkerSession.delete(sessionId);

    if (knownArchiveId && options?.clearPersisted !== false) {
      const meta = this.store.getMetaByArchiveId(knownArchiveId);
      if (meta?.dispatchedSessions?.[sessionId]?.awaitingReport) {
        this.store.markDispatchedSessionReported(knownArchiveId, sessionId);
        removed = true;
      }
    }

    if (removed && knownArchiveId) {
      const remaining = this.listAwaiting(knownArchiveId).map((item) => item.sessionId);
      this.pushLog({
        event: 'session_unlocked',
        archiveId: knownArchiveId,
        sessionId,
        awaitingSessionIds: remaining,
        reason
      });
    }
    return removed;
  }

  public sweepExpiredAndStale(
    isSessionLiveRunning?: (sessionId: string) => boolean
  ): readonly { readonly archiveId: string; readonly sessionId: string; readonly reason: string }[] {
    const nowMs = this.now();
    const expired: { archiveId: string; sessionId: string; reason: string }[] = [];

    for (const [archiveId, archiveMap] of this.awaitingByArchive.entries()) {
      for (const entry of archiveMap.values()) {
        const ageMs = nowMs - entry.dispatchedAtMs;
        if (ageMs >= this.awaitingTimeoutMs) {
          expired.push({ archiveId, sessionId: entry.sessionId, reason: 'timeout' });
          continue;
        }
        if (
          isSessionLiveRunning &&
          ageMs >= this.staleNonRunningGraceMs &&
          !isSessionLiveRunning(entry.sessionId)
        ) {
          expired.push({ archiveId, sessionId: entry.sessionId, reason: 'stale_non_running' });
        }
      }
    }

    for (const item of expired) {
      this.unlockSession(item.sessionId, item.reason, { archiveId: item.archiveId, clearPersisted: true });
    }
    return expired;
  }

  /**
   * Lift the same-turn dispatch seal once nothing is awaiting anymore (e.g. PM stopped the only
   * awaited session), so the PM turn is not left sealed with no auto-return to wait for.
   */
  public releaseSealIfNoAwaiting(archiveId: string): boolean {
    const turn = this.turnByArchive.get(archiveId);
    if (!turn || !turn.sealedByDispatch) return false;
    if (this.listAwaiting(archiveId).length > 0) return false;
    turn.sealedByDispatch = false;
    turn.sealedSessions = [];
    turn.sealedAction = undefined;
    turn.sealedAt = undefined;
    turn.blockedCount = 0;
    return true;
  }

  public reconcileFromStore(isSessionLiveRunning: (sessionId: string) => boolean): number {
    const nowMs = this.now();
    let changed = 0;

    for (const meta of this.store.listAllMetas()) {
      const dispatched = meta.dispatchedSessions;
      if (!dispatched || meta.unboundAt !== null) continue;
      const pmId = meta.workspaceId ? `pm-${meta.workspaceId}` : `pm-${meta.archiveId}`;
      for (const [sessionId, rec] of Object.entries(dispatched)) {
        if (!rec.awaitingReport) continue;
        const dispatchedAtMs = Date.parse(rec.dispatchedAt);
        const ageMs = Number.isFinite(dispatchedAtMs) ? nowMs - dispatchedAtMs : this.awaitingTimeoutMs;
        const stillLive = isSessionLiveRunning(sessionId);

        if (stillLive && ageMs < this.awaitingTimeoutMs) {
          let archiveMap = this.awaitingByArchive.get(meta.archiveId);
          if (!archiveMap) {
            archiveMap = new Map();
            this.awaitingByArchive.set(meta.archiveId, archiveMap);
          }
          if (!archiveMap.has(sessionId)) {
            archiveMap.set(sessionId, {
              archiveId: meta.archiveId,
              pmId,
              sessionId,
              kind: rec.kind,
              action: rec.kind === 'qa' ? 'start_quick_qa' : 'dispatch_desk',
              title: rec.title,
              dispatchedAt: rec.dispatchedAt,
              dispatchedAtMs: Number.isFinite(dispatchedAtMs) ? dispatchedAtMs : nowMs
            });
            this.archiveByWorkerSession.set(sessionId, meta.archiveId);
            changed += 1;
            this.pushLog({
              event: 'reconciled',
              archiveId: meta.archiveId,
              pmId,
              sessionId,
              reason: 'hydrated_running_session'
            });
          }
        } else {
          this.unlockSession(sessionId, stillLive ? 'restart_timeout' : 'restart_not_running', {
            archiveId: meta.archiveId,
            clearPersisted: true
          });
          changed += 1;
        }
      }
    }

    return changed;
  }

  public listAwaiting(archiveId: string): PmAwaitingDispatch[] {
    const archiveMap = this.awaitingByArchive.get(archiveId);
    if (!archiveMap || archiveMap.size === 0) return [];
    return [...archiveMap.values()]
      .sort((a, b) => a.dispatchedAtMs - b.dispatchedAtMs)
      .map(toPublicEntry);
  }

  public hasAwaitingSession(sessionId: string): boolean {
    return this.archiveByWorkerSession.has(sessionId);
  }

  public shouldAbortRunawaySealedTurn(archiveId: string): boolean {
    const turn = this.turnByArchive.get(archiveId);
    if (!turn || !turn.active || !turn.sealedByDispatch) return false;
    return turn.blockedCount >= this.maxBlockedCallsPerSealedTurn;
  }

  public evaluateToolCall(input: {
    readonly archiveId: string;
    readonly pmId?: string;
    readonly pmSessionId?: string;
    readonly toolName: string;
    readonly action?: string;
    readonly args?: Record<string, unknown>;
    readonly isPmAgentCaller: boolean;
    readonly isSessionLiveRunning?: (sessionId: string) => boolean;
    readonly isSettledMessageId?: (archiveId: string, messageId: string) => boolean;
  }): PmWaitGuardDecision {
    this.sweepExpiredAndStale(input.isSessionLiveRunning);

    const turn = this.turnByArchive.get(input.archiveId);
    const awaiting = this.listAwaiting(input.archiveId);
    const awaitingSessionIds = awaiting.map((item) => item.sessionId);

    // 1. Same-turn post-dispatch guard:
    //    - Allow genuinely DISTINCT parallel dispatch actions (`start_quick_qa`, `dispatch_desk`, `followup_desk`, `promote_quick_qa`)
    //      within the same turn so PM can fan out multiple independent research/coding tasks in one user turn.
    //    - Still hard-deny duplicate dispatch fingerprints AND all polling/side-effect calls (`snapshot`, `read_file`, `write_file`, etc.).
    if (turn?.sealedByDispatch && (input.isPmAgentCaller || turn.active)) {
      const action = input.action ?? '';
      if (input.toolName === 'pixel_pm_studio' && CONTROL_ACTIONS.has(action)) {
        return { allowed: true };
      }
      const isDistinctParallelDispatch =
        input.toolName === 'pixel_pm_studio' && DISPATCH_ACTIONS.has(action);
      if (isDistinctParallelDispatch) {
        const fp = buildDispatchFingerprint(action as PmDispatchAction, input.args);
        const archiveMap = this.awaitingByArchive.get(input.archiveId);
        if (fp && archiveMap) {
          for (const entry of archiveMap.values()) {
            if (entry.fingerprint && entry.fingerprint === fp) {
              turn.blockedCount += 1;
              const shortId = entry.sessionId.replace(/^session-/, '').slice(0, 8);
              const reason = `相同任务已在本轮派发至会话 ${shortId}（「${entry.title}」）并正在等待系统自动回传，禁止重复派发；若已派完全部任务请直接用 1~2 句告知用户并结束本轮。`;
              this.pushLog({
                event: 'tool_denied',
                archiveId: input.archiveId,
                ...(input.pmId ? { pmId: input.pmId } : {}),
                ...(input.pmSessionId ? { pmSessionId: input.pmSessionId } : {}),
                sessionId: entry.sessionId,
                awaitingSessionIds,
                action,
                code: 'PM_DUPLICATE_AWAITING_DISPATCH',
                reason,
                blockedCount: turn.blockedCount
              });
              return {
                allowed: false,
                code: 'PM_DUPLICATE_AWAITING_DISPATCH',
                reason,
                awaitingSessions: awaiting,
                awaitingSessionIds,
                blockedCount: turn.blockedCount
              };
            }
          }
        }
        return {
          allowed: true
        };
      }

      turn.blockedCount += 1;
      const summary = formatAwaitingSummary(awaiting);
      const actionLabel = input.action ? `pixel_pm_studio(action="${input.action}")` : input.toolName;
      const reason = `任务已成功派出并等待自动回传（waiting: ${summary}），本轮派发已收尾；严禁在同一轮内继续调用 ${actionLabel}、轮询状态或重复派发。请直接用 1~2 句告知用户派发结果并结束本轮，不要将此拒绝误判为派发失败。`;
      this.pushLog({
        event: 'tool_denied',
        archiveId: input.archiveId,
        ...(input.pmId ? { pmId: input.pmId } : {}),
        ...(input.pmSessionId ? { pmSessionId: input.pmSessionId } : {}),
        awaitingSessionIds,
        action: input.action ?? input.toolName,
        code: 'PM_TURN_DISPATCH_SEALED',
        reason,
        blockedCount: turn.blockedCount
      });
      return {
        allowed: false,
        code: 'PM_TURN_DISPATCH_SEALED',
        reason,
        awaitingSessions: awaiting,
        awaitingSessionIds,
        blockedCount: turn.blockedCount
      };
    }

    // 2. Waiting-period guard across turns while at least one dispatched worker is still awaiting auto-return.
    if (awaiting.length > 0 && input.toolName === 'pixel_pm_studio') {
      const action = input.action ?? '';

      if (action === 'read_message_detail') {
        const messageId = String(input.args?.['messageId'] ?? '').trim();
        if (messageId && input.isSettledMessageId?.(input.archiveId, messageId)) {
          return { allowed: true };
        }
        const blockedCount = turn ? ++turn.blockedCount : 1;
        const summary = formatAwaitingSummary(awaiting);
        const reason = `仅允许凭已完结的 messageId 查阅完工账本详情（当前等待自动回传：${summary}），禁止借此轮询仍在执行的工位。`;
        this.pushLog({
          event: 'tool_denied',
          archiveId: input.archiveId,
          ...(input.pmId ? { pmId: input.pmId } : {}),
          ...(input.pmSessionId ? { pmSessionId: input.pmSessionId } : {}),
          awaitingSessionIds,
          action,
          code: 'PM_AWAITING_WORKER_RETURN',
          reason,
          blockedCount
        });
        return {
          allowed: false,
          code: 'PM_AWAITING_WORKER_RETURN',
          reason,
          awaitingSessions: awaiting,
          awaitingSessionIds,
          blockedCount
        };
      }

      if (POLLING_ACTIONS.has(action)) {
        const blockedCount = turn ? ++turn.blockedCount : 1;
        const summary = formatAwaitingSummary(awaiting);
        const reason = `已派发任务正在异步执行并等待系统自动回传（waiting: ${summary}），禁止通过 ${action} 轮询进度；请直接基于已知派发事实告知用户正在等待自动回传，切勿重复派发。`;
        this.pushLog({
          event: 'tool_denied',
          archiveId: input.archiveId,
          ...(input.pmId ? { pmId: input.pmId } : {}),
          ...(input.pmSessionId ? { pmSessionId: input.pmSessionId } : {}),
          awaitingSessionIds,
          action,
          code: 'PM_AWAITING_WORKER_RETURN',
          reason,
          blockedCount
        });
        return {
          allowed: false,
          code: 'PM_AWAITING_WORKER_RETURN',
          reason,
          awaitingSessions: awaiting,
          awaitingSessionIds,
          blockedCount
        };
      }

      if (input.isPmAgentCaller && DISPATCH_ACTIONS.has(action)) {
        const fp = buildDispatchFingerprint(action as PmDispatchAction, input.args);
        const archiveMap = this.awaitingByArchive.get(input.archiveId);
        if (fp && archiveMap) {
          for (const entry of archiveMap.values()) {
            if (entry.fingerprint && entry.fingerprint === fp) {
              const blockedCount = turn ? ++turn.blockedCount : 1;
              const shortId = entry.sessionId.replace(/^session-/, '').slice(0, 8);
              const reason = `相同任务已派发至会话 ${shortId}（「${entry.title}」）并正在等待系统自动回传，禁止重复派发；请直接告知用户任务已在执行中并等待自动回传。`;
              this.pushLog({
                event: 'tool_denied',
                archiveId: input.archiveId,
                ...(input.pmId ? { pmId: input.pmId } : {}),
                ...(input.pmSessionId ? { pmSessionId: input.pmSessionId } : {}),
                sessionId: entry.sessionId,
                awaitingSessionIds,
                action,
                code: 'PM_DUPLICATE_AWAITING_DISPATCH',
                reason,
                blockedCount
              });
              return {
                allowed: false,
                code: 'PM_DUPLICATE_AWAITING_DISPATCH',
                reason,
                awaitingSessions: awaiting,
                awaitingSessionIds,
                blockedCount
              };
            }
          }
        }
      }
    }

    return { allowed: true };
  }
}
