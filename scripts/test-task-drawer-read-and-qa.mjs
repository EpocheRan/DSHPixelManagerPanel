import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`TaskDrawer Read & QuickQA Test Failed: ${msg}`);
  }
}

const distRoot = path.resolve(process.cwd(), 'dist');
const { createTaskDrawer } = await import(pathToFileURL(path.join(distRoot, 'client/components/TaskDrawer.js')).href);
const { createPmWorkbench } = await import(pathToFileURL(path.join(distRoot, 'client/components/PmWorkbench.js')).href);
const { synthesizeDeskTasks, synthesizeQuickQaTasks } = await import(
  pathToFileURL(path.join(distRoot, 'client/task-synthesis.js')).href
);
const {
  assertValidContract,
  OfficeTaskSchema,
  QuickQaSessionSchema,
  computeBentoPodLayouts,
  PmStore,
  WorktreeOrchestrator,
  ContextGovernor,
  RuntimeHub
} = await import(pathToFileURL(path.join(distRoot, 'index.js')).href);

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

function renderToTree(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null;
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(renderToTree).filter((x) => x !== null);
  if (typeof node === 'object' && typeof node.type === 'function') {
    return renderToTree(node.type(node.props ?? {}));
  }
  if (typeof node === 'object') {
    const children = (node.props?.children ?? []).map(renderToTree).flat().filter((x) => x !== null);
    return { type: node.type, props: node.props ?? {}, children };
  }
  return null;
}

function findNodes(tree, pred, acc = []) {
  if (!tree || typeof tree !== 'object') return acc;
  if (Array.isArray(tree)) {
    for (const item of tree) findNodes(item, pred, acc);
    return acc;
  }
  if (pred(tree)) acc.push(tree);
  for (const child of tree.children ?? []) findNodes(child, pred, acc);
  return acc;
}

function collectText(node, out = []) {
  if (node === null || node === undefined) return out;
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const x of node) collectText(x, out);
    return out;
  }
  if (typeof node === 'object') {
    for (const c of node.children ?? []) collectText(c, out);
  }
  return out;
}

function renderComponent(React, Component, props) {
  React.resetHooks();
  return renderToTree(React.createElement(Component, props));
}

const React = makeMiniReact();
const TaskDrawer = createTaskDrawer(React);
const PmWorkbench = createPmWorkbench(React);

// ============================================================================
// 1. Contract sanity for OfficeTask.kind and QuickQaSession.confirm / read
// ============================================================================
{
  assertValidContract(
    QuickQaSessionSchema,
    { sessionId: 'qa-c1', title: '确认调研', updatedAt: new Date().toISOString(), status: 'confirm', read: false, logs: [] },
    'QuickQaConfirm'
  );
  assertValidContract(
    OfficeTaskSchema,
    { id: 'qa-c1', pmId: 'pm-1', kind: 'qa', sessionId: 'qa-c1', status: 'running', subagents: 0, title: '调研', progress: '只读调研中...', logs: [] },
    'OfficeTaskQa'
  );
  console.log('[PASS] 1. TypeBox schema accepts QuickQa confirm/read and OfficeTask.kind=qa');
}

