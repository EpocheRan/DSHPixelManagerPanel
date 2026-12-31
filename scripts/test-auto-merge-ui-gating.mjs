import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distRoot = path.resolve(process.cwd(), 'dist');
const {
  assertValidContract,
  WorktreeInfoSchema,
  WorktreeAcceptanceCardSchema,
  StudioSnapshotSchema,
  PmStore,
  WorktreeOrchestrator,
  ContextGovernor,
  RuntimeHub
} = await import(pathToFileURL(path.join(distRoot, 'index.js')).href);
const {
  resolveEffectiveMergePolicy,
  isMergeCardManualActionable,
  resolveTaskMergeUiPhase
} = await import(pathToFileURL(path.join(distRoot, 'client/merge-ui-state.js')).href);
const { createTaskDrawer } = await import(
  pathToFileURL(path.join(distRoot, 'client/components/TaskDrawer.js')).href
);

function makeMiniReact() {
  const states = [];
  const refs = [];
  let stateIdx = 0;
  let refIdx = 0;
  const h = (type, props, ...children) => ({
    type,
    props: props
      ? {
          ...props,
          children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
        }
      : { children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
  });
  return {
    resetHooks() {
      stateIdx = 0;
      refIdx = 0;
    },
    createElement: h,
    Fragment: 'Fragment',
    useRef: (v) => {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: v };
      return refs[i];
    },
    useState: (v) => {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof v === 'function' ? v() : v;
      return [
        states[i],
        (next) => {
          states[i] = typeof next === 'function' ? next(states[i]) : next;
        }
      ];
    },
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn
  };
}

function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object' && node.props) {
    return collectText(node.props.children);
  }
  return '';
}

function findNodes(node, predicate, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, acc);
    return acc;
  }
  if (predicate(node)) acc.push(node);
  if (node.props && node.props.children) {
    findNodes(node.props.children, predicate, acc);
  }
  return acc;
}

function makeLeader(overrides = {}) {
  return {
    id: 'pm-ws1',
    workspaceId: 'ws1',
    workspacePath: '/repo',
    archiveId: 'arch-1',
    name: 'DSHPixelManagerPanel',
    short: 'DSHPixelMan~',
    accent: '#34d399',
    shirt: '#2563eb',
    hair: '#1f2937',
    skin: '#f3c6a5',
    readyWorktrees: [],
    ...overrides
  };
}

function makeTask(overrides = {}) {
  return {
    id: 'sess-1',
    pmId: 'pm-ws1',
    sessionId: 'sess-1',
    status: 'done',
    subagents: 0,
    title: '排查跟随PM模型显示与对话模型不一致',
    progress: '已完成，待你查阅',
    worktree: {
      branch: 'pm/pm-yljznj',
      path: '/repo/.agents/worktrees/pm/pm-yljznj',
      baseBranch: 'main',
      changedFiles: 2,
      committedFiles: 2,
      dirtyFiles: 0,
      conflicts: 0,
      testsPassed: true,
      waitingMerge: false
    },
    logs: [],
    ...overrides
  };
}

function makeCard(overrides = {}) {
  return {
    branch: 'pm/pm-yljznj',
    worktreePath: '/repo/.agents/worktrees/pm/pm-yljznj',
    baseBranch: 'main',
    titles: ['排查跟随PM模型显示与对话模型不一致'],
    changedFiles: 2,
    conflicts: 0,
    testsPassed: true,
    status: 'pending',
    updatedAt: '2026-12-31T00:00:00.000Z',
    ...overrides
  };
}

// 1. Contract schema verification
{
  assertValidContract(
    WorktreeInfoSchema,
    {
      branch: 'pm/pm-yljznj',
      path: '/repo/.agents/worktrees/pm/pm-yljznj',
      changedFiles: 1,
      conflicts: 0,
      testsPassed: true,
      waitingMerge: true,
      autoMerging: true,
      autoMergeFallback: false
    },
    'WorktreeInfo autoMerging fields'
  );
  assertValidContract(
    WorktreeAcceptanceCardSchema,
    makeCard({ autoMerging: true, autoMergeFallback: true }),
    'WorktreeAcceptanceCard autoMerging fields'
  );
  console.log('[PASS] 1. TypeBox contract schemas validate autoMerging & autoMergeFallback');
}

