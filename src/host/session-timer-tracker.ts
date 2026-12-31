import type { TaskTimerState } from '../contracts/office-panel.schema.js';
import type { HostSessionEvent } from './dsh-types.js';

const DISPATCH_PREWARM_WINDOW_MS = 120_000;

function normalizeEpochMs(candidate: number | undefined, fallbackMs: number): number {
  if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
    return Math.floor(candidate);
  }
  return Math.max(0, Math.floor(fallbackMs));
}

function parseIsoEpochMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

interface InternalTimerRecord {
  startedAtMs: number;
  runningSinceMs?: number;
  accumulatedMs: number;
  endedAtMs?: number;
  paused: boolean;
  source: 'turn_start' | 'dispatch' | 'rehydrated';
}

export interface RehydrateTimerOptions {
  readonly dispatchedAtIso?: string;
  readonly fallbackStartMs?: number;
  readonly isPaused?: boolean;
  readonly nowMs?: number;
}

/**
 * Host-side execution timer state machine for seated desk workers and standing Quick Q&A
 * assistants. Anchors strictly on real current-turn start events (`turn/start`), supports
 * dispatch/worktree prewarm continuity, pauses on `agent/paused`, resumes seamlessly on
 * `agent/resumed`, resets on followup/retry, and rehydrates accurately after hot-reload/restart
 * via `session.snapshotEvents()`.
 */
export class SessionTimerTracker {
  private readonly records = new Map<string, InternalTimerRecord>();

  public get(sessionId: string): TaskTimerState | undefined {
    const rec = this.records.get(sessionId);
    if (!rec) return undefined;
    return {
      startedAtMs: rec.startedAtMs,
      ...(rec.runningSinceMs !== undefined ? { runningSinceMs: rec.runningSinceMs } : {}),
      accumulatedMs: rec.accumulatedMs,
      ...(rec.endedAtMs !== undefined ? { endedAtMs: rec.endedAtMs } : {}),
      ...(rec.paused ? { paused: true } : {}),
      source: rec.source
    };
  }

  public delete(sessionId: string): boolean {
    return this.records.delete(sessionId);
  }

  public clear(): void {
    this.records.clear();
  }

  /**
   * Seed a prewarm timer when a desk or Quick Q&A is dispatched (or promoted to desk).
   * If the session is already actively running an open turn (e.g. in-place QA promotion while
   * still streaming), preserves continuity without resetting.
   */
  public markDispatched(sessionId: string, nowMs = Date.now()): boolean {
    if (!sessionId) return false;
    const existing = this.records.get(sessionId);
    if (existing && existing.runningSinceMs !== undefined && !existing.paused) {
      return false;
    }
    const ts = normalizeEpochMs(nowMs, Date.now());
    this.records.set(sessionId, {
      startedAtMs: ts,
      runningSinceMs: ts,
      accumulatedMs: 0,
      paused: false,
      source: 'dispatch'
    });
    return true;
  }

  /**
   * Authoritative `turn/start` handler.
   * - Continues smoothly if a recent `dispatch` prewarm is already active (e.g. worktree creation).
   * - Resets to 00:00 if idle, settled (`done`/`error`), or starting a followup/retry turn.
   * - Idempotent if already running an authoritative `turn_start` turn.
   */
  public onTurnStart(sessionId: string, eventTimeMs?: number, nowMs = Date.now()): boolean {
    if (!sessionId) return false;
    const fallbackNow = normalizeEpochMs(nowMs, Date.now());
    const ts = normalizeEpochMs(eventTimeMs, fallbackNow);
    const existing = this.records.get(sessionId);

    if (existing && existing.runningSinceMs !== undefined && !existing.paused) {
      if (existing.source === 'turn_start') {
        return false;
      }
      if (existing.source === 'dispatch' && Math.abs(ts - existing.startedAtMs) <= DISPATCH_PREWARM_WINDOW_MS) {
        existing.startedAtMs = Math.min(existing.startedAtMs, ts);
        existing.runningSinceMs = existing.startedAtMs;
        existing.source = 'turn_start';
        return true;
      }
      if (existing.source === 'rehydrated') {
        existing.startedAtMs = ts;
        existing.runningSinceMs = ts;
        existing.accumulatedMs = 0;
        existing.source = 'turn_start';
        return true;
      }
    }

    this.records.set(sessionId, {
      startedAtMs: ts,
      runningSinceMs: ts,
      accumulatedMs: 0,
      paused: false,
      source: 'turn_start'
    });
    return true;
  }

