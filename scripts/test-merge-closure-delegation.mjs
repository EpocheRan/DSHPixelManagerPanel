import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distRoot = path.resolve(process.cwd(), 'dist');
const {
  assertValidContract,
  extractMergeClosureEscalation,
  isAgentClosableMergeBlocker,
  MAX_MERGE_CLOSURE_ATTEMPTS,
  MERGE_CLOSURE_ESCALATION_MARKER,
  MergeClosureDelegate,
  PmStore,
  WorktreeAcceptanceCardSchema,
  WorktreeOrchestrator
} = await import(pathToFileURL(path.join(distRoot, 'index.js')).href);
const { createTaskDrawer } = await import(
  pathToFileURL(path.join(distRoot, 'client/components/TaskDrawer.js')).href
);

const BRANCH = 'pm/closure';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tryGit(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

function readCard(store, archiveId) {
  return store.getMetaByArchiveId(archiveId)?.readyWorktrees.find((card) => card.branch === BRANCH);
}

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function readPmTexts(store, archiveId) {
  return store
    .readTimeline(archiveId, 'Demo')
    .flatMap((segment) => segment.messages)
    .map((message) => message.text);
}

function createHarness({ dirtyMain = false, conflict = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-merge-closure-'));
  const repo = path.join(tmp, 'repo');
  const wt = path.join(repo, '.agents', 'worktrees', 'pm', 'pm-closure');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repo, 'app.txt'), 'base\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'draft\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'chore: init']);
  git(repo, ['worktree', 'add', '-b', BRANCH, wt]);

  if (conflict) {
    fs.writeFileSync(path.join(wt, 'app.txt'), 'branch side\n', 'utf8');
    git(wt, ['add', 'app.txt']);
    git(wt, ['commit', '-m', 'feat: branch edit']);
    fs.writeFileSync(path.join(repo, 'app.txt'), 'main side\n', 'utf8');
    git(repo, ['add', 'app.txt']);
    git(repo, ['commit', '-m', 'chore: main edit']);
  } else {
    fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature\n', 'utf8');
    git(wt, ['add', 'feature.txt']);
    git(wt, ['commit', '-m', 'feat: branch feature']);
  }
  if (dirtyMain) {
    fs.appendFileSync(path.join(repo, 'notes.txt'), 'uncommitted user edit\n', 'utf8');
  }

  const store = new PmStore(path.join(tmp, 'dsh-home'));
  const archiveId = store.ensureProjectArchive({ workspaceId: 'ws-1', name: 'Demo', path: repo }).meta.archiveId;
  const card = {
    branch: BRANCH,
    worktreePath: wt,
    baseBranch: 'main',
    titles: ['合并收口测试'],
    changedFiles: 1,
    conflicts: 0,
    testsPassed: true,
    status: 'pending',
    updatedAt: new Date().toISOString()
  };
  assertValidContract(WorktreeAcceptanceCardSchema, card, 'seed acceptance card');
  store.upsertReadyWorktree(archiveId, card);

  const fakeCtx = {
    services: new Map(),
    get(name) {
      return this.services.get(name);
    },
    on() {
      return () => {};
    },
    effect(fn) {
      const cleanup = fn();
      return () => {
        if (typeof cleanup === 'function') cleanup();
      };
    }
  };
  const orchestrator = new WorktreeOrchestrator(fakeCtx, store);

  const dispatches = [];
  const reports = new Map();
  const needsHuman = [];
  let agentSeq = 0;
  const delegate = new MergeClosureDelegate({
    store,
    worktreeOrchestrator: orchestrator,
    dispatchClosureAgent: async (request) => {
      const sessionId = `closure-agent-${++agentSeq}`;
      dispatches.push({ sessionId, request });
      return { ok: true, sessionId };
    },
    readAgentReport: async (sessionId) => reports.get(sessionId) ?? '',
    isSessionRunning: () => false,
    notifyChanged: () => {},
    onNeedsHuman: (notice) => needsHuman.push(notice)
  });

  return {
    tmp,
    repo,
    wt,
    store,
    archiveId,
    orchestrator,
    delegate,
    dispatches,
    reports,
    needsHuman,
    ws: { workspaceId: 'ws-1', name: 'Demo', path: repo },
    cleanup() {
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
      } catch {
        // best-effort temp cleanup on Windows while background worktree cleanup drains
      }
    }
  };
}