// ============================================================================
// 2. Read standby desks excluded from TaskDrawer counts & list (no "2 but empty")
// ============================================================================
{
  const nowIso = new Date().toISOString();
  const leader = {
    id: 'pm-1',
    workspaceId: 'ws-1',
    workspacePath: 'D:/repo',
    archiveId: 'arch-1',
    name: 'DSHPixelManagerPanel',
    short: 'DSHPixelM~',
    accent: '#34d399',
    shirt: '#000',
    hair: '#000',
    skin: '#000',
    quickQa: null,
    readCompletedSessionIds: ['desk-1', 'desk-2'],
    sessionLifecycles: {
      'desk-1': { sessionId: 'desk-1', dispatchedByPm: true, role: 'desk', acknowledgedAt: nowIso, lastTouchedAt: nowIso },
      'desk-2': { sessionId: 'desk-2', dispatchedByPm: true, role: 'desk', acknowledgedAt: nowIso, lastTouchedAt: nowIso }
    },
    timeline: [],
    projectFile: '',
    memoryFile: '',
    pendingNotes: []
  };

  const deskTasks = synthesizeDeskTasks({
    leaders: [leader],
    hostTasks: [],
    workspaces: { phase: 'ready', items: [{ workspaceId: 'ws-1', sessionIds: ['desk-1', 'desk-2'] }] },
    sessions: {
      phase: 'ready',
      byId: {
        'desk-1': { displayTitle: '任务一', running: false, blank: false },
        'desk-2': { displayTitle: '任务二', running: false, blank: false }
      }
    },
    statuses: {
      byId: {
        'desk-1': { running: false, pending: false, unread: false, failed: false },
        'desk-2': { running: false, pending: false, unread: false, failed: false }
      }
    },
    locallyReadIds: [],
    activeTarget: null
  });
  assert(
    deskTasks.length === 2 && deskTasks.every((t) => t.read === true),
    `Standby desks must remain synthesized for canvas seating with read=true, got ${JSON.stringify(deskTasks)}`
  );

  const drawerReact = makeMiniReact();
  const LocalTaskDrawer = createTaskDrawer(drawerReact);
  const tree = renderComponent(drawerReact, LocalTaskDrawer, {
    leaders: [leader],
    tasks: deskTasks,
    activePmId: 'pm-1',
    drawerExpanded: true,
    onSelectTask: () => {},
    onOpenNativeSession: () => {},
    onMarkRead: () => {},
    onRetryTask: () => {},
    onFocusMergeBranch: () => {}
  });
  const scopeCounts = findNodes(tree, (n) => String(n.props?.className ?? '').includes('pm-studio-scope-cnt')).map((n) =>
    collectText(n).join('')
  );
  const filterAllCount = findNodes(tree, (n) => String(n.props?.className ?? '').includes('pm-studio-st-cnt'))[0];
  const rows = findNodes(tree, (n) => String(n.props?.className ?? '').includes('pm-studio-task-row'));
  const allTexts = collectText(tree);

  assert(JSON.stringify(scopeCounts) === JSON.stringify(['0', '0']), `Expected scope counts [0, 0] for read standby desks, got ${JSON.stringify(scopeCounts)}`);
  assert(collectText(filterAllCount).join('') === '0', `Expected filter "全部" count 0, got ${collectText(filterAllCount).join('')}`);
  assert(rows.length === 0 && allTexts.includes('没有符合当前筛选条件的任务'), 'Expected empty state when only read standby desks exist');
  console.log('[PASS] 2. Read standby desks remain seated on canvas while excluded from TaskDrawer counts and list');
}

