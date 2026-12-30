import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM Read State Test Failed: ${msg}`);
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function testHostReadPersistence() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-read-state-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = path.join(tmpRoot, 'home');
  try {
    const { PmStore } = await import(pathToFileURL(path.join(ROOT, 'dist/storage/pm-store.js')).href);
    const { WorktreeOrchestrator } = await import(
      pathToFileURL(path.join(ROOT, 'dist/host/worktree-orchestrator.js')).href
    );
    const { ContextGovernor } = await import(
      pathToFileURL(path.join(ROOT, 'dist/host/context-governor.js')).href
    );
    const { RuntimeHub } = await import(pathToFileURL(path.join(ROOT, 'dist/host/runtime-hub.js')).href);

    const repoRoot = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    const wsId = 'ws-read-state';
    const sid = 'session-read-1';
    const pmId = `pm-${wsId}`;
    let snapshotTurn = 1;
    const session = {
      id: sid,
      header: { id: sid, cwd: repoRoot, origin: 'user' },
      snapshotEvents: () => [{ type: 'turn/end', seq: 10, data: { turn: snapshotTurn } }]
    };
    let running = false;
    const wsEntity = { id: wsId, defaultEnvironmentId: 'env-read', title: 'ReadStateRepo', sessionIds: [sid] };
    const listeners = new Map();
    const dshReadMarks = [];
    const emit = (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    };
    const services = {
      workspaceRegistry: {
        list: () => [wsEntity],
        get: (id) => (id === wsId ? wsEntity : undefined),
        resolveBySession: (id) => (id === sid ? wsEntity : undefined),
        environments: { mainDirectory: () => repoRoot }
      },
      sessions: { get: (id) => (id === sid ? session : undefined), list: () => [session] },
      agents: {
        get: (id) => (id === sid ? { id, status: running ? 'running' : 'idle' } : undefined),
        list: () => [{ id: sid, status: running ? 'running' : 'idle', session }]
      },
      sessionStatus: {
        mark: async (id, action) => {
          dshReadMarks.push([id, action]);
        }
      },
      workingDirectory: { get: () => repoRoot },
      worktrees: { sessionState: () => undefined },
      profileContext: { runtimeVersion: '0.4.0-rc.1' }
    };
    const ctx = {
      get: (name) => services[name],
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(fn);
        return () => listeners.get(event)?.delete(fn);
      }
    };

    const store = new PmStore(process.env['DSH_HOME']);
    const archiveId = store.ensureProjectArchive({
      workspaceId: wsId,
      name: 'ReadStateRepo',
      path: repoRoot
    }).meta.archiveId;
    const buildHub = () => {
      const orchestrator = new WorktreeOrchestrator(ctx, store);
      const governor = new ContextGovernor(ctx, store);
      return new RuntimeHub(ctx, store, orchestrator, governor);
    };

    let hub = buildHub();
    let detach = hub.attachHostEvents();
    await wait(20);
    // Hydration from the live log established the latest completed turn.
    emit('session/event', session, { type: 'turn/end', seq: 10, data: { turn: 1 } });

    // 1. A completed turn is unread on the Host snapshot.
    running = true;
    emit('api-session/status', sid, true);
    running = false;
    emit('api-session/status', sid, false);
    let snapshot = hub.buildSnapshot();
    let task = snapshot.tasks.find((entry) => entry.sessionId === sid);
    assert(task && task.status === 'done', `completed turn must surface as done, got ${JSON.stringify(snapshot.tasks)}`);

    // 2. Mark read (v4 Rule 1 & 2): clears green check (`read: true`, `acknowledgedAt`),
    // stays quietly seated for 20m, persists read flag, exposes it to clients.
    const markRes1 = await hub.markTaskRead(pmId, sid);
    assert(markRes1.ok === true && markRes1.statusCode === 200, `markTaskRead must succeed, got ${JSON.stringify(markRes1)}`);
    snapshot = markRes1.snapshot;
    const readSeatedTask = snapshot.tasks.find((entry) => entry.sessionId === sid);
    assert(
      readSeatedTask && readSeatedTask.read === true && Boolean(readSeatedTask.acknowledgedAt),
      `marking read must clear green check (read=true) while staying quietly seated for 20m, got ${JSON.stringify(readSeatedTask)}`
    );
    assert(
      dshReadMarks.length === 1 &&
        dshReadMarks[0][0] === sid &&
        dshReadMarks[0][1].type === 'read' &&
        dshReadMarks[0][1].throughTurn === 1,
      `Host markTaskRead must clear DSH's shared reading record, got ${JSON.stringify(dshReadMarks)}`
    );
    let meta = store.findMetaByWorkspaceId(wsId);
    assert(
      meta?.readCompletedSessionIds.includes(sid),
      'marking read must persist readCompletedSessionIds in meta.json'
    );
    let leader = snapshot.leaders.find((entry) => entry.workspaceId === wsId);
    assert(
      leader?.readCompletedSessionIds?.includes(sid),
      'snapshot leader must expose persisted read ids to survive client remounts'
    );

    // 3. Idempotent: repeated read clicks do not duplicate or resurrect unread green check.
    const markRes2 = await hub.markTaskRead(pmId, sid);
    assert(markRes2.ok === true && markRes2.alreadyRead === true, `repeated markTaskRead must be idempotent, got ${JSON.stringify(markRes2)}`);
    snapshot = markRes2.snapshot;
    meta = store.findMetaByWorkspaceId(wsId);
    assert(
      meta?.readCompletedSessionIds.filter((id) => id === sid).length === 1,
      `read ids must stay unique, got ${JSON.stringify(meta?.readCompletedSessionIds)}`
    );
    const repeatTask = snapshot.tasks.find((entry) => entry.sessionId === sid);
    assert(!repeatTask || repeatTask.read === true, 'repeated mark read must never resurrect an unread green check');

    // 4. Host restart: read state stays persisted (never resurrects as unread), and once 20m standby expires it leaves canvas.
    detach();
    const expiredIso = new Date(Date.now() - 25 * 60_000).toISOString();
    store.upsertSessionLifecycle(archiveId, sid, { acknowledgedAt: expiredIso, lastTouchedAt: expiredIso });
    const store2 = new PmStore(process.env['DSH_HOME']);
    const orchestrator2 = new WorktreeOrchestrator(ctx, store2);
    const governor2 = new ContextGovernor(ctx, store2);
    hub = new RuntimeHub(ctx, store2, orchestrator2, governor2);
    detach = hub.attachHostEvents();
    await wait(20);
    snapshot = hub.buildSnapshot();
    assert(
      !snapshot.tasks.some((entry) => entry.sessionId === sid),
      'after 20m standby expires and host restarts, read task must leave canvas and never resurrect as unread'
    );
    leader = snapshot.leaders.find((entry) => entry.workspaceId === wsId);
    assert(
      leader?.readCompletedSessionIds?.includes(sid),
      'read ids must still be present after constructing a fresh store/hub'
    );

    // 5. Genuinely new content: a new run clears the old read flag and can
    // raise the unread marker again once it completes.
    running = true;
    emit('api-session/status', sid, true);
    meta = store2.findMetaByWorkspaceId(wsId);
    assert(
      !meta?.readCompletedSessionIds.includes(sid),
      'starting a new run must clear the previous read flag so new content can notify'
    );
    leader = hub.buildSnapshot().leaders.find((entry) => entry.workspaceId === wsId);
    assert(
      leader?.readCompletedSessionIds?.includes(sid) !== true,
      'new run must remove the old read id from the snapshot'
    );
    snapshotTurn = 2;
    emit('session/event', session, { type: 'turn/end', seq: 20, data: { turn: 2 } });
    running = false;
    emit('api-session/status', sid, false);
    snapshot = hub.buildSnapshot();
    task = snapshot.tasks.find((entry) => entry.sessionId === sid);
    assert(task && task.status === 'done', 'new completed content must surface as unread again');

    // 6. Hot-reload edge: the persisted read id acknowledges turn 1, while the
    // live log already contains turn 2. Hydration must not let the old read id
    // mask that genuinely newer completion.
    detach();
    store2.markSessionCompletedRead(archiveId, sid, 1);
    snapshotTurn = 2;
    const store3 = new PmStore(process.env['DSH_HOME']);
    const orchestrator3 = new WorktreeOrchestrator(ctx, store3);
    const governor3 = new ContextGovernor(ctx, store3);
    hub = new RuntimeHub(ctx, store3, orchestrator3, governor3);
    detach = hub.attachHostEvents();
    await wait(20);
    leader = hub.buildSnapshot().leaders.find((entry) => entry.workspaceId === wsId);
    assert(
      leader?.readCompletedSessionIds?.includes(sid) !== true,
      'a read id for turn 1 must not mask a turn 2 completion after hot reload'
    );
    const beforeRetiredMark = dshReadMarks.length;
    await hub.markSessionReadForArchive(archiveId, sid, { retired: true });
    assert(
      dshReadMarks.length === beforeRetiredMark + 1 &&
        dshReadMarks.at(-1)[1].throughTurn === Number.MAX_SAFE_INTEGER,
      'closing/sweeping a retired Quick Q&A must clear its latest DSH completion'
    );
    detach();

    console.log(
      '[PASS] Host read state persisted, idempotent, survives restart, removed by new run, turn-aware across hot reload, retired Quick Q&A synced, and exposed to clients.'
    );
  } finally {
    if (prevDshHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevDshHome;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient temp cleanup locks
    }
  }
}

