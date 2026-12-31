import type {
  ClientSessionListState,
  ClientSessionStatusSnapshot,
  ClientWorkspaceSnapshot
} from './types.js';
import type { OfficeTask, PmLeader } from '../contracts/office-panel.schema.js';

export function selectCompactWorkspaces(snap: ClientWorkspaceSnapshot): ClientWorkspaceSnapshot {
  return snap;
}

export function compactWorkspacesEqual(a: ClientWorkspaceSnapshot, b: ClientWorkspaceSnapshot): boolean {
  if (a === b) return true;
  if (a.phase !== b.phase) return false;
  if (a.items.length !== b.items.length) return false;
  if (a.archivedSessionIds.length !== b.archivedSessionIds.length) return false;
  const aPinned = a.pinnedSessionIds ?? [];
  const bPinned = b.pinnedSessionIds ?? [];
  if (aPinned.length !== bPinned.length) return false;
  for (let i = 0; i < a.archivedSessionIds.length; i += 1) {
    if (a.archivedSessionIds[i] !== b.archivedSessionIds[i]) return false;
  }
  for (let i = 0; i < aPinned.length; i += 1) {
    if (aPinned[i] !== bPinned[i]) return false;
  }
  for (let i = 0; i < a.items.length; i += 1) {
    const x = a.items[i];
    const y = b.items[i];
    if (!x || !y) return false;
    if (
      x.workspaceId !== y.workspaceId ||
      x.path !== y.path ||
      x.title !== y.title ||
      x.sessionIds.length !== y.sessionIds.length
    ) {
      return false;
    }
    for (let j = 0; j < x.sessionIds.length; j += 1) {
      if (x.sessionIds[j] !== y.sessionIds[j]) return false;
    }
  }
  return true;
}

/**
 * Resolve whether a project's own PM session is actively thinking or streaming
 * (excluding paused/pending confirmation states) by combining client-side DSH
 * `sessionStatus`/`sessions` stores with the Host-derived `leader.pmRunning` SSE field.
 */
export function resolveLeaderPmRunning(
  leader: Pick<PmLeader, 'pmSessionId' | 'pmRunning'>,
  statuses?: CompactSessionStatusList | null,
  sessions?: CompactSessionList | null
): boolean {
  const pmSid = leader.pmSessionId;
  if (!pmSid) return Boolean(leader.pmRunning);
  const st = statuses?.byId[pmSid];
  if (st?.pending) return false;
  if (st?.running === true) return true;
  if (leader.pmRunning === true) return true;
  if (st?.running === false) return false;
  return Boolean(sessions?.byId[pmSid]?.running);
}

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
