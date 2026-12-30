import type {
  OutputTruncationSource,
  OutputTruncationState,
  PmMeta
} from '../contracts/office-panel.schema.js';
import type { PmStore } from '../storage/pm-store.js';
import type { HostSession, HostSessionEvent } from './dsh-types.js';

export const DEFAULT_MAX_AUTO_CONTINUATIONS = 2;
export const MAX_ALLOWED_AUTO_CONTINUATIONS = 5;
export const DEFAULT_CONTINUATION_DEBOUNCE_MS = 180;
export const AUTO_CONTINUE_SOURCE_KIND = 'pixel-pm-auto-continue';
export const AUTO_CONTINUE_PROMPT_PREFIX = '[系统自动续写]';
export const MANUAL_CONTINUE_PROMPT_PREFIX = '[人工继续输出]';

export type TruncationSessionKind = 'desk' | 'qa' | 'pm';

export interface RequestFinishTruncationHint {
  readonly turn?: number;
  readonly step?: number;
  readonly outputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly observedAt: number;
}

export interface DetectedTruncation {
  readonly stopReason: string;
  readonly source: OutputTruncationSource;
  readonly turn?: number;
  readonly turnEndSeq?: number;
  readonly outputTokens?: number;
  readonly maxOutputTokens?: number;
}

export interface AutoContinuationDeliveryContext {
  readonly archiveId: string;
  readonly sessionId: string;
  readonly kind: TruncationSessionKind;
  readonly promptText: string;
  readonly summary: string;
  readonly state: OutputTruncationState;
}

export interface HandleTurnEndTruncationParams {
  readonly archiveId: string;
  readonly sessionId: string;
  readonly kind: TruncationSessionKind;
  readonly ev: HostSessionEvent;
  readonly session?: HostSession;
  readonly events?: readonly HostSessionEvent[];
  readonly maxContinuations: number;
  readonly contextRatio?: number;
  readonly isSessionRunning: () => boolean;
  readonly hasQueuedFollowup?: () => boolean;
  readonly deliverContinuation: (ctx: AutoContinuationDeliveryContext) => Promise<boolean>;
  readonly onStateChanged?: (state: OutputTruncationState | null) => void;
  readonly onExhausted?: (state: OutputTruncationState) => void;
}

export type TurnEndTruncationOutcome =
  | { readonly action: 'completed'; readonly wasContinuing: boolean }
  | { readonly action: 'other_end' }
  | { readonly action: 'duplicate_ignored'; readonly state: OutputTruncationState }
  | { readonly action: 'superseded_by_followup' }
  | { readonly action: 'deferred_to_followup' }
  | { readonly action: 'continuing'; readonly state: OutputTruncationState }
  | { readonly action: 'paused'; readonly state: OutputTruncationState }
  | { readonly action: 'exhausted'; readonly state: OutputTruncationState };

export interface OutputTruncationGovernorOptions {
  readonly debounceMs?: number;
  readonly now?: () => number;
}

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.floor(value);
  return rounded >= 0 ? rounded : undefined;
}

function buildAnchorKey(turn?: number, turnEndSeq?: number): string | null {
  if (turnEndSeq !== undefined) return `seq:${turnEndSeq}`;
  if (turn !== undefined) return `turn:${turn}`;
  return null;
}

