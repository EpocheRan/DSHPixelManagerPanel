import { randomUUID } from 'node:crypto';
import type {
  PmMessageDeliveryMode,
  PmMessageEnvelope,
  PmMessageOrigin,
  PmMessagePriority,
  PmMessageTopic
} from '../contracts/office-panel.schema.js';
import { ResourceGovernor, TOKEN_BUDGET_DEFAULTS } from './resource-governor.js';

export const MAX_LEDGER_ENVELOPES_PER_ARCHIVE = 40;
export const DEFAULT_COALESCE_WINDOW_MS = 4_000;
export const MAX_DELIVERY_RETRIES = 2;

export interface IngestMessageInput {
  readonly archiveId: string;
  readonly workspaceId: string;
  readonly topic: PmMessageTopic;
  readonly origin: PmMessageOrigin;
  readonly directOverrideNotify?: 'cc_only' | 'brief_summary';
  readonly sessionId?: string;
  readonly title: string;
  readonly summary: string;
  readonly detailText?: string;
  /** Optional safety-critical notice text preserved verbatim for urgent truncation halts. */
  readonly urgentNoticeText?: string;
  readonly worktreeBranch?: string;
  readonly deliverableNames?: readonly string[];
  readonly errorMsg?: string;
}

export interface MessageWakeBatch {
  readonly archiveId: string;
  readonly workspaceId: string;
  readonly envelopes: readonly PmMessageEnvelope[];
  readonly summary: string;
  readonly messageText: string;
}

export interface ReadMessageDetailResult {
  readonly ok: boolean;
  readonly code?: 'NOT_FOUND' | 'BUDGET_EXCEEDED';
  readonly error?: string;
  readonly envelope?: PmMessageEnvelope;
  readonly detailText?: string;
}

export interface MessageEngineOptions {
  readonly resourceGovernor: ResourceGovernor;
  readonly coalesceWindowMs?: number;
  /**
   * - 'window': defer normal wakeups by `coalesceWindowMs` to batch from the first item.
   * - 'burst': fire the first wakeup immediately (0ms latency), and coalesce subsequent
   *   burst arrivals within `coalesceWindowMs` of the previous flush.
   */
  readonly coalesceMode?: 'window' | 'burst';
  readonly hasOtherActiveWorkers?: (archiveId: string) => boolean;
  readonly persistConsumedRev?: (archiveId: string, rev: number) => void;
  readonly persistPendingEnvelopes?: (archiveId: string, envelopes: readonly PmMessageEnvelope[]) => void;
  readonly onWakePm?: (batch: MessageWakeBatch) => Promise<boolean>;
  readonly onChanged?: (archiveId: string) => void;
}

interface ArchiveLedgerState {
  nextRev: number;
  lastConsumedRev: number;
  lastFlushAtMs: number;
  workspaceId: string;
  readonly envelopes: PmMessageEnvelope[];
  coalesceTimer: ReturnType<typeof setTimeout> | null;
  flushing: boolean;
}

function resolvePriority(topic: PmMessageTopic): PmMessagePriority {
  if (topic === 'worker_error' || topic === 'worker_truncated' || topic === 'branch_blocked') {
    return 'urgent';
  }
  if (topic === 'branch_merged') {
    return 'low';
  }
  return 'normal';
}

function topicShortLabel(topic: PmMessageTopic): string {
  switch (topic) {
    case 'worker_done':
      return '任务完工';
    case 'qa_done':
      return '调研完成';
    case 'worker_error':
      return '执行异常';
    case 'worker_truncated':
      return '输出截断';
    case 'branch_merged':
      return '已静默合并';
    case 'branch_blocked':
      return '合并受阻';
    case 'direct_override_done':
      return '直聊更新';
  }
}

/**
 * Structured PM message engine:
 * - Bounded 40-item ledger per project archive with monotonic rev
 * - Urgent bypass (0ms) & normal 4s coalescing window to avoid waking PM 3x in 4 seconds
 * - Direct user override (`cc_only`) silent CC without redundant PM wakeup
 * - Three-state ACK (`pending -> delivered -> consumed` + rollback & `dead_letter`)
 * - Whitelisted detail pull with strict per-turn token budget
 */
