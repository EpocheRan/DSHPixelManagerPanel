import type { OfficeTask } from '../contracts/office-panel.schema.js';

/**
 * 已读退场两段式节奏默认配置（总计 2000ms，落于 1.5s–3s 舒适窗口内）：
 * - holdMs (1200ms)：绿勾立即消失后，马仔在原工位静置停留，肉眼清晰可见「先消绿勾、暂留片刻」；
 * - fadeMs (800ms)：随后平滑淡出离开工位并露出空桌，不拖沓、不闪回。
 */
export const READ_EXIT_CADENCE = {
  holdMs: 1200,
  fadeMs: 800,
  totalMs: 2000
} as const;

export interface DismissingReadTaskEntry {
  readonly task: OfficeTask;
  readonly startedAt: number;
  readonly expiresAt: number;
}

export interface DismissingVisualState {
  readonly phase: 'hold' | 'fade' | 'gone';
  readonly opacity: number;
  readonly offsetY: number;
}

export function computeDismissingVisualState(
  entry: DismissingReadTaskEntry,
  nowMs: number
): DismissingVisualState {
  const elapsed = Math.max(0, nowMs - entry.startedAt);
  const totalMs = Math.max(1, entry.expiresAt - entry.startedAt);
  const holdMs = Math.min(READ_EXIT_CADENCE.holdMs, totalMs);
  const fadeMs = Math.max(1, totalMs - holdMs);

  if (elapsed < holdMs) {
    return { phase: 'hold', opacity: 1, offsetY: 0 };
  }
  if (elapsed < totalMs) {
    const progress = Math.max(0, Math.min(1, (elapsed - holdMs) / fadeMs));
    return {
      phase: 'fade',
      opacity: Math.max(0, Math.min(1, 1 - progress)),
      offsetY: Math.round(progress * 2)
    };
  }
  return { phase: 'gone', opacity: 0, offsetY: 2 };
}

/**
 * 工位确定性稳定排序：
 * - 多项目视图（传入 leaderIndexById）先按项目组在画布中的顺序排列；
 * - 同项目组内严格按持久化落座序号 seatOrder 升序排列，绝不按 status 重排；
 * - 未分配 seatOrder 时回退到 id 字典序，确保跨刷新与状态切换完全稳定。
 */
export function compareTasksByStableSeatOrder(
  a: OfficeTask,
  b: OfficeTask,
  leaderIndexById?: ReadonlyMap<string, number>
): number {
  if (leaderIndexById && a.pmId !== b.pmId) {
    const la = leaderIndexById.get(a.pmId) ?? Number.MAX_SAFE_INTEGER;
    const lb = leaderIndexById.get(b.pmId) ?? Number.MAX_SAFE_INTEGER;
    if (la !== lb) return la - lb;
  }
  const sa = typeof a.seatOrder === 'number' && Number.isFinite(a.seatOrder) ? a.seatOrder : Number.MAX_SAFE_INTEGER;
  const sb = typeof b.seatOrder === 'number' && Number.isFinite(b.seatOrder) ? b.seatOrder : Number.MAX_SAFE_INTEGER;
  if (sa !== sb) return sa - sb;
  return a.id.localeCompare(b.id);
}

/**
 * 快照版本单调守卫：
 * - 同一 hostInstanceId 内严格丢弃 revision 倒退的乱序旧快照，防止已读集合被旧 SSE/HTTP 覆盖回滚；
 * - 插件热重载或 Host 重启导致 hostInstanceId 变更（或显式允许重置）时，平滑接受新实例的 revision。
 */
export function shouldAcceptSnapshotRevision(
  prev: { readonly hostInstanceId?: string; readonly revision: number },
  next: { readonly hostInstanceId?: string; readonly revision: number },
  allowRevisionReset = false
): boolean {
  if (allowRevisionReset || prev.revision < 0) return true;
  if (next.hostInstanceId && prev.hostInstanceId && next.hostInstanceId !== prev.hostInstanceId) {
    return true;
  }
  return next.revision >= prev.revision;
}
