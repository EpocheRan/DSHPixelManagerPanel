import type {
  AvailableModelOption,
  MarkTaskReadResponse,
  PendingNoteTarget,
  PmPreferences,
  StudioSnapshot,
  StudioSnapshotDelta,
  TaskModelPreference
} from '../contracts/office-panel.schema.js';
import { applyStudioSnapshotDelta } from '../contracts/snapshot-delta.js';
import { shouldAcceptSnapshotRevision } from './desk-lifecycle.js';

const API_BASE = '/api/pixel-office-pm';

async function postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body)
  });
  let data: (T & { error?: string; message?: string }) | null = null;
  try {
    data = (await res.json()) as T & { error?: string; message?: string };
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.error || data?.message || `Request failed (${res.status})`) as Error & {
      snapshot?: StudioSnapshot;
    };
    if (data && typeof data === 'object' && 'snapshot' in data) {
      const snap = (data as { snapshot?: StudioSnapshot }).snapshot;
      if (snap) err.snapshot = snap;
    }
    throw err;
  }
  return data as T;
}

export async function fetchStudioSnapshot(): Promise<StudioSnapshot> {
  const res = await fetch(`${API_BASE}/snapshot`, {
    method: 'GET',
    credentials: 'same-origin'
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch snapshot (${res.status})`);
  }
  return (await res.json()) as StudioSnapshot;
}

let sharedEventSource: EventSource | null = null;
let latestSharedSnapshot: StudioSnapshot | null = null;
let resyncInflight: Promise<void> | null = null;
const snapshotSubscribers = new Set<(snap: StudioSnapshot) => void>();
const errorSubscribers = new Set<(err: string) => void>();

function notifySnapshotSubscribers(snap: StudioSnapshot): void {
  if (
    latestSharedSnapshot &&
    !shouldAcceptSnapshotRevision(
      { hostInstanceId: latestSharedSnapshot.hostInstanceId, revision: latestSharedSnapshot.revision },
      snap
    )
  ) {
    return;
  }
  latestSharedSnapshot = snap;
  for (const listener of snapshotSubscribers) {
    try {
      listener(snap);
    } catch {
      // isolate subscriber error
    }
  }
}

function triggerDeltaResync(): void {
  if (resyncInflight) return;
  resyncInflight = fetchStudioSnapshot()
    .then((snap) => {
      if (snapshotSubscribers.size === 0) return;
      notifySnapshotSubscribers(snap);
    })
    .catch(() => {
      // keep existing state; next SSE frame or reconnect will retry
    })
    .finally(() => {
      resyncInflight = null;
    });
}

function ensureSharedEventSource(): void {
  if (sharedEventSource || typeof EventSource === 'undefined') return;
  const es = new EventSource(`${API_BASE}/events?delta=1`, { withCredentials: true });
  es.addEventListener('snapshot', (ev) => {
    try {
      const parsed = JSON.parse((ev as MessageEvent<string>).data) as StudioSnapshot;
      notifySnapshotSubscribers(parsed);
    } catch {
      // ignore malformed frame
    }
  });
  es.addEventListener('snapshot_delta', (ev) => {
    try {
      const delta = JSON.parse((ev as MessageEvent<string>).data) as StudioSnapshotDelta;
      const merged = applyStudioSnapshotDelta(latestSharedSnapshot, delta);
      if (merged) {
        notifySnapshotSubscribers(merged);
      } else {
        triggerDeltaResync();
      }
    } catch {
      triggerDeltaResync();
    }
  });
  es.onerror = () => {
    for (const listener of errorSubscribers) {
      try {
        listener('SSE 连接重试中');
      } catch {
        // isolate subscriber error
      }
    }
  };
  sharedEventSource = es;
}

export function subscribeStudioSnapshot(
  onSnapshot: (snap: StudioSnapshot) => void,
  onError?: (err: string) => void
): () => void {
  if (typeof EventSource === 'undefined') {
    return () => undefined;
  }
  snapshotSubscribers.add(onSnapshot);
  if (onError) errorSubscribers.add(onError);
  ensureSharedEventSource();
  if (latestSharedSnapshot) {
    try {
      onSnapshot(latestSharedSnapshot);
    } catch {
      // ignore initial replay error
    }
  }
  return () => {
    snapshotSubscribers.delete(onSnapshot);
    if (onError) errorSubscribers.delete(onError);
    if (snapshotSubscribers.size === 0 && sharedEventSource) {
      sharedEventSource.close();
      sharedEventSource = null;
      latestSharedSnapshot = null;
    }
  };
}

export function ensurePmSession(
  pmId: string,
  forceRecreate = false
): Promise<{ ok: boolean; sessionId: string; created: boolean; snapshot: StudioSnapshot }> {
  return postJson('/pm/ensure-session', { pmId, forceRecreate });
}

export function ensureQuickQaSession(
  pmId: string,
  forceRecreate = false,
  sessionId?: string
): Promise<{ ok: boolean; sessionId: string; created: boolean; snapshot: StudioSnapshot }> {
  return postJson('/quick-qa/ensure-session', {
    pmId,
    forceRecreate,
    ...(sessionId ? { sessionId } : {})
  });
}

export function closeQuickQa(
  pmId: string,
  sessionId?: string
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/quick-qa/close', { pmId, ...(sessionId ? { sessionId } : {}) });
}

interface PromoteQuickQaResponse {
  readonly ok: boolean;
  readonly promoted?: {
    readonly sessionId: string;
    readonly title: string;
    readonly usedWorktree: boolean;
    readonly worktreeBranch: string | null;
    readonly promptSent?: boolean;
    readonly alreadyDesk?: boolean;
  };
  readonly snapshot: StudioSnapshot;
}

export function promoteQuickQaToDesk(
  pmId: string,
  sessionId?: string
): Promise<PromoteQuickQaResponse> {
  return postJson<PromoteQuickQaResponse>('/quick-qa/promote', {
    pmId,
    ...(sessionId ? { sessionId } : {})
  });
}

export async function markTaskRead(pmId: string, taskId: string): Promise<MarkTaskReadResponse> {
  const res = await postJson<MarkTaskReadResponse>('/task/mark-read', { pmId, taskId });
  if (!res || res.ok !== true) {
    throw new Error(res?.error || '标记已读失败，请稍后重试');
  }
  return res;
}

export function retryErrorTask(taskId: string): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/task/retry', { taskId });
}

export function continueTruncatedSession(
  sessionId: string,
  kind?: 'pm' | 'qa' | 'desk'
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/session/continue', { sessionId, ...(kind ? { kind } : {}) });
}

export function saveManagedFile(
  pmId: string,
  fileName: 'project.md' | 'memory.md',
  content: string
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/file/save', { pmId, fileName, content });
}

export function clearMemoryFile(pmId: string): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/file/clear-memory', { pmId });
}

export function addPendingNote(
  pmId: string,
  text: string,
  target: PendingNoteTarget = 'memory.md'
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/pending-note/add', { pmId, text, target });
}

export function setPendingNoteTarget(
  pmId: string,
  noteId: string,
  target: PendingNoteTarget
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/pending-note/target', { pmId, noteId, target });
}

export function commitPendingNote(
  pmId: string,
  noteId: string,
  target?: PendingNoteTarget
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/pending-note/commit', { pmId, noteId, target });
}

export function dismissPendingNote(pmId: string, noteId: string): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/pending-note/dismiss', { pmId, noteId });
}

export function addRepoSource(pmId: string, relPath: string): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/repo-source/add', { pmId, relPath });
}

export function removeRepoSource(pmId: string, relPath: string): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/repo-source/remove', { pmId, relPath });
}

export function setProjectTaskModelPreference(
  pmId: string,
  taskModel: TaskModelPreference | null
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/prefs/set', { pmId, overrides: { taskModel }, preserveExplicit: true });
}

export function updateGlobalPmPreferences(
  preferences: Partial<PmPreferences>,
  clearProjectOverrides = true
): Promise<{ ok: boolean; globalPreferences: PmPreferences; snapshot: StudioSnapshot }> {
  return postJson('/prefs/global', { preferences, clearProjectOverrides });
}

export async function fetchAvailableModels(): Promise<{
  ok: boolean;
  models: AvailableModelOption[];
  snapshot: StudioSnapshot;
}> {
  const res = await fetch(`${API_BASE}/models`, {
    method: 'GET',
    credentials: 'same-origin'
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch models (${res.status})`);
  }
  return (await res.json()) as { ok: boolean; models: AvailableModelOption[]; snapshot: StudioSnapshot };
}