// ============================================================================
// 3. Quick QA synthesis: active/unread counted & clickable, read excluded, promote deduped
// ============================================================================
{
  const nowIso = new Date().toISOString();
  const leader = {
    id: 'pm-1',
    workspaceId: 'ws-1',
    workspacePath: 'D:/repo',
    archiveId: 'arch-1',
    name: 'DSHPixelManagerPanel',
    short: 'DSHPixelM~',
    accent: '#34d399',
    shirt: '#000',
    hair: '#000',
    skin: '#000',
    quickQa: { sessionId: 'qa-run', title: '运行中调研', status: 'running', updatedAt: nowIso, logs: [] },
    quickQas: [
      { sessionId: 'qa-run', title: '运行中调研', status: 'running', updatedAt: nowIso, logs: [] },
      { sessionId: 'qa-unread', title: '未读完成调研', status: 'done', updatedAt: nowIso, logs: [{ role: 'ai', text: '发现两个关键文件' }] },
      { sessionId: 'qa-read', title: '已读完结调研', status: 'done', read: true, updatedAt: nowIso, logs: [{ role: 'ai', text: '已查阅结论' }] },
      { sessionId: 'qa-dsh-read', title: 'DSH已读调研', status: 'done', updatedAt: nowIso, logs: [{ role: 'ai', text: '已在原生会话读过' }] }
    ],
    quickQaSessionId: 'qa-run',
    quickQaSessionIds: ['qa-run', 'qa-unread', 'qa-read', 'qa-dsh-read'],
    readCompletedSessionIds: ['desk-1'],
    sessionLifecycles: {
      'desk-1': { sessionId: 'desk-1', dispatchedByPm: true, role: 'desk', acknowledgedAt: nowIso, lastTouchedAt: nowIso }
    },
    timeline: [],
    projectFile: '',
    memoryFile: '',
    pendingNotes: []
  };

  const deskTasks = synthesizeDeskTasks({
    leaders: [leader],
    hostTasks: [],
    workspaces: { phase: 'ready', items: [{ workspaceId: 'ws-1', sessionIds: ['desk-1', 'qa-run', 'qa-unread', 'qa-read', 'qa-dsh-read'] }] },
    sessions: {
      phase: 'ready',
      byId: {
        'desk-1': { displayTitle: '已读工位', running: false, blank: false },
        'qa-run': { displayTitle: '运行中调研', running: true, blank: false },
        'qa-unread': { displayTitle: '未读完成调研', running: false, blank: false },
        'qa-read': { displayTitle: '已读完结调研', running: false, blank: false },
        'qa-dsh-read': { displayTitle: 'DSH已读调研', running: false, blank: false }
      }
    },
    statuses: {
      byId: {
        'desk-1': { running: false, pending: false, unread: false, failed: false },
        'qa-run': { running: true, pending: false, unread: false, failed: false },
        'qa-unread': { running: false, pending: false, unread: true, failed: false },
        'qa-read': { running: false, pending: false, unread: true, failed: false },
        'qa-dsh-read': { running: false, pending: false, unread: false, failed: false }
      }
    },
    locallyReadIds: [],
    activeTarget: null
  });
  assert(deskTasks.length === 1 && deskTasks[0].id === 'desk-1', 'Standing QAs must never leak into deskTasks');

  const qaTasks = synthesizeQuickQaTasks({
    leaders: [leader],
    sessions: {
      phase: 'ready',
      byId: {
        'qa-run': { displayTitle: '运行中调研', running: true, blank: false },
        'qa-unread': { displayTitle: '未读完成调研', running: false, blank: false },
        'qa-read': { displayTitle: '已读完结调研', running: false, blank: false },
        'qa-dsh-read': { displayTitle: 'DSH已读调研', running: false, blank: false }
      }
    },
    statuses: {
      byId: {
        'qa-run': { running: true, pending: false, unread: false, failed: false },
        'qa-unread': { running: false, pending: false, unread: true, failed: false },
        'qa-read': { running: false, pending: false, unread: true, failed: false },
        'qa-dsh-read': { running: false, pending: false, unread: false, failed: false }
      }
    },
    existingTaskIds: new Set(deskTasks.map((t) => t.id))
  });
  assert(qaTasks.length === 4, `Expected 4 synthesized QA tasks, got ${qaTasks.length}`);
  assert(qaTasks.find((t) => t.id === 'qa-run')?.read !== true && qaTasks.find((t) => t.id === 'qa-run')?.status === 'running', 'qa-run must be active running');
  assert(qaTasks.find((t) => t.id === 'qa-unread')?.read !== true && qaTasks.find((t) => t.id === 'qa-unread')?.status === 'done', 'qa-unread must be unread done');
  assert(qaTasks.find((t) => t.id === 'qa-read')?.read === true, 'qa-read must be flagged read=true');
  assert(qaTasks.find((t) => t.id === 'qa-dsh-read')?.read === true, 'qa-dsh-read must be flagged read=true when DSH reports unread=false');

  // Deduplication when promoted into deskTasks
  const dedupedQa = synthesizeQuickQaTasks({
    leaders: [leader],
    existingTaskIds: new Set(['qa-run'])
  });
  assert(!dedupedQa.some((t) => t.id === 'qa-run'), 'Promoted session already in deskTasks must not duplicate in qaTasks');

  const allTasks = [...deskTasks, ...qaTasks];
  const selected = [];
  const drawerReact = makeMiniReact();
  const LocalTaskDrawer = createTaskDrawer(drawerReact);
  const drawerProps = {
    leaders: [leader],
    tasks: allTasks,
    activePmId: 'pm-1',
    drawerExpanded: true,
    onSelectTask: (task) => selected.push(task),
    onOpenNativeSession: () => {},
    onMarkRead: () => {},
    onRetryTask: () => {},
    onFocusMergeBranch: () => {}
  };
  let tree = renderComponent(drawerReact, LocalTaskDrawer, drawerProps);
  const scopeCounts = findNodes(tree, (n) => String(n.props?.className ?? '').includes('pm-studio-scope-cnt')).map((n) =>
    collectText(n).join('')
  );
  let rows = findNodes(tree, (n) => String(n.props?.className ?? '').includes('pm-studio-task-row'));
  const rowIds = rows.map((r) => r.props['data-task-id']);
  assert(JSON.stringify(scopeCounts) === JSON.stringify(['2', '2']), `Expected scope counts [2, 2] (qa-run + qa-unread), got ${JSON.stringify(scopeCounts)}`);
  assert(JSON.stringify(rowIds) === JSON.stringify(['qa-run', 'qa-unread']), `Expected rows [qa-run, qa-unread], got ${JSON.stringify(rowIds)}`);

  // Clicking QA row passes kind='qa' to onSelectTask
  rows[0].props.onClick();
  assert(selected[0]?.kind === 'qa' && selected[0]?.sessionId === 'qa-run', `Clicking QA row must pass kind='qa', got ${JSON.stringify(selected[0])}`);

  // Filtering by "工作中" shows only qa-run
  const runningTab = findNodes(
    tree,
    (n) => String(n.props?.className ?? '').includes('pm-studio-st-tab') && collectText(n).join('').includes('工作中')
  )[0];
  assert(Boolean(runningTab), 'Running filter tab must exist');
  runningTab.props.onClick();
  tree = renderComponent(drawerReact, LocalTaskDrawer, drawerProps);
  rows = findNodes(tree, (n) => String(n.props?.className ?? '').includes('pm-studio-task-row'));
  assert(
    rows.length === 1 && rows[0].props['data-task-id'] === 'qa-run',
    `Expected running filter to show only qa-run, got ${JSON.stringify(rows.map((r) => r.props['data-task-id']))}`
  );

  // Verify PmWorkbench status tab no longer renders the removed 「当前进展」 section while keeping other sections intact
  const wbReact = makeMiniReact();
  const LocalPmWorkbench = createPmWorkbench(wbReact);
  const wbProps = {
    leader,
    tasks: allTasks,
    activeTarget: { type: 'leader', pmId: 'pm-1' },
    globalPreferences: {
      isolation: 'worktree',
      mergePolicy: 'confirm',
      contextPolicy: 'auto',
      archivePolicy: 'rounds',
      reportStyle: 'urgent',
      pmRollover: 'ctx_only',
      pmToolPolicy: 'dispatcher_only',
      taskModel: { mode: 'follow_pm' }
    },
    busy: false,
    SessionProvider: null,
    renderSlot: null,
    onSelectTarget: () => {},
    onOpenNativeSession: () => {},
    onSwitchPmSession: () => {},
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
    onMarkTaskRead: () => {},
    onRetryTask: () => {},
    onMergeBranch: () => {},
    onKeepBranch: () => {},
    onResolveMergeConflict: () => {},
    onRebindArchive: () => {},
    onApplyProjectModel: () => {}
  };
  let wbTree = renderComponent(wbReact, LocalPmWorkbench, wbProps);
  const statusTabBtn = findNodes(wbTree, (n) => n.type === 'button' && collectText(n).join('').includes('项目状态'))[0];
  assert(Boolean(statusTabBtn), 'PmWorkbench 项目状态 tab button must exist');
  statusTabBtn.props.onClick();
  wbTree = renderComponent(wbReact, LocalPmWorkbench, wbProps);
  const wbStatusText = collectText(wbTree).join(' ');
  assert(!wbStatusText.includes('当前进展'), `Expected 「当前进展」 section to be removed from 项目状态, got: ${wbStatusText}`);
  assert(
    findNodes(wbTree, (n) => String(n.props?.className ?? '').includes('pm-studio-summary-box')).length === 0,
    'Expected .pm-studio-summary-box to be removed from 项目状态'
  );
  assert(
    wbStatusText.includes('待定口径') && wbStatusText.includes('记忆与规范'),
    `Expected remaining 项目状态 sections to stay intact, got: ${wbStatusText}`
  );

  // Verify Bento layout still only receives deskTasks and never double-counts QAs
  const bentoRes = computeBentoPodLayouts([leader], deskTasks, {
    podW: 132,
    podH: 58,
    gapX: 8,
    gapY: 8,
    padTop: 38,
    gridStartX: 10,
    gridCols: 2
  });
  assert(bentoRes.layouts[0].colSpan === 1, `Expected colSpan=1 for 1 desk + 4 QAs, got ${bentoRes.layouts[0].colSpan}`);
  console.log('[PASS] 3. Quick QA synthesis, unread/read filtering, click target, deduplication & Bento parity');
}

