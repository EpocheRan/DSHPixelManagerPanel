import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distMod = await import(pathToFileURL(path.resolve(ROOT, 'dist/index.js')).href);
const synthesisMod = await import(pathToFileURL(path.resolve(ROOT, 'dist/client/task-synthesis.js')).href);
const stylesMod = await import(pathToFileURL(path.resolve(ROOT, 'dist/client/styles.js')).href);

const {
  PmStore,
  WorktreeOrchestrator,
  ContextGovernor,
  PmDispatchWaitGuard,
  RuntimeHub,
  OutputTruncationGovernor
} = distMod;
const { synthesizeDeskTasks } = synthesisMod;
const { STUDIO_CSS } = stylesMod;

const CHROME_CANDIDATES = [
  path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(
    process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    'Google',
    'Chrome',
    'Application',
    'chrome.exe'
  ),
  path.join(
    process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    'Microsoft',
    'Edge',
    'Application',
    'msedge.exe'
  )
];

function findBrowser() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// PART 0: Static CSS Guard (scoped to .pm-studio-native-conv, zero hash classes)
// ============================================================================
{
  const startIdx = STUDIO_CSS.indexOf('.pm-studio-native-conv [data-pm-stale-retry="hidden"]');
  assert(startIdx >= 0, 'Expected .pm-studio-native-conv [data-pm-stale-retry="hidden"] rule in STUDIO_CSS');
  const ruleBlock = STUDIO_CSS.slice(startIdx, STUDIO_CSS.indexOf('}', startIdx) + 1);
  assert(ruleBlock.includes('display: none !important'), 'Stale retry CSS must hide without occupying space');
  assert(ruleBlock.includes('pointer-events: none !important'), 'Stale retry CSS must disable pointer events');
  assert(!/_[a-f0-9]{6,}/i.test(ruleBlock), 'Stale retry CSS must not rely on volatile CSS Module hashes');
  console.log('[PASS] Part 0: Static CSS scoping & hash-independence checks passed.');
}