export class MessageEngine {
  private readonly archives = new Map<string, ArchiveLedgerState>();
  private readonly urgentNoticeOverrides = new Map<string, string>();
  private readonly resourceGovernor: ResourceGovernor;
  private readonly coalesceWindowMs: number;
  private readonly coalesceMode: 'window' | 'burst';
  private readonly hasOtherActiveWorkers?: (archiveId: string) => boolean;
  private readonly persistConsumedRev?: (archiveId: string, rev: number) => void;
  private readonly persistPendingEnvelopes?: (archiveId: string, envelopes: readonly PmMessageEnvelope[]) => void;
  private readonly onWakePm?: (batch: MessageWakeBatch) => Promise<boolean>;
  private readonly onChanged?: (archiveId: string) => void;
  private disposed = false;

  constructor(options: MessageEngineOptions) {
    this.resourceGovernor = options.resourceGovernor;
    this.coalesceWindowMs = Math.max(0, options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS);
    this.coalesceMode = options.coalesceMode ?? 'window';
    this.hasOtherActiveWorkers = options.hasOtherActiveWorkers;
    this.persistConsumedRev = options.persistConsumedRev;
    this.persistPendingEnvelopes = options.persistPendingEnvelopes;
    this.onWakePm = options.onWakePm;
    this.onChanged = options.onChanged;
  }

  public hydrateConsumedRev(archiveId: string, consumedRev: number, workspaceId = ''): void {
    const state = this.ensureArchive(archiveId, workspaceId);
    const safeRev = Math.max(0, Math.floor(consumedRev || 0));
    if (safeRev > state.lastConsumedRev) {
      state.lastConsumedRev = safeRev;
    }
    if (safeRev >= state.nextRev) {
      state.nextRev = safeRev + 1;
    }
  }

  /**
   * Rehydrates unconsumed envelopes persisted before a host/plugin restart or hot-reload.
   * Any previously `delivered` envelope is reset to `pending` so interrupted wakeups can replay safely.
   */
  public hydratePendingEnvelopes(
    archiveId: string,
    envelopes: readonly PmMessageEnvelope[],
    workspaceId = ''
  ): number {
    if (!Array.isArray(envelopes) || envelopes.length === 0) return 0;
    const state = this.ensureArchive(archiveId, workspaceId);
    if (workspaceId) state.workspaceId = workspaceId;
    const existingIds = new Set(state.envelopes.map((e) => e.id));
    let added = 0;
    for (const raw of envelopes) {
      if (!raw || existingIds.has(raw.id)) continue;
      if (raw.ackState !== 'pending' && raw.ackState !== 'delivered') continue;
      if (raw.rev <= state.lastConsumedRev) continue;
      const restored: PmMessageEnvelope = {
        ...raw,
        ackState: 'pending'
      };
      state.envelopes.push(restored);
      existingIds.add(restored.id);
      if (restored.rev >= state.nextRev) {
        state.nextRev = restored.rev + 1;
      }
      added += 1;
    }
    if (added > 0) {
      state.envelopes.sort((a, b) => b.rev - a.rev);
      if (state.envelopes.length > MAX_LEDGER_ENVELOPES_PER_ARCHIVE) {
        state.envelopes.splice(MAX_LEDGER_ENVELOPES_PER_ARCHIVE);
      }
    }
    return added;
  }

  public replayPendingWakeups(archiveId?: string): void {
    if (this.disposed) return;
    const targets = archiveId ? [archiveId] : [...this.archives.keys()];
    for (const aid of targets) {
      const state = this.archives.get(aid);
      if (!state) continue;
      const hasPendingWake = state.envelopes.some(
        (e) => e.deliveryMode === 'wake_pm' && e.ackState === 'pending'
      );
      if (hasPendingWake) {
        void this.flushPendingWakeups(aid);
      }
    }
  }