async function testClientReadSynthesis() {
  const { synthesizeDeskTasks } = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/task-synthesis.js')).href
  );
  const { isUnreadDoneTask, taskVisualStatus } = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/session-selectors.js')).href
  );
  const { markTaskReadEverywhere } = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/read-state.js')).href
  );

  const sid = 'session-research-1';
  const baseLeader = {
    id: 'pm-ws',
    workspaceId: 'ws',
    pmSessionId: null,
    quickQaSessionId: null,
    readCompletedSessionIds: []
  };
  const baseInput = {
    leaders: [baseLeader],
    hostTasks: [],
    workspaces: { phase: 'ready', items: [{ workspaceId: 'ws', sessionIds: [sid] }], archivedSessionIds: [] },
    sessions: {
      phase: 'ready',
      byId: {
        [sid]: {
          title: '调研',
          displayTitle: '[调研] 侧栏蓝鲸 logo',
          running: false,
          blank: false
        }
      }
    },
    statuses: {
      byId: {
        [sid]: { running: false, pending: false, unread: true, failed: false }
      }
    },
    locallyReadIds: [],
    activeTarget: null
  };

  // 1. DSH reports unread -> green completion hand task.
  let tasks = synthesizeDeskTasks(baseInput);
  assert(tasks.length === 1 && tasks[0].status === 'done' && tasks[0].read !== true, 'unread completion must raise a done task');
  assert(isUnreadDoneTask(tasks[0]) === true && taskVisualStatus(tasks[0]) === 'done', 'unread task must render as done');

  // 2. Persisted read flag from a previous mount hides it even though DSH's
  // in-memory completionUnread is still true (the refresh/reconnect bug).
  tasks = synthesizeDeskTasks({
    ...baseInput,
    leaders: [{ ...baseLeader, readCompletedSessionIds: [sid] }]
  });
  assert(
    tasks.length === 0,
    `persisted read must suppress a stale DSH unread reminder after remount, got ${JSON.stringify(tasks)}`
  );

  // 3. The selected read desk stays mounted for its conversation but is
  // flagged read: no green hand, no "done" visual, no read button.
  tasks = synthesizeDeskTasks({
    ...baseInput,
    leaders: [{ ...baseLeader, readCompletedSessionIds: [sid] }],
    activeTarget: { type: 'task', pmId: 'pm-ws', taskId: sid }
  });
  assert(tasks.length === 1 && tasks[0].read === true, 'selected read desk must stay mounted with read=true');
  assert(tasks[0].progress.includes('已读'), 'selected read desk must explain that it is read');
  assert(isUnreadDoneTask(tasks[0]) === false, 'read selected desk must not raise the green unread hand');
  assert(taskVisualStatus(tasks[0]) === 'idle', 'read selected desk must render with an idle status');

  // 4. Optimistic local read before the Host snapshot arrives behaves the same.
  tasks = synthesizeDeskTasks({
    ...baseInput,
    locallyReadIds: [sid],
    activeTarget: { type: 'task', pmId: 'pm-ws', taskId: sid }
  });
  assert(tasks.length === 1 && tasks[0].read === true, 'optimistic local read must suppress the green hand immediately');
  tasks = synthesizeDeskTasks({ ...baseInput, locallyReadIds: [sid] });
  assert(tasks.length === 0, 'optimistic read must remove an unselected done desk');

  // 5. New content really raises unread again: Host cleared its read flag, DSH
  // marked a newer completion, and the selected desk is no longer read.
  tasks = synthesizeDeskTasks({
    ...baseInput,
    activeTarget: { type: 'task', pmId: 'pm-ws', taskId: sid }
  });
  assert(tasks.length === 1 && tasks[0].status === 'done' && tasks[0].read !== true, 'new unread content must resurface');
  assert(isUnreadDoneTask(tasks[0]) === true, 'new unread content must raise the green hand again');

  // 6. DSH mark is invoked with unread=false and plugin persistence still runs
  // even if DSH's remote rejects; failures are surfaced rather than swallowed.
  const calls = [];
  let persisted = 0;
  const fakeSnapshot = { leaders: [], tasks: [], unboundArchives: [] };
  let result = await markTaskReadEverywhere({
    sessionId: sid,
    sessionStatus: {
      mark: async (id, unread) => {
        calls.push([id, unread]);
      }
    },
    persist: async () => {
      persisted += 1;
      return { ok: true, snapshot: fakeSnapshot };
    }
  });
  assert(calls.length === 1 && calls[0][0] === sid && calls[0][1] === false, 'DSH mark(session,false) must be called');
  assert(persisted === 1 && result.snapshot === fakeSnapshot && !result.message, 'normal read must persist without warning');

  calls.length = 0;
  persisted = 0;
  result = await markTaskReadEverywhere({
    sessionId: sid,
    sessionStatus: {
      mark: async (id, unread) => {
        calls.push([id, unread]);
      },
      readingReady: { getSnapshot: () => false }
    },
    persist: async () => {
      persisted += 1;
      return { ok: true, snapshot: fakeSnapshot };
    }
  });
  assert(
    calls.length === 0 && persisted === 1 && !result.message,
    'an unready client reading baseline must skip DSH mark without a false warning; Host still persists'
  );

  calls.length = 0;
  persisted = 0;
  result = await markTaskReadEverywhere({
    sessionId: sid,
    sessionStatus: {
      mark: async (id, unread) => {
        calls.push([id, unread]);
        throw new Error('reading unavailable');
      }
    },
    persist: async () => {
      persisted += 1;
      return { ok: true, snapshot: fakeSnapshot };
    }
  });
  assert(calls.length === 1 && persisted === 1, 'plugin persistence must still run when DSH mark fails');
  assert(
    typeof result.message === 'string' && result.message.includes('DSH 未读状态同步失败'),
    'DSH mark failure must be surfaced to the user'
  );

  console.log(
    '[PASS] Client read synthesis: persisted read suppresses remount/reconnect, selected read desk renders idle without hand, optimistic read immediate, new content resurfaces, DSH mark called.'
  );
}

