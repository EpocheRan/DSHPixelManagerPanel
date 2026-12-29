import type {
  ClientSessionListState,
  ClientSessionStatusSnapshot
} from './types.js';
import type { OfficeTask } from '../contracts/office-panel.schema.js';

/** A completed task still awaiting acknowledgement; read tasks never raise the green hand. */
export function isUnreadDoneTask(task: Pick<OfficeTask, 'status' | 'read'>): boolean {
  return task.status === 'done' && task.read !== true;
}

/** Read completed desks stay mounted when selected but render as idle, not done. */
export function taskVisualStatus(
  task: Pick<OfficeTask, 'status' | 'read'>
): OfficeTask['status'] | 'idle' {
  return task.read === true ? 'idle' : task.status;
}

/**
 * Task/seats only depend on these session facts. `updatedAt` is deliberately
 * excluded: DSH advances it as session activity arrives, yet no task UI reads
 * it, so including it would re-render the whole studio panel at event rate.
 */
interface CompactSessionSummary {
  readonly title?: string;
  readonly displayTitle: string;
  readonly origin?: 'subagent' | 'side' | 'rewind';
  readonly parentId?: string;
  readonly running: boolean;
  readonly blank: boolean;
}

export interface CompactSessionList {
  readonly phase: 'pending' | 'ready';
  readonly byId: Readonly<Record<string, CompactSessionSummary>>;
}

export function selectCompactSessionList(snap: ClientSessionListState): CompactSessionList {
  const byId: Record<string, CompactSessionSummary> = {};
  for (const [id, summary] of Object.entries(snap.byId)) {
    if (!summary) continue;
    byId[id] = {
      ...(summary.title !== undefined ? { title: summary.title } : {}),
      displayTitle: summary.displayTitle,
      ...(summary.origin !== undefined ? { origin: summary.origin } : {}),
      ...(summary.parentId !== undefined ? { parentId: summary.parentId } : {}),
      running: summary.running,
      blank: summary.blank
    };
  }
  return { phase: snap.phase, byId };
}

export function compactSessionListEqual(a: CompactSessionList, b: CompactSessionList): boolean {
  if (a === b) return true;
  if (a.phase !== b.phase) return false;
  const aKeys = Object.keys(a.byId);
  const bKeys = Object.keys(b.byId);
  if (aKeys.length !== bKeys.length) return false;
  for (const id of aKeys) {
    const x = a.byId[id];
    const y = b.byId[id];
    if (!x || !y) return false;
    if (
      x.title !== y.title ||
      x.displayTitle !== y.displayTitle ||
      x.origin !== y.origin ||
      x.parentId !== y.parentId ||
      x.running !== y.running ||
      x.blank !== y.blank
    ) {
      return false;
    }
  }
  return true;
}

interface CompactSessionStatus {
  readonly running: boolean | undefined;
  readonly pending: boolean;
  readonly unread: boolean;
  readonly failed: boolean;
}

export interface CompactSessionStatusList {
  readonly byId: Readonly<Record<string, CompactSessionStatus>>;
}

export function selectCompactSessionStatus(snap: ClientSessionStatusSnapshot): CompactSessionStatusList {
  const byId: Record<string, CompactSessionStatus> = {};
  for (const [id, status] of snap) {
    byId[id] = {
      running: status.running,
      pending: Boolean(status.pendingInteraction),
      unread: status.completionUnread,
      failed: status.completionFailed
    };
  }
  return { byId };
}

export function compactSessionStatusEqual(
  a: CompactSessionStatusList,
  b: CompactSessionStatusList
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a.byId);
  const bKeys = Object.keys(b.byId);
  if (aKeys.length !== bKeys.length) return false;
  for (const id of aKeys) {
    const x = a.byId[id];
    const y = b.byId[id];
    if (!x || !y) return false;
    if (x.running !== y.running || x.pending !== y.pending || x.unread !== y.unread || x.failed !== y.failed) {
      return false;
    }
  }
  return true;
}
