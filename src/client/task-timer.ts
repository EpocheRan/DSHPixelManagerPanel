import type { TaskTimerState } from '../contracts/office-panel.schema.js';

export type WorkerTimerDisplayMode = 'always' | 'hover' | 'off';

export interface ClockAnchor {
  /** Host epoch ms reported in the latest StudioSnapshot.serverTimeMs. */
  readonly serverMs: number;
  /** Client monotonic clock (`performance.now()`) captured when the snapshot arrived. */
  readonly monoMs: number;
}

export type WorkerTimerTier = 'normal' | 'warm' | 'hot';

function getMonotonicNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function createClockAnchor(
  serverTimeMs: number | undefined,
  monoNowMs = getMonotonicNowMs()
): ClockAnchor {
  const validServerMs =
    typeof serverTimeMs === 'number' && Number.isFinite(serverTimeMs) && serverTimeMs > 0
      ? Math.floor(serverTimeMs)
      : Date.now();
  return { serverMs: validServerMs, monoMs: monoNowMs };
}

export function estimateServerNowMs(
  anchor: ClockAnchor | null | undefined,
  monoNowMs = getMonotonicNowMs()
): number {
  if (!anchor) return Date.now();
  return anchor.serverMs + Math.max(0, monoNowMs - anchor.monoMs);
}

/**
 * Compute non-negative elapsed execution ms for a worker or Quick Q&A timer.
 * Uses Host-calibrated monotonic clock so OS wall-clock jumps or server/client skew never
 * produce negative values or sudden jumps.
 */
export function computeTaskElapsedMs(
  timer: TaskTimerState | undefined,
  anchor: ClockAnchor | null | undefined,
  monoNowMs = getMonotonicNowMs(),
  forceFrozen = false
): number | null {
  if (!timer) return null;
  const base = Math.max(0, timer.accumulatedMs);
  if (forceFrozen || timer.paused || timer.runningSinceMs === undefined) {
    return base;
  }
  const serverNow = estimateServerNowMs(anchor, monoNowMs);
  return base + Math.max(0, serverNow - timer.runningSinceMs);
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * Format elapsed milliseconds for pixel timer capsules and hover cards:
 * - `'full'` (hover card): `mm:ss`, `h:mm:ss`, or `Xd hh:mm:ss`
 * - `'pill'` (desk capsule): `<1h` -> `mm:ss`; `1h..9h` -> `h:mm:ss` at scale >= 2.1, else `XhYYm`;
 *   `10h..23h` -> `XXhYY`; `>=24h` -> `XdYYh` (capped at `99d+`)
 * - `'ultra'` (multi-QA compact): `<1m` -> `XXs`; `<1h` -> `XmYY`; `<24h` -> `XhYY`; `>=24h` -> `XdYh`
 */
export function formatWorkerTimerText(
  elapsedMs: number,
  variant: 'pill' | 'ultra' | 'full',
  pixelScale = 1.75
): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (variant === 'full') {
    if (days > 0) return `${days}d ${pad2(hours)}:${pad2(mins)}:${pad2(secs)}`;
    if (hours > 0) return `${hours}:${pad2(mins)}:${pad2(secs)}`;
    return `${pad2(mins)}:${pad2(secs)}`;
  }

  if (variant === 'ultra') {
    if (days > 0) return days > 99 ? '99d+' : `${days}d${hours}h`;
    if (hours > 0) return `${hours}h${pad2(mins)}`;
    if (mins > 0) return `${mins}m${pad2(secs)}`;
    return `${secs}s`;
  }

  // 'pill'
  if (days > 0) {
    return days > 99 ? '99d+' : `${days}d${pad2(hours)}h`;
  }
  if (hours > 0) {
    if (hours < 10 && pixelScale >= 2.1) {
      return `${hours}:${pad2(mins)}:${pad2(secs)}`;
    }
    if (hours < 10) {
      return `${hours}h${pad2(mins)}m`;
    }
    return `${hours}h${pad2(mins)}`;
  }
  return `${pad2(mins)}:${pad2(secs)}`;
}

/** Threshold tier for subtle long-running visual emphasis (<10m normal, >=10m warm amber, >=30m hot coral). */
export function resolveWorkerTimerTier(elapsedMs: number): WorkerTimerTier {
  const mins = elapsedMs / 60_000;
  if (mins >= 30) return 'hot';
  if (mins >= 10) return 'warm';
  return 'normal';
}