async function attemptMerge(h) {
  return h.orchestrator.mergeApprovedBranch(h.archiveId, h.ws.name, h.repo, BRANCH);
}

async function delegateBlocked(h, first) {
  return h.delegate.delegate({
    ws: h.ws,
    archiveId: h.archiveId,
    branch: BRANCH,
    blocker: {
      blocker: first.blocker,
      message: first.message,
      ...(first.conflictFiles ? { conflictFiles: first.conflictFiles } : {}),
      ...(first.dirtyBlockers ? { dirtyBlockers: first.dirtyBlockers } : {})
    },
    activeTasks: []
  });
}

// 1. Uncommitted main-workspace changes block the merge -> agent closes it -> merge completes.
{
  const h = createHarness({ dirtyMain: true });
  try {
    const first = await attemptMerge(h);
    assert.equal(first.ok, false, 'dirty main workspace must block the merge');
    assert.equal(first.blocker, 'dirty_main');
    assert(first.dirtyBlockers?.includes('notes.txt'), `dirtyBlockers must list notes.txt: ${JSON.stringify(first.dirtyBlockers)}`);

    const delegated = await delegateBlocked(h, first);
    assert.equal(delegated.ok, true);
    assert.equal(delegated.state, 'agent_working');
    assert.equal(h.dispatches.length, 1, 'exactly one closure agent must be dispatched');
    assert.equal(h.dispatches[0].request.blocker.blocker, 'dirty_main');
    assert.equal(h.dispatches[0].request.attempt, 1);
    const workingCard = readCard(h.store, h.archiveId);
    assert.equal(workingCard?.mergeClosure?.state, 'agent_working');
    assert.equal(workingCard?.mergeClosure?.sessionId, delegated.sessionId);

    // Simulated agent: commit the pending edit properly in the main workspace, then report.
    git(h.repo, ['add', 'notes.txt']);
    git(h.repo, ['commit', '-m', 'docs: commit pending notes']);
    h.reports.set(delegated.sessionId, '已规范提交 notes.txt，工作树干净。');

    const handled = await h.delegate.onAgentSettled({ archiveId: h.archiveId, sessionId: delegated.sessionId });
    assert.equal(handled, true, 'settle of the closure agent must be handled by the delegate');
    const mergedCard = readCard(h.store, h.archiveId);
    assert.equal(mergedCard?.status, 'merged');
    assert.equal(mergedCard?.mergeClosure, undefined, 'merge closure state must be cleared after merge');
    assert(git(h.repo, ['log', '--oneline', 'main']).includes(`merge: ${BRANCH}`), 'main must contain the merge commit');
    assert.equal(readText(path.join(h.repo, 'notes.txt')), 'draft\nuncommitted user edit\n');
    assert.equal(readText(path.join(h.repo, 'feature.txt')), 'feature\n');
    assert(readPmTexts(h.store, h.archiveId).some((text) => text.includes('已由 agent 收口并自动合入')));
    console.log('[PASS] 1. Uncommitted-change blocker -> agent closure -> automatic merge completed');
  } finally {
    h.cleanup();
  }
}

// 2. Merge conflict -> agent resolves it in the branch worktree keeping both sides -> merge completes.
{
  const h = createHarness({ conflict: true });
  try {
    const first = await attemptMerge(h);
    assert.equal(first.ok, false);
    assert.equal(first.blocker, 'conflict');
    assert(first.conflictFiles?.includes('app.txt'), `conflictFiles must list app.txt: ${JSON.stringify(first.conflictFiles)}`);

    const delegated = await delegateBlocked(h, first);
    assert.equal(delegated.ok, true);
    assert.equal(h.dispatches[0].request.blocker.blocker, 'conflict');

    // Simulated agent: sync main into the branch worktree, resolve keeping both sides, commit.
    assert.equal(tryGit(h.wt, ['merge', 'main']), null, 'merging main into the branch must conflict');
    fs.writeFileSync(path.join(h.wt, 'app.txt'), 'main side\nbranch side\n', 'utf8');
    git(h.wt, ['add', 'app.txt']);
    git(h.wt, ['commit', '-m', 'fix: resolve conflict keeping both sides']);
    h.reports.set(delegated.sessionId, '已在 Worktree 同步 main 并解冲突，保留双方完整功能。');

    await h.delegate.onAgentSettled({ archiveId: h.archiveId, sessionId: delegated.sessionId });
    assert.equal(readCard(h.store, h.archiveId)?.status, 'merged');
    assert.equal(readText(path.join(h.repo, 'app.txt')), 'main side\nbranch side\n');
    assert.equal(h.needsHuman.length, 0, 'a resolvable conflict must not escalate to a human');
    console.log('[PASS] 2. Conflict -> agent resolution preserving both sides -> automatic merge completed');
  } finally {
    h.cleanup();
  }
}