function extractTokenMetadataFromEvents(
  events: readonly HostSessionEvent[] | undefined,
  targetTurn?: number
): { readonly outputTokens?: number; readonly maxOutputTokens?: number } {
  if (!events || events.length === 0) return {};
  let outputTokens: number | undefined;
  let maxOutputTokens: number | undefined;

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.type === 'assistant/message') {
      const evTurn = readPositiveInt(ev.data?.['turn']);
      if (targetTurn !== undefined && evTurn !== undefined && evTurn !== targetTurn) {
        if (evTurn < targetTurn) break;
        continue;
      }
      if (outputTokens === undefined) {
        const usage = ev.data?.['usage'] as { readonly outputTokens?: unknown } | undefined;
        outputTokens = readPositiveInt(usage?.outputTokens);
      }
      if (maxOutputTokens === undefined) {
        const stream = ev.data?.['stream'];
        if (Array.isArray(stream)) {
          for (let j = stream.length - 1; j >= 0; j -= 1) {
            const rec = stream[j] as
              | {
                  readonly type?: unknown;
                  readonly chunk?: {
                    readonly type?: unknown;
                    readonly reason?: { readonly kind?: unknown; readonly maxTokens?: unknown };
                  };
                }
              | undefined;
            if (
              rec?.type === 'chunk' &&
              rec.chunk?.type === 'finish' &&
              rec.chunk.reason?.kind === 'max-tokens'
            ) {
              maxOutputTokens = readPositiveInt(rec.chunk.reason.maxTokens);
              if (maxOutputTokens !== undefined) break;
            }
          }
        }
      }
    } else if (ev.type === 'request/header' && maxOutputTokens === undefined) {
      const header = ev.data?.['header'] as
        | { readonly config?: { readonly maxTokens?: unknown } }
        | undefined;
      maxOutputTokens = readPositiveInt(header?.config?.maxTokens);
    }
    if (outputTokens !== undefined && maxOutputTokens !== undefined) {
      break;
    }
  }

  return {
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {})
  };
}

/**
 * Inspect DSH `agent/request-finish` payload for structured `max-tokens` finish metadata.
 */
export function detectTruncationFromRequestFinish(
  payload: unknown,
  nowMs = Date.now()
): RequestFinishTruncationHint | null {
  if (!payload || typeof payload !== 'object') return null;
  const rec = payload as {
    readonly turn?: unknown;
    readonly step?: unknown;
    readonly reason?: { readonly kind?: unknown; readonly maxTokens?: unknown };
    readonly usage?: { readonly outputTokens?: unknown };
    readonly config?: { readonly maxTokens?: unknown };
  };
  if (rec.reason?.kind !== 'max-tokens') return null;
  const turn = readPositiveInt(rec.turn);
  const step = readPositiveInt(rec.step);
  const outputTokens = readPositiveInt(rec.usage?.outputTokens);
  const maxOutputTokens =
    readPositiveInt(rec.reason?.maxTokens) ?? readPositiveInt(rec.config?.maxTokens);
  return {
    ...(turn !== undefined ? { turn } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    observedAt: nowMs
  };
}

/**
 * Primary structured detection on DSH `session/event` `turn/end`.
 * Returns `null` for all non-max-tokens turn endings (including `completed`).
 */
export function detectTruncationFromTurnEnd(
  ev: HostSessionEvent,
  options?: {
    readonly lastRequestFinish?: RequestFinishTruncationHint | null;
    readonly events?: readonly HostSessionEvent[];
  }
): DetectedTruncation | null {
  if (ev.type !== 'turn/end') return null;
  const reason = ev.data?.['reason'] as { readonly kind?: unknown; readonly maxTokens?: unknown } | undefined;
  const reasonKind = typeof reason?.kind === 'string' ? reason.kind : '';
  if (reasonKind !== 'max-tokens') return null;

  const turn = readPositiveInt(ev.data?.['turn']);
  const turnEndSeq = readPositiveInt(ev.seq);
  const hint = options?.lastRequestFinish ?? null;
  const hintMatchesTurn =
    hint !== null && (hint.turn === undefined || turn === undefined || hint.turn === turn);
  const fromEvents = extractTokenMetadataFromEvents(options?.events, turn);

  const outputTokens = (hintMatchesTurn ? hint.outputTokens : undefined) ?? fromEvents.outputTokens;
  const maxOutputTokens =
    readPositiveInt(reason?.maxTokens) ??
    (hintMatchesTurn ? hint.maxOutputTokens : undefined) ??
    fromEvents.maxOutputTokens;

  return {
    stopReason: 'max-tokens',
    source: 'turn_end_max_tokens',
    ...(turn !== undefined ? { turn } : {}),
    ...(turnEndSeq !== undefined ? { turnEndSeq } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {})
  };
}

/**
 * Inspect durable session events to determine whether the latest settled turn ended in `max-tokens`.
 * Never guesses from prose text when structured events exist.
 */
export function detectTruncationFromSessionEvents(
  events: readonly HostSessionEvent[]
): DetectedTruncation | null {
  if (!events || events.length === 0) return null;

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev) continue;
    // If a newer turn or user message is already ahead of any prior turn/end, the old truncation is superseded.
    if (ev.type === 'turn/start' || ev.type === 'user/message') {
      return null;
    }
    if (ev.type === 'turn/end') {
      return detectTruncationFromTurnEnd(ev, { events });
    }
    if (ev.type === 'assistant/message') {
      const stream = ev.data?.['stream'];
      if (Array.isArray(stream)) {
        for (let j = stream.length - 1; j >= 0; j -= 1) {
          const rec = stream[j] as
            | {
                readonly type?: unknown;
                readonly chunk?: {
                  readonly type?: unknown;
                  readonly reason?: { readonly kind?: unknown; readonly maxTokens?: unknown };
                };
              }
            | undefined;
          if (
            rec?.type === 'chunk' &&
            rec.chunk?.type === 'finish' &&
            rec.chunk.reason?.kind === 'max-tokens'
          ) {
            const turn = readPositiveInt(ev.data?.['turn']);
            const usage = ev.data?.['usage'] as { readonly outputTokens?: unknown } | undefined;
            const outputTokens = readPositiveInt(usage?.outputTokens);
            const maxOutputTokens =
              readPositiveInt(rec.chunk.reason.maxTokens) ??
              extractTokenMetadataFromEvents(events, turn).maxOutputTokens;
            return {
              stopReason: 'max-tokens',
              source: 'request_finish_max_tokens',
              ...(turn !== undefined ? { turn } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {})
            };
          }
        }
      }
    }
  }
  return null;
}