// ============================================================================
// PART 1: Client `synthesizeDeskTasks` State Machine Regression
// ============================================================================
{
  const leader = {
    id: 'pm-1',
    archiveId: 'arch-1',
    workspaceId: 'ws-1',
    workspacePath: 'D:\\demo',
    name: 'Demo PM',
    short: 'DM',
    accent: '#4e8ef7',
    role: '项目经理',
    projectGoal: '',
    status: 'idle',
    summary: '',
    projectFile: '',
    memoryFile: '',
    pmSessionId: 'pm-sess-1',
    pmMessages: [],
    pendingNotes: [],
    readyWorktrees: [],
    readCompletedSessionIds: []
  };

  const baseWorkspaces = {
    phase: 'ready',
    items: [{ workspaceId: 'ws-1', sessionIds: ['pm-sess-1', 'desk-1'] }],
    archivedSessionIds: []
  };

  // 1.1 Uncontinued latest failed turn -> status === 'error' (retry button shown)
  const failedTasks = synthesizeDeskTasks({
    leaders: [leader],
    hostTasks: [
      {
        id: 'desk-1',
        pmId: 'pm-1',
        title: '修复方案讨论',
        status: 'error',
        progress: 'All Antigravity accounts are unavailable (AGY_ERROR)',
        errorMsg: 'All Antigravity accounts are unavailable (AGY_ERROR)',
        subagents: 0,
        logs: [],
        sessionId: 'desk-1'
      }
    ],
    workspaces: baseWorkspaces,
    sessions: {
      phase: 'ready',
      byId: {
        'desk-1': { displayTitle: '修复方案讨论', running: false, blank: false }
      }
    },
    statuses: {
      byId: {
        'desk-1': { running: false, pending: false, unread: true, failed: true }
      }
    },
    locallyReadIds: [],
    activeTarget: { type: 'task', pmId: 'pm-1', taskId: 'desk-1' }
  });
  assert.equal(failedTasks.length, 1);
  assert.equal(failedTasks[0].status, 'error', 'Latest uncontinued failed turn must show error/retry');

  // 1.2 User manually continues ("挑战下这个方案"): DSH sets running=true while SessionStatusService STILL keeps failed=true!
  const continuedRunningTasks = synthesizeDeskTasks({
    leaders: [leader],
    hostTasks: [
      {
        id: 'desk-1',
        pmId: 'pm-1',
        title: '修复方案讨论',
        status: 'error', // even if Host SSE hasn't arrived yet!
        progress: 'AGY_ERROR',
        errorMsg: 'AGY_ERROR',
        subagents: 0,
        logs: [],
        sessionId: 'desk-1'
      }
    ],
    workspaces: baseWorkspaces,
    sessions: {
      phase: 'ready',
      byId: {
        'desk-1': { displayTitle: '修复方案讨论', running: true, blank: false }
      }
    },
    statuses: {
      byId: {
        'desk-1': { running: true, pending: false, unread: true, failed: true }
      }
    },
    locallyReadIds: [],
    activeTarget: { type: 'task', pmId: 'pm-1', taskId: 'desk-1' }
  });
  assert.equal(continuedRunningTasks.length, 1);
  assert.equal(
    continuedRunningTasks[0].status,
    'running',
    'Manual continuation running turn must override stale DSH st.failed and hide retry button'
  );
  assert.equal(continuedRunningTasks[0].errorMsg, undefined, 'Running task must not carry stale errorMsg');

  // 1.3 New turn pauses for user confirmation while DSH st.failed is STILL true
  const confirmAfterFailTasks = synthesizeDeskTasks({
    leaders: [leader],
    hostTasks: [],
    workspaces: baseWorkspaces,
    sessions: {
      phase: 'ready',
      byId: {
        'desk-1': { displayTitle: '修复方案讨论', running: false, blank: false }
      }
    },
    statuses: {
      byId: {
        'desk-1': { running: false, pending: true, unread: true, failed: true }
      }
    },
    locallyReadIds: [],
    activeTarget: { type: 'task', pmId: 'pm-1', taskId: 'desk-1' }
  });
  assert.equal(
    confirmAfterFailTasks[0].status,
    'confirm',
    'Pending confirmation on new turn must override stale DSH st.failed'
  );

  // 1.4 Optimistic retry consumption: clicking Retry immediately removes error before DSH emits running=true
  const optimisticRetryTasks = synthesizeDeskTasks({
    leaders: [leader],
    hostTasks: [
      {
        id: 'desk-1',
        pmId: 'pm-1',
        title: '修复方案讨论',
        status: 'error',
        progress: 'AGY_ERROR',
        errorMsg: 'AGY_ERROR',
        subagents: 0,
        logs: [],
        sessionId: 'desk-1'
      }
    ],
    workspaces: baseWorkspaces,
    sessions: {
      phase: 'ready',
      byId: {
        'desk-1': { displayTitle: '修复方案讨论', running: false, blank: false }
      }
    },
    statuses: {
      byId: {
        'desk-1': { running: false, pending: false, unread: true, failed: true }
      }
    },
    locallyReadIds: [],
    activeTarget: { type: 'task', pmId: 'pm-1', taskId: 'desk-1' },
    retryingTaskIds: ['desk-1']
  });
  assert.equal(
    optimisticRetryTasks[0].status,
    'running',
    'Clicking retry must optimistically switch task out of error to consume the retry button immediately'
  );

  // 1.5 New turn completes cleanly -> status === 'done'
  const completedTasks = synthesizeDeskTasks({
    leaders: [leader],
    hostTasks: [],
    workspaces: baseWorkspaces,
    sessions: {
      phase: 'ready',
      byId: {
        'desk-1': { displayTitle: '修复方案讨论', running: false, blank: false }
      }
    },
    statuses: {
      byId: {
        'desk-1': { running: false, pending: false, unread: true, failed: false }
      }
    },
    locallyReadIds: [],
    activeTarget: { type: 'task', pmId: 'pm-1', taskId: 'desk-1' }
  });
  assert.equal(completedTasks[0].status, 'done', 'Successful continuation turn must settle as done');

  // 1.6 New turn fails AGAIN -> status === 'error' (fresh retry button reappears!)
  const failedAgainTasks = synthesizeDeskTasks({
    leaders: [leader],
    hostTasks: [],
    workspaces: baseWorkspaces,
    sessions: {
      phase: 'ready',
      byId: {
        'desk-1': { displayTitle: '修复方案讨论', running: false, blank: false }
      }
    },
    statuses: {
      byId: {
        'desk-1': { running: false, pending: false, unread: true, failed: true }
      }
    },
    locallyReadIds: [],
    activeTarget: { type: 'task', pmId: 'pm-1', taskId: 'desk-1' },
    retryingTaskIds: []
  });
  assert.equal(failedAgainTasks[0].status, 'error', 'A brand new failed turn must show a fresh retry button');

  // 1.7 Host fallback task (Loop 2) never resurrects stale error while retrying or running
  const fallbackRunningTasks = synthesizeDeskTasks({
    leaders: [leader],
    hostTasks: [
      {
        id: 'desk-fallback',
        pmId: 'pm-1',
        title: 'Fallback Desk',
        status: 'error',
        progress: 'AGY_ERROR',
        errorMsg: 'AGY_ERROR',
        subagents: 0,
        logs: [],
        sessionId: 'desk-fallback'
      }
    ],
    workspaces: { phase: 'ready', items: [{ workspaceId: 'ws-1', sessionIds: ['pm-sess-1'] }], archivedSessionIds: [] },
    sessions: {
      phase: 'ready',
      byId: {
        'desk-fallback': { displayTitle: 'Fallback Desk', running: true, blank: false }
      }
    },
    statuses: {
      byId: {
        'desk-fallback': { running: true, pending: false, unread: true, failed: true }
      }
    },
    locallyReadIds: [],
    activeTarget: null
  });
  assert.equal(fallbackRunningTasks[0].status, 'running', 'Fallback host task must upgrade to running when live running');

  console.log('[PASS] Part 1: Client synthesizeDeskTasks state machine checks passed (7/7).');
}