// ============================================================================
// 4. Host RuntimeHub Quick QA markQuickQaRead + DSH follow read convergence
// ============================================================================
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-qa-read-test-'));
try {
  const dshHome = path.join(tmpRoot, 'dsh-home');
  const wsPath = path.join(tmpRoot, 'repo');
  fs.mkdirSync(wsPath, { recursive: true });
  const store = new PmStore(dshHome);
  const ws = { workspaceId: 'ws-qa', name: 'QaRepo', path: wsPath };
  const archiveId = store.ensureProjectArchive(ws).meta.archiveId;
  const nowIso = new Date().toISOString();
  store.upsertQuickQa(archiveId, 'qa-1', { sessionId: 'qa-1', title: '调研一', updatedAt: nowIso, status: 'done', logs: [] });
  store.upsertQuickQa(archiveId, 'qa-2', { sessionId: 'qa-2', title: '调研二', updatedAt: nowIso, status: 'done', logs: [] });

  let emitDshStatus = null;
  const wsEntity = { id: 'ws-qa', defaultEnvironmentId: 'env-qa', title: 'QaRepo', sessionIds: ['qa-1', 'qa-2'] };
  const ctx = {
    get: (name) => {
      if (name === 'workspaceRegistry') {
        return {
          list: () => [wsEntity],
          get: (id) => (id === 'ws-qa' ? wsEntity : undefined),
          resolveBySession: (id) => (id === 'qa-1' || id === 'qa-2' ? wsEntity : undefined),
          environments: { mainDirectory: () => wsPath }
        };
      }
      if (name === 'sessionStatus') {
        return {
          follow: async function* () {
            yield { type: 'baseline', items: [{ sessionId: 'qa-2', completedTurn: 1, readTurn: 1, manualUnread: false }] };
            await new Promise((resolve) => {
              emitDshStatus = resolve;
            });
          },
          mark: async () => {}
        };
      }
      return undefined;
    },
    on: () => () => {}
  };
  const wtOrch = new WorktreeOrchestrator(ctx, store);
  const ctxGov = new ContextGovernor(ctx, store, wtOrch);
  const hub = new RuntimeHub(ctx, store, wtOrch, ctxGov);
  const detach = hub.attachHostEvents();

  // Wait a microtask tick for baseline follow frame
  await new Promise((r) => setTimeout(r, 30));

  const snap1 = hub.getSnapshot();
  const qa1Before = snap1.leaders[0]?.quickQas?.find((q) => q.sessionId === 'qa-1');
  const qa2Before = snap1.leaders[0]?.quickQas?.find((q) => q.sessionId === 'qa-2');
  assert(qa1Before && qa1Before.read !== true, `qa-1 should start unread, got ${JSON.stringify(qa1Before)}`);
  assert(qa2Before && qa2Before.read === true, `qa-2 read in DSH baseline must project read=true, got ${JSON.stringify(qa2Before)}`);
  assert(!store.getMetaByArchiveId(archiveId).sessionLifecycles?.['qa-2']?.acknowledgedAt, 'Quick QA must NOT enter desk standby acknowledgedAt');

  // Legacy markTaskRead guard stays 409 for Quick QA
  const legacyRes = await hub.markTaskRead('pm-ws-qa', 'qa-1');
  assert(legacyRes.ok === false && legacyRes.statusCode === 409, 'markTaskRead must still reject Quick QA with 409');

  // Dedicated markQuickQaRead marks qa-1 as read=true cleanly
  const qaReadRes = await hub.markQuickQaRead('pm-ws-qa', 'qa-1');
  assert(qaReadRes.ok === true && qaReadRes.statusCode === 200, `markQuickQaRead must succeed, got ${JSON.stringify(qaReadRes)}`);
  const qa1After = qaReadRes.snapshot.leaders[0]?.quickQas?.find((q) => q.sessionId === 'qa-1');
  assert(qa1After?.read === true, `qa-1 must project read=true after markQuickQaRead, got ${JSON.stringify(qa1After)}`);

  const synthesizedAfter = synthesizeQuickQaTasks({ leaders: qaReadRes.snapshot.leaders });
  assert(
    synthesizedAfter.every((t) => t.read === true),
    `All QAs should now have read=true, got ${JSON.stringify(synthesizedAfter)}`
  );

  emitDshStatus?.();
  detach();
  console.log('[PASS] 4. Host RuntimeHub Quick QA read convergence and markQuickQaRead verified');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