/**
 * Strict text fallback used ONLY when no structured DSH events exist at all.
 * Matches exact DSH output-token truncation notice phrasing to avoid false positives.
 */
export function detectTruncationFromTextFallback(rawText: string): DetectedTruncation | null {
  const text = rawText.trim();
  if (!text) return null;
  const zhMatch =
    text.includes('已达到输出 token 上限') &&
    (text.includes('回答被截断') || text.includes('发送“继续”') || text.includes('发送"继续"'));
  const enMatch =
    /output token limit/i.test(text) &&
    (/truncated/i.test(text) || /send\s+["“]continue["”]/i.test(text));
  if (!zhMatch && !enMatch) return null;
  return {
    stopReason: 'max-tokens',
    source: 'text_fallback'
  };
}

function hasNewerTurnOrUserAfterSeq(
  events: readonly HostSessionEvent[] | undefined,
  turnEndSeq: number | undefined
): boolean {
  if (!events || events.length === 0 || turnEndSeq === undefined) return false;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev) continue;
    const seq = readPositiveInt(ev.seq);
    if (seq === undefined || seq <= turnEndSeq) break;
    if (ev.type === 'user/message' || ev.type === 'turn/start') {
      return true;
    }
  }
  return false;
}

export function isAutoContinuationPromptText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith(AUTO_CONTINUE_PROMPT_PREFIX) ||
    trimmed.startsWith(MANUAL_CONTINUE_PROMPT_PREFIX)
  );
}

