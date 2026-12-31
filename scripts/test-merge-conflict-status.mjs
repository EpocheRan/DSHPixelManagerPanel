import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distRoot = path.resolve(process.cwd(), 'dist');
const { resolveMergeCardProgress } = await import(
  pathToFileURL(path.join(distRoot, 'client/merge-ui-state.js')).href
);
const { createPmWorkbench } = await import(
  pathToFileURL(path.join(distRoot, 'client/components/PmWorkbench.js')).href
);
const { PmEngine, PmStore, WorktreeOrchestrator } = await import(
  pathToFileURL(path.join(distRoot, 'index.js')).href
);

const BRANCH = 'pm/pm-6dhwev';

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

function textOf(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children ?? []).map(textOf).join('');
}

const baseCard = {
  branch: BRANCH,
  worktreePath: 'D:/repo/.agents/worktrees/pm/pm-6dhwev',
  baseBranch: 'main',
  titles: ['自动解冲突'],
  changedFiles: 3,
  conflicts: 1,
  conflictFiles: ['src/app.ts'],
  testsPassed: true,
  status: 'pending',
  updatedAt: '2026-12-31T00:00:00.000Z'
};

// 1. Pure phase resolution: at most one explanation line per card, wording follows the phase.
{
  const idle = resolveMergeCardProgress({ card: baseCard, leaderId: 'pm-1', pending: null });
  assert.equal(idle, null, 'idle card must have no explanation line');
  assert.deepEqual(
    resolveMergeCardProgress({
      card: baseCard,
      leaderId: 'pm-1',
      pending: { pmId: 'pm-1', branch: BRANCH, kind: 'merge' }
    }),
    { phase: 'detecting', text: '正在检测合并冲突，请稍候…' }
  );
  const resolving = resolveMergeCardProgress({
    card: { ...baseCard, conflictResolving: true },
    leaderId: 'pm-1',
    pending: null
  });
  assert.equal(resolving?.phase, 'resolving');
  assert.equal(
    resolving?.text,
    '检测到合并冲突，PM 已自动派发工位同步 main 并解决冲突，请稍候…',
    'the conflict line must be the single PM explanation sentence'
  );
  assert.equal('step' in (resolving ?? {}), false, 'no step numbering in the explanation line');
  assert.equal(
    resolveMergeCardProgress({
      card: { ...baseCard, conflicts: 0 },
      leaderId: 'pm-1',
      pending: { pmId: 'pm-1', branch: BRANCH, kind: 'merge' }
    })?.phase,
    'verifying'
  );
  assert.equal(
    resolveMergeCardProgress({
      card: baseCard,
      leaderId: 'pm-1',
      pending: { pmId: 'pm-1', branch: BRANCH, kind: 'keep' }
    })?.phase,
    'keeping'
  );
  assert.equal(
    resolveMergeCardProgress({
      card: {
        ...baseCard,
        mergeClosure: {
          state: 'agent_working',
          sessionId: 'closure-1',
          blocker: '主工作区存在未提交改动',
          attempts: 1,
          startedAt: '2026-12-31T00:00:00.000Z',
          updatedAt: '2026-12-31T00:00:00.000Z'
        }
      },
      leaderId: 'pm-1',
      pending: null
    })?.phase,
    'closure'
  );
  assert.equal(
    resolveMergeCardProgress({
      card: baseCard,
      leaderId: 'pm-1',
      pending: { pmId: 'pm-other', branch: BRANCH, kind: 'merge' }
    }),
    null,
    'a pending action of another leader must not light up this card'
  );
  console.log('[PASS] 1. Merge card phase resolution yields at most one explanation line');
}