// 2. Pure merge UI phase logic
{
  const autoGlobal = { mergePolicy: 'auto_green' };
  const confirmGlobal = { mergePolicy: 'confirm' };

  assert.equal(resolveEffectiveMergePolicy(makeLeader(), autoGlobal), 'auto_green');
  assert.equal(
    resolveEffectiveMergePolicy(makeLeader({ prefOverrides: { mergePolicy: 'confirm' } }), autoGlobal),
    'confirm'
  );

  // auto_green: active auto-merge window (settle debounce / merge in flight) -> auto_merging (never manual_merge)
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, autoMerging: true, waitingMerge: false } }),
      makeLeader(),
      autoGlobal
    ),
    'auto_merging'
  );
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, waitingMerge: true } }),
      makeLeader({ readyWorktrees: [makeCard({ autoMerging: true })] }),
      autoGlobal
    ),
    'auto_merging'
  );

  // auto_green: clean zero-conflict pending card -> none (no flash of 去合并)
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, waitingMerge: true } }),
      makeLeader({ readyWorktrees: [makeCard()] }),
      autoGlobal
    ),
    'none'
  );

  // auto_green: conflicts / dirtyBlockers / fallback / conflictResolving -> manual_merge
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, waitingMerge: true } }),
      makeLeader({ readyWorktrees: [makeCard({ conflicts: 2 })] }),
      autoGlobal
    ),
    'manual_merge'
  );
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, waitingMerge: true } }),
      makeLeader({ readyWorktrees: [makeCard({ dirtyBlockers: ['src/app.ts'] })] }),
      autoGlobal
    ),
    'manual_merge'
  );
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, autoMergeFallback: true } }),
      makeLeader(),
      autoGlobal
    ),
    'manual_merge'
  );
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, waitingMerge: true } }),
      makeLeader({ readyWorktrees: [makeCard({ conflictResolving: true })] }),
      autoGlobal
    ),
    'manual_merge'
  );

  // auto_green: merged card never prompts to merge even if worktree cache lingers
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, autoMerging: true, autoMergeFallback: true } }),
      makeLeader({ readyWorktrees: [makeCard({ status: 'merged' })] }),
      autoGlobal
    ),
    'none'
  );

  // confirm mode: waitingMerge / committed changes -> manual_merge; merged -> none; dirty-only uncommitted -> none
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, waitingMerge: true } }),
      makeLeader({ readyWorktrees: [makeCard()] }),
      confirmGlobal
    ),
    'manual_merge'
  );
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, waitingMerge: false, committedFiles: 0, dirtyFiles: 3, changedFiles: 3 } }),
      makeLeader(),
      confirmGlobal
    ),
    'none'
  );
  assert.equal(
    resolveTaskMergeUiPhase(
      makeTask({ worktree: { ...makeTask().worktree, waitingMerge: false } }),
      makeLeader({ readyWorktrees: [makeCard({ status: 'merged' })] }),
      confirmGlobal
    ),
    'none'
  );

  // PmWorkbench card actionability helper
  assert.equal(isMergeCardManualActionable(makeCard({ autoMerging: true, conflicts: 1 }), 'auto_green'), false);
  assert.equal(isMergeCardManualActionable(makeCard({ autoMergeFallback: true }), 'auto_green'), true);
  assert.equal(isMergeCardManualActionable(makeCard(), 'auto_green'), false);
  assert.equal(isMergeCardManualActionable(makeCard(), 'confirm'), true);
  assert.equal(isMergeCardManualActionable(makeCard({ status: 'merged' }), 'confirm'), false);

  console.log('[PASS] 2. Pure merge UI state phase logic verified across auto_green, confirm, and fallback branches');
}