// 3. Agent asks for a human decision (would need to discard user changes) -> escalate with a clear prompt.
{
  const h = createHarness({ dirtyMain: true });
  try {
    const first = await attemptMerge(h);
    const delegated = await delegateBlocked(h, first);
    h.reports.set(
      delegated.sessionId,
      `这些改动是用户未提交的工作。\n${MERGE_CLOSURE_ESCALATION_MARKER}继续收口必须丢弃用户未提交改动`
    );

    await h.delegate.onAgentSettled({ archiveId: h.archiveId, sessionId: delegated.sessionId });
    const card = readCard(h.store, h.archiveId);
    assert.equal(card?.status, 'pending', 'merge must stay incomplete');
    assert.equal(card?.mergeClosure?.state, 'needs_human');
    assert(card?.mergeClosure?.reason?.includes('必须丢弃用户未提交改动'), `reason must be explicit: ${card?.mergeClosure?.reason}`);
    assert.equal(h.needsHuman.length, 1, 'human escalation notice must be emitted once');
    assert(h.needsHuman[0].message.includes('需人工决策'));
    assert.equal(h.dispatches.length, 1, 'no further agent dispatch after a human-decision request');
    assert(git(h.repo, ['status', '--porcelain']).includes('notes.txt'), 'user uncommitted changes must be preserved');
    assert(readPmTexts(h.store, h.archiveId).some((text) => text.includes('需人工决策')));
    console.log('[PASS] 3. Human-decision request -> needs_human state with explicit reason, nothing discarded');
  } finally {
    h.cleanup();
  }
}

// 4. Agent cannot unblock after the attempt budget -> escalate instead of looping forever.
{
  const h = createHarness({ dirtyMain: true });
  try {
    const first = await attemptMerge(h);
    let delegated = await delegateBlocked(h, first);
    for (let round = 1; round <= MAX_MERGE_CLOSURE_ATTEMPTS; round += 1) {
      h.reports.set(delegated.sessionId, '我无法在不动用户改动的前提下收口。');
      await h.delegate.onAgentSettled({ archiveId: h.archiveId, sessionId: delegated.sessionId });
      const card = readCard(h.store, h.archiveId);
      if (round < MAX_MERGE_CLOSURE_ATTEMPTS) {
        assert.equal(card?.mergeClosure?.state, 'agent_working', `round ${round} must keep the agent working`);
        assert.equal(card?.mergeClosure?.attempts, round + 1);
        assert.equal(h.dispatches.length, round + 1);
        delegated = { ok: true, state: 'agent_working', sessionId: h.dispatches[round].sessionId, message: '' };
      }
    }
    const card = readCard(h.store, h.archiveId);
    assert.equal(card?.mergeClosure?.state, 'needs_human');
    assert(card?.mergeClosure?.reason?.includes(`连续 ${MAX_MERGE_CLOSURE_ATTEMPTS} 次`), `reason: ${card?.mergeClosure?.reason}`);
    assert.equal(h.dispatches.length, MAX_MERGE_CLOSURE_ATTEMPTS);
    assert.equal(h.needsHuman.length, 1);
    console.log('[PASS] 4. Exhausted closure attempts -> needs_human with attempt count');
  } finally {
    h.cleanup();
  }
}