// ============================================================================
// PART 2: Host RuntimeHub Lifecycle, Rehydration & Idempotent Retry Guards
// ============================================================================
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-stale-retry-host-'));
  const wsPath = path.join(tmpDir, 'workspace');
  fs.mkdirSync(wsPath, { recursive: true });

  function createFakeHostEnv({ promptImpl } = {}) {
    const listeners = new Map();
    const sessions = new Map();
    const agents = new Map();
    const workspaceSessions = [];
    const nextSeqBySession = new Map();
    const promptCalls = [];

    const ctx = {
      services: new Map(),
      get(name) {
        return this.services.get(name);
      },
      on(event, listener) {
        let arr = listeners.get(event);
        if (!arr) {
          arr = [];
          listeners.set(event, arr);
        }
        arr.push(listener);
        return () => {
          const idx = arr.indexOf(listener);
          if (idx >= 0) arr.splice(idx, 1);
        };
      },
      effect(fn) {
        const cleanup = fn();
        return () => {
          if (typeof cleanup === 'function') cleanup();
        };
      },
      emit(event, ...args) {
        const arr = listeners.get(event) ?? [];
        for (const fn of [...arr]) fn(...args);
      }
    };

    function ensureSession(sessionId, opts = {}) {
      if (sessions.has(sessionId)) return sessions.get(sessionId);
      const events = [];
      const sess = {
        id: sessionId,
        header: { id: sessionId, cwd: wsPath },
        snapshotEvents() {
          return [...events];
        },
        async readEvents() {
          return [...events];
        },
        pushEvent(type, data, extra = {}) {
          const seq = nextSeqBySession.get(sessionId) ?? 0;
          nextSeqBySession.set(sessionId, seq + 1);
          const ev = { type, seq, time: extra.time ?? Date.now(), data, ...extra };
          events.push(ev);
          ctx.emit('session/event', sess, ev);
          return ev;
        },
        pushEventSilent(type, data, extra = {}) {
          const seq = nextSeqBySession.get(sessionId) ?? 0;
          nextSeqBySession.set(sessionId, seq + 1);
          const ev = { type, seq, time: extra.time ?? Date.now(), data, ...extra };
          events.push(ev);
          return ev;
        }
      };
      sessions.set(sessionId, sess);
      if (!workspaceSessions.includes(sessionId)) workspaceSessions.push(sessionId);
      agents.set(sessionId, {
        id: sessionId,
        session: sess,
        status: opts.initialStatus ?? 'idle'
      });
      return sess;
    }

    const wsEntity = {
      id: 'ws-retry',
      defaultEnvironmentId: 'env-1',
      path: wsPath,
      title: 'RetryDemo',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      get sessionIds() {
        return [...workspaceSessions];
      }
    };

    ctx.services.set('workspaceRegistry', {
      environments: {
        mainDirectory: () => wsPath
      },
      list: () => [wsEntity],
      get: (id) => (id === wsEntity.id ? wsEntity : undefined),
      resolveBySession: (sid) => (workspaceSessions.includes(sid) ? wsEntity : undefined)
    });
    ctx.services.set('sessions', {
      get: (sid) => sessions.get(sid),
      list: () => [...sessions.values()]
    });
    ctx.services.set('agents', {
      get: (sid) => agents.get(sid),
      list: () => [...agents.values()]
    });
    ctx.services.set('sessionController', {
      list: async () =>
        [...sessions.values()].map((s) => ({
          id: s.id,
          sessionId: s.id,
          running: agents.get(s.id)?.status === 'running',
          blank: false,
          archived: false,
          updatedAt: Date.now()
        })),
      prompt: async (req) => {
        promptCalls.push(req);
        if (promptImpl) return await promptImpl(req);
        return { ok: true };
      }
    });

    const store = new PmStore(path.join(tmpDir, 'pm-store'));
    const orch = new WorktreeOrchestrator(ctx, store);
    const cg = new ContextGovernor(ctx);
    const wg = new PmDispatchWaitGuard(store);
    const tg = new OutputTruncationGovernor(store);
    const hub = new RuntimeHub(ctx, store, orch, cg, wg, undefined, undefined, tg);
    const dispose = hub.attachHostEvents();

    return { ctx, store, hub, dispose, ensureSession, agents, promptCalls };
  }

  try {
    // 2.1-2.4 Full lifecycle: fail -> manual user/message -> running -> race retry blocked -> fail again -> single retry succeeds
    let releasePrompt = null;
    const env = createFakeHostEnv({
      promptImpl: async () => {
        if (releasePrompt) {
          await new Promise((resolve) => {
            const done = releasePrompt;
            releasePrompt = null;
            done(resolve);
          });
        }
        return { ok: true };
      }
    });

    const desk = env.ensureSession('desk-live-1');
    desk.pushEvent('turn/start', { turn: 1 });
    env.agents.get('desk-live-1').status = 'running';
    env.ctx.emit('api-session/status', 'desk-live-1', true);
    desk.pushEvent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '分析一下架构' }] });
    env.agents.get('desk-live-1').status = 'idle';
    desk.pushEvent('turn/end', {
      turn: 1,
      reason: { kind: 'error', error: { code: 'AGY_ERROR', message: 'All Antigravity accounts are unavailable' } }
    });
    env.ctx.emit('api-session/status', 'desk-live-1', false);

    let snap = env.hub.buildSnapshot();
    let task = snap.tasks.find((t) => t.id === 'desk-live-1');
    assert.equal(task?.status, 'error', 'Turn 1 error must set Host task status to error');

    // User manually sends follow-up ("挑战下这个方案") BEFORE turn/start even arrives
    desk.pushEvent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '挑战下这个方案' }] });
    snap = env.hub.buildSnapshot();
    task = snap.tasks.find((t) => t.id === 'desk-live-1');
    assert.notEqual(task?.status, 'error', 'Manual user/message must immediately clear Host errorSessions');

    // Stale retry click races in after user/message -> MUST NOT send duplicate prompt
    await env.hub.retryErrorTask('desk-live-1');
    assert.equal(env.promptCalls.length, 0, 'Stale retry click after manual user/message must send 0 prompts');

    // Turn 2 starts running
    desk.pushEvent('turn/start', { turn: 2 });
    env.agents.get('desk-live-1').status = 'running';
    env.ctx.emit('api-session/status', 'desk-live-1', true);
    snap = env.hub.buildSnapshot();
    assert.equal(snap.tasks.find((t) => t.id === 'desk-live-1')?.status, 'running');

    // Race retry click while Turn 2 is running -> MUST NOT send duplicate prompt
    await env.hub.retryErrorTask('desk-live-1');
    assert.equal(env.promptCalls.length, 0, 'Retry click while Turn 2 is running must send 0 prompts');

    // Turn 2 fails AGAIN -> fresh retry MUST work exactly once, concurrent double-click MUST be ignored!
    env.agents.get('desk-live-1').status = 'idle';
    desk.pushEvent('turn/end', {
      turn: 2,
      reason: { kind: 'error', error: { code: 'AGY_ERROR', message: 'Still in cooldown' } }
    });
    env.ctx.emit('api-session/status', 'desk-live-1', false);
    snap = env.hub.buildSnapshot();
    assert.equal(snap.tasks.find((t) => t.id === 'desk-live-1')?.status, 'error');

    let finishFirstPrompt = null;
    releasePrompt = (resolve) => {
      finishFirstPrompt = resolve;
    };
    const p1 = env.hub.retryErrorTask('desk-live-1');
    // Immediately fire a second concurrent click while first retry is still in flight
    const p2 = env.hub.retryErrorTask('desk-live-1');
    await sleep(20);
    assert.equal(env.promptCalls.length, 1, 'Concurrent double-click on retry must fire exactly 1 prompt');
    // While in flight, Host snapshot must already show running (not error)
    snap = env.hub.buildSnapshot();
    assert.equal(snap.tasks.find((t) => t.id === 'desk-live-1')?.status, 'running');
    finishFirstPrompt?.();
    await Promise.all([p1, p2]);
    // After retry started, a 3rd late click must STILL fire 0 additional prompts
    await env.hub.retryErrorTask('desk-live-1');
    assert.equal(env.promptCalls.length, 1, 'Late click after retry started must not send a 2nd prompt');

    env.dispose();

    // 2.5 Hot-reload / restart rehydration check
    let shouldFailPrompt = false;
    // Simulate hot-reload: attachHostEvents hydrates live sessions from durable logs
    const env2 = createFakeHostEnv({
      promptImpl: async () => {
        if (shouldFailPrompt) throw new Error('network down');
        return { ok: true };
      }
    });
    const continuedBeforeReload = env2.ensureSession('desk-rehydrate-continued');
    continuedBeforeReload.pushEventSilent('turn/start', { turn: 1 });
    continuedBeforeReload.pushEventSilent('turn/end', {
      turn: 1,
      reason: { kind: 'error', error: { code: 'AGY_ERROR', message: 'Old failure' } }
    });
    continuedBeforeReload.pushEventSilent('user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: '挑战下这个方案' }]
    });

    const uncontinuedBeforeReload = env2.ensureSession('desk-rehydrate-failed');
    uncontinuedBeforeReload.pushEventSilent('turn/start', { turn: 1 });
    uncontinuedBeforeReload.pushEventSilent('turn/end', {
      turn: 1,
      reason: { kind: 'error', error: { code: 'AGY_ERROR', message: 'Latest failure' } }
    });

    // Re-attach a fresh RuntimeHub against the same ctx/sessions (true hot-reload!)
    env2.dispose();
    const hubReloaded = new RuntimeHub(
      env2.ctx,
      env2.store,
      new WorktreeOrchestrator(env2.ctx, env2.store),
      new ContextGovernor(env2.ctx),
      new PmDispatchWaitGuard(env2.store),
      undefined,
      undefined,
      new OutputTruncationGovernor(env2.store)
    );
    const disposeReloaded = hubReloaded.attachHostEvents();
    await sleep(40);

    // Superseded failure before reload: retryErrorTask MUST refuse to send duplicate prompt
    await hubReloaded.retryErrorTask('desk-rehydrate-continued');
    assert.equal(env2.promptCalls.length, 0, 'After hot-reload, superseded failure must not accept stale retry');

    // Genuine uncontinued failure before reload: if prompt throws, error rolls back so user can retry again
    shouldFailPrompt = true;
    await hubReloaded.retryErrorTask('desk-rehydrate-failed');
    assert.equal(env2.promptCalls.length, 1, 'Uncontinued failure after hot-reload must allow retry');
    let snap2 = hubReloaded.buildSnapshot();
    assert.equal(
      snap2.tasks.find((t) => t.id === 'desk-rehydrate-failed')?.status,
      'error',
      'Prompt rejection must restore error status so user can try again'
    );

    // Retry again once network recovers -> succeeds and enters running
    shouldFailPrompt = false;
    await hubReloaded.retryErrorTask('desk-rehydrate-failed');
    assert.equal(env2.promptCalls.length, 2, 'User must be able to retry again after prompt error rollback');
    snap2 = hubReloaded.buildSnapshot();
    assert.equal(snap2.tasks.find((t) => t.id === 'desk-rehydrate-failed')?.status, 'running');

    disposeReloaded();
    console.log('[PASS] Part 2: Host RuntimeHub lifecycle, rehydration & idempotent retry checks passed.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ============================================================================
// PART 3: Real Headless Browser DOM & Layout Assertions (dist/client/client.js)
// ============================================================================
const browserPath = findBrowser();
assert(browserPath, 'Chrome/Edge executable not found for real browser DOM regression');

const bundleJs = fs.readFileSync(path.join(ROOT, 'dist', 'client', 'client.js'), 'utf8');

const harnessHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Stale Retry Button Regression</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #171717; color: #ececec; font-family: sans-serif; }
    .grid { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 12px; padding: 12px; box-sizing: border-box; height: 100%; }
    .pane { border: 1px solid #333; display: flex; flex-direction: column; overflow: hidden; min-height: 540px; position: relative; }
    [data-conversation-content] { flex: 1 1 auto; display: flex; flex-direction: column; min-height: 0; }
    [data-conversation-scroll] { flex: 1 1 auto; overflow-y: auto; padding: 12px; }
    [data-chat-flow] { display: flex; flex-direction: column; gap: 10px; }
    [data-chat-flow-kind] { padding: 8px 10px; border-radius: 6px; background: #23242b; }
    .retry-btn { display: inline-flex; padding: 4px 10px; border: 1px solid #f87171; background: #3b1c1c; color: #fecaca; border-radius: 4px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="grid">
    <div id="pm-embedded" class="pane"></div>
    <div id="desk-embedded" class="pane"></div>
    <div id="native-standalone" class="pane"></div>
  </div>
  <div id="workbench-mount" style="padding:12px;"></div>
  <div id="drawer-mount" style="padding:12px;"></div>
  <script>
    function createMiniReact() {
      const FRAGMENT = Symbol.for('mini.fragment');
      const roots = new Map();
      const instances = new Map();
      let currentInst = null;
      let hookIdx = 0;
      let scheduled = false;
      let activeEffects = [];

      function createElement(type, props, ...children) {
        const flat = [];
        const push = (c) => {
          if (c === null || c === undefined || c === false || c === true) return;
          if (Array.isArray(c)) for (const x of c) push(x);
          else flat.push(c);
        };
        push(children);
        return { type, props: props ?? {}, children: flat };
      }

      function getHook(init) {
        const inst = currentInst;
        const idx = hookIdx++;
        if (idx >= inst.hooks.length) inst.hooks.push(typeof init === 'function' ? init() : init);
        return [inst.hooks, idx];
      }

      const React = {
        Fragment: FRAGMENT,
        createElement,
        memo(fn) { return fn; },
        useState(init) {
          const [hooks, idx] = getHook(() => ({ value: typeof init === 'function' ? init() : init }));
          const setState = (next) => {
            const val = typeof next === 'function' ? next(hooks[idx].value) : next;
            if (!Object.is(val, hooks[idx].value)) {
              hooks[idx].value = val;
              scheduleRender();
            }
          };
          return [hooks[idx].value, setState];
        },
        useRef(init) {
          const [hooks, idx] = getHook(() => ({ current: init }));
          return hooks[idx];
        },
        useMemo(factory, deps) {
          const [hooks, idx] = getHook(() => ({ value: undefined, deps: null }));
          const prev = hooks[idx];
          if (!prev.deps || !deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
            prev.value = factory();
            prev.deps = deps ? [...deps] : null;
          }
          return prev.value;
        },
        useCallback(fn, deps) {
          return React.useMemo(() => fn, deps);
        },
        useEffect(effect, deps) {
          const [hooks, idx] = getHook(() => ({ deps: null, cleanup: null }));
          const prev = hooks[idx];
          const changed = !prev.deps || !deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
          if (changed) {
            prev.deps = deps ? [...deps] : null;
            activeEffects.push(() => {
              if (typeof prev.cleanup === 'function') prev.cleanup();
              prev.cleanup = effect() ?? null;
            });
          }
        }
      };

      const SVG_NS = 'http://www.w3.org/2000/svg';
      function renderNode(vnode, pathKey, renderedPaths, isSvg = false) {
        if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return document.createTextNode('');
        if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
        if (Array.isArray(vnode)) {
          const frag = document.createDocumentFragment();
          vnode.forEach((child, i) => frag.appendChild(renderNode(child, pathKey + '[' + i + ']', renderedPaths, isSvg)));
          return frag;
        }
        if (vnode.type === FRAGMENT) {
          const frag = document.createDocumentFragment();
          vnode.children.forEach((child, i) => frag.appendChild(renderNode(child, pathKey + ':f' + i, renderedPaths, isSvg)));
          return frag;
        }
        if (typeof vnode.type === 'function') {
          const key = pathKey + ':' + (vnode.type.name || 'fn') + ':' + (vnode.props?.key ?? '');
          renderedPaths.add(key);
          let inst = instances.get(key);
          if (!inst) {
            inst = { hooks: [] };
            instances.set(key, inst);
          }
          const prevInst = currentInst;
          const prevIdx = hookIdx;
          currentInst = inst;
          hookIdx = 0;
          const out = vnode.type({ ...vnode.props, children: vnode.children });
          currentInst = prevInst;
          hookIdx = prevIdx;
          return renderNode(out, key + '>', renderedPaths, isSvg);
        }
        const nextSvg = isSvg || vnode.type === 'svg';
        const el = nextSvg ? document.createElementNS(SVG_NS, vnode.type) : document.createElement(vnode.type);
        const props = vnode.props || {};
        for (const [k, v] of Object.entries(props)) {
          if (k === 'children' || k === 'key' || v === undefined || v === null || v === false) continue;
          if (k === 'ref') {
            if (typeof v === 'function') v(el);
            else if (typeof v === 'object') v.current = el;
          } else if (k === 'className') {
            el.setAttribute('class', String(v));
          } else if (k === 'style' && typeof v === 'object') {
            Object.assign(el.style, v);
          } else if (k.startsWith('on') && typeof v === 'function') {
            el.addEventListener(k.slice(2).toLowerCase(), v);
          } else if (k === 'disabled') {
            el.disabled = Boolean(v);
          } else {
            el.setAttribute(k, v === true ? '' : String(v));
          }
        }
        vnode.children.forEach((child, i) => el.appendChild(renderNode(child, pathKey + '/' + i, renderedPaths, nextSvg)));
        return el;
      }

      function unmountInstance(inst) {
        for (const h of inst.hooks) {
          if (h && typeof h.cleanup === 'function') h.cleanup();
        }
      }

      function flushRender() {
        scheduled = false;
        const renderedPaths = new Set();
        for (const [rootId, entry] of roots.entries()) {
          const dom = renderNode(entry.factory(), rootId, renderedPaths);
          entry.container.textContent = '';
          entry.container.appendChild(dom);
        }
        for (const [k, inst] of [...instances.entries()]) {
          if (!renderedPaths.has(k)) {
            unmountInstance(inst);
            instances.delete(k);
          }
        }
        const effs = activeEffects.splice(0, activeEffects.length);
        for (const ef of effs) ef();
      }

      function scheduleRender() {
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(flushRender);
        }
      }

      return {
        React,
        mount(rootId, container, factory) {
          roots.set(rootId, { container, factory });
          flushRender();
        },
        rerender() {
          flushRender();
        },
        unmount(rootId) {
          const entry = roots.get(rootId);
          roots.delete(rootId);
          flushRender();
          if (entry) entry.container.textContent = '';
        }
      };
    }

    window.__loadPlugin = function (reactRuntime) {
      let registered = null;
      window.__ModuleLoader__ = { load(entry) { registered = entry; } };
      const fn = new Function(window.__BUNDLE_JS__);
      fn();
      return registered.factory((id) => (id === 'react' ? reactRuntime : {}));
    };
    window.createMiniReact = createMiniReact;
  </script>
</body>
</html>`;

async function waitForDevToolsWsUrl(userDataDir, timeoutMs = 15000) {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(portFile)) {
      const raw = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
      const port = raw[0]?.trim();
      if (port) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/json/list`);
          const targets = await res.json();
          const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
        } catch {
          // retry until DevTools HTTP endpoint accepts connections
        }
      }
    }
    await sleep(100);
  }
  throw new Error('Timed out waiting for Chrome DevToolsActivePort');
}