// 3. TaskDrawer rendering verification
{
  const renderDrawer = ({ task, leader, globalPreferences }) => {
    const react = makeMiniReact();
    const TaskDrawer = createTaskDrawer(react);
    let focusedBranch = null;
    const tree = TaskDrawer({
      leaders: [leader],
      tasks: [task],
      globalPreferences,
      activePmId: leader.id,
      drawerExpanded: true,
      onSelectTask: () => {},
      onOpenNativeSession: () => {},
      onMarkRead: () => {},
      onRetryTask: () => {},
      onFocusMergeBranch: (_pmId, branch) => {
        focusedBranch = branch;
      }
    });
    const buttons = findNodes(tree, (n) => n.type === 'button');
    const mergeBtn = buttons.find((b) => collectText(b).includes('去合并')) ?? null;
    const readBtn = buttons.find((b) => collectText(b).includes('已读')) ?? null;
    const mergingPill =
      findNodes(tree, (n) => n.props && n.props['data-pm-auto-merging'] === 'true')[0] ?? null;
    return {
      mergeBtn,
      readBtn,
      mergingPill,
      clickMerge: () => {
        mergeBtn?.props?.onClick?.({ stopPropagation() {} });
        return focusedBranch;
      }
    };
  };

  // 3a. auto_green during auto-merge window -> NO 去合并 button, shows 自动合并中…
  const autoMergingRes = renderDrawer({
    task: makeTask({ worktree: { ...makeTask().worktree, autoMerging: true } }),
    leader: makeLeader(),
    globalPreferences: { mergePolicy: 'auto_green' }
  });
  assert.equal(autoMergingRes.mergeBtn, null, 'auto_green auto-merging window must NOT render 去合并 button');
  assert(autoMergingRes.mergingPill !== null, 'auto_green auto-merging window must render 自动合并中… indicator');
  assert(collectText(autoMergingRes.mergingPill).includes('自动合并中…'));
  assert(autoMergingRes.readBtn !== null, '已读 button must remain available');

  // 3b. auto_green clean pending without conflict -> NO 去合并 button
  const autoCleanRes = renderDrawer({
    task: makeTask({ worktree: { ...makeTask().worktree, waitingMerge: true } }),
    leader: makeLeader({ readyWorktrees: [makeCard()] }),
    globalPreferences: { mergePolicy: 'auto_green' }
  });
  assert.equal(autoCleanRes.mergeBtn, null, 'auto_green clean pending card must NOT render 去合并 button');
  assert.equal(autoCleanRes.mergingPill, null);

  // 3c. auto_green conflict / fallback -> shows 去合并 button and triggers focus
  const autoFallbackRes = renderDrawer({
    task: makeTask({ worktree: { ...makeTask().worktree, waitingMerge: true, autoMergeFallback: true } }),
    leader: makeLeader({ readyWorktrees: [makeCard({ conflicts: 1, autoMergeFallback: true })] }),
    globalPreferences: { mergePolicy: 'auto_green' }
  });
  assert(autoFallbackRes.mergeBtn !== null, 'auto_green conflict/fallback MUST render 去合并 button');
  assert.equal(autoFallbackRes.clickMerge(), 'pm/pm-yljznj');

  // 3d. confirm mode -> shows 去合并 button; merged -> hides 去合并
  const confirmPendingRes = renderDrawer({
    task: makeTask({ worktree: { ...makeTask().worktree, waitingMerge: true } }),
    leader: makeLeader({ readyWorktrees: [makeCard()] }),
    globalPreferences: { mergePolicy: 'confirm' }
  });
  assert(confirmPendingRes.mergeBtn !== null, 'confirm mode pending worktree MUST render 去合并 button');
  assert.equal(confirmPendingRes.clickMerge(), 'pm/pm-yljznj');

  const confirmMergedRes = renderDrawer({
    task: makeTask({ worktree: { ...makeTask().worktree, waitingMerge: false } }),
    leader: makeLeader({ readyWorktrees: [makeCard({ status: 'merged' })] }),
    globalPreferences: { mergePolicy: 'confirm' }
  });
  assert.equal(confirmMergedRes.mergeBtn, null, 'confirm mode merged card must hide 去合并 button');

  // 3e. Per-project override takes precedence over globalPreferences
  const overrideConfirmRes = renderDrawer({
    task: makeTask({ worktree: { ...makeTask().worktree, waitingMerge: true } }),
    leader: makeLeader({ prefOverrides: { mergePolicy: 'confirm' }, readyWorktrees: [makeCard()] }),
    globalPreferences: { mergePolicy: 'auto_green' }
  });
  assert(overrideConfirmRes.mergeBtn !== null, 'Leader confirm override must show 去合并');

  const overrideAutoRes = renderDrawer({
    task: makeTask({ worktree: { ...makeTask().worktree, autoMerging: true } }),
    leader: makeLeader({ prefOverrides: { mergePolicy: 'auto_green' } }),
    globalPreferences: { mergePolicy: 'confirm' }
  });
  assert.equal(overrideAutoRes.mergeBtn, null, 'Leader auto_green override must hide 去合并 during auto-merge');
  assert(overrideAutoRes.mergingPill !== null);

  console.log('[PASS] 3. TaskDrawer renders 自动合并中… / hides 去合并 / restores 去合并 accurately across all modes');
}