export function buildAutoContinuationPrompt(params: {
  readonly kind: TruncationSessionKind;
  readonly attempt: number;
  readonly maxContinuations: number;
  readonly contextRatio?: number;
  readonly isManualResume?: boolean;
}): string {
  const prefix = params.isManualResume ? MANUAL_CONTINUE_PROMPT_PREFIX : AUTO_CONTINUE_PROMPT_PREFIX;
  const attemptNote = params.isManualResume
    ? ''
    : `（第 ${params.attempt}/${params.maxContinuations} 次自动续写）`;
  const highCtxNote =
    params.contextRatio !== undefined && params.contextRatio >= 0.75
      ? ` 当前上下文水位已达 ${Math.round(params.contextRatio * 100)}%，请优先收敛当前可交付成果并控制单轮篇幅，必要时拆出后续步骤。`
      : '';

  if (params.kind === 'qa') {
    return `${prefix}${attemptNote} 上轮因达到输出 token 上限被截断，已有输出已保留在对话中。请直接从断点继续完成剩余结论，不要重复已输出内容；只读调研不改文件，内容较长请分段精简，优先给出核心结论与文件路径索引。${highCtxNote}`;
  }
  if (params.kind === 'pm') {
    return `${prefix}${attemptNote} 上轮因达到输出 token 上限被截断，已有输出已保留在对话中。请直接从断点接着收尾，不要重复已输出内容；保持极简结论与关键依据，禁止复述前文或重复派发任务。${highCtxNote}`;
  }
  return `${prefix}${attemptNote} 上轮因达到输出 token 上限被截断，已有输出已保留在对话中。请直接从断点继续完成剩余任务，不要重复已输出内容；若需生成大文件、HTML、长报告或大改代码，请拆分为「先建骨架再分批 edit/write 增量落盘」，回复只保留简洁摘要与文件路径。${highCtxNote}`;
}

export function formatTruncationErrorMessage(state: OutputTruncationState): string {
  const tokenNote =
    state.outputTokens !== undefined && state.maxOutputTokens !== undefined
      ? `（输出 ${state.outputTokens}/${state.maxOutputTokens} tok）`
      : state.outputTokens !== undefined
        ? `（输出 ${state.outputTokens} tok）`
        : '';
  if (state.phase === 'paused' || state.maxContinuations === 0) {
    return `输出达到 token 上限被截断${tokenNote}，自动续写已关闭，剩余内容未完成，请人工确认或点击继续输出。`;
  }
  return `输出达到 token 上限被截断${tokenNote}，已自动续写 ${state.continuationCount}/${state.maxContinuations} 次仍未完成，已保留已有输出，请人工确认、继续输出或拆分任务。`;
}

export function formatTruncationProgressMessage(state: OutputTruncationState): string {
  if (state.phase === 'continuing') {
    return `输出达上限，自动续写中（第 ${state.continuationCount}/${state.maxContinuations} 次）...`;
  }
  return formatTruncationErrorMessage(state);
}

export class OutputTruncationGovernor {
  private readonly debounceMs: number;
  private readonly now: () => number;
  private readonly states = new Map<string, OutputTruncationState>();
  private readonly archiveBySession = new Map<string, string>();
  private readonly requestFinishHints = new Map<string, RequestFinishTruncationHint>();
  private readonly handledAnchors = new Map<string, string>();
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingCancelTokens = new Map<string, number>();
  private readonly inflightDeliveries = new Set<string>();
  private disposed = false;