export function rebindArchive(pmId: string, archiveId: string): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/archive/rebind', { pmId, archiveId });
}

export function switchPmSession(
  pmId: string,
  sessionId: string
): Promise<{ ok: boolean; sessionId: string; snapshot: StudioSnapshot }> {
  return postJson('/pm/switch-session', { pmId, sessionId });
}

export function mergeWorktreeBranch(pmId: string, branch: string): Promise<{ ok: boolean; message?: string; snapshot: StudioSnapshot }> {
  return postJson('/worktree/merge', { pmId, branch });
}

export function keepWorktreeBranch(pmId: string, branch: string): Promise<{ ok: boolean; message?: string; snapshot: StudioSnapshot }> {
  return postJson('/worktree/keep', { pmId, branch });
}

export function resolveWorktreeConflict(
  pmId: string,
  branch: string
): Promise<{ ok: boolean; message?: string; sessionId?: string; snapshot: StudioSnapshot }> {
  return postJson('/worktree/resolve-conflict', { pmId, branch });
}

export function restoreArchivedSession(
  pmId: string,
  sessionId: string
): Promise<{
  ok: boolean;
  handoffSuggested?: boolean;
  message?: string;
  error?: string;
  snapshot: StudioSnapshot;
}> {
  return postJson('/archive/restore', { pmId, sessionId });
}