  public getLastConsumedRev(archiveId: string): number {
    return this.archives.get(archiveId)?.lastConsumedRev ?? 0;
  }

  public ingest(input: IngestMessageInput): PmMessageEnvelope {
    const state = this.ensureArchive(input.archiveId, input.workspaceId);
    if (input.workspaceId) {
      state.workspaceId = input.workspaceId;
    }
    const priority = resolvePriority(input.topic);
    const isDirectCcOnly =
      input.origin === 'user_direct' &&
      priority !== 'urgent' &&
      (input.directOverrideNotify ?? 'cc_only') === 'cc_only';
    const deliveryMode: PmMessageDeliveryMode = isDirectCcOnly ? 'cc_only' : 'wake_pm';

    const cleanTitle = input.title.replace(/\s+/g, ' ').trim().slice(0, 48) || topicShortLabel(input.topic);
    const cleanSummary = this.resourceGovernor.clipWithSavings(
      input.archiveId,
      input.summary.replace(/\s+/g, ' ').trim() || cleanTitle,
      TOKEN_BUDGET_DEFAULTS.maxShortCardChars
    );
    const rawDetail = (input.detailText ?? '').trim();
    const detailPreview = rawDetail
      ? this.resourceGovernor.clipWithSavings(
          input.archiveId,
          rawDetail,
          TOKEN_BUDGET_DEFAULTS.maxDetailPullChars
        )
      : undefined;
    if (rawDetail.length > cleanSummary.length) {
      this.resourceGovernor.recordTokenSavings(input.archiveId, rawDetail.length - cleanSummary.length);
    }

    const rev = state.nextRev++;
    const envelope: PmMessageEnvelope = {
      id: `msg_${rev}_${randomUUID().slice(0, 6)}`,
      rev,
      archiveId: input.archiveId,
      topic: input.topic,
      priority,
      deliveryMode,
      ackState: 'pending',
      origin: input.origin,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      title: cleanTitle,
      summary: cleanSummary,
      ...(detailPreview ? { detailPreview } : {}),
      ...(input.worktreeBranch ? { worktreeBranch: input.worktreeBranch } : {}),
      ...(input.deliverableNames && input.deliverableNames.length > 0
        ? { deliverableNames: input.deliverableNames.slice(0, 6) }
        : {}),
      ...(input.errorMsg ? { errorMsg: input.errorMsg.slice(0, 240) } : {}),
      createdAt: new Date().toISOString(),
      retryCount: 0
    };

    state.envelopes.unshift(envelope);
    if (state.envelopes.length > MAX_LEDGER_ENVELOPES_PER_ARCHIVE) {
      const dropped = state.envelopes.splice(MAX_LEDGER_ENVELOPES_PER_ARCHIVE);
      for (const old of dropped) {
        this.urgentNoticeOverrides.delete(old.id);
      }
    }
    if (input.urgentNoticeText && priority === 'urgent') {
      this.urgentNoticeOverrides.set(envelope.id, input.urgentNoticeText);
      this.resourceGovernor.pruneMapLru(this.urgentNoticeOverrides, 64);
    }

    if (deliveryMode === 'wake_pm') {
      const withinBurstWindow =
        this.coalesceMode === 'burst' &&
        state.lastFlushAtMs > 0 &&
        Date.now() - state.lastFlushAtMs < this.coalesceWindowMs;
      const shouldFlushImmediately =
        priority === 'urgent' ||
        this.coalesceWindowMs === 0 ||
        (this.coalesceMode === 'burst' && !withinBurstWindow) ||
        (this.coalesceMode === 'window' &&
          this.hasOtherActiveWorkers !== undefined &&
          !this.hasOtherActiveWorkers(input.archiveId));
      if (shouldFlushImmediately) {
        this.clearCoalesceTimer(state);
        void this.flushPendingWakeups(input.archiveId);
      } else {
        this.scheduleCoalescedFlush(input.archiveId, state);
      }
    } else {
      // cc_only saves a redundant LLM wakeup turn for user-direct edits
      this.resourceGovernor.recordTokenSavings(input.archiveId, 450);
    }

    this.syncPendingEnvelopes(input.archiveId);
    this.onChanged?.(input.archiveId);
    return envelope;
  }