// 4. RuntimeHub real settle-debounce -> auto-merge-in-flight -> fallback/merged timeline
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-automerge-ui-'));
  const dshHome = path.join(tmpDir, 'dsh-home');
  const repoDir = path.join(tmpDir, 'repo');
  const wtDir = path.join(repoDir, '.agents', 'worktrees', 'pm', 'pm-yljznj');
  fs.mkdirSync(wtDir, { recursive: true });

  const listeners = new Map();
  const fakeSession = {
    id: 'desk-auto-1',
    header: { id: 'desk-auto-1', cwd: wtDir, title: 'AutoMergeTask' },
    snapshotEvents: () => [],
    readEvents: async () => []
  };
  let agentStatus = 'running';
  const fakeAgent = {
    session: fakeSession,
    get status() {
      return agentStatus;
    }
  };
  const fakeCtx = {
    services: new Map(),
    get(name) {
      return this.services.get(name);
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    effect(fn) {
      const cleanup = fn();
      return () => {
        if (typeof cleanup === 'function') cleanup();
      };
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    }
  };
  fakeCtx.services.set('workspaceRegistry', {
    environments: {
      mainDirectory: () => repoDir
    },
    list: () => [{ id: 'ws1', title: 'DSHPixelManagerPanel', defaultEnvironmentId: 'env-1', sessionIds: ['desk-auto-1'] }],
    get: (id) => (id === 'ws1' ? { id: 'ws1', title: 'DSHPixelManagerPanel', defaultEnvironmentId: 'env-1', sessionIds: ['desk-auto-1'] } : undefined),
    resolveBySession: (sid) =>
      sid === 'desk-auto-1'
        ? { id: 'ws1', title: 'DSHPixelManagerPanel', defaultEnvironmentId: 'env-1', sessionIds: ['desk-auto-1'] }
        : undefined
  });
  fakeCtx.services.set('environments', {
    get: (id) => (id === 'env-1' ? { id: 'env-1', config: { path: repoDir } } : undefined)
  });
  fakeCtx.services.set('sessions', {
    get: (id) => (id === 'desk-auto-1' ? fakeSession : undefined),
    list: () => [fakeSession]
  });
  fakeCtx.services.set('agents', {
    get: (id) => (id === 'desk-auto-1' ? fakeAgent : undefined),
    list: () => [fakeAgent]
  });

  const store = new PmStore(dshHome);
  const worktreeOrchestrator = new WorktreeOrchestrator(fakeCtx, store);
  const contextGovernor = new ContextGovernor(fakeCtx, store);
  const runtimeHub = new RuntimeHub(fakeCtx, store, worktreeOrchestrator, contextGovernor);

  const wtInfo = {
    branch: 'pm/pm-yljznj',
    path: wtDir,
    baseBranch: 'main',
    changedFiles: 1,
    committedFiles: 1,
    dirtyFiles: 0,
    conflicts: 0,
    testsPassed: true,
    waitingMerge: false
  };
  worktreeOrchestrator.getCachedSessionWorktree = () => wtInfo;
  worktreeOrchestrator.inspectSessionWorktreeAsync = async () => wtInfo;
  worktreeOrchestrator.recordBranchReadyForAcceptance = async (archiveId, _wsName, _wsPath, wt, title, sessionId) => {
    const card = makeCard({
      branch: wt.branch,
      worktreePath: wt.path,
      titles: [title],
      sourceSessionId: sessionId,
      status: 'pending'
    });
    store.upsertReadyWorktree(archiveId, card);
    return card;
  };
  worktreeOrchestrator.reconcileCommittedPmWorktreesAsync = async () => 0;

  let releaseAutoMerge;
  const autoMergeStarted = new Promise((resolve) => {
    runtimeHub.setAutoMergeBranchHandler(async (ev) => {
      runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, true);
      resolve(ev);
      await new Promise((r) => {
        releaseAutoMerge = r;
      });
    });
  });

  const detach = runtimeHub.attachHostEvents();
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    // Mark running first
    fakeCtx.emit('agent/status', { agent: { id: 'desk-auto-1' }, status: 'running' });
    // Finish turn -> enters 350ms settle debounce under default auto_green
    agentStatus = 'idle';
    fakeCtx.emit('agent/status', { agent: { id: 'desk-auto-1' }, status: 'idle' });

    // Window 1 (immediate, during 350ms settle debounce): MUST already carry autoMerging: true!
    const snapDuringDebounce = runtimeHub.getSnapshot();
    assertValidContract(StudioSnapshotSchema, snapDuringDebounce, 'Snapshot during settle debounce');
    const leader1 = snapDuringDebounce.leaders[0];
    const task1 = snapDuringDebounce.tasks.find((t) => t.id === 'desk-auto-1');
    assert(task1 && task1.status === 'done', 'Task must be done during settle debounce');
    assert.equal(
      task1.worktree?.autoMerging,
      true,
      'Task worktree must expose autoMerging=true immediately during settle debounce under auto_green'
    );
    assert.equal(
      resolveTaskMergeUiPhase(task1, leader1, snapDuringDebounce.globalPreferences),
      'auto_merging',
      'UI phase during settle debounce must be auto_merging (never manual_merge)'
    );

    // Window 2 (after 350ms settle, inside autoMergeBranchHandler): MUST keep autoMerging: true on both task & card!
    const ev = await autoMergeStarted;
    const snapDuringMerge = runtimeHub.getSnapshot();
    assertValidContract(StudioSnapshotSchema, snapDuringMerge, 'Snapshot during autoMergeBranchHandler');
    const leader2 = snapDuringMerge.leaders[0];
    const task2 = snapDuringMerge.tasks.find((t) => t.id === 'desk-auto-1');
    const card2 = leader2.readyWorktrees?.find((c) => c.branch === 'pm/pm-yljznj');
    assert.equal(task2?.worktree?.autoMerging, true, 'Task worktree must stay autoMerging=true during merge');
    assert.equal(card2?.autoMerging, true, 'ReadyWorktree card must stay autoMerging=true during merge');
    assert.equal(
      resolveTaskMergeUiPhase(task2, leader2, snapDuringMerge.globalPreferences),
      'auto_merging'
    );

    // Window 3: simulate fallback (e.g. dirtyMain / conflict exhaustion)
    runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, true);
    runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, false);
    releaseAutoMerge();
    await new Promise((r) => setTimeout(r, 40));

    const snapFallback = runtimeHub.getSnapshot();
    const leader3 = snapFallback.leaders[0];
    const task3 = snapFallback.tasks.find((t) => t.id === 'desk-auto-1');
    assert.equal(task3?.worktree?.autoMerging, undefined, 'autoMerging must clear after handler exits');
    assert.equal(task3?.worktree?.autoMergeFallback, true, 'autoMergeFallback must expose true on manual fallback');
    assert.equal(
      resolveTaskMergeUiPhase(task3, leader3, snapFallback.globalPreferences),
      'manual_merge',
      'UI phase must restore manual_merge (去合并) on auto-merge fallback'
    );

    // Window 4: merged clears fallback & hides 去合并
    store.upsertReadyWorktree(ev.archiveId, makeCard({ status: 'merged' }));
    runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, false);
    const snapMerged = runtimeHub.getSnapshot();
    const leader4 = snapMerged.leaders[0];
    const task4 = snapMerged.tasks.find((t) => t.id === 'desk-auto-1');
    assert.equal(task4?.worktree?.autoMergeFallback, undefined);
    assert.equal(
      resolveTaskMergeUiPhase(task4, leader4, snapMerged.globalPreferences),
      'none',
      'Merged card must yield UI phase none'
    );

    console.log('[PASS] 4. RuntimeHub end-to-end auto_green settle -> merge -> fallback -> merged timeline verified');
  } finally {
    clearTimeout(keepAlive);
    detach();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('\n[ALL PASS] Auto-merge button flash elimination & cross-surface merge UI gating verified!');
