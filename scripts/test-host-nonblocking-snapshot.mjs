import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Host Non-Blocking Snapshot Test Failed: ${msg}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function initRepoWithWorktrees(tmpRoot, count) {
  const repoRoot = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoRoot, { recursive: true });
  git(repoRoot, ['init', '-b', 'main']);
  git(repoRoot, ['config', 'user.email', 'test@example.com']);
  git(repoRoot, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# Non-blocking Test Repo\n', 'utf8');
  git(repoRoot, ['add', 'README.md']);
  git(repoRoot, ['commit', '-m', 'chore: init']);
  const baseCommit = git(repoRoot, ['rev-parse', 'HEAD']);

  const worktrees = [];
  for (let i = 0; i < count; i += 1) {
    const branch = `pm/desk-${i + 1}`;
    const wtPath = path.join(repoRoot, '.agents', 'worktrees', 'pm', `desk-${i + 1}`);
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    git(repoRoot, ['worktree', 'add', '-b', branch, wtPath, baseCommit]);
    if (i % 2 === 0) {
      fs.writeFileSync(path.join(wtPath, `file-${i + 1}.txt`), `change ${i + 1}\n`, 'utf8');
      git(wtPath, ['add', `file-${i + 1}.txt`]);
      git(wtPath, ['commit', '-m', `feat: desk ${i + 1}`]);
    }
    worktrees.push({
      sessionId: `session-desk-${i + 1}`,
      branch,
      path: wtPath,
      baseCommit,
      expectedChangedFiles: i % 2 === 0 ? 1 : 0
    });
  }
  return { repoRoot, worktrees };
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-nonblock-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;

  try {
    const { PmStore } = await import(pathToFileURL(path.join(ROOT, 'dist', 'storage', 'pm-store.js')).href);
    const { WorktreeOrchestrator } = await import(
      pathToFileURL(path.join(ROOT, 'dist', 'host', 'worktree-orchestrator.js')).href
    );
    const { ContextGovernor } = await import(
      pathToFileURL(path.join(ROOT, 'dist', 'host', 'context-governor.js')).href
    );
    const { RuntimeHub } = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'runtime-hub.js')).href);

    const { repoRoot, worktrees } = initRepoWithWorktrees(tmpRoot, 8);
    const wsId = 'ws-nonblock';
    const envId = 'env-nonblock';
    const sessions = new Map();
    const workingDirs = new Map();
    const wtStates = new Map();
    const listeners = new Map();

    for (const wt of worktrees) {
      sessions.set(wt.sessionId, {
        id: wt.sessionId,
        header: { id: wt.sessionId, cwd: repoRoot, origin: 'user' }
      });
      workingDirs.set(wt.sessionId, wt.path);
      wtStates.set(wt.sessionId, {
        editable: false,
        created: {
          path: wt.path,
          branch: wt.branch,
          baseCommit: wt.baseCommit,
          repositoryRoot: repoRoot
        }
      });
    }

    const emit = (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args);
      }
    };

    const services = {
      workspaceRegistry: {
        list: () => [
          {
            id: wsId,
            defaultEnvironmentId: envId,
            title: 'NonBlockRepo',
            sessionIds: worktrees.map((w) => w.sessionId)
          }
        ],
        get: (id) =>
          id === wsId
            ? {
                id: wsId,
                defaultEnvironmentId: envId,
                title: 'NonBlockRepo',
                sessionIds: worktrees.map((w) => w.sessionId)
              }
            : undefined,
        resolveBySession: (sid) =>
          sessions.has(sid)
            ? {
                id: wsId,
                defaultEnvironmentId: envId,
                title: 'NonBlockRepo',
                sessionIds: worktrees.map((w) => w.sessionId)
              }
            : undefined,
        environments: {
          mainDirectory: () => repoRoot
        }
      },
      sessions: {
        get: (sid) => sessions.get(sid),
        list: () => [...sessions.values()]
      },
      agents: {
        get: (sid) => (sessions.has(sid) ? { id: sid, status: 'running' } : undefined)
      },
      workingDirectory: {
        get: (sess) => workingDirs.get(sess.id) ?? repoRoot
      },
      worktrees: {
        sessionState: (sess) => wtStates.get(sess.id)
      },
      profileContext: {
        runtimeVersion: '0.4.0-rc.1'
      }
    };

    const ctx = {
      get: (name) => services[name],
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(fn);
        return () => listeners.get(event)?.delete(fn);
      }
    };

    const store = new PmStore(tmpRoot);
    const orchestrator = new WorktreeOrchestrator(ctx, store);
    const governor = new ContextGovernor(ctx, store);
    const hub = new RuntimeHub(ctx, store, orchestrator, governor);
    const detach = hub.attachHostEvents();

    // Seed archive once so initial cold git anchor setup is excluded from steady-state snapshot timing
    store.ensureProjectArchive({ workspaceId: wsId, name: 'NonBlockRepo', path: repoRoot });

    // 1. Measure synchronous event-loop blocking with 8 active worktrees (cold worktree cache)
    let timerLagMs = 0;
    const timerStart = performance.now();
    const timerDone = new Promise((resolve) => {
      setTimeout(() => {
        timerLagMs = performance.now() - timerStart;
        resolve();
      }, 20);
    });

    const tCold0 = performance.now();
    const coldSnap = hub.buildSnapshot();
    const coldMs = performance.now() - tCold0;
    await timerDone;

    assert(coldSnap.tasks.length === 8, `Expected 8 tasks, got ${coldSnap.tasks.length}`);
    assert(
      coldMs < 150,
      `Cold buildSnapshot() with 8 worktrees blocked main thread for ${coldMs.toFixed(1)}ms (must be < 150ms)`
    );
    assert(
      timerLagMs < 200,
      `Concurrent 20ms timer suffered ${timerLagMs.toFixed(1)}ms event-loop lag (must stay far below 1500ms STEP_WAIT_MS)`
    );

    // 2. Wait for background async refresh to populate accurate changedFiles for all 8 worktrees
    let refreshedSnap = coldSnap;
    const waitDeadline = Date.now() + 8000;
    while (Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 80));
      refreshedSnap = hub.buildSnapshot();
      const allMatched = worktrees.every((wt) => {
        const task = refreshedSnap.tasks.find((t) => t.sessionId === wt.sessionId);
        return task?.worktree?.branch === wt.branch && task?.worktree?.changedFiles === wt.expectedChangedFiles;
      });
      if (allMatched) break;
    }

    for (const wt of worktrees) {
      const task = refreshedSnap.tasks.find((t) => t.sessionId === wt.sessionId);
      assert(task?.worktree?.branch === wt.branch, `Missing refreshed branch for ${wt.sessionId}`);
      assert(
        task?.worktree?.changedFiles === wt.expectedChangedFiles,
        `Expected changedFiles=${wt.expectedChangedFiles} for ${wt.sessionId}, got ${task?.worktree?.changedFiles}`
      );
    }

    // 3. Measure steady-state warm buildSnapshot() across 10 consecutive calls
    const tWarm0 = performance.now();
    for (let i = 0; i < 10; i += 1) {
      hub.buildSnapshot();
    }
    const warmAvgMs = (performance.now() - tWarm0) / 10;
    assert(warmAvgMs < 30, `Warm buildSnapshot() avg ${warmAvgMs.toFixed(2)}ms (must be < 30ms)`);

    // 4. Verify cache invalidation when a branch is marked merged or cleaned up
    const mergedTarget = worktrees[0];
    const archiveId = refreshedSnap.leaders[0].archiveId;
    store.upsertReadyWorktree(archiveId, {
      branch: mergedTarget.branch,
      worktreePath: mergedTarget.path,
      baseBranch: 'main',
      titles: ['desk-1'],
      changedFiles: 1,
      conflicts: 0,
      testsPassed: true,
      status: 'merged',
      updatedAt: new Date().toISOString()
    });
    emit('worktree/cleanup');
    const afterMergeSnap = hub.buildSnapshot();
    const mergedTask = afterMergeSnap.tasks.find((t) => t.sessionId === mergedTarget.sessionId);
    assert(
      mergedTask?.worktree === undefined,
      `Merged worktree ${mergedTarget.branch} should be immediately cleared from snapshot`
    );

    // 5. Wait for post-cleanup async worktree refreshes to settle, then verify api-session/activity throttling
    const settleDeadline = Date.now() + 5000;
    while (Date.now() < settleDeadline) {
      await new Promise((r) => setTimeout(r, 80));
      const snap = hub.buildSnapshot();
      const settled = worktrees.slice(1).every((wt) => {
        const task = snap.tasks.find((t) => t.sessionId === wt.sessionId);
        return task?.worktree?.changedFiles === wt.expectedChangedFiles;
      });
      if (settled) break;
    }
    await new Promise((r) => setTimeout(r, 200));

    let broadcastCount = 0;
    const unsub = hub.subscribe(() => {
      broadcastCount += 1;
    });
    hub.notifyChanged();
    broadcastCount = 0;

    for (let i = 0; i < 20; i += 1) {
      emit('api-session/activity', worktrees[1].sessionId, Date.now() + i);
    }
    await new Promise((r) => setTimeout(r, 350));
    assert(
      broadcastCount === 0,
      `Expected 20 rapid api-session/activity events to be throttled (0 broadcasts within 350ms), got ${broadcastCount}`
    );

    // Status transition must still broadcast promptly (~120ms debounce)
    emit('agent/status', { agent: { id: worktrees[1].sessionId }, status: 'running' });
    await new Promise((r) => setTimeout(r, 260));
    assert(
      broadcastCount >= 1,
      `Expected agent/status transition to broadcast promptly within 260ms, got ${broadcastCount}`
    );

    unsub();
    detach();
    console.log(
      `[PASS] Non-blocking snapshot test passed: 8 worktrees cold=${coldMs.toFixed(1)}ms, warmAvg=${warmAvgMs.toFixed(2)}ms, 20ms-timer=${timerLagMs.toFixed(1)}ms`
    );
  } finally {
    if (prevDshHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevDshHome;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Windows git handle cleanup locks in temp dir
    }
  }
}

await main();