async function runBrowserSuite() {
  const server = http.createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(`window.__BUNDLE_JS__ = ${JSON.stringify(bundleJs)};`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(harnessHtml.replace('</head>', '<script src="/bundle.js"></script></head>'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-stale-retry-browser-'));
  const chrome = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-extensions',
      '--window-size=1440,900',
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      baseUrl
    ],
    { stdio: 'ignore' }
  );

  let ws = null;
  try {
    const wsUrl = await waitForDevToolsWsUrl(userDataDir);
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let msgId = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const data = JSON.parse(String(ev.data));
      if (data.id && pending.has(data.id)) {
        const { resolve, reject } = pending.get(data.id);
        pending.delete(data.id);
        if (data.error) reject(new Error(data.error.message || JSON.stringify(data.error)));
        else resolve(data.result);
      }
    });

    function cdp(method, params = {}) {
      const id = ++msgId;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
    }

    async function evalExpr(expression) {
      const res = await cdp('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      });
      if (res.exceptionDetails) {
        throw new Error(`Browser exception: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value;
    }

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await sleep(300);

    const report = await evalExpr(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const host = window.createMiniReact();
      const React = host.React;
      const pluginMod = window.__loadPlugin(React);

      const registeredSlots = new Map();
      const disposers = [];
      const ctx = {
        get() { return undefined; },
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') disposers.push(d);
          return d || (() => {});
        },
        slots: {
          inject(_k, cb) {
            const d = cb();
            if (typeof d === 'function') disposers.push(d);
            return d || (() => {});
          },
          register(opts, comp) {
            registeredSlots.set(opts.name, comp);
            return () => registeredSlots.delete(opts.name);
          }
        }
      };
      pluginMod.apply(ctx);
      const EmbeddedConv = registeredSlots.get('pixel.studio.conversation');
      if (!EmbeddedConv) throw new Error('pixel.studio.conversation slot not registered');

      // Build realistic DSH ChatView DOM structure inside a persistent scroll shell
      function createChatShell(container) {
        const content = document.createElement('div');
        content.setAttribute('data-conversation-content', '');
        const scroll = document.createElement('div');
        scroll.setAttribute('data-conversation-scroll', '');
        const flow = document.createElement('div');
        flow.setAttribute('data-chat-flow', '');
        scroll.appendChild(flow);
        content.appendChild(scroll);
        container.appendChild(content);
        return { content, scroll, flow };
      }

      function addFailedTurn(flow, turnNum, onRetryClick) {
        const proc = document.createElement('div');
        proc.setAttribute('data-chat-flow-kind', 'turn-process');
        proc.setAttribute('data-chat-turn', String(turnNum));
        const procBtn = document.createElement('button');
        procBtn.type = 'button';
        procBtn.setAttribute('data-turn-process', String(turnNum));
        procBtn.textContent = '处理失败';
        proc.appendChild(procBtn);
        flow.appendChild(proc);

        const modelRetry = document.createElement('div');
        modelRetry.setAttribute('data-chat-flow-kind', 'model-retry');
        modelRetry.setAttribute('data-chat-turn', String(turnNum));
        modelRetry.innerHTML = '';
        const retryWrap = document.createElement('div');
        retryWrap.setAttribute('data-retry-row', '');
        const discBtn = document.createElement('button');
        discBtn.type = 'button';
        discBtn.setAttribute('data-disclosure-row', '');
        discBtn.textContent = '已重试模型请求（1/3） · 2s';
        retryWrap.appendChild(discBtn);
        modelRetry.appendChild(retryWrap);
        flow.appendChild(modelRetry);

        const errRow = document.createElement('div');
        errRow.setAttribute('data-chat-flow-kind', 'turn-error');
        errRow.setAttribute('data-chat-turn', String(turnNum));
        const copy = document.createElement('span');
        copy.className = 'err-copy';
        copy.textContent = '本轮运行失败 All Antigravity accounts are unavailable (AGY_ERROR)';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'retry-btn';
        retryBtn.setAttribute('data-turn-retry', String(turnNum));
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('click', () => onRetryClick(turnNum));
        errRow.appendChild(copy);
        errRow.appendChild(retryBtn);
        flow.appendChild(errRow);

        return { procBtn, discBtn, errRow, copy, retryBtn };
      }

      function addUserContinueAndRunning(flow, turnNum, text) {
        const userRow = document.createElement('div');
        userRow.setAttribute('data-chat-flow-kind', 'user');
        userRow.setAttribute('data-chat-turn', String(turnNum));
        const bubble = document.createElement('div');
        bubble.setAttribute('data-message-bubble', '');
        bubble.textContent = text;
        userRow.appendChild(bubble);
        flow.appendChild(userRow);

        const runningRow = document.createElement('div');
        runningRow.setAttribute('role', 'status');
        runningRow.setAttribute('data-running-status', 'true');
        runningRow.textContent = '深度求索中，用时 10 秒 ...';
        flow.appendChild(runningRow);
        return { userRow, runningRow };
      }

      const pmState = { running: false, pendingSubmissions: [] };
      const deskState = { running: false, pendingSubmissions: [] };
      const pmShell = createChatShell(document.createDocumentFragment());
      const deskShell = createChatShell(document.createDocumentFragment());

      function mountEmbedded(rootId, mountEl, role, sid, stateObj, shell) {
        host.mount(rootId, mountEl, () =>
          React.createElement(EmbeddedConv, {
            sessionId: sid,
            role,
            useSession(sel) {
              return sel({
                blank: false,
                awaitingFirstTurn: false,
                running: stateObj.running,
                promptAttempted: true,
                openState: 'open',
                pendingSubmissions: stateObj.pendingSubmissions
              });
            },
            useConversation(sel) { return sel({ activeTargets: new Set() }); },
            useSessions(sel) { return sel({ ids: [], byId: {}, phase: 'ready' }); },
            renderFactorySlot() {
              return React.createElement('div', {
                className: 'slot-host',
                style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 },
                ref(el) {
                  if (el && shell.content.parentNode !== el) {
                    el.appendChild(shell.content);
                  }
                }
              });
            }
          })
        );
      }

      mountEmbedded('pm', document.getElementById('pm-embedded'), 'pm', 'pm-s1', pmState, pmShell);
      mountEmbedded('desk', document.getElementById('desk-embedded'), 'desk', 'desk-s1', deskState, deskShell);

      // Standalone native DSH session (outside .pm-studio-native-conv) must NEVER be touched
      const nativeShell = createChatShell(document.getElementById('native-standalone'));
      const nativeRetryClicks = [];
      const nativeT1 = addFailedTurn(nativeShell.flow, 1, (n) => nativeRetryClicks.push(n));
      addUserContinueAndRunning(nativeShell.flow, 2, '原生普通会话新消息');

      await sleep(60);

      // Step 1: Latest uncontinued failed turn in PM & Desk -> retry button IS visible and works once
      const pmRetryClicks = [];
      const deskRetryClicks = [];
      const pmT1 = addFailedTurn(pmShell.flow, 1, (n) => pmRetryClicks.push(n));
      const deskT1 = addFailedTurn(deskShell.flow, 1, (n) => deskRetryClicks.push(n));
      await sleep(80);

      const step1LatestFailed = {
        pmRetryDisplay: getComputedStyle(pmT1.retryBtn).display,
        pmRetryWidth: pmT1.retryBtn.getBoundingClientRect().width,
        pmRetryDisabled: pmT1.retryBtn.disabled,
        deskRetryDisplay: getComputedStyle(deskT1.retryBtn).display,
        deskRetryWidth: deskT1.retryBtn.getBoundingClientRect().width
      };

      // Focus old retry button to verify focus is cleared when superseded!
      pmT1.retryBtn.focus();
      const focusedBeforeContinue = document.activeElement === pmT1.retryBtn;

      // Step 2: User manually continues ("挑战下这个方案") + enters Turn 2 running
      addUserContinueAndRunning(pmShell.flow, 2, '挑战下这个方案');
      pmState.running = true;
      addUserContinueAndRunning(deskShell.flow, 2, '挑战下这个方案');
      deskState.running = true;
      host.rerender();
      await sleep(80);

      // Attempt race click on hidden stale button (must be blocked!)
      pmT1.retryBtn.click();
      deskT1.retryBtn.click();

      const step2AfterManualContinue = {
        focusedBeforeContinue,
        focusClearedAfterContinue: document.activeElement !== pmT1.retryBtn,
        pmRetryDisplay: getComputedStyle(pmT1.retryBtn).display,
        pmRetryWidth: pmT1.retryBtn.getBoundingClientRect().width,
        pmRetryHeight: pmT1.retryBtn.getBoundingClientRect().height,
        pmRetryDisabled: pmT1.retryBtn.disabled,
        pmRetryTabIndex: pmT1.retryBtn.getAttribute('tabindex'),
        pmRetryAriaHidden: pmT1.retryBtn.getAttribute('aria-hidden'),
        pmRetryClicksAfterRace: pmRetryClicks.length,
        pmErrorCopyVisible: getComputedStyle(pmT1.copy).display !== 'none' && pmT1.copy.getBoundingClientRect().width > 0,
        pmModelRetryDisclosureVisible: getComputedStyle(pmT1.discBtn).display !== 'none' && pmT1.discBtn.getBoundingClientRect().width > 0,
        pmTurnProcessVisible: getComputedStyle(pmT1.procBtn).display !== 'none',
        deskRetryDisplay: getComputedStyle(deskT1.retryBtn).display,
        deskRetryWidth: deskT1.retryBtn.getBoundingClientRect().width,
        deskRetryClicksAfterRace: deskRetryClicks.length,
        nativeStandaloneUntouched:
          getComputedStyle(nativeT1.retryBtn).display !== 'none' &&
          nativeT1.retryBtn.getBoundingClientRect().width > 0 &&
          nativeT1.retryBtn.getAttribute('data-pm-stale-retry') === null
      };

      // Step 3: Turn 2 fails AGAIN (running -> false) -> Turn 1 stays hidden, ONLY Turn 2 retry is visible & clickable once!
      pmShell.flow.querySelector('[data-running-status]')?.remove();
      pmState.running = false;
      const pmT2 = addFailedTurn(pmShell.flow, 2, (n) => pmRetryClicks.push(n));
      host.rerender();
      await sleep(80);

      const step3Turn2FailedAgain = {
        pmT1StillHidden: getComputedStyle(pmT1.retryBtn).display === 'none' && pmT1.retryBtn.getBoundingClientRect().width === 0,
        pmT2Visible: getComputedStyle(pmT2.retryBtn).display !== 'none' && pmT2.retryBtn.getBoundingClientRect().width > 0 && !pmT2.retryBtn.disabled
      };

      // Click Turn 2 valid retry button TWICE in rapid succession -> only 1 click passes, button is immediately consumed!
      pmT2.retryBtn.click();
      await Promise.resolve();
      pmT2.retryBtn.click();
      await sleep(40);
      const step3AfterClickTwice = {
        pmRetryClicks: [...pmRetryClicks],
        pmT2ConsumedHidden: getComputedStyle(pmT2.retryBtn).display === 'none' && pmT2.retryBtn.disabled
      };

      // Step 4: Virtualized scroll unmount & remount of Turn 1 + Turn 2 -> Turn 1 MUST NOT resurrect!
      const pmT1ErrClone = pmT1.errRow.cloneNode(true);
      pmT1.errRow.remove();
      await sleep(50);
      pmShell.flow.insertBefore(pmT1ErrClone, pmShell.flow.firstChild);
      await sleep(80);
      const remountedT1Btn = pmT1ErrClone.querySelector('[data-turn-retry="1"]');
      const step4VirtualRemount = {
        remountedT1Hidden:
          remountedT1Btn !== null &&
          getComputedStyle(remountedT1Btn).display === 'none' &&
          remountedT1Btn.getBoundingClientRect().width === 0
      };

      // Step 5: Unmount cleanup restores native attributes
      const preservedRef = pmT1ErrClone.querySelector('[data-turn-retry="1"]');
      host.unmount('pm');
      await sleep(40);
      const step5UnmountCleanup = {
        attrCleared: preservedRef?.getAttribute('data-pm-stale-retry') === null,
        ariaCleared: preservedRef?.getAttribute('aria-hidden') === null,
        disabledRestored: preservedRef?.disabled === false
      };

      host.unmount('desk');
      for (const d of disposers) d();

      return {
        step1LatestFailed,
        step2AfterManualContinue,
        step3Turn2FailedAgain,
        step3AfterClickTwice,
        step4VirtualRemount,
        step5UnmountCleanup
      };
    })()`);

    assert(
      report.step1LatestFailed.pmRetryDisplay !== 'none' &&
        report.step1LatestFailed.pmRetryWidth > 0 &&
        !report.step1LatestFailed.pmRetryDisabled &&
        report.step1LatestFailed.deskRetryDisplay !== 'none' &&
        report.step1LatestFailed.deskRetryWidth > 0,
      `Step 1 failed: latest uncontinued failure retry button must be visible: ${JSON.stringify(report.step1LatestFailed)}`
    );

    assert(
      report.step2AfterManualContinue.focusedBeforeContinue &&
        report.step2AfterManualContinue.focusClearedAfterContinue &&
        report.step2AfterManualContinue.pmRetryDisplay === 'none' &&
        report.step2AfterManualContinue.pmRetryWidth === 0 &&
        report.step2AfterManualContinue.pmRetryHeight === 0 &&
        report.step2AfterManualContinue.pmRetryDisabled === true &&
        report.step2AfterManualContinue.pmRetryTabIndex === '-1' &&
        report.step2AfterManualContinue.pmRetryAriaHidden === 'true' &&
        report.step2AfterManualContinue.pmRetryClicksAfterRace === 0 &&
        report.step2AfterManualContinue.pmErrorCopyVisible &&
        report.step2AfterManualContinue.pmModelRetryDisclosureVisible &&
        report.step2AfterManualContinue.pmTurnProcessVisible &&
        report.step2AfterManualContinue.deskRetryDisplay === 'none' &&
        report.step2AfterManualContinue.deskRetryWidth === 0 &&
        report.step2AfterManualContinue.deskRetryClicksAfterRace === 0 &&
        report.step2AfterManualContinue.nativeStandaloneUntouched,
      `Step 2 failed: manual continue must hide/disable/blur/block stale retry while preserving error text & native standalone: ${JSON.stringify(report.step2AfterManualContinue)}`
    );

    assert(
      report.step3Turn2FailedAgain.pmT1StillHidden &&
        report.step3Turn2FailedAgain.pmT2Visible &&
        report.step3AfterClickTwice.pmRetryClicks.length === 1 &&
        report.step3AfterClickTwice.pmRetryClicks[0] === 2 &&
        report.step3AfterClickTwice.pmT2ConsumedHidden,
      `Step 3 failed: Turn 2 re-failure must only expose Turn 2 retry and consume on single click: ${JSON.stringify({ t2: report.step3Turn2FailedAgain, click: report.step3AfterClickTwice })}`
    );

    assert(
      report.step4VirtualRemount.remountedT1Hidden,
      `Step 4 failed: virtualized remount must not resurrect Turn 1 retry button: ${JSON.stringify(report.step4VirtualRemount)}`
    );

    assert(
      report.step5UnmountCleanup.attrCleared &&
        report.step5UnmountCleanup.ariaCleared &&
        report.step5UnmountCleanup.disabledRestored,
      `Step 5 failed: unmount must restore native DOM attributes cleanly: ${JSON.stringify(report.step5UnmountCleanup)}`
    );

    console.log('[PASS] Part 3: Real headless browser DOM, focus, race-click, virtualization & cleanup checks passed (5/5).');
    console.log('\n[PASS] All stale retry button regression tests passed!');
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    try {
      chrome.kill();
    } catch {
      // ignore
    }
    server.close();
    await sleep(150);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore Windows temp profile cleanup lock
    }
  }
}

await runBrowserSuite();
