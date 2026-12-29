import type { StudioSnapshot } from '../contracts/office-panel.schema.js';
import type { ClientSessionStatusService } from './types.js';

export interface MarkTaskReadOptions {
  readonly sessionId: string;
  /** DSH's shared reading-record service, when the host exposes it. */
  readonly sessionStatus?: Pick<ClientSessionStatusService, 'mark' | 'readingReady'> | undefined;
  /** Persist the plugin's own read flag and return the updated Host snapshot. */
  readonly persist: () => Promise<{ readonly ok: boolean; readonly snapshot: StudioSnapshot }>;
}

/**
 * Acknowledge a completed desk in both owners of the unread fact:
 * 1. DSH's shared reading records (clears native-session/remount reminders);
 * 2. the plugin's persisted meta (survives host restarts and feeds snapshots).
 *
 * Persistence is still attempted if DSH's remote rejects; the failure is
 * surfaced so a stale green check can be diagnosed instead of silently
 * reappearing after the next mount.
 */
export async function markTaskReadEverywhere(
  options: MarkTaskReadOptions
): Promise<{ readonly snapshot?: StudioSnapshot; readonly message?: string }> {
  const { sessionId, sessionStatus, persist } = options;
  // DSH client service may exist before its reading baseline arrives; marking
  // then rejects with "Reading state is unavailable". The Host still writes
  // the authoritative reading record, so skip the redundant client call.
  const canMarkFromClient =
    typeof sessionStatus?.mark === 'function' && sessionStatus.readingReady?.getSnapshot() !== false;
  const dshMark =
    canMarkFromClient && sessionStatus
      ? sessionStatus.mark(sessionId, false).then(
          () => undefined,
          (err: unknown) => (err instanceof Error ? err.message : String(err))
        )
      : Promise.resolve(undefined);
  const result = await persist();
  const dshError = await dshMark;
  return dshError
    ? {
        snapshot: result.snapshot,
        message: `DSH 未读状态同步失败：${dshError}（插件已记录已读）`
      }
    : result;
}