export function archiveSuggestedSession(
  pmId: string,
  sessionId: string
): Promise<{
  ok: boolean;
  remainingSuggestedCount?: number;
  message?: string;
  error?: string;
  snapshot: StudioSnapshot;
}> {
  return postJson('/archive/apply-suggested', { pmId, sessionId });
}

export function archiveAllSuggestedSessions(
  pmId: string
): Promise<{
  ok: boolean;
  totalCount?: number;
  archivedCount?: number;
  alreadyArchivedCount?: number;
  blockedCount?: number;
  failedCount?: number;
  remainingSuggestedCount?: number;
  message?: string;
  error?: string;
  snapshot: StudioSnapshot;
}> {
  return postJson('/archive/apply-all-suggested', { pmId });
}

export function dismissArchiveDigest(
  pmId: string
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/archive/dismiss-digest', { pmId });
}

export function handoffTask(
  pmId: string,
  sessionId: string,
  title?: string
): Promise<{ ok: boolean; sessionId?: string; title?: string; message?: string; snapshot: StudioSnapshot }> {
  return postJson('/task/handoff', title ? { pmId, sessionId, title } : { pmId, sessionId });
}

export function touchTask(
  pmId: string,
  sessionId: string
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/task/touch', { pmId, sessionId });
}

export interface DeliverableOpenApiResponse {
  readonly ok: boolean;
  readonly code?: string;
  readonly error?: string;
  readonly opener?: string;
  readonly fileName?: string;
  readonly filePath?: string;
}

export async function openDeliverable(
  pmId: string,
  deliverableId: string,
  action: 'open' | 'reveal' = 'open'
): Promise<DeliverableOpenApiResponse> {
  try {
    const res = await fetch(`${API_BASE}/deliverable/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ pmId, deliverableId, action })
    });
    const data = (await res.json()) as DeliverableOpenApiResponse;
    if (!res.ok) {
      return {
        ok: false,
        code: data.code,
        error: data.error ?? `打开文件失败 (${res.status})`
      };
    }
    return data;
  } catch (err: unknown) {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      error: err instanceof Error ? err.message : '无法连接本地服务以打开文件'
    };
  }
}

export function dismissDeliverable(
  pmId: string,
  deliverableId: string
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/deliverable/dismiss', { pmId, deliverableId });
}
