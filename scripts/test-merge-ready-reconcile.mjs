import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM Merge Ready Reconcile Test Failed: ${msg}`);
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function git(cwd, args, allowFailure = false) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  } catch (err) {
    if (allowFailure) return '';
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${err.stderr || err.message}`);
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-ready-reconcile-'));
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
    const oldPath = path.join(repoRoot, '.agents', 'worktrees', 'pm', 'task-2b0li9');
    const tempPath = path.join(repoRoot, '.agents', 'worktrees', 'pm', 'pm-task-2b0li9-2h2npl');
    const dirtyPath = path.join(repoRoot, '.agents', 'worktrees', 'pm', 'task-dirty');
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), '.agents/\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'shared.txt'), 'base\n', 'utf8');
    git(repoRoot, ['init', '-b', 'main']);
    git(repoRoot, ['config', 'user.email', 'ready@example.com']);
    git(repoRoot, ['config', 'user.name', 'Ready Gate']);
    git(repoRoot, ['add', '.']);
    git(repoRoot, ['commit', '-m', 'chore: base']);

    git(repoRoot, ['worktree', 'add', '-b', 'pm/task-2b0li9', oldPath, 'main']);
    fs.writeFileSync(path.join(oldPath, 'shared.txt'), 'branch line\n', 'utf8');
    git(oldPath, ['add', '.']);
    git(oldPath, ['commit', '-m', 'feat: real branch work']);

    git(repoRoot, ['worktree', 'add', '-b', 'pm/pm-task-2b0li9-2h2npl', tempPath, 'main']);

    git(repoRoot, ['worktree', 'add', '-b', 'pm/task-dirty', dirtyPath, 'main']);
    fs.writeFileSync(path.join(dirtyPath, 'dirty-committed.txt'), 'committed\n', 'utf8');
    git(dirtyPath, ['add', '.']);
    git(dirtyPath, ['commit', '-m', 'feat: committed work, then uncommitted edits']);
    fs.writeFileSync(path.join(dirtyPath, 'uncommitted.txt'), 'not committed\n', 'utf8');

    const wsId = 'ws-ready-reconcile';
    const wsEntity = {
      id: wsId,
      defaultEnvironmentId: 'env-ready-reconcile',
      title: 'ReadyReconcileRepo',
      sessionIds: ['session-task-1', 'session-dirty']
    };
    const listeners = new Map();
    const emit = (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    };
    let running = true;
    const oldEvents = [
      // Real DSH switch: workspace-root/change, with a cwd that can be a subdir.
      { type: 'workspace-root/change', seq: 7, data: { cwd: path.join(oldPath, 'src') } },
      { type: 'workspace-root/change', seq: 535, data: { cwd: tempPath } }
    ];
    const session = {
      id: 'session-task-1',
      header: { id: 'session-task-1', cwd: tempPath, origin: 'user' },
      snapshotEvents: () => oldEvents,
      readEvents: async () => oldEvents
    };
    const dirtySession = {
      id: 'session-dirty',
      header: { id: 'session-dirty', cwd: dirtyPath, origin: 'user' },
      snapshotEvents: () => [],
      readEvents: async () => []
    };
    const services = {
      workspaceRegistry: {
        list: () => [wsEntity],
        get: (id) => (id === wsId ? wsEntity : undefined),
        resolveBySession: (sid) => (sid === 'session-task-1' || sid === 'session-dirty' ? wsEntity : undefined),
        environments: { mainDirectory: () => repoRoot }
      },
      sessions: {
        get: (sid) => (sid === 'session-task-1' ? session : sid === 'session-dirty' ? dirtySession : undefined),
        list: () => [session, dirtySession]
      },
      agents: {
        get: (sid) => {
          if (sid === 'session-task-1') return { id: sid, status: running ? 'running' : 'idle', session };
          if (sid === 'session-dirty') return { id: sid, status: 'idle', session: dirtySession };
          return undefined;
        },
        list: () => [
          { id: 'session-task-1', status: running ? 'running' : 'idle', session },
          { id: 'session-dirty', status: 'idle', session: dirtySession }
        ]
      },
      workingDirectory: {
        get: (sess) => (sess.id === 'session-task-1' ? tempPath : dirtyPath)
      },
      worktrees: {
        sessionState: (sess) => {
          if (sess.id === 'session-task-1') {
            return {
              editable: false,
              created: {
                path: tempPath,
                branch: 'pm/pm-task-2b0li9-2h2npl',
                baseCommit: 'deadbeef',
                repositoryRoot: repoRoot
              }
            };
          }
          if (sess.id === 'session-dirty') {
            return {
              editable: false,
              created: {
                path: dirtyPath,
                branch: 'pm/task-dirty',
                baseCommit: 'deadbeef',
                repositoryRoot: repoRoot
              }
            };
          }
          return undefined;
        }
      },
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
    const bundle = store.ensureProjectArchive({ workspaceId: wsId, name: 'ReadyReconcileRepo', path: repoRoot });
    const archiveId = bundle.meta.archiveId;
    const orchestrator = new WorktreeOrchestrator(ctx, store);
    const governor = new ContextGovernor(ctx, store);
    const hub = new RuntimeHub(ctx, store, orchestrator, governor);
    const detach = hub.attachHostEvents();
    await wait(150);

    // While the session is running on the temp branch, reconcile must not write
    // a pending card for the old branch that holds the real commits.
    await hub.reconcileCommittedWorktreesAsync(true);
    await hub.onSessionTurnSettled('session-task-1');
    let ready = store.getMetaByArchiveId(archiveId)?.readyWorktrees ?? [];
    assert(
      !ready.some((card) => card.branch === 'pm/task-2b0li9'),
      `reconcile/settle must not register the old branch while its session runs, got ${JSON.stringify(ready)}`
    );

    // Once the session is idle, the next settle/reconcile performs the delayed
    // "补登记": the old clean branch becomes pending with zero conflicts.
    running = false;
    await hub.onSessionTurnSettled('session-task-1');
    ready = store.getMetaByArchiveId(archiveId)?.readyWorktrees ?? [];
    let oldCard = ready.find((card) => card.branch === 'pm/task-2b0li9');
    assert(oldCard, `idle settle/reconcile must register the clean committed branch, got ${JSON.stringify(ready)}`);
    assert(oldCard.status === 'pending' && oldCard.conflicts === 0, 'freshly registered card must be pending/zero conflicts');
    assert(oldCard.changedFiles >= 1, 'registered card must report real changed files');
    const snapIdle = hub.buildSnapshot();
    const idleCard = snapIdle.leaders
      .find((leader) => leader.workspaceId === wsId)
      ?.readyWorktrees?.find((card) => card.branch === 'pm/task-2b0li9');
    assert(idleCard && idleCard.inProgress !== true, 'idle branch must be actionable in the snapshot');

    // Advance main with a conflicting edit: the previously zero-conflict card
    // must be re-preflighted and show the real conflict count.
    fs.writeFileSync(path.join(repoRoot, 'shared.txt'), 'main conflicting line\n', 'utf8');
    git(repoRoot, ['add', '.']);
    git(repoRoot, ['commit', '-m', 'chore: conflicting main change']);
    await hub.reconcileCommittedWorktreesAsync(true);
    oldCard = (store.getMetaByArchiveId(archiveId)?.readyWorktrees ?? []).find(
      (card) => card.branch === 'pm/task-2b0li9'
    );
    assert(oldCard && oldCard.conflicts > 0, `main advance must refresh card conflicts, got ${JSON.stringify(oldCard)}`);

    // The original session resolves the conflict on its branch (as in the real
    // incident), after which the refreshed snapshot is genuinely zero-conflict.
    git(oldPath, ['merge', 'main'], true);
    fs.writeFileSync(path.join(oldPath, 'shared.txt'), 'resolved line\n', 'utf8');
    git(oldPath, ['add', 'shared.txt']);
    git(oldPath, ['commit', '-m', 'merge: resolve main conflict']);
    await hub.reconcileCommittedWorktreesAsync(true);
    oldCard = (store.getMetaByArchiveId(archiveId)?.readyWorktrees ?? []).find(
      (card) => card.branch === 'pm/task-2b0li9'
    );
    assert(
      oldCard && oldCard.conflicts === 0,
      `a task branch that just resolved the conflict must be re-verified as zero conflicts, got ${JSON.stringify(oldCard)}`
    );

    // A branch with real commits plus uncommitted edits is NOT ready to merge.
    const dirtyInfo = await orchestrator.inspectSessionWorktreeAsync(dirtySession, repoRoot, archiveId);
    assert(
      dirtyInfo && dirtyInfo.committedFiles > 0 && dirtyInfo.dirtyFiles > 0,
      `inspection must expose committed and dirty file counts, got ${JSON.stringify(dirtyInfo)}`
    );
    const dirtyCard = await orchestrator.recordBranchReadyForAcceptance(
      archiveId,
      'ReadyReconcileRepo',
      repoRoot,
      dirtyInfo,
      'dirty worktree'
    );
    assert(dirtyCard === undefined, 'dirty worktree must not produce a ready card');
    await hub.reconcileCommittedWorktreesAsync(true);
    ready = store.getMetaByArchiveId(archiveId)?.readyWorktrees ?? [];
    assert(
      !ready.some((card) => card.branch === 'pm/task-dirty'),
      `reconcile must skip dirty worktrees, got ${JSON.stringify(ready)}`
    );
    store.upsertReadyWorktree(archiveId, {
      branch: 'pm/task-dirty',
      worktreePath: dirtyPath,
      baseBranch: 'main',
      titles: ['dirty pending card'],
      changedFiles: 1,
      conflicts: 0,
      testsPassed: true,
      status: 'pending',
      updatedAt: new Date().toISOString()
    });
    const dirtyMerge = await orchestrator.mergeApprovedBranch(
      archiveId,
      'ReadyReconcileRepo',
      repoRoot,
      'pm/task-dirty'
    );
    assert(
      dirtyMerge.ok === false && /未提交/.test(dirtyMerge.message),
      `merging a dirty pending card must be rejected before touching the worktree, got ${JSON.stringify(dirtyMerge)}`
    );

    // Keep the live event path covered: a running session moving into a dirty
    // worktree must immediately block its branch even before the next settle.
    running = true;
    emit('session/event', session, {
      type: 'plugin:worktree/entered',
      seq: 900,
      data: { path: dirtyPath, branch: 'pm/task-dirty' }
    });
    assert(hub.isBranchInProgress(wsId, 'pm/task-dirty') === true, 'live worktree entry must be tracked');

    detach();
    console.log(
      '[PASS] Real-git reconcile gating passed: running session blocks old-branch registration; idle 补登记; main advance refreshes conflicts; post-resolution zero-conflict verified; dirty worktree rejected.'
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

await main();
