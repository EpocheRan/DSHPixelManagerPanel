import type {
  OfficeTask,
  PmLeader,
  StudioSnapshot,
  StudioSnapshotDelta
} from './office-panel.schema.js';

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;

  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  let aDefinedCount = 0;
  for (let i = 0; i < aKeys.length; i += 1) {
    const k = aKeys[i]!;
    if (aObj[k] !== undefined) aDefinedCount += 1;
  }
  let bDefinedCount = 0;
  for (let i = 0; i < bKeys.length; i += 1) {
    const k = bKeys[i]!;
    if (bObj[k] !== undefined) bDefinedCount += 1;
  }
  if (aDefinedCount !== bDefinedCount) return false;

  for (let i = 0; i < aKeys.length; i += 1) {
    const k = aKeys[i]!;
    const av = aObj[k];
    if (av === undefined) continue;
    if (!deepEqual(av, bObj[k])) return false;
  }
  return true;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Strip duplicate legacy `leader.chat` payloads whenever structured `leader.timeline`
 * is present so SSE / HTTP snapshots never serialize both copies on the wire.
 */
export function stripDuplicateLeaderChat(snapshot: StudioSnapshot): StudioSnapshot {
  let changed = false;
  const leaders = snapshot.leaders.map((leader) => {
    if (leader.chat !== undefined && leader.timeline !== undefined) {
      changed = true;
      const { chat: _omitted, ...rest } = leader;
      return rest as PmLeader;
    }
    return leader;
  });
  return changed ? { ...snapshot, leaders } : snapshot;
}

/**
 * Strip cold, large leader blobs (`projectFile`, `memoryFile`, `recentAutoArchivedItems`)
 * from high-frequency hot SSE frames so 30+ session bursts never repeatedly serialize/diff
 * multi-KB text documents; clients lazily fetch them via `GET /leader-cold?pmId=...`.
 */
export function stripColdLeaderFields(snapshot: StudioSnapshot): StudioSnapshot {
  const base = stripDuplicateLeaderChat(snapshot);
  let changed = false;
  const leaders = base.leaders.map((leader) => {
    if (
      leader.projectFile !== undefined ||
      leader.memoryFile !== undefined ||
      leader.recentAutoArchivedItems !== undefined
    ) {
      changed = true;
      const {
        projectFile: _pf,
        memoryFile: _mf,
        recentAutoArchivedItems: _archived,
        ...hotLeader
      } = leader;
      return hotLeader as PmLeader;
    }
    return leader;
  });
  return changed ? { ...base, leaders } : base;
}

/**
 * Compute an incremental SSE delta from `prev` to `next`.
 * Returns `null` when a full snapshot frame must be sent (host restart, revision reset,
 * or newly added workspace leader).
 */
