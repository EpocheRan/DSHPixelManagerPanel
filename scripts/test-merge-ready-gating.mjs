import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM Merge Ready Gating Test Failed: ${msg}`);
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-ready-gate-'));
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
    const otherPath = path.join(repoRoot, '.agents', 'worktrees', 'pm', 'task-other');
    fs.mkdirSync(oldPath, { recursive: true });
    fs.mkdirSync(tempPath, { recursive: true });
    fs.mkdirSync(otherPath, { recursive: true });

    const wsId = 'ws-ready-1';
    const wsEntity = {
      id: wsId,
      defaultEnvironmentId: 'env-ready-1',
      title: 'ReadyGateRepo',
      sessionIds: ['session-task-1']
    };
    const listeners = new Map();
    const emit = (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    };
    let running = true;
    const oldEvents = [
      {
        // DSH emits workspace-root/change (not plugin:worktree/entered) when the
        // session switches to the temporary worktree; its cwd can point into a
        // subdirectory. The historical branch must still be recovered.
        type: 'workspace-root/change',
        seq: 7,
        data: { cwd: path.join(oldPath, 'src') }
      },
      {
        type: 'workspace-root/change',
        seq: 535,
        data: { cwd: tempPath }
      }
    ];
    const session = {
      id: 'session-task-1',
      header: { id: 'session-task-1', cwd: tempPath, origin: 'user' },
      snapshotEvents: () => oldEvents,
      readEvents: async () => oldEvents
    };
    const services = {
      workspaceRegistry: {
        list: () => [wsEntity],
        get: (id) => (id === wsId ? wsEntity : undefined),
        resolveBySession: (sid) => (sid === 'session-task-1' ? wsEntity : undefined),
        environments: { mainDirectory: () => repoRoot }
      },
      sessions: {
        get: (sid) => (sid === 'session-task-1' ? session : undefined),
        list: () => [session]
      },
      agents: {
        get: (sid) => (sid === 'session-task-1' ? { id: sid, status: running ? 'running' : 'idle' } : undefined),
        list: () => [{ id: 'session-task-1', status: running ? 'running' : 'idle', session }]
      },
      workingDirectory: {
        get: (sess) => (sess.id === 'session-task-1' ? path.join(tempPath, 'src') : repoRoot)
      },
      worktrees: {
        sessionState: (sess) =>
          sess.id === 'session-task-1'
            ? {
                editable: false,
                created: {
                  path: tempPath,
                  branch: 'pm/pm-task-2b0li9-2h2npl',
                  baseCommit: 'deadbeef',
                  repositoryRoot: repoRoot
                }
              }
            : undefined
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
    const bundle = store.ensureProjectArchive({ workspaceId: wsId, name: 'ReadyGateRepo', path: repoRoot });
    const archiveId = bundle.meta.archiveId;
    const now = new Date().toISOString();
    store.upsertReadyWorktree(archiveId, {
      branch: 'pm/task-2b0li9',
      worktreePath: oldPath,
      baseBranch: 'main',
      titles: ['15 files'],
      changedFiles: 15,
      conflicts: 0,
      testsPassed: true,
      status: 'pending',
      updatedAt: now
    });
    store.upsertReadyWorktree(archiveId, {
      branch: 'pm/other-session-branch',
      worktreePath: otherPath,
      baseBranch: 'main',
      titles: ['owned by running session'],
      changedFiles: 2,
      conflicts: 0,
      testsPassed: true,
      sourceSessionId: 'session-task-1',
      status: 'pending',
      updatedAt: now
    });

    const orchestrator = new WorktreeOrchestrator(ctx, store);
    const governor = new ContextGovernor(ctx, store);
    const hub = new RuntimeHub(ctx, store, orchestrator, governor);
    const detach = hub.attachHostEvents();
    await wait(150);

    // The running session's current worktree is the temp branch; its historical
    // worktree was the real pm/task-2b0li9 branch. Both must block the card.
    let snapshot = hub.buildSnapshot();
    let leader = snapshot.leaders.find((l) => l.workspaceId === wsId);
    let taskCard = leader?.readyWorktrees?.find((w) => w.branch === 'pm/task-2b0li9');
    assert(taskCard, 'seeded pending card must be present in the snapshot');
    assert(
      taskCard.inProgress === true,
      `running session must mark its historical worktree branch as inProgress, got ${JSON.stringify(taskCard)}`
    );
    let ownedCard = leader?.readyWorktrees?.find((w) => w.branch === 'pm/other-session-branch');
    assert(
      ownedCard?.inProgress === true,
      `sourceSessionId-owned card must be inProgress while its session runs, got ${JSON.stringify(ownedCard)}`
    );
    assert(
      hub.isBranchInProgress(wsId, 'pm/task-2b0li9') === true,
      'isBranchInProgress must block the historical branch while its session is running'
    );
    assert(
      hub.isBranchInProgress(wsId, 'pm/other-session-branch') === true,
      'isBranchInProgress must block a card owned by a running session'
    );
    const blockedMerge = await orchestrator.mergeApprovedBranch(
      archiveId,
      'ReadyGateRepo',
      repoRoot,
      'pm/other-session-branch'
    );
    assert(
      blockedMerge.ok === false && /仍在运行/.test(blockedMerge.message),
      `mergeApprovedBranch must reject a card owned by a running session, got ${JSON.stringify(blockedMerge)}`
    );
    const dirtyRegistration = await orchestrator.recordBranchReadyForAcceptance(
      archiveId,
      'ReadyGateRepo',
      repoRoot,
      {
        branch: 'pm/dirty-uncommitted',
        path: otherPath,
        baseBranch: 'main',
        changedFiles: 7,
        committedFiles: 0,
        dirtyFiles: 7,
        conflicts: 0,
        testsPassed: true,
        waitingMerge: false
      },
      'dirty worktree'
    );
    assert(
      dirtyRegistration === undefined,
      'a dirty or zero-commit worktree must never be registered as merge-ready'
    );
    const abortedRegistration = await orchestrator.recordBranchReadyForAcceptance(
      archiveId,
      'ReadyGateRepo',
      repoRoot,
      {
        branch: 'pm/resumed-mid-preflight',
        path: otherPath,
        baseBranch: 'main',
        changedFiles: 2,
        committedFiles: 2,
        dirtyFiles: 0,
        conflicts: 0,
        testsPassed: true,
        waitingMerge: false
      },
      'resumed session',
      'session-task-1',
      () => true
    );
    assert(
      abortedRegistration === undefined,
      'registration must abort when the session becomes running during preflight'
    );

    // A mid-run settle race must not register a card while the session is
    // running: onSessionTurnSettled is invoked from status transitions.
    emit('worktree/session-changed', { sessionId: 'session-task-1' });
    await wait(50);
    assert(
      hub.isBranchInProgress(wsId, 'pm/task-2b0li9') === true,
      'worktree/session-changed must not clear the running-session guard'
    );

    // Once the session finishes, the historical branch stops being in progress
    // and the pending card becomes actionable again on the next snapshot.
    running = false;
    snapshot = hub.buildSnapshot();
    leader = snapshot.leaders.find((l) => l.workspaceId === wsId);
    taskCard = leader?.readyWorktrees?.find((w) => w.branch === 'pm/task-2b0li9');
    ownedCard = leader?.readyWorktrees?.find((w) => w.branch === 'pm/other-session-branch');
    assert(
      taskCard?.inProgress !== true,
      `idle session must release the inProgress flag, got ${JSON.stringify(taskCard)}`
    );
    assert(
      ownedCard?.inProgress !== true,
      `idle owner session must release the inProgress flag, got ${JSON.stringify(ownedCard)}`
    );
    assert(
      hub.isBranchInProgress(wsId, 'pm/task-2b0li9') === false,
      'idle session must not block merge'
    );

    // A new worktree entry event for a running session is tracked too (no
    // reliance on the pre-hydrated log scan).
    running = true;
    const extraPath = path.join(repoRoot, '.agents', 'worktrees', 'pm', 'task-extra');
    fs.mkdirSync(extraPath, { recursive: true });
    emit('session/event', session, {
      type: 'plugin:worktree/entered',
      seq: 900,
      data: { path: extraPath, branch: 'pm/task-extra' }
    });
    store.upsertReadyWorktree(archiveId, {
      branch: 'pm/task-extra',
      worktreePath: extraPath,
      baseBranch: 'main',
      titles: ['live event branch'],
      changedFiles: 1,
      conflicts: 0,
      testsPassed: true,
      status: 'pending',
      updatedAt: now
    });
    const liveSnapshot = hub.buildSnapshot();
    const extraCard = liveSnapshot.leaders
      .find((l) => l.workspaceId === wsId)
      ?.readyWorktrees?.find((w) => w.branch === 'pm/task-extra');
    assert(
      extraCard?.inProgress === true,
      `session/event worktree entry must block a freshly registered card, got ${JSON.stringify(extraCard)}`
    );

    // Paused/confirm and error states keep the card gated; a resume turns the
    // guard back on and the next idle transition releases it.
    emit('agent/paused', { agent: { id: 'session-task-1' } });
    assert(
      hub.isBranchInProgress(wsId, 'pm/task-2b0li9') === true,
      'a paused worktree session must still block merge'
    );
    emit('agent/resumed', { agent: { id: 'session-task-1' } });
    emit('agent/error', { agent: { id: 'session-task-1' }, error: 'MCP no-step-binding' });
    assert(
      hub.isBranchInProgress(wsId, 'pm/task-2b0li9') === true,
      'an errored/interrupted worktree session must keep the merge card hidden'
    );
    running = false;
    emit('agent/status', { agent: { id: 'session-task-1' }, status: 'running' });
    emit('agent/status', { agent: { id: 'session-task-1' }, status: 'idle' });
    assert(
      hub.pendingSettleTimers.has('session-task-1'),
      'turn settle must be debounced before acceptance registration'
    );
    assert(
      hub.isBranchInProgress(wsId, 'pm/task-2b0li9') === false,
      'after an error is cleared and the session settles, merge must become available'
    );

    detach();
    console.log(
      '[PASS] Merge ready gating test passed: workspace-root/change + subdir cwd history, sourceSessionId, paused/error/debounce gating, dirty/zero-commit rejection and TOCTOU abort verified.'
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