function createManualReact() {
  const states = [];
  const refs = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children };
    },
    Fragment: Symbol('Fragment'),
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [
        states[idx],
        (next) => {
          states[idx] = typeof next === 'function' ? next(states[idx]) : next;
        }
      ];
    },
    useRef(init) {
      const idx = refCursor++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useEffect(fn, deps) {
      const idx = effectCursor++;
      const prev = effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((dep, i) => !Object.is(dep, prev.deps[i]));
      if (changed) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup();
        const cleanup = fn();
        effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
      }
    },
    useMemo(fn) {
      return fn();
    },
    useCallback(fn) {
      return fn;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
    },
    unmount() {
      for (const eff of effects) {
        if (eff && typeof eff.cleanup === 'function') {
          eff.cleanup();
          eff.cleanup = null;
        }
      }
    }
  };
}

function findNode(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findNode(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) findNode(child, predicate, out);
  }
  return out;
}

async function testConcurrentReadClicksAndRollback() {
  const { createStudioMainPanel } = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/components/StudioMainPanel.js')).href
  );
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  try {
    globalThis.window = {
      innerWidth: 1280,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    };
    const React = createManualReact();
    const ctx = { get: () => undefined, slots: {}, effect: () => () => undefined };
    const Panel = createStudioMainPanel(React, ctx);
    const ids = ['session-action-1', 'session-action-2', 'session-action-3'];
    const leader = {
      id: 'pm-ws',
      workspaceId: 'ws',
      archiveId: 'arch-read',
      name: 'ReadRepo',
      short: 'RR',
      accent: '#38bdf8',
      quickQa: null,
      readCompletedSessionIds: [],
      pmSessionId: null,
      quickQaSessionId: null,
      pendingNotes: [],
      repoSources: [],
      prefOverrides: {},
      readyWorktrees: [],
      timeline: []
    };
    const globalPreferences = {
      isolation: 'worktree',
      mergePolicy: 'confirm',
      contextPolicy: 'auto',
      archivePolicy: 'on_read',
      taskModel: { mode: 'follow_pm' }
    };
    let revision = 1;
    const readIds = [];
    const makeSnapshot = () => ({
      revision: revision++,
      leaders: [{ ...leader, readCompletedSessionIds: [...readIds] }],
      tasks: [],
      globalPreferences,
      availableModels: [],
      unboundArchives: []
    });
    const byId = {};
    const statusMap = new Map();
    for (const id of ids) {
      byId[id] = {
        id,
        title: id,
        displayTitle: `调研 ${id}`,
        running: false,
        blank: false,
        updatedAt: 1
      };
      statusMap.set(id, {
        running: false,
        pendingInteraction: undefined,
        completionUnread: true,
        completionFailed: false
      });
    }
    const wsSnap = {
      phase: 'ready',
      items: [{ workspaceId: 'ws', sessionIds: ids }],
      archivedSessionIds: []
    };
    const sessSnap = { phase: 'ready', ids, byId };
    const props = {
      useWorkspaces: (selector) => selector(wsSnap),
      useSessions: (selector) => selector(sessSnap),
      useSessionStatus: (selector) => selector(statusMap),
      SessionProvider: () => null,
      renderSlot: () => null
    };
    const response = (body) => ({ ok: true, status: 200, json: async () => body });
    const pending = new Map();
    let readCalls = 0;
    globalThis.fetch = async (url, options = {}) => {
      if (String(url).endsWith('/snapshot')) return response(makeSnapshot());
      if (String(url).endsWith('/task/mark-read')) {
        readCalls += 1;
        const body = JSON.parse(options.body);
        if (body.taskId === ids[2]) {
          return { ok: false, status: 500, json: async () => ({ error: 'persist failed' }) };
        }
        return new Promise((resolve) => pending.set(body.taskId, resolve));
      }
      return response({ ok: true, sessionId: 'pm-session', snapshot: makeSnapshot() });
    };

    const render = () => {
      React.beginRender();
      return Panel(props);
    };
    let tree = render();
    await wait(10);
    tree = render();
    let workbench = findNode(tree, (el) => el.props && typeof el.props.onMarkTaskRead === 'function')[0];
    assert(workbench, 'StudioMainPanel must render a workbench with onMarkTaskRead');
    assert(workbench.props.tasks.length === 3, 'all three unread completed desks must start visible');

    // Clicking two different tasks while the first request is still pending
    // must not let the shared action lock swallow the second read; a duplicate
    // click on the same task must be ignored.
    workbench.props.onMarkTaskRead('pm-ws', ids[0]);
    workbench.props.onMarkTaskRead('pm-ws', ids[1]);
    workbench.props.onMarkTaskRead('pm-ws', ids[0]);
    await wait(0);
    assert(readCalls === 2, `two different read clicks must both post (got ${readCalls})`);

    readIds.push(ids[0]);
    pending.get(ids[0])(response({ ok: true, snapshot: makeSnapshot() }));
    pending.delete(ids[0]);
    await wait(0);
    readIds.push(ids[1]);
    pending.get(ids[1])(response({ ok: true, snapshot: makeSnapshot() }));
    pending.delete(ids[1]);
    await wait(10);
    tree = render();
    workbench = findNode(tree, (el) => el.props && typeof el.props.onMarkTaskRead === 'function')[0];
    assert(
      workbench.props.tasks.filter((t) => t.status === 'done' && !t.read).map((t) => t.id).join(',') === ids[2],
      `both acknowledged reads must clear unread green check immediately (v4 no 2s kick-off), got ${JSON.stringify(workbench.props.tasks.map((t) => ({ id: t.id, read: t.read })))}`
    );

    // A failed persistence must roll back the optimistic local read.
    workbench.props.onMarkTaskRead('pm-ws', ids[2]);
    await wait(10);
    tree = render();
    workbench = findNode(tree, (el) => el.props && typeof el.props.onMarkTaskRead === 'function')[0];
    assert(
      workbench.props.tasks.some((t) => t.id === ids[2]),
      'a failed read persistence must restore the unread desk for retry'
    );
    React.unmount();
    console.log(
      '[PASS] Concurrent read clicks both persist (per-task lock), duplicate click is ignored, and failed persistence rolls local read back.'
    );
  } finally {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
}