// 2. PmWorkbench merge card: only the one explanation line while a flow is active, no capsules.
{
  const React = createManualReact();
  const PmWorkbench = createPmWorkbench(React, { get: () => undefined });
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
    readyWorktrees: [baseCard],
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
      archivePolicy: 'rounds',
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
    onResolveConflictBranch: () => {},
    onMarkTaskRead: () => {},
    onRetryTask: () => {}
  };
  const render = (props = {}) => {
    React.beginRender();
    const tree = PmWorkbench({ ...baseProps, ...props });
    const card = collect(tree, (el) => el.props?.id === `pm-merge-${BRANCH}`)[0] ?? null;
    return {
      tree,
      card,
      spinners: card ? collect(card, (el) => el.props?.className === 'pm-studio-merge-spinner') : [],
      bars: card ? collect(card, (el) => typeof el.props?.['data-pm-merge-phase'] === 'string') : [],
      capsules: card
        ? collect(card, (el) => typeof el.props?.className === 'string' && el.props.className.includes('pm-studio-row-status'))
        : [],
      buttons: card ? collect(card, (el) => el.type === 'button') : []
    };
  };

  const idle = render();
  assert.equal(idle.spinners.length, 0, 'idle card must not show any spinner');
  assert.equal(idle.capsules.length, 0, 'idle card must not show any status capsule');
  assert.equal(idle.buttons.length, 3, 'idle conflicting card keeps its three actions');
  assert(textOf(idle.card).includes('检测到 1 处冲突'), 'idle conflicting card keeps the conflict hint');

  const detecting = render({ pendingBranchAction: { pmId: 'pm-1', branch: BRANCH, kind: 'merge' } });
  assert.equal(detecting.bars.length, 1, 'merge in flight must render exactly one explanation line');
  assert.equal(detecting.spinners.length, 1, 'only the leading spinner of that line');
  assert.equal(detecting.capsules.length, 0, 'no status capsule while detecting conflicts');
  assert.equal(detecting.bars[0].props['data-pm-merge-phase'], 'detecting');
  assert.equal(textOf(detecting.bars[0]), '正在检测合并冲突，请稍候…');
  assert.equal(detecting.buttons.length, 0, 'no action buttons while a flow is active');

  const resolving = render({ leader: { ...leader, readyWorktrees: [{ ...baseCard, conflictResolving: true }] } });
  assert.equal(resolving.bars.length, 1, 'auto conflict resolution must render exactly one explanation line');
  assert.equal(resolving.spinners.length, 1, 'only the leading spinner of that line');
  assert.equal(resolving.capsules.length, 0, 'no status capsule during conflict resolution');
  assert.equal(resolving.buttons.length, 0, 'no action buttons during conflict resolution');
  assert.equal(resolving.bars[0].props['data-pm-merge-phase'], 'resolving');
  assert.equal(
    textOf(resolving.bars[0]),
    '检测到合并冲突，PM 已自动派发工位同步 main 并解决冲突，请稍候…',
    'only the PM explanation line may remain'
  );
  const resolvingText = textOf(resolving.card);
  assert(!resolvingText.includes('冲突处理中'), 'must not stack 冲突处理中 buttons');
  assert(!resolvingText.includes('自动解冲突中'), 'must not stack 自动解冲突中 button');
  assert.equal(
    resolvingText.split('检测到合并冲突').length - 1,
    1,
    'the PM explanation sentence must appear exactly once'
  );
  assert(!resolvingText.includes('冲突处理 '), 'no phase status bar wording');

  const verifying = render({
    leader: { ...leader, readyWorktrees: [{ ...baseCard, conflicts: 0, conflictFiles: [] }] },
    pendingBranchAction: { pmId: 'pm-1', branch: BRANCH, kind: 'merge' }
  });
  assert.equal(verifying.bars.length, 1);
  assert.equal(verifying.spinners.length, 1);
  assert.equal(verifying.capsules.length, 0);
  assert.equal(verifying.buttons.length, 0);
  assert.equal(verifying.bars[0].props['data-pm-merge-phase'], 'verifying');
  assert.equal(textOf(verifying.bars[0]), '正在验证并合并到 main，请稍候…');

  const needsHuman = render({
    leader: {
      ...leader,
      readyWorktrees: [
        {
          ...baseCard,
          mergeClosure: {
            state: 'needs_human',
            sessionId: 'closure-1',
            blocker: '主工作区存在未提交改动',
            attempts: 3,
            reason: '必须丢弃用户改动',
            startedAt: '2026-12-31T00:00:00.000Z',
            updatedAt: '2026-12-31T00:00:00.000Z'
          }
        }
      ]
    }
  });
  assert.equal(needsHuman.spinners.length, 0, 'needs_human must not spin');
  assert.equal(needsHuman.capsules.length, 0, 'needs_human must not render a status capsule');
  assert(textOf(needsHuman.card).includes('需人工决策：必须丢弃用户改动'));
  assert.equal(needsHuman.buttons.length, 3, 'needs_human keeps the actions available');
  console.log('[PASS] 2. PmWorkbench merge card keeps only one explanation line, zero status capsules');
}