  public async flushPendingWakeups(archiveId: string): Promise<boolean> {
    if (this.disposed) return false;
    const state = this.archives.get(archiveId);
    if (!state || state.flushing) return false;
    this.clearCoalesceTimer(state);

    const pending = state.envelopes
      .filter((e) => e.deliveryMode === 'wake_pm' && e.ackState === 'pending')
      .sort((a, b) => a.rev - b.rev);
    if (pending.length === 0) return false;

    state.flushing = true;
    state.lastFlushAtMs = Date.now();
    const nowIso = new Date().toISOString();
    const deliveredSnapshots: PmMessageEnvelope[] = [];
    for (const env of pending) {
      const idx = state.envelopes.findIndex((item) => item.id === env.id);
      if (idx >= 0) {
        const updated: PmMessageEnvelope = {
          ...env,
          ackState: 'delivered',
          deliveredAt: nowIso
        };
        state.envelopes[idx] = updated;
        deliveredSnapshots.push(updated);
      }
    }

    if (deliveredSnapshots.length > 1) {
      // Coalescing N wakes into 1 batch saves ~(N-1) wakeup roundtrips
      this.resourceGovernor.recordTokenSavings(archiveId, (deliveredSnapshots.length - 1) * 600);
    }

    const batch = this.formatWakeBatch(archiveId, state.workspaceId, deliveredSnapshots);
    this.syncPendingEnvelopes(archiveId);
    this.onChanged?.(archiveId);

    try {
      const ok = this.onWakePm ? await this.onWakePm(batch) : true;
      if (!ok) {
        this.revertDeliveredBatch(state, deliveredSnapshots);
        this.syncPendingEnvelopes(archiveId);
        this.onChanged?.(archiveId);
        return false;
      }
      return true;
    } catch {
      this.revertDeliveredBatch(state, deliveredSnapshots);
      this.syncPendingEnvelopes(archiveId);
      this.onChanged?.(archiveId);
      return false;
    } finally {
      state.flushing = false;
    }
  }

  /**
   * Advances delivered + cc_only pending envelopes to `consumed` when PM finishes a turn cleanly,
   * or rolls delivered envelopes back to `pending` / `dead_letter` on turn error so nothing is lost.
   */
  public onPmTurnSettled(archiveId: string, succeeded: boolean): number {
    const state = this.archives.get(archiveId);
    if (!state) return 0;

    if (!succeeded) {
      const delivered = state.envelopes.filter((e) => e.ackState === 'delivered');
      if (delivered.length === 0) return 0;
      this.revertDeliveredBatch(state, delivered);
      this.syncPendingEnvelopes(archiveId);
      this.onChanged?.(archiveId);
      return 0;
    }

    const nowIso = new Date().toISOString();
    let maxConsumedRev = state.lastConsumedRev;
    let consumedCount = 0;
    for (let i = 0; i < state.envelopes.length; i += 1) {
      const env = state.envelopes[i];
      if (!env) continue;
      if (
        env.ackState === 'delivered' ||
        (env.deliveryMode === 'cc_only' && env.ackState === 'pending')
      ) {
        state.envelopes[i] = {
          ...env,
          ackState: 'consumed',
          consumedAt: nowIso
        };
        if (env.rev > maxConsumedRev) {
          maxConsumedRev = env.rev;
        }
        consumedCount += 1;
      }
    }

    if (maxConsumedRev > state.lastConsumedRev) {
      state.lastConsumedRev = maxConsumedRev;
      this.persistConsumedRev?.(archiveId, maxConsumedRev);
    }
    if (consumedCount > 0) {
      this.syncPendingEnvelopes(archiveId);
      this.onChanged?.(archiveId);
    }
    return consumedCount;
  }