// 5. Blocker classification: only agent-closable blockers are delegated; nothing is path- or type-based.
{
  for (const kind of ['conflict', 'dirty_main', 'worktree_dirty', 'gate_failed', 'unknown']) {
    assert.equal(isAgentClosableMergeBlocker(kind), true, `${kind} must be agent-closable`);
  }
  for (const kind of ['inflight', 'running', 'branch_missing', 'zero_diff', undefined]) {
    assert.equal(isAgentClosableMergeBlocker(kind), false, `${kind} must not be delegated`);
  }
  assert.equal(extractMergeClosureEscalation('已提交完成'), undefined);
  assert.equal(
    extractMergeClosureEscalation(`先停下。\n${MERGE_CLOSURE_ESCALATION_MARKER} 需要丢弃改动`),
    '需要丢弃改动'
  );

  const h = createHarness();
  try {
    const clean = await attemptMerge(h);
    assert.equal(clean.ok, true, 'a clean merge must complete without any delegation');
    assert.equal(clean.blocker, undefined);
  } finally {
    h.cleanup();
  }

  const missing = createHarness();
  try {
    git(missing.repo, ['worktree', 'remove', '--force', missing.wt]);
    git(missing.repo, ['branch', '-D', BRANCH]);
    const res = await attemptMerge(missing);
    assert.equal(res.ok, false);
    assert.equal(res.blocker, 'branch_missing');
    assert.equal(isAgentClosableMergeBlocker(res.blocker), false);
  } finally {
    missing.cleanup();
  }
  console.log('[PASS] 5. Blocker classification delegates only agent-closable blockers');
}

