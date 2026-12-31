import type { ResourceSnapshotSummary } from '../contracts/office-panel.schema.js';

export type DispatchPriority = 'p0_rescue' | 'p1_task' | 'p2_background';

const PRIORITY_RANK: Readonly<Record<DispatchPriority, number>> = {
  p0_rescue: 0,
  p1_task: 1,
  p2_background: 2
};

export const TOKEN_BUDGET_DEFAULTS = Object.freeze({
  maxShortCardChars: 180,
  maxCoalescedBatchChars: 360,
  maxDetailPullChars: 600,
  maxUnconsumedSummaryChars: 320,
  maxContractDiffChars: 650,
  maxWorkerContractPackChars: 500,
  defaultMaxConcurrentDesks: 6
});

interface QueuedDispatchEntry {
  readonly priority: DispatchPriority;
  readonly seq: number;
  readonly run: () => void;
}

export interface PendingDispatchRecord<T = unknown> {
  readonly queueId: string;
  readonly priority: DispatchPriority;
  readonly seq: number;
  readonly queuedAt: string;
  readonly payload: T;
}

const MAX_PENDING_DISPATCHES_PER_ARCHIVE = 32;

/**
 * Unified runtime resource governor for PM studio kernel:
 * - Serial branch-merge & contract-write mutexes per project archive
 * - Idempotent dispatch dedup locks & user direct-override locks
 * - Priority dispatch queue with concurrency backpressure
 * - Token budget guard (clippers, savings accounting, per-turn single-read budget)
 * - Bounded LRU pruning helpers for memory safety
 */
export class ResourceGovernor {
  private readonly branchMergeChains = new Map<string, Promise<void>>();
  private readonly activeMergeLocks = new Map<string, number>();
  private readonly contractWriteChains = new Map<string, Promise<void>>();
  private readonly dispatchLocks = new Map<string, number>();
  private readonly userDirectSessions = new Map<string, Set<string>>();

  private readonly activeDispatches = new Map<string, number>();
  private readonly dispatchQueues = new Map<string, QueuedDispatchEntry[]>();
  private readonly pendingDispatches = new Map<string, PendingDispatchRecord<unknown>[]>();
  private queueSeq = 0;

  private readonly tokenSavedChars = new Map<string, number>();
  private readonly detailReadBudget = new Map<string, Set<string>>();

  /**
   * Serializes git merge + worktree cleanup operations per archive so concurrent
   * workers finishing together never collide on `.git/index.lock` or main checkout.
   */
  public async withBranchMergeLock<T>(archiveId: string, fn: () => Promise<T>): Promise<T> {
    return this.runInSerialChain(this.branchMergeChains, archiveId, async () => {
      this.activeMergeLocks.set(archiveId, (this.activeMergeLocks.get(archiveId) ?? 0) + 1);
      try {
        return await fn();
      } finally {
        const next = Math.max(0, (this.activeMergeLocks.get(archiveId) ?? 1) - 1);
        if (next === 0) {
          this.activeMergeLocks.delete(archiveId);
        } else {
          this.activeMergeLocks.set(archiveId, next);
        }
      }
    });
  }

  public async withContractWriteLock<T>(archiveId: string, fn: () => Promise<T>): Promise<T> {
    return this.runInSerialChain(this.contractWriteChains, archiveId, fn);
  }

  public tryAcquireDispatchLock(key: string, ttlMs = 15_000, nowMs = Date.now()): boolean {
    const existing = this.dispatchLocks.get(key);
    if (existing !== undefined && existing > nowMs) {
      return false;
    }
    this.dispatchLocks.set(key, nowMs + Math.max(100, ttlMs));
    this.pruneMapLru(this.dispatchLocks, 512);
    return true;
  }

  public releaseDispatchLock(key: string): void {
    this.dispatchLocks.delete(key);
  }

  public markUserDirectActive(archiveId: string, sessionId: string): void {
    let set = this.userDirectSessions.get(archiveId);
    if (!set) {
      set = new Set<string>();
      this.userDirectSessions.set(archiveId, set);
    }
    set.add(sessionId);
  }

  public clearUserDirectActive(archiveId: string, sessionId: string): void {
    const set = this.userDirectSessions.get(archiveId);
    if (!set) return;
    set.delete(sessionId);
    if (set.size === 0) {
      this.userDirectSessions.delete(archiveId);
    }
  }

  public isUserDirectActive(archiveId: string, sessionId: string): boolean {
    return this.userDirectSessions.get(archiveId)?.has(sessionId) === true;
  }

  public countUserDirectActive(archiveId: string): number {
    return this.userDirectSessions.get(archiveId)?.size ?? 0;
  }

  public async scheduleWithConcurrency<T>(
    archiveId: string,
    priority: DispatchPriority,
    maxConcurrent: number,
    fn: () => Promise<T>
  ): Promise<T> {
    const cap = Math.max(1, Math.min(12, Math.round(maxConcurrent || TOKEN_BUDGET_DEFAULTS.defaultMaxConcurrentDesks)));
    const active = this.activeDispatches.get(archiveId) ?? 0;
    if (active >= cap) {
      await new Promise<void>((resolve) => {
        let queue = this.dispatchQueues.get(archiveId);
        if (!queue) {
          queue = [];
          this.dispatchQueues.set(archiveId, queue);
        }
        queue.push({ priority, seq: ++this.queueSeq, run: resolve });
        queue.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.seq - b.seq);
      });
    }
    this.activeDispatches.set(archiveId, (this.activeDispatches.get(archiveId) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const remaining = Math.max(0, (this.activeDispatches.get(archiveId) ?? 1) - 1);
      if (remaining === 0) {
        this.activeDispatches.delete(archiveId);
      } else {
        this.activeDispatches.set(archiveId, remaining);
      }
      const queue = this.dispatchQueues.get(archiveId);
      if (queue && queue.length > 0) {
        const nextEntry = queue.shift();
        if (queue.length === 0) {
          this.dispatchQueues.delete(archiveId);
        }
        nextEntry?.run();
      }
    }
  }