  /**
   * Compact anti-amnesia digest of unconsumed messages (including `cc_only` direct user edits)
   * shared by BOTH native `systemPrompt.section` and external bridge proxy injections.
   */
  public buildUnconsumedDigest(
    archiveId: string,
    maxChars = TOKEN_BUDGET_DEFAULTS.maxUnconsumedSummaryChars
  ): string {
    const state = this.archives.get(archiveId);
    if (!state) return '';
    const unconsumed = state.envelopes
      .filter((e) => e.ackState === 'pending' || e.ackState === 'delivered')
      .sort((a, b) => a.rev - b.rev);
    if (unconsumed.length === 0) return '';

    const lines = ['未消费任务账本（可凭 messageId 调 read_message_detail 按需查详情）：'];
    for (const env of unconsumed.slice(-5)) {
      const tag = env.origin === 'user_direct' ? '老板直聊抄送' : topicShortLabel(env.topic);
      lines.push(`- [${tag}] id=${env.id} 「${env.title}」：${env.summary.slice(0, 56)}`);
    }
    const raw = lines.join('\n');
    return raw.length <= maxChars ? raw : `${raw.slice(0, Math.max(24, maxChars - 1))}…`;
  }

  public hasSettledMessage(archiveId: string, messageId: string): boolean {
    if (!messageId) return false;
    const state = this.archives.get(archiveId);
    if (!state) return false;
    return state.envelopes.some((e) => e.id === messageId);
  }

