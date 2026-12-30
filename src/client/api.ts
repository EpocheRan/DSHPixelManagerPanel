import type {
  AvailableModelOption,
  MarkTaskReadResponse,
  PendingNoteTarget,
  PmPreferences,
  StudioSnapshot,
  TaskModelPreference
} from '../contracts/office-panel.schema.js';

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
    throw new Error(data?.error || data?.message || `Request failed (${res.status})`);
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

export function subscribeStudioSnapshot(
  onSnapshot: (snap: StudioSnapshot) => void,
  onError?: (err: string) => void
): () => void {
  if (typeof EventSource === 'undefined') {
    return () => undefined;
  }
  const es = new EventSource(`${API_BASE}/events`, { withCredentials: true });
  es.addEventListener('snapshot', (ev) => {
    try {
      const parsed = JSON.parse((ev as MessageEvent<string>).data) as StudioSnapshot;
      onSnapshot(parsed);
    } catch {
      // ignore malformed frame
    }
  });
  es.onerror = () => {
    onError?.('SSE 连接重试中');
  };
  return () => {
    es.close();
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

export function promoteQuickQaToDesk(
  pmId: string,
  sessionId?: string
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/quick-qa/promote', { pmId, ...(sessionId ? { sessionId } : {}) });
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

export function resetGlobalPmPreferences(
  clearProjectOverrides = true
): Promise<{ ok: boolean; globalPreferences: PmPreferences; snapshot: StudioSnapshot }> {
  return postJson('/prefs/global', { resetToDefaults: true, clearProjectOverrides });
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
): Promise<{ ok: boolean; handoffSuggested?: boolean; message?: string; snapshot: StudioSnapshot }> {
  return postJson('/archive/restore', { pmId, sessionId });
}

export function archiveSuggestedSession(
  pmId: string,
  sessionId: string
): Promise<{ ok: boolean; message?: string; snapshot: StudioSnapshot }> {
  return postJson('/archive/apply-suggested', { pmId, sessionId });
}

export function dismissArchiveDigest(
  pmId: string
): Promise<{ ok: boolean; snapshot: StudioSnapshot }> {
  return postJson('/archive/dismiss-digest', { pmId });
}

export function rollbackLegacyMigration(
  pmId: string,
  backupId?: string
): Promise<{ ok: boolean; backupId?: string; unarchivedCount?: number; message?: string; snapshot: StudioSnapshot }> {
  return postJson('/archive/rollback-migration', backupId ? { pmId, backupId } : { pmId });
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