export function computeStudioSnapshotDelta(
  prevInput: StudioSnapshot,
  nextInput: StudioSnapshot
): StudioSnapshotDelta | null {
  const prev = stripDuplicateLeaderChat(prevInput);
  const next = stripDuplicateLeaderChat(nextInput);

  if (prev.hostInstanceId !== next.hostInstanceId) return null;
  if (next.revision <= prev.revision) return null;

  const prevLeaderById = new Map<string, PmLeader>();
  for (const leader of prev.leaders) {
    prevLeaderById.set(leader.id, leader);
  }
  for (const leader of next.leaders) {
    if (!prevLeaderById.has(leader.id)) {
      // Newly added workspace leader: send full snapshot once.
      return null;
    }
  }

  const delta: {
    baseRevision: number;
    revision: number;
    hostInstanceId?: string;
    serverTimeMs?: number;
    dshVersion?: string;
    globalPreferences?: StudioSnapshot['globalPreferences'];
    availableModels?: StudioSnapshot['availableModels'];
    availableModelsRemoved?: boolean;
    tasksOrder?: string[];
    taskUpserts?: OfficeTask[];
    unboundArchives?: StudioSnapshot['unboundArchives'];
    leadersOrder?: string[];
    leaderPatches?: Record<string, Partial<PmLeader>>;
    leaderRemovedFields?: Record<string, string[]>;
  } = {
    baseRevision: prev.revision,
    revision: next.revision,
    ...(next.hostInstanceId !== undefined ? { hostInstanceId: next.hostInstanceId } : {}),
    ...(next.serverTimeMs !== undefined ? { serverTimeMs: next.serverTimeMs } : {})
  };

  if (prev.dshVersion !== next.dshVersion) {
    delta.dshVersion = next.dshVersion;
  }
  if (!deepEqual(prev.globalPreferences, next.globalPreferences)) {
    delta.globalPreferences = next.globalPreferences;
  }
  if (next.availableModels === undefined) {
    if (prev.availableModels !== undefined) {
      delta.availableModelsRemoved = true;
    }
  } else if (!deepEqual(prev.availableModels, next.availableModels)) {
    delta.availableModels = next.availableModels;
  }
  if (!deepEqual(prev.unboundArchives, next.unboundArchives)) {
    delta.unboundArchives = next.unboundArchives;
  }

  const prevTaskIds = prev.tasks.map((t) => t.id);
  const nextTaskIds = next.tasks.map((t) => t.id);
  if (!stringArraysEqual(prevTaskIds, nextTaskIds)) {
    delta.tasksOrder = nextTaskIds;
  }
  const prevTaskById = new Map<string, OfficeTask>();
  for (const task of prev.tasks) {
    prevTaskById.set(task.id, task);
  }
  const taskUpserts: OfficeTask[] = [];
  for (const task of next.tasks) {
    const prevTask = prevTaskById.get(task.id);
    if (!prevTask || !deepEqual(prevTask, task)) {
      taskUpserts.push(task);
    }
  }
  if (taskUpserts.length > 0) {
    delta.taskUpserts = taskUpserts;
  }

  const prevLeaderIds = prev.leaders.map((l) => l.id);
  const nextLeaderIds = next.leaders.map((l) => l.id);
  if (!stringArraysEqual(prevLeaderIds, nextLeaderIds)) {
    delta.leadersOrder = nextLeaderIds;
  }

  const leaderPatches: Record<string, Partial<PmLeader>> = {};
  const leaderRemovedFields: Record<string, string[]> = {};
  let hasLeaderPatches = false;
  let hasLeaderRemovedFields = false;

  for (const nextLeader of next.leaders) {
    const prevLeader = prevLeaderById.get(nextLeader.id)!;
    const prevRec = prevLeader as unknown as Record<string, unknown>;
    const nextRec = nextLeader as unknown as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    const removed: string[] = [];

    for (const key of Object.keys(nextRec)) {
      const nextVal = nextRec[key];
      const prevVal = prevRec[key];
      if (nextVal === undefined) {
        if (prevVal !== undefined) {
          removed.push(key);
        }
        continue;
      }
      if (!deepEqual(prevVal, nextVal)) {
        patch[key] = nextVal;
      }
    }
    for (const key of Object.keys(prevRec)) {
      if (prevRec[key] !== undefined && !(key in nextRec)) {
        removed.push(key);
      }
    }

    if (Object.keys(patch).length > 0) {
      leaderPatches[nextLeader.id] = patch as Partial<PmLeader>;
      hasLeaderPatches = true;
    }
    if (removed.length > 0) {
      leaderRemovedFields[nextLeader.id] = removed;
      hasLeaderRemovedFields = true;
    }
  }

  if (hasLeaderPatches) {
    delta.leaderPatches = leaderPatches;
  }
  if (hasLeaderRemovedFields) {
    delta.leaderRemovedFields = leaderRemovedFields;
  }

  return delta;
}

/**
 * Apply an incremental SSE delta onto `base`.
 * Returns `null` on revision gap, host restart, or missing entity reference so the client
 * can self-heal via a full `GET /snapshot` resync.
 */