  constructor(
    private readonly store: PmStore,
    options?: OutputTruncationGovernorOptions
  ) {
    this.debounceMs = options?.debounceMs ?? DEFAULT_CONTINUATION_DEBOUNCE_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  public getState(sessionId: string): OutputTruncationState | undefined {
    return this.states.get(sessionId);
  }

  public isContinuing(sessionId: string): boolean {
    const st = this.states.get(sessionId);
    return Boolean(st?.truncated && st.phase === 'continuing');
  }

  public isTruncated(sessionId: string): boolean {
    return Boolean(this.states.get(sessionId)?.truncated);
  }

  public isBlockedByTruncation(sessionId: string): boolean {
    const st = this.states.get(sessionId);
    return Boolean(st?.truncated && (st.phase === 'exhausted' || st.phase === 'paused'));
  }

  public observeRequestFinish(sessionId: string, payload: unknown): void {
    if (!sessionId || this.disposed) return;
    const hint = detectTruncationFromRequestFinish(payload, this.now());
    if (hint) {
      this.requestFinishHints.set(sessionId, hint);
      return;
    }
    const reasonKind = (payload as { readonly reason?: { readonly kind?: unknown } } | undefined)
      ?.reason?.kind;
    if (reasonKind === 'stop') {
      this.requestFinishHints.delete(sessionId);
    }
  }

  /**
   * Hydrate persisted truncation records from `meta.json` on startup/reload.
   * Seeds idempotency anchors so replaying historical `turn/end(max-tokens)` NEVER re-triggers continuation.
   * Downgrades interrupted `continuing` states from prior process runs to `paused` so restarts never auto-spam.
   */
  public hydrateFromMeta(archiveId: string, meta: PmMeta): void {
    const records = meta.sessionTruncations;
    if (!records) return;
    for (const [sessionId, persisted] of Object.entries(records)) {
      if (!persisted?.truncated) continue;
      this.archiveBySession.set(sessionId, archiveId);
      const anchor = buildAnchorKey(persisted.turn, persisted.turnEndSeq);
      if (anchor) {
        this.handledAnchors.set(sessionId, anchor);
      }
      if (!this.states.has(sessionId)) {
        const normalized: OutputTruncationState =
          persisted.phase === 'continuing'
            ? {
                ...persisted,
                phase: 'paused',
                pendingContinuation: false,
                updatedAt: new Date(this.now()).toISOString()
              }
            : { ...persisted, pendingContinuation: false };
        this.states.set(sessionId, normalized);
      }
    }
  }

  /**
   * Reconcile a live/rehydrated session's durable log on startup without firing automatic continuations.
   */
  public reconcileRehydratedSession(
    archiveId: string,
    sessionId: string,
    events: readonly HostSessionEvent[],
    maxContinuations: number
  ): OutputTruncationState | null {
    const detected = detectTruncationFromSessionEvents(events);
    if (!detected) {
      if (this.states.has(sessionId)) {
        this.clearSession(archiveId, sessionId);
      }
      return null;
    }
    const anchor = buildAnchorKey(detected.turn, detected.turnEndSeq);
    if (anchor) {
      this.handledAnchors.set(sessionId, anchor);
    }
    const existing = this.states.get(sessionId);
    if (existing && existing.truncated) {
      return existing;
    }
    const state: OutputTruncationState = {
      truncated: true,
      stopReason: detected.stopReason,
      source: detected.source,
      phase: 'paused',
      continuationCount: 0,
      maxContinuations,
      ...(detected.turn !== undefined ? { turn: detected.turn } : {}),
      ...(detected.turnEndSeq !== undefined ? { turnEndSeq: detected.turnEndSeq } : {}),
      ...(detected.outputTokens !== undefined ? { outputTokens: detected.outputTokens } : {}),
      ...(detected.maxOutputTokens !== undefined ? { maxOutputTokens: detected.maxOutputTokens } : {}),
      pendingContinuation: false,
      updatedAt: new Date(this.now()).toISOString()
    };
    this.states.set(sessionId, state);
    this.archiveBySession.set(sessionId, archiveId);
    return state;
  }

  private cancelPendingTimer(sessionId: string): void {
    const timer = this.pendingTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.pendingTimers.delete(sessionId);
    }
    this.pendingCancelTokens.set(sessionId, (this.pendingCancelTokens.get(sessionId) ?? 0) + 1);
  }

  private persistState(archiveId: string | undefined, sessionId: string, state: OutputTruncationState | null): void {
    const resolvedArchiveId = archiveId ?? this.archiveBySession.get(sessionId);
    if (!resolvedArchiveId) return;
    if (state) {
      this.archiveBySession.set(sessionId, resolvedArchiveId);
      this.store.upsertSessionTruncation(resolvedArchiveId, sessionId, state);
    } else {
      this.store.clearSessionTruncation(resolvedArchiveId, sessionId);
    }
  }

  /**
   * Called when a new turn starts on `sessionId`.
   * Preserves `continuing` counter when our own continuation turn begins; clears `exhausted`/`paused` on fresh run.
   */
  public onTurnStart(archiveId: string | undefined, sessionId: string): boolean {
    this.cancelPendingTimer(sessionId);
    this.requestFinishHints.delete(sessionId);
    const cur = this.states.get(sessionId);
    if (!cur) return false;
    if (cur.phase === 'continuing') {
      if (cur.pendingContinuation) {
        const next: OutputTruncationState = {
          ...cur,
          pendingContinuation: false,
          updatedAt: new Date(this.now()).toISOString()
        };
        this.states.set(sessionId, next);
        this.persistState(archiveId, sessionId, next);
        return true;
      }
      return false;
    }
    // User or PM started a brand-new turn after an exhausted/paused truncation: clear old badge.
    this.states.delete(sessionId);
    this.persistState(archiveId, sessionId, null);
    return true;
  }

