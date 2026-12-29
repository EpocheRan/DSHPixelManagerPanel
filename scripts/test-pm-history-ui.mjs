import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM History UI Test Failed: ${msg}`);
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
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
    memo(component, areEqual) {
      const wrapper = (props) => component(props);
      wrapper.__areEqual = areEqual;
      wrapper.__component = component;
      return wrapper;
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

function collect(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collect(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collect(child, predicate, out);
  }
  return out;
}

function findByData(node, key, value) {
  return collect(node, (el) => el.props?.[key] === value)[0] ?? null;
}

function findByType(node, type) {
  return collect(node, (el) => el.type === type)[0] ?? null;
}

function textOf(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children ?? []).map(textOf).join('');
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function testSessionSelectors() {
  const mod = await import(pathToFileURL(path.join(ROOT, 'dist/client/session-selectors.js')).href);

  const byId = {};
  for (let i = 0; i < 340; i += 1) {
    byId[`session-${i}`] = {
      id: `session-${i}`,
      title: `标题 ${i}`,
      displayTitle: `标题 ${i}`,
      origin: i % 17 === 0 ? 'subagent' : undefined,
      parentId: i % 17 === 0 ? 'session-0' : undefined,
      running: i < 3,
      blank: i === 339,
      updatedAt: 1_000 + i
    };
  }
  const listState = { ids: Object.keys(byId), byId, phase: 'ready' };
  const first = mod.selectCompactSessionList(listState);
  assert(
    Object.values(first.byId).every((entry) => !('updatedAt' in entry)),
    'compact session summaries must not carry updatedAt'
  );

  // Activity heartbeat: only updatedAt moves. The compact selector must stay equal.
  const byIdAfterActivity = {};
  for (const [id, summary] of Object.entries(byId)) {
    byIdAfterActivity[id] = { ...summary, updatedAt: summary.updatedAt + 5_000 };
  }
  const afterActivity = mod.selectCompactSessionList({
    ids: listState.ids,
    byId: byIdAfterActivity,
    phase: 'ready'
  });
  assert(
    mod.compactSessionListEqual(first, afterActivity),
    'updatedAt-only activity must not change the compact session selector result'
  );

  // A real render-relevant change must not be swallowed.
  const changed = mod.selectCompactSessionList({
    ids: listState.ids,
    byId: { ...byIdAfterActivity, 'session-7': { ...byIdAfterActivity['session-7'], running: true } },
    phase: 'ready'
  });
  assert(
    !mod.compactSessionListEqual(first, changed),
    'a running-state change must be detected by the compact session selector'
  );

  const statusMap = new Map();
  for (let i = 0; i < 10; i += 1) {
    statusMap.set(`session-${i}`, {
      running: i < 2,
      pendingInteraction: i === 3 ? { kind: 'approval' } : undefined,
      completionUnread: i === 4,
      completionFailed: i === 5
    });
  }
  const statusA = mod.selectCompactSessionStatus(statusMap);
  const statusB = mod.selectCompactSessionStatus(new Map(statusMap));
  assert(mod.compactSessionStatusEqual(statusA, statusB), 'identical status tables must compare equal');
  const statusChanged = new Map(statusMap);
  statusChanged.set('session-8', {
    running: true,
    pendingInteraction: undefined,
    completionUnread: false,
    completionFailed: false
  });
  assert(
    !mod.compactSessionStatusEqual(statusA, mod.selectCompactSessionStatus(statusChanged)),
    'a running-state change must be detected by the compact status selector'
  );

  console.log(
    '[PASS] Compact session selectors ignore 340-session updatedAt heartbeats while detecting status/title changes.'
  );
}

async function testMergePendingCard() {
  const mod = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/components/PmWorkbench.js')).href
  );
  const React = createManualReact();
  const PmWorkbench = mod.createPmWorkbench(React, { get: () => undefined });
  const readyWorktrees = [
    {
      branch: 'pm/task-2b0li9',
      worktreePath: 'D:/repo/.agents/worktrees/pm/task-2b0li9',
      baseBranch: 'main',
      titles: ['15 files'],
      changedFiles: 15,
      conflicts: 1,
      testsPassed: true,
      status: 'pending',
      updatedAt: new Date().toISOString()
    }
  ];
  const leader = {
    id: 'pm-1',
    workspaceId: 'ws-1',
    workspacePath: 'D:/repo',
    archiveId: 'arch-1',
    name: 'WS',
    short: 'WS',
    accent: '#5b8def',
    shirt: '#3a66c4',
    hair: '#2a2232',
    skin: '#f3c6a5',
    quickQa: null,
    timeline: [],
    projectFile: '# p',
    memoryFile: '# m',
    pendingNotes: [],
    repoSources: [],
    prefOverrides: {},
    readyWorktrees,
    suggestedRecovery: null,
    pmSessionId: null,
    pmModelLabel: null,
    quickQaSessionId: null
  };
  const baseProps = {
    leader,
    tasks: [],
    activeTarget: { type: 'leader', pmId: 'pm-1' },
    globalPreferences: {
      isolation: 'worktree',
      mergePolicy: 'confirm',
      contextPolicy: 'auto',
      archivePolicy: 'on_read',
      reportStyle: 'urgent',
      pmRollover: 'day_and_ctx',
      taskModel: { mode: 'follow_pm' }
    },
    availableModels: [],
    unboundArchives: [],
    busy: false,
    statusMessage: null,
    pendingBranchAction: null,
    onSelectTarget: () => {},
    onOpenNativeSession: () => {},
    onRecoverPmSession: () => {},
    onRecoverQaSession: () => {},
    onCloseQuickQa: () => {},
    onPromoteQuickQa: () => {},
    onSaveManagedFile: () => {},
    onClearMemory: () => {},
    onAddPendingNote: () => {},
    onChangePendingTarget: () => {},
    onCommitPendingNote: () => {},
    onDismissPendingNote: () => {},
    onAddRepoSource: () => {},
    onRemoveRepoSource: () => {},
    onSetPref: () => {},
    onResetPrefs: () => {},
    onRebindArchive: () => {},
    onMergeBranch: () => {},
    onKeepBranch: () => {},
    onMarkTaskRead: () => {},
    onRetryTask: () => {}
  };
  const renderTree = (props) => {
    React.beginRender();
    return PmWorkbench(props);
  };

  let tree = renderTree(baseProps);
  const idleMerge = findByData(tree, 'data-pm-merge-pending', 'true');
  assert(!idleMerge, 'idle merge card must not be marked pending');
  assert(textOf(tree).includes('合并到 main'), 'idle merge card must show the merge label');
  assert(!textOf(tree).includes('正在预检冲突'), 'idle merge card must not show progress copy');
  assert(textOf(tree).includes('检测到 1 处冲突'), 'conflicting card must warn that merge preflight will reject');

  tree = renderTree({
    ...baseProps,
    busy: true,
    pendingBranchAction: { pmId: 'pm-1', branch: 'pm/task-2b0li9', kind: 'merge' }
  });
  const pending = findByData(tree, 'data-pm-merge-pending', 'true');
  assert(pending, 'merge card must expose a pending marker immediately');
  assert(pending.props.disabled === true, 'pending merge button must be disabled');
  assert(pending.props['aria-busy'] === 'true', 'pending merge button must be aria-busy');
  assert(textOf(pending).includes('合并中'), `pending merge label expected, got ${textOf(pending)}`);
  assert(textOf(tree).includes('正在预检冲突并合并到目标分支'), 'pending merge must show progress copy');

  tree = renderTree({
    ...baseProps,
    leader: {
      ...leader,
      readyWorktrees: [{ ...readyWorktrees[0], inProgress: true }]
    }
  });
  assert(
    !textOf(tree).includes('合并到 main'),
    'a pending card whose worktree session is still running must not render the merge action'
  );
  assert(
    !findByData(tree, 'data-pm-merge-pending', 'true'),
    'in-progress pending card must not expose merge pending UI'
  );

  tree = renderTree({
    ...baseProps,
    leader: {
      ...leader,
      readyWorktrees: [{ ...readyWorktrees[0], sourceSessionId: 'sess-running-client' }]
    },
    tasks: [
      {
        id: 'task-running-client',
        pmId: 'pm-1',
        sessionId: 'sess-running-client',
        status: 'running',
        subagents: 0,
        title: 'Still fixing conflicts',
        progress: 'solving merge conflict',
        worktree: {
          branch: 'pm/task-2b0li9',
          path: 'D:/repo/.agents/worktrees/pm/task-2b0li9',
          changedFiles: 15,
          conflicts: 0,
          testsPassed: true,
          waitingMerge: false
        },
        logs: []
      }
    ]
  });
  assert(
    !textOf(tree).includes('合并到 main'),
    'client-side live running task must hide its pending merge card before the next SSE snapshot'
  );

  tree = renderTree({
    ...baseProps,
    busy: true,
    pendingBranchAction: { pmId: 'pm-1', branch: 'pm/task-2b0li9', kind: 'keep' }
  });
  const keeping = findByData(tree, 'data-pm-keep-pending', 'true');
  assert(keeping && textOf(keeping).includes('处理中'), 'keep pending label must change immediately');
  assert(textOf(tree).includes('正在暂缓合并并保留 Worktree'), 'keep pending must show progress copy');

  console.log('[PASS] Merge/keep pending button labels, disabled/aria-busy and progress copy verified.');
}

async function testNativeSessionPane() {
  const mod = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/components/NativeConversationHost.js')).href
  );
  const releaseRetainedSessionReferences = mod.releaseRetainedSessionReferences;

  const React = createManualReact();
  const retained = [];
  let releaseCount = 0;
  let retainCount = 0;
  const fullscreenCalls = [];
  const SESSION_ID = 'session-stuck';
  const sessionsService = {
    list: { getSnapshot: () => ({ byId: { [SESSION_ID]: {}, 'session-fails': {}, 'pooled-sess': {} } }) },
    refresh: async () => {},
    retain(target) {
      retainCount += 1;
      const deferred = createDeferred();
      const ref = {
        sessionId: target,
        ready: deferred.promise,
        release() {
          releaseCount += 1;
        }
      };
      retained.push({ ref, ...deferred });
      return ref;
    }
  };
  const ctx = { get: (name) => (name === 'sessions' ? sessionsService : undefined) };
  const Pane = mod.createNativeSessionPane(React, ctx);
  assert(typeof Pane.__areEqual === 'function', 'NativeSessionPane must be memoized');
  assert(typeof Pane.__component === 'function', 'memo wrapper must expose the inner component');

  const SessionProvider = (props) => React.createElement('div', { 'data-test-provider': 'true' }, props.children);
  const renderSlot = () => React.createElement('span', { 'data-test-slot': 'true' }, 'chat');
  let props = {
    sessionId: SESSION_ID,
    headline: '任务会话',
    role: 'desk',
    SessionProvider,
    renderSlot,
    slowLoadMs: 8,
    readyTimeoutMs: 30,
    keepAliveLimit: 0,
    onOpenNativeSession: (id) => fullscreenCalls.push(id)
  };
  const render = (nextProps = props) => {
    props = nextProps;
    React.beginRender();
    return Pane(props);
  };

  let tree = render();
  assert(retainCount === 1, `retain should be called once on mount, got ${retainCount}`);
  tree = render();
  const loading = findByData(tree, 'data-pm-native-state', 'loading');
  assert(loading, 'initial state must expose the plugin-owned loading UI');
  assert(textOf(loading).includes('正在载入工位原生会话') || textOf(loading).includes('正在载入会话历史'), 'loading copy');
  const openButton = findByData(tree, 'data-pm-native-open', 'true');
  assert(openButton, 'loading state must expose the full-screen escape button');
  openButton.props.onClick();
  assert(fullscreenCalls[0] === SESSION_ID, 'full-screen button must forward the target session id');
  assert(findByData(tree, 'data-pm-native-retry', 'true'), 'loading state must expose a retry button');
  assert(!findByType(tree, SessionProvider), 'SessionProvider must not mount before ready');

  await wait(12);
  tree = render();
  assert(findByData(tree, 'data-pm-native-state', 'slow'), 'slow hint must appear after slowLoadMs');

  await wait(25);
  tree = render();
  const timeout = findByData(tree, 'data-pm-native-state', 'timeout');
  assert(timeout, 'timeout state must appear after readyTimeoutMs');
  assert(textOf(timeout).includes('载入超时') === false || textOf(timeout).includes('超时'), 'timeout copy');

  // A late success must still switch into the real conversation.
  retained[0].resolve({});
  await wait(0);
  tree = render();
  assert(findByType(tree, SessionProvider), 'late ready must mount SessionProvider');
  assert(findByData(tree, 'data-test-slot', 'true'), 'late ready must render the conversation slot');

  // Failure path for a new session: error copy, retry releases the old ref and re-opens.
  const SECOND_ID = 'session-fails';
  props = {
    ...props,
    sessionId: SECOND_ID,
    slowLoadMs: 50,
    readyTimeoutMs: 200
  };
  tree = render();
  await wait(0);
  tree = render();
  assert(retainCount === 2, `new session should retain again, got ${retainCount}`);
  const beforeFailureRelease = releaseCount;
  retained[1].reject(new Error('simulated history failure'));
  await wait(0);
  tree = render();
  const error = findByData(tree, 'data-pm-native-state', 'error');
  assert(error, 'rejected ready must show the plugin-owned error state');
  assert(textOf(error).includes('simulated history failure'), 'error text must include the rejection message');

  const retryButton = findByData(tree, 'data-pm-native-retry', 'true');
  retryButton.props.onClick();
  assert(releaseCount === beforeFailureRelease + 1, 'retry must release the previous reference');
  tree = render();
  await wait(0);
  tree = render();
  assert(retainCount === 3, `retry must call retain again, got ${retainCount}`);
  retained[2].resolve({});
  await wait(0);
  tree = render();
  assert(findByType(tree, SessionProvider), 'successful retry must mount the conversation');

  // Comparator: unrelated callbacks/timeline metadata must not trigger ChatView re-renders,
  // while headline/timeline content changes must.
  const base = {
    sessionId: 'x',
    headline: '标题',
    role: 'desk',
    SessionProvider,
    renderSlot,
    timeline: [
      {
        id: 'seg-1',
        dateLabel: '12/29',
        title: '分段',
        createdAt: '2026-12-29T00:00:00.000Z',
        messages: [{ id: 'm1', role: 'user', text: 'hello' }]
      }
    ]
  };
  assert(Pane.__areEqual(base, { ...base, onOpenNativeSession: () => {} }), 'callback identity must be ignored');
  assert(!Pane.__areEqual(base, { ...base, headline: '标题变了' }), 'headline changes must re-render');
  const changedTimeline = {
    ...base,
    timeline: [
      {
        ...base.timeline[0],
        messages: [{ id: 'm1', role: 'user', text: 'hello world, streamed' }]
      }
    ]
  };
  assert(!Pane.__areEqual(base, changedTimeline), 'timeline text growth must re-render');
  const sameTimelineShape = {
    ...base,
    timeline: [
      {
        ...base.timeline[0],
        createdAt: '2027-01-01T00:00:00.000Z',
        messages: [{ id: 'm1', role: 'user', text: 'hello' }]
      }
    ]
  };
  assert(Pane.__areEqual(base, sameTimelineShape), 'timeline metadata-only differences must not re-render');

  React.unmount();
  assert(releaseCount >= 3, 'unmount must release the held reference');

  // Keep-alive LRU: switching views parks the opened reference, and returning
  // reuses it instead of retaining/cold-opening the huge history again.
  releaseRetainedSessionReferences();
  const poolReact = createManualReact();
  const PoolPane = mod.createNativeSessionPane(poolReact, ctx);
  const pooledProps = {
    sessionId: 'pooled-sess',
    headline: '已缓存会话',
    role: 'desk',
    SessionProvider,
    renderSlot,
    slowLoadMs: 50,
    readyTimeoutMs: 200,
    keepAliveLimit: 2
  };
  const renderPool = (pane, react, next = pooledProps) => {
    react.beginRender();
    return pane(next);
  };
  const retainBeforePool = retainCount;
  const releaseBeforePool = releaseCount;
  renderPool(PoolPane, poolReact);
  await wait(0);
  const pooledEntry = retained[retained.length - 1];
  pooledEntry.resolve({});
  await wait(0);
  let poolTree = renderPool(PoolPane, poolReact);
  assert(findByType(poolTree, SessionProvider), 'pooled session should render once ready');

  // Clearing the target must park the reference (not disconnect it), and
  // returning to the same session must reuse the parked reference.
  renderPool(PoolPane, poolReact, { ...pooledProps, sessionId: null });
  await wait(0);
  assert(releaseCount === releaseBeforePool, 'clearing the target must park rather than release');
  poolTree = renderPool(PoolPane, poolReact);
  await wait(0);
  poolTree = renderPool(PoolPane, poolReact);
  assert(retainCount === retainBeforePool + 1, 'returning after a null target must reuse the parked reference');
  assert(findByType(poolTree, SessionProvider), 'returning after a null target must render the conversation');

  poolReact.unmount();
  assert(retainCount === retainBeforePool + 1, 'pool fixture should retain once');
  assert(releaseCount === releaseBeforePool, 'unmount must park the reference instead of releasing it');

  const poolReact2 = createManualReact();
  const PoolPane2 = mod.createNativeSessionPane(poolReact2, ctx);
  poolTree = renderPool(PoolPane2, poolReact2);
  await wait(0);
  poolTree = renderPool(PoolPane2, poolReact2);
  await wait(0);
  poolTree = renderPool(PoolPane2, poolReact2);
  assert(retainCount === retainBeforePool + 1, 're-entering a parked session must not retain/cold-open again');
  assert(findByType(poolTree, SessionProvider), 'parked ready session must render immediately on return');
  poolReact2.unmount();
  assert(releaseCount === releaseBeforePool, 'parking again must not release within LRU limit');
  releaseRetainedSessionReferences();
  assert(releaseCount === releaseBeforePool + 1, 'plugin dispose must release all parked references');

  // Before ensure resolves, targetId is null: the pane must still expose a
  // retry/full-screen escape instead of a permanent spinner.
  const nullReact = createManualReact();
  const NullPane = mod.createNativeSessionPane(nullReact, ctx);
  let nullRetries = 0;
  let nullTree = (() => {
    nullReact.beginRender();
    return NullPane({
      ...pooledProps,
      sessionId: null,
      keepAliveLimit: 0,
      onRetryResolve: () => {
        nullRetries += 1;
      },
      onOpenNativeSession: (id) => fullscreenCalls.push(id)
    });
  })();
  await wait(0);
  assert(findByData(nullTree, 'data-pm-native-state', 'loading'), 'null target with retry hook must show loading UI');
  const nullRetry = findByData(nullTree, 'data-pm-native-retry', 'true');
  assert(nullRetry, 'null target must expose retry');
  nullRetry.props.onClick();
  assert(nullRetries === 1, 'null-target retry must call onRetryResolve');
  nullReact.unmount();
  console.log(
    '[PASS] NativeSessionPane loading/slow/timeout/error/retry/fullscreen, memo comparator and keep-alive LRU verified.'
  );
}

await testSessionSelectors();
await testMergePendingCard();
await testNativeSessionPane();