  /**
   * Observe running status from `api-session/status(true)` or `agent/status('running')`.
   * Never resets an already running turn; starts a fresh turn if idle or settled.
   */
  public onRunningObserved(
    sessionId: string,
    nowMs = Date.now(),
    fallbackStartMs?: number,
    source: 'turn_start' | 'dispatch' | 'rehydrated' = 'turn_start'
  ): boolean {
    if (!sessionId) return false;
    const fallbackNow = normalizeEpochMs(nowMs, Date.now());
    const existing = this.records.get(sessionId);

    if (existing && existing.runningSinceMs !== undefined && !existing.paused) {
      return false;
    }
    if (existing && existing.paused) {
      existing.paused = false;
      existing.runningSinceMs = fallbackNow;
      delete existing.endedAtMs;
      return true;
    }

    const startTs = normalizeEpochMs(fallbackStartMs, fallbackNow);
    const clampedStart = Math.min(startTs, fallbackNow);
    this.records.set(sessionId, {
      startedAtMs: clampedStart,
      runningSinceMs: clampedStart,
      accumulatedMs: 0,
      paused: false,
      source
    });
    return true;
  }

  /** Freeze active timer when entering `confirm` / `agent/paused`. */
  public onPaused(sessionId: string, nowMs = Date.now()): boolean {
    if (!sessionId) return false;
    const ts = normalizeEpochMs(nowMs, Date.now());
    const existing = this.records.get(sessionId);
    if (!existing) {
      this.records.set(sessionId, {
        startedAtMs: ts,
        accumulatedMs: 0,
        paused: true,
        source: 'rehydrated'
      });
      return true;
    }
    if (existing.paused) return false;
    if (existing.runningSinceMs !== undefined) {
      existing.accumulatedMs += Math.max(0, ts - existing.runningSinceMs);
      delete existing.runningSinceMs;
    }
    existing.paused = true;
    return true;
  }

  /** Resume frozen timer seamlessly when leaving `confirm` / `agent/resumed`. */
  public onResumed(sessionId: string, nowMs = Date.now()): boolean {
    if (!sessionId) return false;
    const ts = normalizeEpochMs(nowMs, Date.now());
    const existing = this.records.get(sessionId);
    if (!existing) {
      this.records.set(sessionId, {
        startedAtMs: ts,
        runningSinceMs: ts,
        accumulatedMs: 0,
        paused: false,
        source: 'turn_start'
      });
      return true;
    }
    if (!existing.paused && existing.runningSinceMs !== undefined) {
      return false;
    }
    existing.paused = false;
    existing.runningSinceMs = ts;
    delete existing.endedAtMs;
    return true;
  }

  /** Settle elapsed execution time on `turn/end`, `agent/status('idle')`, or `api-session/status(false)`. */
  public onTurnEnd(sessionId: string, eventTimeMs?: number, nowMs = Date.now()): boolean {
    if (!sessionId) return false;
    const existing = this.records.get(sessionId);
    if (!existing) return false;
    if (existing.runningSinceMs === undefined && !existing.paused && existing.endedAtMs !== undefined) {
      return false;
    }
    const fallbackNow = normalizeEpochMs(nowMs, Date.now());
    const ts = normalizeEpochMs(eventTimeMs, fallbackNow);
    if (existing.runningSinceMs !== undefined) {
      existing.accumulatedMs += Math.max(0, ts - existing.runningSinceMs);
      delete existing.runningSinceMs;
    }
    existing.paused = false;
    existing.endedAtMs = Math.max(existing.startedAtMs, ts);
    return true;
  }

  /** Settle elapsed execution time on error/abort. */
  public onError(sessionId: string, nowMs = Date.now()): boolean {
    return this.onTurnEnd(sessionId, nowMs, nowMs);
  }