  /**
   * Called when a human/PM followup arrives on `sessionId` (or inbox receives a non-auto-continue message).
   * Cancels any pending auto-continuation so we never compete with explicit user/PM input.
   */
  public onExternalFollowup(
    archiveId: string | undefined,
    sessionId: string,
    options?: { readonly sourceKind?: string; readonly text?: string }
  ): boolean {
    if (options?.sourceKind === AUTO_CONTINUE_SOURCE_KIND) return false;
    if (options?.text && isAutoContinuationPromptText(options.text)) return false;

    const hadPending = this.pendingTimers.has(sessionId);
    this.cancelPendingTimer(sessionId);
    const cur = this.states.get(sessionId);
    if (!cur && !hadPending) return false;

    // External user/PM followup supersedes any pending or exhausted truncation state.
    this.states.delete(sessionId);
    this.persistState(archiveId, sessionId, null);
    return true;
  }

  public clearSession(archiveId: string | undefined, sessionId: string): boolean {
    this.cancelPendingTimer(sessionId);
    this.requestFinishHints.delete(sessionId);
    this.inflightDeliveries.delete(sessionId);
    const existed = this.states.delete(sessionId);
    this.persistState(archiveId, sessionId, null);
    this.archiveBySession.delete(sessionId);
    return existed;
  }