// 3. Host single-flight: one conflict-resolution flow per branch at a time.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-conflict-single-flight-'));
  try {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const store = new PmStore(path.join(tmp, 'dsh-home'));
    const ws = { workspaceId: 'ws-1', name: 'Demo', path: repo };
    const archiveId = store.ensureProjectArchive(ws).meta.archiveId;
    const prompts = [];
    const agent = {
      id: 'desk-1',
      status: 'idle',
      session: { id: 'desk-1', header: { id: 'desk-1', cwd: repo }, snapshotEvents: () => [], readEvents: async () => [] }
    };
    const services = {
      sessionController: {
        prompt: async (req) => {
          prompts.push(req.sessionId);
        }
      },
      sessions: { get: (id) => (id === 'desk-1' ? agent.session : undefined), list: () => [agent.session] },
      agents: { get: (id) => (id === 'desk-1' ? agent : undefined), list: () => [agent] },
      workspaceRegistry: { get: () => ({ id: 'ws-1', sessionIds: ['desk-1'] }), unarchiveSession: async () => {} }
    };
    const ctx = { get: (name) => services[name] };
    const worktreeInfo = {
      branch: BRANCH,
      path: path.join(repo, '.agents', 'worktrees', 'pm', 'pm-6dhwev'),
      baseBranch: 'main',
      changedFiles: 1,
      committedFiles: 1,
      dirtyFiles: 0,
      conflicts: 1,
      testsPassed: true,
      waitingMerge: true
    };
    const orchestrator = {
      preflightMergeAsync: async () => ({ baseBranch: 'main', conflictFiles: ['src/app.ts'] }),
      markBranchConflictResolving: () => undefined,
      findSessionIdForBranch: () => undefined,
      probeWorkspaceGitCapabilityAsync: async () => 'git_ready',
      inspectSessionWorktreeAsync: async () => worktreeInfo
    };
    const engine = new PmEngine(ctx, store, orchestrator);
    const card = {
      branch: BRANCH,
      worktreePath: worktreeInfo.path,
      baseBranch: 'main',
      titles: ['冲突'],
      changedFiles: 1,
      conflicts: 1,
      testsPassed: true,
      status: 'pending',
      sourceSessionId: 'desk-1',
      updatedAt: new Date().toISOString()
    };
    store.upsertReadyWorktree(archiveId, card);
    store.trackDispatchedSession(archiveId, 'desk-1', 'desk', '冲突工位');

    const first = await engine.dispatchConflictResolution(ws, archiveId, BRANCH, []);
    assert.equal(first.ok, true, `first dispatch must succeed: ${JSON.stringify(first)}`);
    assert.equal(first.alreadyResolving, undefined);
    assert.equal(prompts.length, 1, 'first dispatch sends exactly one prompt');

    agent.status = 'running';
    const second = await engine.dispatchConflictResolution(ws, archiveId, BRANCH, []);
    assert.equal(second.ok, true);
    assert.equal(second.alreadyResolving, true, 'a running resolution agent must make the trigger idempotent');
    assert.equal(second.sessionId, 'desk-1');
    assert.equal(prompts.length, 1, 'no second prompt while the agent is running');

    agent.status = 'idle';
    const third = await engine.dispatchConflictResolution(ws, archiveId, BRANCH, []);
    assert.equal(third.alreadyResolving, true, 'startup window (prompt sent, agent not yet running) must stay single-flight');
    assert.equal(prompts.length, 1);

    engine.noteSessionSettled('desk-1');
    const concurrent = await Promise.all([
      engine.dispatchConflictResolution(ws, archiveId, BRANCH, []),
      engine.dispatchConflictResolution(ws, archiveId, BRANCH, [])
    ]);
    assert.equal(prompts.length, 2, 'concurrent triggers must collapse into one more prompt');
    assert.equal(concurrent.filter((res) => res.ok && res.alreadyResolving === true).length, 1);
    assert.equal(concurrent.filter((res) => res.ok && res.alreadyResolving === undefined).length, 1);

    engine.noteSessionSettled('desk-1');
    const again = await engine.dispatchConflictResolution(ws, archiveId, BRANCH, []);
    assert.equal(again.ok, true);
    assert.equal(again.alreadyResolving, undefined, 'after the turn settles the next attempt is allowed');
    assert.equal(prompts.length, 3);

    store.upsertReadyWorktree(archiveId, { ...card, branch: 'pm/other' });
    engine.noteSessionSettled('desk-1');
    const other = await engine.dispatchConflictResolution(ws, archiveId, 'pm/other', []);
    assert.equal(other.ok, true);
    assert.equal(other.alreadyResolving, undefined, "another branch's flow must never block this branch");
    assert.equal(prompts.length, 4);
    console.log('[PASS] 3. Conflict resolution is single-flight per branch (running / startup window / concurrent / settled)');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

console.log('\n[ALL PASS] Merge conflict status convergence & single-flight verified');