export function applyStudioSnapshotDelta(
  base: StudioSnapshot | null | undefined,
  delta: StudioSnapshotDelta | null | undefined
): StudioSnapshot | null {
  if (!base || !delta) return null;
  if (delta.baseRevision !== base.revision) return null;
  if (delta.revision < base.revision) return null;
  if (
    delta.hostInstanceId !== undefined &&
    base.hostInstanceId !== undefined &&
    delta.hostInstanceId !== base.hostInstanceId
  ) {
    return null;
  }

  // Reconstruct tasks while preserving object references for unchanged tasks.
  let nextTasks = base.tasks;
  const hasTaskOrder = delta.tasksOrder !== undefined;
  const hasTaskUpserts = delta.taskUpserts !== undefined && delta.taskUpserts.length > 0;
  if (hasTaskOrder || hasTaskUpserts) {
    const prevTaskById = new Map<string, OfficeTask>();
    for (const t of base.tasks) {
      prevTaskById.set(t.id, t);
    }
    const upsertById = new Map<string, OfficeTask>();
    if (delta.taskUpserts) {
      for (const t of delta.taskUpserts) {
        upsertById.set(t.id, t);
      }
    }
    const targetOrder = delta.tasksOrder ?? base.tasks.map((t) => t.id);
    const rebuilt: OfficeTask[] = [];
    for (const id of targetOrder) {
      const task = upsertById.get(id) ?? prevTaskById.get(id);
      if (!task) return null;
      rebuilt.push(task);
    }
    nextTasks = rebuilt;
  }

  // Reconstruct leaders while preserving object references for unchanged leaders.
  const prevLeaderById = new Map<string, PmLeader>();
  for (const leader of base.leaders) {
    prevLeaderById.set(leader.id, leader);
  }
  const targetLeaderIds = delta.leadersOrder ?? base.leaders.map((l) => l.id);
  const leaderPatches = delta.leaderPatches;
  const leaderRemovedFields = delta.leaderRemovedFields;
  let leadersChanged = delta.leadersOrder !== undefined;
  const rebuiltLeaders: PmLeader[] = [];

  for (const id of targetLeaderIds) {
    const prevLeader = prevLeaderById.get(id);
    if (!prevLeader) return null;
    const patch = leaderPatches?.[id];
    const removed = leaderRemovedFields?.[id];
    if (!patch && (!removed || removed.length === 0)) {
      rebuiltLeaders.push(prevLeader);
      continue;
    }
    leadersChanged = true;
    const nextRec: Record<string, unknown> = { ...(prevLeader as unknown as Record<string, unknown>) };
    if (removed) {
      for (const key of removed) {
        delete nextRec[key];
      }
    }
    if (patch) {
      Object.assign(nextRec, patch);
    }
    rebuiltLeaders.push(nextRec as unknown as PmLeader);
  }

  const nextAvailableModels = delta.availableModelsRemoved
    ? undefined
    : delta.availableModels !== undefined
      ? delta.availableModels
      : base.availableModels;

  const hostInstanceId = delta.hostInstanceId ?? base.hostInstanceId;
  const serverTimeMs = delta.serverTimeMs ?? base.serverTimeMs;

  return {
    revision: delta.revision,
    ...(hostInstanceId !== undefined ? { hostInstanceId } : {}),
    ...(serverTimeMs !== undefined ? { serverTimeMs } : {}),
    dshVersion: delta.dshVersion ?? base.dshVersion,
    globalPreferences: delta.globalPreferences ?? base.globalPreferences,
    ...(nextAvailableModels !== undefined ? { availableModels: nextAvailableModels } : {}),
    leaders: leadersChanged ? rebuiltLeaders : base.leaders,
    tasks: nextTasks,
    unboundArchives: delta.unboundArchives ?? base.unboundArchives
  };
}