async function testReadStateReboundV2Scenarios() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-read-v2-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = path.join(tmpRoot, 'home');
  try {
    const { PmStore } = await import(pathToFileURL(path.join(ROOT, 'dist/storage/pm-store.js')).href);
    const { WorktreeOrchestrator } = await import(
      pathToFileURL(path.join(ROOT, 'dist/host/worktree-orchestrator.js')).href
    );
    const { ContextGovernor } = await import(
      pathToFileURL(path.join(ROOT, 'dist/host/context-governor.js')).href
    );
    const { RuntimeHub } = await import(pathToFileURL(path.join(ROOT, 'dist/host/runtime-hub.js')).href);
    const { WorkspaceArchiveGovernor } = await import(
      pathToFileURL(path.join(ROOT, 'dist/host/workspace-archive-governor.js')).href
    );
    const { synthesizeDeskTasks } = await import(
      pathToFileURL(path.join(ROOT, 'dist/client/task-synthesis.js')).href
    );

    const repoRoot = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    const wsId = 'ws-rebound-v2';
    const pmId = `pm-${wsId}`;
    const sidNativeRead = 'session-native-read-1';
    const sidDormant = 'session-dormant-turn5';
    const sidLaggingDsh = 'session-lagging-dsh';
    const sidRunning = 'session-running-active';
    const allSids = [sidNativeRead, sidDormant, sidLaggingDsh, sidRunning];

    // Seed archive with dispatchedSessions matching the exact production bug:
    // sidNativeRead was read natively in DSH (so NOT yet in meta.readCompletedSessionIds),
    // sidLaggingDsh was marked read in plugin at turn 3 while DSH lagged at readTurn 2,
    // sidDormant completed turn 5 while dormant (not in sessions.list()).
    const store = new PmStore(process.env['DSH_HOME']);
    const archiveId = store.ensureProjectArchive({
      workspaceId: wsId,
      name: 'ReboundV2Repo',
      path: repoRoot
    }).meta.archiveId;
    const baseMeta = store.getMetaByArchiveId(archiveId);
    const oldTouchIso = new Date(Date.now() - 25 * 60_000).toISOString();
    store.saveMeta({
      ...baseMeta,
      dispatchedSessions: {
        [sidNativeRead]: {
          kind: 'desk',
          title: 'Native Read Desk',
          awaitingReport: false,
          dispatchedAt: oldTouchIso
        },
        [sidDormant]: {
          kind: 'desk',
          title: 'Dormant Turn 5 Desk',
          awaitingReport: false,
          dispatchedAt: oldTouchIso
        },
        [sidLaggingDsh]: {
          kind: 'desk',
          title: 'Lagging DSH Desk',
          awaitingReport: false,
          dispatchedAt: oldTouchIso
        },
        [sidRunning]: {
          kind: 'desk',
          title: 'Running Desk',
          awaitingReport: true,
          dispatchedAt: new Date().toISOString()
        }
      },
      sessionLifecycles: {
        [sidNativeRead]: {
          sessionId: sidNativeRead,
          dispatchedByPm: true,
          role: 'desk',
          acknowledgedAt: oldTouchIso,
          lastTouchedAt: oldTouchIso
        }
      },
      readCompletedSessionIds: [sidLaggingDsh],
      readCompletedSessionTurns: { [sidLaggingDsh]: 3 }
    });

    // Controllable DSH sessionStatus.follow(signal) async stream
    const dshMarks = [];
    const streamWaiters = [];
    const streamQueue = [];
    const pushFrame = (frame) => {
      const waiter = streamWaiters.shift();
      if (waiter) waiter(frame);
      else streamQueue.push(frame);
    };
    const wsEntity = { id: wsId, defaultEnvironmentId: 'env-v2', title: 'ReboundV2Repo', sessionIds: allSids };
    const listeners = new Map();
    const emit = (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    };

    let dormantLoaded = false;
    const dormantSession = {
      id: sidDormant,
      header: { id: sidDormant, cwd: repoRoot, origin: 'user' },
      snapshotEvents: () => [{ type: 'turn/end', seq: 50, data: { turn: 5 } }]
    };

    const services = {
      workspaceRegistry: {
        list: () => [wsEntity],
        get: (id) => (id === wsId ? wsEntity : undefined),
        resolveBySession: (id) => (allSids.includes(id) ? wsEntity : undefined),
        environments: { mainDirectory: () => repoRoot }
      },
      sessionController: {
        list: async () =>
          allSids.map((id) => ({
            id,
            sessionId: id,
            running: id === sidRunning,
            blank: false,
            archived: false
          }))
      },
      sessions: {
        get: (id) => (id === sidDormant && dormantLoaded ? dormantSession : undefined),
        list: () => (dormantLoaded ? [dormantSession] : [])
      },
      agents: {
        get: (id) => ({ id, status: id === sidRunning ? 'running' : 'idle' }),
        list: () => allSids.map((id) => ({ id, status: id === sidRunning ? 'running' : 'idle' }))
      },
      sessionStatus: {
        mark: async (id, action) => {
          dshMarks.push([id, action]);
        },
        follow: (signal) => ({
          async *[Symbol.asyncIterator]() {
            while (!signal.aborted) {
              if (streamQueue.length > 0) {
                yield streamQueue.shift();
                continue;
              }
              const frame = await new Promise((resolve) => {
                const onAbort = () => resolve(null);
                signal.addEventListener('abort', onAbort, { once: true });
                streamWaiters.push((val) => {
                  signal.removeEventListener('abort', onAbort);
                  resolve(val);
                });
              });
              if (!frame) break;
              yield frame;
            }
          }
        })
      },
      workingDirectory: { get: () => repoRoot },
      worktrees: { sessionState: () => undefined },
      profileContext: { runtimeVersion: '0.4.0-rc.1' }
    };
    const ctx = {
      get: (name) => services[name],
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(fn);
        return () => listeners.get(event)?.delete(fn);
      }
    };

    const orchestrator = new WorktreeOrchestrator(ctx, store);
    const governor = new ContextGovernor(ctx, store);
    const hub = new RuntimeHub(ctx, store, orchestrator, governor);
    const detach = hub.attachHostEvents();

    // Push DSH baseline:
    // - sidNativeRead: already read in DSH (completedTurn=12, readTurn=12)
    // - sidDormant: unread at turn 5 (completedTurn=5, readTurn=4)
    // - sidLaggingDsh: DSH lags at readTurn=2 for completedTurn=3 (plugin already read turn 3!)
    pushFrame({
      type: 'baseline',
      items: [
        { sessionId: sidNativeRead, completedTurn: 12, readTurn: 12, manualUnread: false, failed: false },
        { sessionId: sidDormant, completedTurn: 5, readTurn: 4, manualUnread: false, failed: false },
        { sessionId: sidLaggingDsh, completedTurn: 3, readTurn: 2, manualUnread: false, failed: false }
      ]
    });
    await wait(40);

    // 1. Hot-reload hydration must NEVER resurrect sidNativeRead or sidLaggingDsh as unread!
    let snap = hub.buildSnapshot();
    const nativeTask = snap.tasks.find((t) => t.sessionId === sidNativeRead);
    assert(
      !nativeTask || nativeTask.read === true,
      `DSH-read dispatched desk must never resurrect as unread after hot reload, got ${JSON.stringify(nativeTask)}`
    );
    const laggingTask = snap.tasks.find((t) => t.sessionId === sidLaggingDsh);
    assert(
      !laggingTask || laggingTask.read === true,
      `Plugin-read desk with lagging DSH baseline must stay read, got ${JSON.stringify(laggingTask)}`
    );
    assert(
      dshMarks.some(([id, act]) => id === sidLaggingDsh && act.type === 'read' && act.throughTurn === 3),
      `Host must best-effort repair lagging DSH reading record, got ${JSON.stringify(dshMarks)}`
    );
    let metaAfterBoot = store.getMetaByArchiveId(archiveId);
    assert(
      metaAfterBoot.readCompletedSessionIds.includes(sidNativeRead) &&
        metaAfterBoot.readCompletedSessionTurns?.[sidNativeRead] === 12,
      `DSH baseline read state must reconcile into persisted meta, got ids=${JSON.stringify(metaAfterBoot.readCompletedSessionIds)}, turns=${JSON.stringify(metaAfterBoot.readCompletedSessionTurns)}`
    );

    // 2. Dormant turn-5 desk marked read BEFORE live log loads: must record real turn 5 from DSH,
    // and later loading the historical turn/end(5) log must NEVER evict it from readCompletedSessionIds!
    const dormantMark = await hub.markTaskRead(pmId, sidDormant);
    assert(dormantMark.ok === true, `dormant markTaskRead must succeed, got ${JSON.stringify(dormantMark)}`);
    metaAfterBoot = store.getMetaByArchiveId(archiveId);
    assert(
      metaAfterBoot.readCompletedSessionTurns?.[sidDormant] === 5,
      `dormant markTaskRead must record observed DSH turn 5 (never fake 0), got ${JSON.stringify(metaAfterBoot.readCompletedSessionTurns)}`
    );
    // Now load dormant session into memory and trigger historical replay via worktree/session-changed
    dormantLoaded = true;
    emit('worktree/session-changed', { sessionId: sidDormant });
    // Also fire subagent events, archive/unarchive, activity, and repeated snapshot polls
    emit('subagent/start', { parentSessionId: sidDormant });
    emit('subagent/end', { parentSessionId: sidDormant });
    emit('session/event', { id: 'sub-child-1', header: { id: 'sub-child-1', origin: 'subagent', parentSession: sidDormant } }, { type: 'turn/end', seq: 99, data: { turn: 99 } });
    emit('workspace/session-archived', { sessionId: sidDormant });
    emit('workspace/session-unarchiving', { sessionId: sidDormant });
    emit('api-session/activity', sidDormant, Date.now());
    await wait(20);
    snap = hub.buildSnapshot();
    const leaderAfterEvents = snap.leaders.find((l) => l.workspaceId === wsId);
    assert(
      leaderAfterEvents?.readCompletedSessionIds?.includes(sidDormant),
      `historical turn replay / subagent / unarchive / activity must never evict read desk, got ${JSON.stringify(leaderAfterEvents?.readCompletedSessionIds)}`
    );
    const dormantTaskAfterEvents = snap.tasks.find((t) => t.sessionId === sidDormant);
    assert(
      !dormantTaskAfterEvents || dormantTaskAfterEvents.read === true,
      `dormant read desk must never rebound to unread green check, got ${JSON.stringify(dormantTaskAfterEvents)}`
    );

    // 3. Live DSH `changed` frame: a genuinely NEW turn 6 completes -> resurfaces as unread!
    pushFrame({
      type: 'changed',
      state: { sessionId: sidDormant, completedTurn: 6, readTurn: 5, manualUnread: false, failed: false }
    });
    await wait(20);
    snap = hub.buildSnapshot();
    const dormantTurn6 = snap.tasks.find((t) => t.sessionId === sidDormant);
    assert(
      dormantTurn6 && dormantTurn6.status === 'done' && dormantTurn6.read !== true,
      `genuinely newer turn 6 completion must resurface as unread, got ${JSON.stringify(dormantTurn6)}`
    );

    // And reading turn 6 natively in DSH (`changed` frame with readTurn=6) converges back to read!
    pushFrame({
      type: 'changed',
      state: { sessionId: sidDormant, completedTurn: 6, readTurn: 6, manualUnread: false, failed: false }
    });
    await wait(20);
    snap = hub.buildSnapshot();
    const dormantTurn6Read = snap.tasks.find((t) => t.sessionId === sidDormant);
    assert(
      !dormantTurn6Read || dormantTurn6Read.read === true,
      `native DSH read transition must converge Host to read=true, got ${JSON.stringify(dormantTurn6Read)}`
    );
    assert(
      store.getMetaByArchiveId(archiveId)?.readCompletedSessionTurns?.[sidDormant] === 6,
      'native DSH read transition must persist readCompletedSessionTurns=6'
    );

    // 4. Touching a running desk (`recordSessionTouch`) must NOT fabricate acknowledgedAt.
    const arcGov = new WorkspaceArchiveGovernor(ctx, store, governor);
    arcGov.recordSessionTouch(archiveId, sidRunning);
    const runningLc = store.getMetaByArchiveId(archiveId)?.sessionLifecycles?.[sidRunning];
    assert(
      Boolean(runningLc?.lastTouchedAt) && !runningLc?.acknowledgedAt,
      `recordSessionTouch on running desk must update lastTouchedAt without forging acknowledgedAt, got ${JSON.stringify(runningLc)}`
    );

    // 5. PmStore deferred async flush racing against sync markSessionCompletedRead must NEVER overwrite read state on disk!
    const sidRace = 'session-deferred-race';
    store.upsertSessionLifecycle(
      archiveId,
      sidRace,
      { lastTouchedAt: new Date().toISOString() },
      { deferFlush: true }
    );
    const flushPromise = store.flushDeferredWritesAsync();
    // Immediately execute synchronous markSessionCompletedRead while async flush is in flight
    store.markSessionCompletedRead(archiveId, sidRace, 4);
    await flushPromise;
    const freshStore = new PmStore(process.env['DSH_HOME']);
    const reloadedMeta = freshStore.getMetaByArchiveId(archiveId);
    assert(
      reloadedMeta?.readCompletedSessionIds.includes(sidRace) &&
        reloadedMeta?.readCompletedSessionTurns?.[sidRace] === 4,
      `sync markSessionCompletedRead must never be overwritten by concurrent flushDeferredWritesAsync, got ids=${JSON.stringify(reloadedMeta?.readCompletedSessionIds)}, turns=${JSON.stringify(reloadedMeta?.readCompletedSessionTurns)}`
    );

    // 6. Archive rebind must preserve BOTH readCompletedSessionIds AND readCompletedSessionTurns!
    const secondArchive = freshStore.ensureProjectArchive({
      workspaceId: 'ws-temp-other',
      name: 'TempOther',
      path: path.join(tmpRoot, 'other-repo')
    }).meta;
    freshStore.markSessionCompletedRead(secondArchive.archiveId, 'session-from-other', 7);
    freshStore.softUnbindWorkspace(wsId);
    const rebound = freshStore.rebindArchive(
      { workspaceId: 'ws-temp-other', name: 'ReboundV2Repo', path: repoRoot },
      archiveId
    );
    assert(
      rebound.meta.readCompletedSessionIds.includes(sidRace) &&
        rebound.meta.readCompletedSessionIds.includes('session-from-other') &&
        rebound.meta.readCompletedSessionTurns?.[sidRace] === 4 &&
        rebound.meta.readCompletedSessionTurns?.['session-from-other'] === 7,
      `rebindArchive must merge both readCompletedSessionIds and readCompletedSessionTurns, got turns=${JSON.stringify(rebound.meta.readCompletedSessionTurns)}`
    );

    // 6b. When a dormant session is marked read WITHOUT DSH follow() and WITHOUT live log loaded,
    // Host must NOT fabricate readTurn=0 so later historical turn/end(turn=4) hydration cannot evict it!
    const sidNoTurnSource = 'session-no-turn-source';
    const wsNoFollow = {
      id: 'ws-no-follow',
      defaultEnvironmentId: 'env-nf',
      title: 'NoFollowRepo',
      sessionIds: [sidNoTurnSource]
    };
    const nfListeners = new Map();
    const nfEmit = (ev, ...args) => {
      for (const fn of nfListeners.get(ev) ?? []) fn(...args);
    };
    let nfLoaded = false;
    const nfSession = {
      id: sidNoTurnSource,
      header: { id: sidNoTurnSource, cwd: repoRoot, origin: 'user' },
      snapshotEvents: () => [{ type: 'turn/end', seq: 40, data: { turn: 4 } }]
    };
    const nfServices = {
      workspaceRegistry: {
        list: () => [wsNoFollow],
        get: (id) => (id === 'ws-no-follow' ? wsNoFollow : undefined),
        resolveBySession: (id) => (id === sidNoTurnSource ? wsNoFollow : undefined),
        environments: { mainDirectory: () => repoRoot }
      },
      sessions: {
        get: (id) => (id === sidNoTurnSource && nfLoaded ? nfSession : undefined),
        list: () => (nfLoaded ? [nfSession] : [])
      },
      agents: { get: () => ({ id: sidNoTurnSource, status: 'idle' }), list: () => [] },
      sessionStatus: { mark: async () => undefined },
      workingDirectory: { get: () => repoRoot },
      worktrees: { sessionState: () => undefined },
      profileContext: { runtimeVersion: '0.4.0-rc.1' }
    };
    const nfCtx = {
      get: (name) => nfServices[name],
      on: (ev, fn) => {
        if (!nfListeners.has(ev)) nfListeners.set(ev, new Set());
        nfListeners.get(ev).add(fn);
        return () => nfListeners.get(ev)?.delete(fn);
      }
    };
    const nfStore = new PmStore(process.env['DSH_HOME']);
    nfStore.ensureProjectArchive({ workspaceId: 'ws-no-follow', name: 'NoFollowRepo', path: repoRoot });
    const nfHub = new RuntimeHub(
      nfCtx,
      nfStore,
      new WorktreeOrchestrator(nfCtx, nfStore),
      new ContextGovernor(nfCtx, nfStore)
    );
    const nfDetach = nfHub.attachHostEvents();
    await wait(20);
    const nfMark = await nfHub.markTaskRead('pm-ws-no-follow', sidNoTurnSource);
    assert(nfMark.ok === true, 'dormant markTaskRead without turn source must succeed');
    const nfMeta = nfStore.findMetaByWorkspaceId('ws-no-follow');
    assert(
      nfMeta?.readCompletedSessionIds.includes(sidNoTurnSource) &&
        nfMeta?.readCompletedSessionTurns?.[sidNoTurnSource] === undefined,
      `unknown turn must NOT write fake 0 into readCompletedSessionTurns, got ${JSON.stringify(nfMeta?.readCompletedSessionTurns)}`
    );
    // Later historical turn/end(4) replay must NOT evict it
    nfLoaded = true;
    nfEmit('worktree/session-changed', { sessionId: sidNoTurnSource });
    const nfSnap = nfHub.buildSnapshot();
    const nfLeader = nfSnap.leaders.find((l) => l.workspaceId === 'ws-no-follow');
    assert(
      nfLeader?.readCompletedSessionIds?.includes(sidNoTurnSource),
      `historical turn/end replay must NOT evict read desk marked without known turn, got ${JSON.stringify(nfLeader?.readCompletedSessionIds)}`
    );
    nfDetach();

    // 7. Client synthesizeDeskTasks: after 20m standby expires, a stale Host `done` task
    // MUST NOT resurrect a green checkmark when live DSH status explicitly reports unread=false!
    const clientTasks = synthesizeDeskTasks({
      leaders: [
        {
          id: pmId,
          workspaceId: wsId,
          pmSessionId: null,
          quickQaSessionId: null,
          readCompletedSessionIds: [],
          sessionLifecycles: {
            [sidNativeRead]: {
              sessionId: sidNativeRead,
              dispatchedByPm: true,
              acknowledgedAt: oldTouchIso,
              lastTouchedAt: oldTouchIso
            }
          }
        }
      ],
      hostTasks: [
        {
          id: sidNativeRead,
          pmId,
          sessionId: sidNativeRead,
          title: 'Stale Host Done',
          status: 'done',
          progress: '已完成，待你查阅',
          subagents: 0,
          logs: []
        }
      ],
      workspaces: {
        phase: 'ready',
        items: [{ workspaceId: wsId, sessionIds: [sidNativeRead] }],
        archivedSessionIds: []
      },
      sessions: {
        phase: 'ready',
        byId: {
          [sidNativeRead]: {
            title: 'Native Read Desk',
            displayTitle: 'Native Read Desk',
            running: false,
            blank: false
          }
        }
      },
      statuses: {
        byId: {
          [sidNativeRead]: { running: false, pending: false, unread: false, failed: false }
        }
      },
      locallyReadIds: [],
      activeTarget: null
    });
    assert(
      clientTasks.length === 0,
      `client synthesis must not resurrect stale host done task when DSH status explicitly reports unread=false after 20m standby expires, got ${JSON.stringify(clientTasks)}`
    );

    detach();
    console.log(
      '[PASS] Read-state rebound v2: DSH follow() convergence, dormant turn resolution, anti-replay, subagent/unarchive immunity, PmStore deferred-flush race guard, rebind turn merge, touch safety, and client 20m anti-resurrection all verified.'
    );
  } finally {
    if (prevDshHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevDshHome;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Windows temp cleanup locks
    }
  }
}

await testHostReadPersistence();
await testClientReadSynthesis();
await testConcurrentReadClicksAndRollback();
await testReadStateReboundV2Scenarios();