  /**
   * Rehydrate an active (running or paused) session timer from DSH session log events after a
   * plugin hot-reload or Host restart. Walks backwards from the tail to find the open
   * `turn/start.time` after the last `turn/end`. Never falls back to stale `session.createdAt`.
   */
  public rehydrateFromEvents(
    sessionId: string,
    events: readonly HostSessionEvent[],
    isActive: boolean,
    options?: RehydrateTimerOptions
  ): TaskTimerState | undefined {
    if (!sessionId) return undefined;
    const nowMs = normalizeEpochMs(options?.nowMs, Date.now());
    const existing = this.records.get(sessionId);

    // If we already have an authoritative live turn timer in memory, do not clobber it.
    if (existing && existing.source === 'turn_start' && (existing.runningSinceMs !== undefined || existing.paused)) {
      return this.get(sessionId);
    }

    let lastTurnEndIdx = -1;
    let lastTurnEndTime: number | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'turn/end') {
        lastTurnEndIdx = i;
        if (typeof ev.time === 'number' && Number.isFinite(ev.time) && ev.time > 0) {
          lastTurnEndTime = Math.floor(ev.time);
        }
        break;
      }
    }

    if (isActive) {
      let openTurnStartMs: number | undefined;
      let openUserMsgMs: number | undefined;
      for (let i = lastTurnEndIdx + 1; i < events.length; i++) {
        const ev = events[i];
        if (!ev) continue;
        const evTime = typeof ev.time === 'number' && Number.isFinite(ev.time) && ev.time > 0 ? Math.floor(ev.time) : undefined;
        if (ev.type === 'turn/start' && evTime !== undefined) {
          openTurnStartMs = evTime;
          break;
        }
        if (ev.type === 'user/message' && evTime !== undefined && openUserMsgMs === undefined) {
          openUserMsgMs = evTime;
        }
      }

      const dispatchedMs = parseIsoEpochMs(options?.dispatchedAtIso);
      const explicitFallbackMs =
        typeof options?.fallbackStartMs === 'number' &&
        Number.isFinite(options.fallbackStartMs) &&
        options.fallbackStartMs > 0
          ? Math.floor(options.fallbackStartMs)
          : undefined;
      const resolvedStart = Math.min(
        nowMs,
        openTurnStartMs ?? openUserMsgMs ?? explicitFallbackMs ?? dispatchedMs ?? nowMs
      );
      const source: 'turn_start' | 'dispatch' | 'rehydrated' =
        openTurnStartMs !== undefined
          ? 'turn_start'
          : openUserMsgMs !== undefined || explicitFallbackMs !== undefined
            ? 'rehydrated'
            : dispatchedMs !== undefined
              ? 'dispatch'
              : 'rehydrated';

      if (options?.isPaused) {
        this.records.set(sessionId, {
          startedAtMs: resolvedStart,
          accumulatedMs: Math.max(0, nowMs - resolvedStart),
          paused: true,
          source
        });
      } else {
        this.records.set(sessionId, {
          startedAtMs: resolvedStart,
          runningSinceMs: resolvedStart,
          accumulatedMs: 0,
          paused: false,
          source
        });
      }
      return this.get(sessionId);
    }

    // For settled sessions with no in-memory timer (e.g. unread done after restart), recover
    // the last completed turn duration for hover cards when timestamps exist.
    if (!existing && lastTurnEndIdx > 0 && lastTurnEndTime !== undefined) {
      for (let i = lastTurnEndIdx - 1; i >= 0; i--) {
        const ev = events[i];
        if (ev?.type === 'turn/end') break;
        if (ev?.type === 'turn/start' && typeof ev.time === 'number' && Number.isFinite(ev.time) && ev.time > 0) {
          const startMs = Math.floor(ev.time);
          this.records.set(sessionId, {
            startedAtMs: startMs,
            accumulatedMs: Math.max(0, lastTurnEndTime - startMs),
            endedAtMs: Math.max(startMs, lastTurnEndTime),
            paused: false,
            source: 'rehydrated'
          });
          return this.get(sessionId);
        }
      }
    }

    return this.get(sessionId);
  }
}