  /**
   * Main state machine entry on DSH `session/event` `turn/end`.
   */
  public handleTurnEnd(params: HandleTurnEndTruncationParams): TurnEndTruncationOutcome {
    const { archiveId, sessionId, kind, ev } = params;
    const reasonKind = (ev.data?.['reason'] as { readonly kind?: unknown } | undefined)?.kind;

    let sessionEvents = params.events;
    if (!sessionEvents && params.session && typeof params.session.snapshotEvents === 'function') {
      try {
        sessionEvents = params.session.snapshotEvents();
      } catch {
        sessionEvents = undefined;
      }
    }

    const detected = detectTruncationFromTurnEnd(ev, {
      lastRequestFinish: this.requestFinishHints.get(sessionId),
      events: sessionEvents
    });
    this.requestFinishHints.delete(sessionId);

    if (!detected) {
      this.cancelPendingTimer(sessionId);
      const prev = this.states.get(sessionId);
      const wasContinuing = Boolean(prev?.truncated && prev.phase === 'continuing');
      if (prev) {
        this.states.delete(sessionId);
        this.persistState(archiveId, sessionId, null);
        params.onStateChanged?.(null);
      }
      if (reasonKind === 'completed') {
        return { action: 'completed', wasContinuing };
      }
      return { action: 'other_end' };
    }

    // Check idempotency anchor (memory + persisted meta) to prevent duplicate continuation on replay/restart.
    const anchorKey = buildAnchorKey(detected.turn, detected.turnEndSeq);
    const persistedRecord = this.store.getMetaByArchiveId(archiveId)?.sessionTruncations?.[sessionId];
    const persistedAnchor = persistedRecord
      ? buildAnchorKey(persistedRecord.turn, persistedRecord.turnEndSeq)
      : null;

    if (
      anchorKey !== null &&
      (this.handledAnchors.get(sessionId) === anchorKey || persistedAnchor === anchorKey)
    ) {
      const existing = this.states.get(sessionId) ?? persistedRecord;
      if (existing) {
        this.states.set(sessionId, existing);
        return { action: 'duplicate_ignored', state: existing };
      }
    }

    // If the durable log already has a newer user/message or turn/start after this turn/end, it's historical/superseded.
    if (hasNewerTurnOrUserAfterSeq(sessionEvents, detected.turnEndSeq)) {
      if (anchorKey) this.handledAnchors.set(sessionId, anchorKey);
      return { action: 'superseded_by_followup' };
    }

    if (anchorKey) {
      this.handledAnchors.set(sessionId, anchorKey);
    }

    const maxContinuations = Math.max(
      0,
      Math.min(MAX_ALLOWED_AUTO_CONTINUATIONS, Math.floor(params.maxContinuations))
    );
    const prev = this.states.get(sessionId) ?? persistedRecord;
    const prevCount = prev && prev.phase === 'continuing' ? prev.continuationCount : 0;
    const nowIso = new Date(this.now()).toISOString();

    if (maxContinuations === 0) {
      const pausedState: OutputTruncationState = {
        truncated: true,
        stopReason: detected.stopReason,
        source: detected.source,
        phase: 'paused',
        continuationCount: prevCount,
        maxContinuations: 0,
        ...(detected.turn !== undefined ? { turn: detected.turn } : {}),
        ...(detected.turnEndSeq !== undefined ? { turnEndSeq: detected.turnEndSeq } : {}),
        ...(detected.outputTokens !== undefined ? { outputTokens: detected.outputTokens } : {}),
        ...(detected.maxOutputTokens !== undefined ? { maxOutputTokens: detected.maxOutputTokens } : {}),
        pendingContinuation: false,
        updatedAt: nowIso
      };
      this.states.set(sessionId, pausedState);
      this.persistState(archiveId, sessionId, pausedState);
      params.onStateChanged?.(pausedState);
      params.onExhausted?.(pausedState);
      return { action: 'paused', state: pausedState };
    }

    if (prevCount >= maxContinuations) {
      const exhaustedState: OutputTruncationState = {
        truncated: true,
        stopReason: detected.stopReason,
        source: detected.source,
        phase: 'exhausted',
        continuationCount: prevCount,
        maxContinuations,
        ...(detected.turn !== undefined ? { turn: detected.turn } : {}),
        ...(detected.turnEndSeq !== undefined ? { turnEndSeq: detected.turnEndSeq } : {}),
        ...(detected.outputTokens !== undefined ? { outputTokens: detected.outputTokens } : {}),
        ...(detected.maxOutputTokens !== undefined ? { maxOutputTokens: detected.maxOutputTokens } : {}),
        pendingContinuation: false,
        updatedAt: nowIso
      };
      this.states.set(sessionId, exhaustedState);
      this.persistState(archiveId, sessionId, exhaustedState);
      params.onStateChanged?.(exhaustedState);
      params.onExhausted?.(exhaustedState);
      return { action: 'exhausted', state: exhaustedState };
    }

    // Do not compete if a user/PM followup is already queued on this session.
    if (params.hasQueuedFollowup?.()) {
      this.cancelPendingTimer(sessionId);
      this.states.delete(sessionId);
      this.persistState(archiveId, sessionId, null);
      params.onStateChanged?.(null);
      return { action: 'deferred_to_followup' };
    }

    const nextCount = prevCount + 1;
    const continuingState: OutputTruncationState = {
      truncated: true,
      stopReason: detected.stopReason,
      source: detected.source,
      phase: 'continuing',
      continuationCount: nextCount,
      maxContinuations,
      ...(detected.turn !== undefined ? { turn: detected.turn } : {}),
      ...(detected.turnEndSeq !== undefined ? { turnEndSeq: detected.turnEndSeq } : {}),
      ...(detected.outputTokens !== undefined ? { outputTokens: detected.outputTokens } : {}),
      ...(detected.maxOutputTokens !== undefined ? { maxOutputTokens: detected.maxOutputTokens } : {}),
      pendingContinuation: true,
      updatedAt: nowIso
    };
    this.states.set(sessionId, continuingState);
    this.persistState(archiveId, sessionId, continuingState);
    params.onStateChanged?.(continuingState);

    this.scheduleContinuationDispatch({
      archiveId,
      sessionId,
      kind,
      state: continuingState,
      contextRatio: params.contextRatio,
      isSessionRunning: params.isSessionRunning,
      hasQueuedFollowup: params.hasQueuedFollowup,
      deliverContinuation: params.deliverContinuation,
      onStateChanged: params.onStateChanged,
      onExhausted: params.onExhausted
    });

    return { action: 'continuing', state: continuingState };
  }