function makeMiniReact() {
  const states = [];
  const refs = [];
  let stateIdx = 0;
  let refIdx = 0;
  const h = (type, props, ...children) => ({
    type,
    props: props
      ? { ...props, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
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
      return [states[i], (next) => {
        states[i] = typeof next === 'function' ? next(states[i]) : next;
      }];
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
  if (typeof node === 'object' && node.props) return collectText(node.props.children);
  return '';
}

function findNodes(node, predicate, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, acc);
    return acc;
  }
  if (predicate(node)) acc.push(node);
  if (node.props && node.props.children) findNodes(node.props.children, predicate, acc);
  return acc;
}

// 6. Task drawer: click passes the branch, pending / delegated / needs-human / failure states are visible.
{
  const worktree = {
    branch: BRANCH,
    path: '/repo/.agents/worktrees/pm/pm-closure',
    baseBranch: 'main',
    changedFiles: 1,
    committedFiles: 1,
    dirtyFiles: 0,
    conflicts: 0,
    testsPassed: true,
    waitingMerge: true,
    autoMergeFallback: true
  };
  const task = { id: 'sess-1', pmId: 'pm-ws1', sessionId: 'sess-1', status: 'done', subagents: 0, title: '收口', progress: '', worktree, logs: [] };
  const baseCard = {
    branch: BRANCH,
    worktreePath: worktree.path,
    baseBranch: 'main',
    titles: ['收口'],
    changedFiles: 1,
    conflicts: 0,
    testsPassed: true,
    status: 'pending',
    autoMergeFallback: true,
    updatedAt: '2026-12-31T00:00:00.000Z'
  };
  const render = (overrides = {}) => {
    const react = makeMiniReact();
    const TaskDrawer = createTaskDrawer(react);
    const clicked = [];
    const tree = TaskDrawer({
      leaders: [{ id: 'pm-ws1', name: 'Demo', short: 'Demo', accent: '#34d399', readyWorktrees: [overrides.card ?? baseCard] }],
      tasks: [overrides.task ?? task],
      globalPreferences: { mergePolicy: 'auto_green' },
      activePmId: 'pm-ws1',
      drawerExpanded: true,
      onSelectTask: () => {},
      onOpenNativeSession: () => {},
      onMarkRead: () => {},
      onRetryTask: () => {},
      onFocusMergeBranch: (pmId, branch) => clicked.push({ pmId, branch }),
      ...(overrides.props ?? {})
    });
    const buttons = findNodes(tree, (n) => n.type === 'button');
    const mergeBtn = buttons.find((b) => b.props['data-pm-merge-go'] === 'true') ?? null;
    return {
      tree,
      mergeBtn,
      clicked,
      capsules: findNodes(
        tree,
        (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('pm-studio-row-status')
      ),
      closureMarkers: findNodes(tree, (n) => n.props && typeof n.props['data-pm-merge-closure'] === 'string'),
      banners: findNodes(tree, (n) => n.props && typeof n.props['data-pm-merge-feedback'] === 'string'),
      click: () => mergeBtn?.props?.onClick?.({ stopPropagation() {} })
    };
  };

  const idle = render();
  assert(idle.mergeBtn !== null, 'manual_merge phase must render 去合并');
  assert.equal(collectText(idle.mergeBtn).includes('去合并'), true);
  idle.click();
  assert.deepEqual(idle.clicked, [{ pmId: 'pm-ws1', branch: BRANCH }], 'click must hand the branch to the merge handler');

  const pending = render({ props: { pendingMerge: { pmId: 'pm-ws1', branch: BRANCH } } });
  assert.equal(pending.mergeBtn.props.disabled, true);
  assert.equal(pending.mergeBtn.props['aria-busy'], 'true');
  assert(collectText(pending.mergeBtn).includes('合并中…'), 'pending merge must show 合并中…');

  const workingCard = {
    ...baseCard,
    mergeClosure: {
      state: 'agent_working',
      sessionId: 'closure-agent-1',
      blocker: '主工作区存在会阻断合并的未提交改动',
      attempts: 1,
      startedAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z'
    }
  };
  assertValidContract(WorktreeAcceptanceCardSchema, workingCard, 'card with mergeClosure');
  const working = render({ card: workingCard });
  assert(working.mergeBtn !== null, 'agent_working keeps the 去合并 action (idempotent while the agent works)');
  assert.equal(working.closureMarkers.length, 0, 'agent_working must not render a status capsule');
  assert.equal(working.capsules.length, 0, 'no row status capsule may remain');
  assert(
    collectText(working.tree).includes('PM 已派工位自主收口，完成后自动合并'),
    'closure state is told in the row detail line'
  );

  const needsHuman = render({
    card: { ...workingCard, mergeClosure: { ...workingCard.mergeClosure, state: 'needs_human', reason: '必须丢弃用户改动' } }
  });
  assert(needsHuman.mergeBtn !== null, 'needs_human must keep a retryable 去合并 button');
  assert.equal(needsHuman.closureMarkers.length, 0, 'needs_human must not render a status capsule');
  assert(collectText(needsHuman.tree).includes('合并收口需人工决策：必须丢弃用户改动'));

  const failed = render({ props: { mergeFeedback: { kind: 'error', message: '合并未完成：主工作区存在未提交改动' } } });
  assert.equal(failed.banners[0].props['data-pm-merge-feedback'], 'error');
  assert(collectText(failed.banners[0]).includes('合并未完成'));

  const autoMerging = render({ task: { ...task, worktree: { ...worktree, autoMerging: true } } });
  assert.equal(autoMerging.mergeBtn, null, 'auto-merge window must still never flash 去合并');
  assert.equal(autoMerging.closureMarkers.length, 0);
  console.log('[PASS] 6. Task drawer click passes branch; closure state in detail line, no status capsules');
}

// 7. Studio panel wires the click to the real host merge endpoint with the branch.
{
  const src = fs.readFileSync(
    path.resolve(process.cwd(), 'src/client/components/StudioMainPanel.ts'),
    'utf8'
  );
  const handler = src.slice(src.indexOf('const handleFocusMergeBranch'), src.indexOf('const handleFocusMergeBranch') + 1500);
  assert(handler.includes('(pmId: string, branch: string)'), 'handler must accept the branch');
  assert(handler.includes('api.mergeWorktreeBranch(pmId, branch)'), 'handler must call the host merge endpoint');
  assert(handler.includes("kind: 'merge'"), 'handler must mark the merge as pending for visible feedback');
  const whitelistPattern = /docs\/prototypes|artifactAutoCommit|autoCommitGlobs/i;
  for (const file of ['src/host/merge-closure-delegate.ts', 'src/host/pm-engine.ts', 'src/host/index.ts']) {
    assert(!whitelistPattern.test(fs.readFileSync(path.resolve(process.cwd(), file), 'utf8')), `${file} must not contain path/type whitelist logic`);
  }
  console.log('[PASS] 7. Studio panel triggers the real merge with the branch; no whitelist special-casing exists');
}

console.log('\n[ALL PASS] Merge closure delegation verified');