  public readMessageDetail(
    archiveId: string,
    messageId: string,
    turnKey: string
  ): ReadMessageDetailResult {
    const state = this.archives.get(archiveId);
    const envelope = state?.envelopes.find((e) => e.id === messageId);
    if (!envelope) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: `未找到已完结消息记录 ${messageId}`
      };
    }
    if (!this.resourceGovernor.tryConsumeDetailReadBudget(archiveId, turnKey, messageId)) {
      return {
        ok: false,
        code: 'BUDGET_EXCEEDED',
        error: `本轮已读取过消息 ${messageId}，请直接基于已获取详情作答（同轮同单限读 1 次）。`
      };
    }
    const detail = this.resourceGovernor.clipWithSavings(
      archiveId,
      envelope.detailPreview || envelope.summary,
      TOKEN_BUDGET_DEFAULTS.maxDetailPullChars
    );
    return {
      ok: true,
      envelope,
      detailText: detail
    };
  }

  public listEnvelopes(archiveId: string, limit = 20): PmMessageEnvelope[] {
    const state = this.archives.get(archiveId);
    if (!state) return [];
    return state.envelopes.slice(0, Math.max(1, limit));
  }

  public countPending(archiveId: string): number {
    const state = this.archives.get(archiveId);
    if (!state) return 0;
    return state.envelopes.filter((e) => e.ackState === 'pending' || e.ackState === 'delivered').length;
  }

  /**
   * Drop every ledger envelope of one session (used by PM stop/revoke). Pending or delivered
   * envelopes of that session can no longer wake the PM, so no stale report is replayed later.
   */
  public dropSessionEnvelopes(archiveId: string, sessionId: string): number {
    if (!sessionId) return 0;
    const state = this.archives.get(archiveId);
    if (!state) return 0;
    let removed = 0;
    for (let i = state.envelopes.length - 1; i >= 0; i -= 1) {
      const env = state.envelopes[i];
      if (!env || env.sessionId !== sessionId) continue;
      this.urgentNoticeOverrides.delete(env.id);
      state.envelopes.splice(i, 1);
      removed += 1;
    }
    if (removed === 0) return 0;
    this.syncPendingEnvelopes(archiveId);
    this.onChanged?.(archiveId);
    return removed;
  }

  public dispose(): void {
    this.disposed = true;
    for (const state of this.archives.values()) {
      this.clearCoalesceTimer(state);
    }
    this.archives.clear();
  }

  private ensureArchive(archiveId: string, workspaceId: string): ArchiveLedgerState {
    let state = this.archives.get(archiveId);
    if (!state) {
      state = {
        nextRev: 1,
        lastConsumedRev: 0,
        lastFlushAtMs: 0,
        workspaceId,
        envelopes: [],
        coalesceTimer: null,
        flushing: false
      };
      this.archives.set(archiveId, state);
    }
    return state;
  }

  private scheduleCoalescedFlush(archiveId: string, state: ArchiveLedgerState): void {
    if (state.coalesceTimer !== null) return;
    state.coalesceTimer = setTimeout(() => {
      state.coalesceTimer = null;
      void this.flushPendingWakeups(archiveId);
    }, this.coalesceWindowMs);
    state.coalesceTimer.unref?.();
  }

  private clearCoalesceTimer(state: ArchiveLedgerState): void {
    if (state.coalesceTimer !== null) {
      clearTimeout(state.coalesceTimer);
      state.coalesceTimer = null;
    }
  }

  private syncPendingEnvelopes(archiveId: string): void {
    if (!this.persistPendingEnvelopes) return;
    const state = this.archives.get(archiveId);
    if (!state) return;
    const unconsumed = state.envelopes
      .filter((e) => e.ackState === 'pending' || e.ackState === 'delivered')
      .slice(0, 20);
    try {
      this.persistPendingEnvelopes(archiveId, unconsumed);
    } catch {
      // Best-effort persistence must never interrupt message flow
    }
  }

  private revertDeliveredBatch(state: ArchiveLedgerState, delivered: readonly PmMessageEnvelope[]): void {
    const ids = new Set(delivered.map((d) => d.id));
    for (let i = 0; i < state.envelopes.length; i += 1) {
      const env = state.envelopes[i];
      if (!env || !ids.has(env.id)) continue;
      const nextRetry = env.retryCount + 1;
      state.envelopes[i] = {
        ...env,
        retryCount: nextRetry,
        ackState: nextRetry > MAX_DELIVERY_RETRIES ? 'dead_letter' : 'pending'
      };
    }
  }

  private formatWakeBatch(
    archiveId: string,
    workspaceId: string,
    envelopes: readonly PmMessageEnvelope[]
  ): MessageWakeBatch {
    if (envelopes.length === 1) {
      const env = envelopes[0]!;
      const label = topicShortLabel(env.topic);
      const urgentOverride = this.urgentNoticeOverrides.get(env.id);
      if (urgentOverride) {
        return {
          archiveId,
          workspaceId,
          envelopes,
          summary: `${label}「${env.title}」`,
          messageText: urgentOverride
        };
      }
      const deliv =
        env.deliverableNames && env.deliverableNames.length > 0
          ? ` 产物:${env.deliverableNames.slice(0, 3).join('、')}`
          : '';
      const rawCard = `${label}「${env.title}」(${env.id})：${env.summary}${deliv}。需详情可调 read_message_detail。`;
      const messageText = this.resourceGovernor.clipWithSavings(
        archiveId,
        rawCard,
        TOKEN_BUDGET_DEFAULTS.maxShortCardChars
      );
      return {
        archiveId,
        workspaceId,
        envelopes,
        summary: `${label}「${env.title}」`,
        messageText
      };
    }

    const header = `批次任务更新（共 ${envelopes.length} 项，请一次汇总并决定下一步）：`;
    const items = envelopes.map((env, idx) => {
      const label = topicShortLabel(env.topic);
      return `${idx + 1}.[${label}]「${env.title}」(${env.id}) ${env.summary.slice(0, 64)}`;
    });
    const rawBatch = `${header}\n${items.join('\n')}`;
    const messageText = this.resourceGovernor.clipWithSavings(
      archiveId,
      rawBatch,
      TOKEN_BUDGET_DEFAULTS.maxCoalescedBatchChars
    );
    return {
      archiveId,
      workspaceId,
      envelopes,
      summary: `批次任务更新（${envelopes.length} 项）`,
      messageText
    };
  }
}