  private scheduleContinuationDispatch(params: {
    readonly archiveId: string;
    readonly sessionId: string;
    readonly kind: TruncationSessionKind;
    readonly state: OutputTruncationState;
    readonly contextRatio?: number;
    readonly isSessionRunning: () => boolean;
    readonly hasQueuedFollowup?: () => boolean;
    readonly deliverContinuation: (ctx: AutoContinuationDeliveryContext) => Promise<boolean>;
    readonly onStateChanged?: (state: OutputTruncationState | null) => void;
    readonly onExhausted?: (state: OutputTruncationState) => void;
  }): void {
    const { archiveId, sessionId, kind, state } = params;
    this.cancelPendingTimer(sessionId);
    const token = this.pendingCancelTokens.get(sessionId) ?? 0;

    const executeDelivery = async (): Promise<void> => {
      if (this.disposed) return;
      if ((this.pendingCancelTokens.get(sessionId) ?? 0) !== token) return;
      if (this.inflightDeliveries.has(sessionId)) return;

      const latest = this.states.get(sessionId);
      if (!latest || latest.phase !== 'continuing') return;

      // Never collide with a queued or active external followup.
      if (params.hasQueuedFollowup?.() || params.isSessionRunning()) {
        // Wait once more only if the agent is still momentarily settling from turn/end -> idle,
        // or yield if a new turn/followup has claimed it.
        if (params.hasQueuedFollowup?.()) {
          this.states.delete(sessionId);
          this.persistState(archiveId, sessionId, null);
          params.onStateChanged?.(null);
          return;
        }
      }

      this.inflightDeliveries.add(sessionId);
      try {
        const promptText = buildAutoContinuationPrompt({
          kind,
          attempt: state.continuationCount,
          maxContinuations: state.maxContinuations,
          contextRatio: params.contextRatio
        });
        const summary = `自动续写被截断输出（第 ${state.continuationCount}/${state.maxContinuations} 次）`;
        const delivered = await params.deliverContinuation({
          archiveId,
          sessionId,
          kind,
          promptText,
          summary,
          state
        });
        if (this.disposed) return;
        if ((this.pendingCancelTokens.get(sessionId) ?? 0) !== token) return;

        if (!delivered) {
          const failedState: OutputTruncationState = {
            ...state,
            phase: 'exhausted',
            pendingContinuation: false,
            updatedAt: new Date(this.now()).toISOString()
          };
          this.states.set(sessionId, failedState);
          this.persistState(archiveId, sessionId, failedState);
          params.onStateChanged?.(failedState);
          params.onExhausted?.(failedState);
          return;
        }

        const activeState: OutputTruncationState = {
          ...state,
          pendingContinuation: false,
          updatedAt: new Date(this.now()).toISOString()
        };
        if (this.states.get(sessionId)?.phase === 'continuing') {
          this.states.set(sessionId, activeState);
          this.persistState(archiveId, sessionId, activeState);
          params.onStateChanged?.(activeState);
        }
      } catch {
        if (this.disposed) return;
        if ((this.pendingCancelTokens.get(sessionId) ?? 0) !== token) return;
        const failedState: OutputTruncationState = {
          ...state,
          phase: 'exhausted',
          pendingContinuation: false,
          updatedAt: new Date(this.now()).toISOString()
        };
        this.states.set(sessionId, failedState);
        this.persistState(archiveId, sessionId, failedState);
        params.onStateChanged?.(failedState);
        params.onExhausted?.(failedState);
      } finally {
        this.inflightDeliveries.delete(sessionId);
      }
    };

    const timer = setTimeout(() => {
      this.pendingTimers.delete(sessionId);
      void executeDelivery();
    }, this.debounceMs);
    (timer as { unref?: () => void }).unref?.();
    this.pendingTimers.set(sessionId, timer);
  }

  public dispose(): void {
    this.disposed = true;
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.inflightDeliveries.clear();
  }
}
