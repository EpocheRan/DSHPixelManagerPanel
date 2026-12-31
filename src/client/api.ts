import type {
  AvailableModelOption,
  DeliverablePreviewResponse,
  LeaderColdDataResponse,
  MarkTaskReadResponse,
  PendingNoteTarget,
  PmPreferences,
  PmSegmentSnapshot,
  PmSegmentSnapshotResponse,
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

export async function fetchLeaderColdData(pmId: string): Promise<LeaderColdDataResponse> {
  const res = await fetch(`${API_BASE}/leader-cold?pmId=${encodeURIComponent(pmId)}`, {
    method: 'GET',
    credentials: 'same-origin'
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch leader cold data (${res.status})`);
  }
  return (await res.json()) as LeaderColdDataResponse;
}

/** One-shot read of one history segment's static conversation snapshot (never a stream, never a session mount). */
export async function fetchSegmentSnapshot(
  pmId: string,
  segId: string
): Promise<PmSegmentSnapshot | null> {
  const res = await fetch(
    `${API_BASE}/history/segment-snapshot?pmId=${encodeURIComponent(pmId)}&segId=${encodeURIComponent(segId)}`,
    { method: 'GET', credentials: 'same-origin' }
  );
  if (!res.ok) {
    throw new Error(`读取分段快照失败 (${res.status})`);
  }
  const data = (await res.json()) as PmSegmentSnapshotResponse;
  return data.snapshot ?? null;
}

export const SSE_RETRY_STATUS_MESSAGE = 'SSE 连接重试中';

const SSE_ERROR_DEBOUNCE_MS = 1_800;
const SSE_RECONNECT_BASE_MS = 1_000;
const SSE_RECONNECT_MAX_MS = 15_000;

let sharedEventSource: EventSource | null = null;
let latestSharedSnapshot: StudioSnapshot | null = null;
let resyncInflight: Promise<void> | null = null;
let errorDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let sseErrorNotified = false;
let needsRecoveryResync = false;
const snapshotSubscribers = new Set<(snap: StudioSnapshot) => void>();
const errorSubscribers = new Set<(err: string) => void>();
const recoverSubscribers = new Set<() => void>();

function clearErrorDebounceTimer(): void {
  if (errorDebounceTimer !== null) {
    clearTimeout(errorDebounceTimer);
    errorDebounceTimer = null;
  }
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function isEventSourceClosed(es: EventSource): boolean {
  const closedState =
    typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number' ? EventSource.CLOSED : 2;
  return es.readyState === closedState;
}

function isEventSourceOpen(es: EventSource): boolean {
  const openState =
    typeof EventSource !== 'undefined' && typeof EventSource.OPEN === 'number' ? EventSource.OPEN : 1;
  return es.readyState === openState;
}

function closeSharedEventSource(): void {
  if (!sharedEventSource) return;
  const old = sharedEventSource;
  sharedEventSource = null;
  old.onopen = null;
  old.onerror = null;
  try {
    old.close();
  } catch {
    // ignore close errors on already-closed instances
  }
}

function notifySseError(): void {
  if (snapshotSubscribers.size === 0) return;
  sseErrorNotified = true;
  for (const listener of errorSubscribers) {
    try {
      listener(SSE_RETRY_STATUS_MESSAGE);
    } catch {
      // isolate subscriber error
    }
  }
}

function notifySseRecovered(): void {
  clearErrorDebounceTimer();
  reconnectAttempts = 0;
  if (!sseErrorNotified) return;
  sseErrorNotified = false;
  for (const listener of recoverSubscribers) {
    try {
      listener();
    } catch {
      // isolate subscriber error
    }
  }
}

function scheduleErrorNotice(): void {
  if (sseErrorNotified || errorDebounceTimer !== null || snapshotSubscribers.size === 0) return;
  errorDebounceTimer = setTimeout(() => {
    errorDebounceTimer = null;
    if (snapshotSubscribers.size === 0) return;
    if (sharedEventSource && isEventSourceClosed(sharedEventSource)) {
      closeSharedEventSource();
      scheduleReconnect();
    }
    if (sharedEventSource && isEventSourceOpen(sharedEventSource) && !needsRecoveryResync) {
      return;
    }
    notifySseError();
  }, SSE_ERROR_DEBOUNCE_MS);
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null || snapshotSubscribers.size === 0) return;
  const delayMs = Math.min(SSE_RECONNECT_MAX_MS, SSE_RECONNECT_BASE_MS * Math.pow(2, reconnectAttempts));
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (snapshotSubscribers.size === 0) return;
    ensureSharedEventSource();
  }, delayMs);
}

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
  if (typeof EventSource === 'undefined' || snapshotSubscribers.size === 0) return;
  if (sharedEventSource) {
    if (!isEventSourceClosed(sharedEventSource)) return;
    closeSharedEventSource();
  }
  clearReconnectTimer();
  const es = new EventSource(`${API_BASE}/events?delta=1`, { withCredentials: true });
  sharedEventSource = es;

  es.onopen = () => {
    if (sharedEventSource !== es) return;
    const shouldResync = needsRecoveryResync;
    needsRecoveryResync = false;
    notifySseRecovered();
    if (shouldResync) {
      triggerDeltaResync();
    }
  };

  es.addEventListener('snapshot', (ev) => {
    if (sharedEventSource !== es) return;
    try {
      const parsed = JSON.parse((ev as MessageEvent<string>).data) as StudioSnapshot;
      needsRecoveryResync = false;
      notifySseRecovered();
      notifySnapshotSubscribers(parsed);
    } catch {
      // ignore malformed frame
    }
  });

  es.addEventListener('snapshot_delta', (ev) => {
    if (sharedEventSource !== es) return;
    try {
      const delta = JSON.parse((ev as MessageEvent<string>).data) as StudioSnapshotDelta;
      needsRecoveryResync = false;
      notifySseRecovered();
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
    if (sharedEventSource !== es) return;
    needsRecoveryResync = true;
    scheduleErrorNotice();
    if (isEventSourceClosed(es)) {
      closeSharedEventSource();
      scheduleReconnect();
    }
  };
}

export async function reconnectStudioSnapshot(): Promise<void> {
  clearReconnectTimer();
  clearErrorDebounceTimer();
  reconnectAttempts = 0;
  closeSharedEventSource();
  if (snapshotSubscribers.size > 0) {
    needsRecoveryResync = false;
    ensureSharedEventSource();
  }
  try {
    const snap = await fetchStudioSnapshot();
    if (snapshotSubscribers.size > 0) {
      notifySnapshotSubscribers(snap);
    }
  } catch {
    if (snapshotSubscribers.size > 0 && !sharedEventSource && reconnectTimer === null) {
      scheduleErrorNotice();
      scheduleReconnect();
    }
  }
}

export function subscribeStudioSnapshot(
  onSnapshot: (snap: StudioSnapshot) => void,
  onError?: (err: string) => void,
  onRecover?: () => void
): () => void {
  if (typeof EventSource === 'undefined') {
    return () => undefined;
  }
  snapshotSubscribers.add(onSnapshot);
  if (onError) errorSubscribers.add(onError);
  if (onRecover) recoverSubscribers.add(onRecover);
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
    if (onRecover) recoverSubscribers.delete(onRecover);
    if (snapshotSubscribers.size === 0) {
      clearErrorDebounceTimer();
      clearReconnectTimer();
      closeSharedEventSource();
      latestSharedSnapshot = null;
      reconnectAttempts = 0;
      sseErrorNotified = false;
      needsRecoveryResync = false;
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

/** Report that the user is actively viewing a read-only Quick Q&A session (open / visible / scroll / focus). */
export function reportQuickQaViewing(sessionId: string): Promise<{ ok: boolean }> {
  return postJson('/quick-qa/viewing', { sessionId });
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

export async function markQuickQaRead(pmId: string, sessionId: string): Promise<MarkTaskReadResponse> {
  const res = await postJson<MarkTaskReadResponse>('/quick-qa/mark-read', { pmId, sessionId });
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

export function mergeWorktreeBranch(pmId: string, branch: string): Promise<{
  ok: boolean;
  message?: string;
  /** True when a blocked merge was handed to a closure agent that will finish it autonomously. */
  mergeClosureDispatched?: boolean;
  conflictResolutionDispatched?: boolean;
  sessionId?: string;
  snapshot: StudioSnapshot;
}> {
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

export async function previewDeliverable(
  pmId: string,
  deliverableId: string
): Promise<DeliverablePreviewResponse> {
  try {
    const res = await fetch(`${API_BASE}/deliverable/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ pmId, deliverableId })
    });
    const data = (await res.json()) as DeliverablePreviewResponse;
    if (!res.ok) {
      return {
        ok: false,
        code: data.code,
        error: data.error ?? `加载预览失败 (${res.status})`
      };
    }
    return data;
  } catch (err: unknown) {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      error: err instanceof Error ? err.message : '无法连接本地服务以加载预览'
    };
  }
}

export function clearPmFeedbackEvents(
  pmId: string,
  sessionId?: string
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/feedback-events/clear', sessionId ? { pmId, sessionId } : { pmId });
}