  public clipWithSavings(archiveId: string, text: string, maxChars: number): string {
    const normalized = text.trim();
    if (normalized.length <= maxChars) return normalized;
    const clipped = `${normalized.slice(0, Math.max(16, maxChars - 1))}…`;
    this.recordTokenSavings(archiveId, normalized.length - clipped.length);
    return clipped;
  }

  public recordTokenSavings(archiveId: string, savedChars: number): void {
    if (!Number.isFinite(savedChars) || savedChars <= 0) return;
    const next = (this.tokenSavedChars.get(archiveId) ?? 0) + Math.round(savedChars);
    this.tokenSavedChars.set(archiveId, next);
  }

  public getTokenSavedChars(archiveId: string): number {
    return this.tokenSavedChars.get(archiveId) ?? 0;
  }

  /**
   * Enforces max 1 detail pull per (turnKey, messageId) so PM cannot amplify
   * context usage by repeatedly reading the same settled envelope in one turn.
   */
  public tryConsumeDetailReadBudget(archiveId: string, turnKey: string, messageId: string): boolean {
    const bucketKey = `${archiveId}:${turnKey || 'default'}`;
    let seen = this.detailReadBudget.get(bucketKey);
    if (!seen) {
      seen = new Set<string>();
      this.detailReadBudget.set(bucketKey, seen);
      this.pruneMapLru(this.detailReadBudget, 128);
    }
    if (seen.has(messageId)) {
      return false;
    }
    seen.add(messageId);
    return true;
  }

  public getActiveMergeLockCount(archiveId: string): number {
    return this.activeMergeLocks.get(archiveId) ?? 0;
  }

  public getQueuedDispatchCount(archiveId: string): number {
    return (
      (this.dispatchQueues.get(archiveId)?.length ?? 0) +
      (this.pendingDispatches.get(archiveId)?.length ?? 0)
    );
  }

  /**
   * Non-blocking priority queue for overflow `dispatch_desk` requests so PM's tool call
   * returns immediately (`queued: true`) and Host drains automatically when a desk settles.
   */
  public enqueuePendingDispatch<T>(
    archiveId: string,
    priority: DispatchPriority,
    payload: T
  ): { readonly queueId: string; readonly position: number; readonly queueLength: number } {
    let queue = this.pendingDispatches.get(archiveId);
    if (!queue) {
      queue = [];
      this.pendingDispatches.set(archiveId, queue);
    }
    if (queue.length >= MAX_PENDING_DISPATCHES_PER_ARCHIVE) {
      // Evict lowest-priority oldest tail entry to stay strictly bounded.
      queue.pop();
    }
    const seq = ++this.queueSeq;
    const queueId = `q_${seq}`;
    const entry: PendingDispatchRecord<T> = {
      queueId,
      priority,
      seq,
      queuedAt: new Date().toISOString(),
      payload
    };
    queue.push(entry);
    queue.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.seq - b.seq);
    const position = queue.findIndex((item) => item.queueId === queueId) + 1;
    return { queueId, position, queueLength: queue.length };
  }

  public dequeueNextPendingDispatch<T>(archiveId: string): PendingDispatchRecord<T> | null {
    const queue = this.pendingDispatches.get(archiveId);
    if (!queue || queue.length === 0) return null;
    const next = queue.shift() as PendingDispatchRecord<T> | undefined;
    if (queue.length === 0) {
      this.pendingDispatches.delete(archiveId);
    }
    return next ?? null;
  }

  public listPendingDispatches<T>(archiveId: string): readonly PendingDispatchRecord<T>[] {
    return (this.pendingDispatches.get(archiveId) ?? []) as readonly PendingDispatchRecord<T>[];
  }

  public getPendingDispatchCount(archiveId: string): number {
    return this.pendingDispatches.get(archiveId)?.length ?? 0;
  }

  public getResourceSummary(
    archiveId: string,
    options?: {
      readonly maxConcurrentDesks?: number;
      readonly pendingMessages?: number;
    }
  ): ResourceSnapshotSummary {
    return {
      activeMergeLocks: this.getActiveMergeLockCount(archiveId),
      queuedDispatches: this.getQueuedDispatchCount(archiveId),
      maxConcurrentDesks: Math.max(
        1,
        Math.min(12, Math.round(options?.maxConcurrentDesks ?? TOKEN_BUDGET_DEFAULTS.defaultMaxConcurrentDesks))
      ),
      tokenBudgetSavedChars: this.getTokenSavedChars(archiveId),
      pendingMessages: Math.max(0, Math.round(options?.pendingMessages ?? 0)),
      activeUserDirectOverrides: this.countUserDirectActive(archiveId)
    };
  }

  public pruneMapLru<K, V>(map: Map<K, V>, maxSize: number): void {
    const limit = Math.max(1, maxSize);
    while (map.size > limit) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  private async runInSerialChain<T>(
    chains: Map<string, Promise<void>>,
    key: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const previous = chains.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(() => current);
    chains.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      releaseCurrent();
      if (chains.get(key) === tail) {
        chains.delete(key);
      }
    }
  }
}
