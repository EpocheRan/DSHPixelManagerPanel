import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM History Loading Test Failed: ${msg}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeWorkspace(root, index) {
  const wsPath = path.join(root, `ws-${index}`);
  fs.mkdirSync(path.join(wsPath, 'openspec', 'specs'), { recursive: true });
  fs.mkdirSync(path.join(wsPath, 'docs', 'adr'), { recursive: true });
  fs.writeFileSync(path.join(wsPath, 'AGENTS.md'), `# Workspace ${index}\n`, 'utf8');
  fs.writeFileSync(path.join(wsPath, 'openspec', 'specs', 'spec.md'), '# Spec\n', 'utf8');
  return wsPath;
}

function initTaskWorktree(root) {
  const repoRoot = path.join(root, 'perf-repo');
  fs.mkdirSync(repoRoot, { recursive: true });
  git(repoRoot, ['init', '-b', 'main']);
  git(repoRoot, ['config', 'user.email', 'test@example.com']);
  git(repoRoot, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# perf repo\n', 'utf8');
  git(repoRoot, ['add', 'README.md']);
  git(repoRoot, ['commit', '-m', 'chore: init']);
  const baseCommit = git(repoRoot, ['rev-parse', 'HEAD']);
  const branch = 'pm/task-perf';
  const wtPath = path.join(repoRoot, '.agents', 'worktrees', 'pm', 'task-perf');
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  git(repoRoot, ['worktree', 'add', '-b', branch, wtPath, baseCommit]);
  for (let i = 1; i <= 12; i += 1) {
    fs.writeFileSync(path.join(wtPath, `changed-${String(i).padStart(2, '0')}.txt`), `change ${i}\n`, 'utf8');
  }
  git(wtPath, ['add', '.']);
  git(wtPath, ['commit', '-m', 'feat: twelve file task branch']);
  return { repoRoot, wtPath, branch, baseCommit };
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-history-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;

  try {
    const { PmStore } = await import(pathToFileURL(path.join(ROOT, 'dist/storage/pm-store.js')).href);
    const { WorktreeOrchestrator } = await import(
      pathToFileURL(path.join(ROOT, 'dist/host/worktree-orchestrator.js')).href
    );
    const { ContextGovernor } = await import(
      pathToFileURL(path.join(ROOT, 'dist/host/context-governor.js')).href
    );
    const { RuntimeHub } = await import(pathToFileURL(path.join(ROOT, 'dist/host/runtime-hub.js')).href);

    const listeners = new Map();
    const emit = (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    };

    const repo = initTaskWorktree(tmpRoot);
    const workspaces = [];
    for (let i = 0; i < 10; i += 1) {
      const wsPath = i === 0 ? repo.repoRoot : makeWorkspace(tmpRoot, i);
      const sessionIds = [`session-w${i}-a`, `session-w${i}-b`];
      if (i === 0) sessionIds.push('session-task-perf');
      workspaces.push({
        id: `ws-${i}`,
        title: `Workspace ${i}`,
        defaultEnvironmentId: `env-${i}`,
        path: wsPath,
        sessionIds
      });
    }

    const sessions = new Map();
    const workingDirs = new Map();
    const wtStates = new Map();
    const agentsRunning = new Set(['session-task-perf', 'session-w1-a']);
    let readEventsCalls = 0;
    let titleSnapshotCalls = 0;
    for (const ws of workspaces) {
      for (const sid of ws.sessionIds) {
        sessions.set(sid, {
          id: sid,
          seq: 500,
          header: { id: sid, cwd: ws.path, origin: 'user' },
          readEvents: async (fromSeq, toSeqExclusive) => {
            readEventsCalls += 1;
            const from = fromSeq ?? 0;
            const to = toSeqExclusive ?? 500;
            return Array.from({ length: Math.max(0, to - from) }, (_, i) => ({
              type: 'assistant/message',
              seq: from + i,
              data: { message: { content: [{ type: 'text', text: 'event' }] } }
            }));
          }
        });
        workingDirs.set(sid, ws.path);
      }
    }
    workingDirs.set('session-task-perf', repo.wtPath);
    wtStates.set('session-task-perf', {
      editable: false,
      created: {
        path: repo.wtPath,
        branch: repo.branch,
        baseCommit: repo.baseCommit,
        repositoryRoot: repo.repoRoot
      }
    });

    const wsById = new Map(workspaces.map((ws) => [ws.id, ws]));
    const services = {
      workspaceRegistry: {
        list: () => workspaces,
        get: (id) => wsById.get(id),
        resolveBySession: (sid) => workspaces.find((ws) => ws.sessionIds.includes(sid)),
        environments: { mainDirectory: () => tmpRoot }
      },
      sessions: {
        get: (sid) => sessions.get(sid),
        list: () => [...sessions.values()]
      },
      agents: {
        get: (sid) => (agentsRunning.has(sid) ? { id: sid, status: 'running' } : undefined)
      },
      workingDirectory: {
        get: (sess) => workingDirs.get(sess.id) ?? tmpRoot
      },
      worktrees: {
        sessionState: (sess) => wtStates.get(sess.id)
      },
      profileContext: { runtimeVersion: '0.4.0-rc.1' },
      sessionController: {
        list: async () => ({
          items: [...sessions.keys()].map((sid, index) => ({
            sessionId: sid,
            title: `会话标题 ${index}`,
            running: agentsRunning.has(sid),
            updatedAt: Date.now()
          }))
        })
      },
      sessionQuery: {
        readTitleSnapshots: async () => {
          titleSnapshotCalls += 1;
          throw new Error('hydrateLiveSessions must not call readTitleSnapshots');
        }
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
    for (const ws of workspaces) {
      store.ensureProjectArchive({ workspaceId: ws.id, name: ws.title, path: ws.path });
    }
    const archive0 = store.findMetaByWorkspaceId('ws-0').archiveId;
    const now = new Date().toISOString();
    const messages = Array.from({ length: 500 }, (_, i) => ({
      id: `big-msg-${i}`,
      role: i % 2 === 0 ? 'user' : 'ai',
      text: `长历史消息 ${i} ${'x'.repeat(360)}`,
      timestamp: now
    }));
    store.writeTimeline(archive0, [
      {
        id: 'seg-big',
        dateLabel: '12/29',
        title: '长历史分段',
        createdAt: now,
        messages
      }
    ]);
    for (let i = 0; i < 3; i += 1) {
      store.saveMeta({
        archiveId: `unbound-${i}`,
        workspaceId: null,
        workspaceName: `旧档案 ${i}`,
        lastPath: path.join(tmpRoot, 'old', String(i)),
        gitRemoteUrl: null,
        repoRootCommit: null,
        unboundAt: now,
        createdAt: now,
        updatedAt: now,
        customRepoSources: [],
        excludedRepoSources: [],
        pendingNotes: [],
        readyWorktrees: [],
        readCompletedSessionIds: [],
        quickQa: null
      });
    }

    const orchestrator = new WorktreeOrchestrator(ctx, store);
    let reconcileCalls = 0;
    const originalReconcile = orchestrator.reconcileCommittedPmWorktreesAsync.bind(orchestrator);
    orchestrator.reconcileCommittedPmWorktreesAsync = async (...args) => {
      reconcileCalls += 1;
      return originalReconcile(...args);
    };
    const governor = new ContextGovernor(ctx, store);
    const hub = new RuntimeHub(ctx, store, orchestrator, governor);
    let broadcasts = 0;
    const unsubscribe = hub.subscribe(() => {
      broadcasts += 1;
    });
    const detach = hub.attachHostEvents();
    await wait(180);

    assert(titleSnapshotCalls === 0, `Hydration must not call readTitleSnapshots, called ${titleSnapshotCalls}`);
    assert(readEventsCalls === 0, `Hydration must not read session events, readEvents called ${readEventsCalls}`);
    assert(
      hub.getSnapshot().leaders.length === 10,
      `Expected 10 workspace leaders, got ${hub.getSnapshot().leaders.length}`
    );

    // Seed the async worktree cache and verify the 12-file task branch is measured.
    let snapshot = hub.buildSnapshot();
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await wait(80);
      snapshot = hub.buildSnapshot();
      const task = snapshot.tasks.find((t) => t.sessionId === 'session-task-perf');
      if (task?.worktree?.changedFiles === 12) break;
    }
    const task = snapshot.tasks.find((t) => t.sessionId === 'session-task-perf');
    assert(task?.worktree?.branch === repo.branch, `Missing task worktree branch, got ${JSON.stringify(task?.worktree)}`);
    assert(
      task?.worktree?.changedFiles === 12,
      `Expected 12 changed files on task branch, got ${task?.worktree?.changedFiles}`
    );

    // Warm snapshot builds must reuse PM archive caches and never re-read events
    // for task-title refresh.
    for (let i = 0; i < 3; i += 1) hub.buildSnapshot();
    const readsBefore = readEventsCalls;
    const warmStart = performance.now();
    for (let i = 0; i < 10; i += 1) hub.buildSnapshot();
    const warmAvg = (performance.now() - warmStart) / 10;
    assert(readEventsCalls === readsBefore, `buildSnapshot must not read session events (calls ${readEventsCalls})`);
    assert(
      warmAvg < 15,
      `Warm buildSnapshot with 10 workspaces + 500-message history + 12-file task averaged ${warmAvg.toFixed(2)}ms (must be < 15ms)`
    );
    const payloadKb = JSON.stringify(hub.buildSnapshot()).length / 1024;
    const leader0 = hub.buildSnapshot().leaders[0];
    assert(leader0.chat === undefined, 'Snapshot must not duplicate the PM archive into leader.chat');
    assert(
      (leader0.timeline?.[0]?.messages.length ?? 0) <= 2,
      `Snapshot timeline must keep only bounded previews, got ${leader0.timeline?.[0]?.messages.length} messages`
    );
    assert(
      payloadKb < 128,
      `Snapshot payload with 500-message history should stay bounded: ${payloadKb.toFixed(1)}KB`
    );

    // Store writes invalidate archive caches so the next snapshot is fresh.
    store.writeManagedFile(archive0, 'project.md', '# 更新后的项目状态\n');
    const refreshed = hub.buildSnapshot();
    assert(
      refreshed.leaders[0]?.projectFile === '# 更新后的项目状态\n',
      'project.md write must be visible on the next snapshot'
    );

    // Activity heartbeats are throttled and must not trigger event reads.
    await wait(200);
    broadcasts = 0;
    const readsBeforeActivity = readEventsCalls;
    for (let i = 0; i < 20; i += 1) {
      emit('api-session/activity', 'session-w1-a', Date.now() + i);
    }
    await wait(350);
    assert(broadcasts === 0, `20 rapid activity heartbeats should stay throttled, got ${broadcasts} broadcasts`);
    assert(readEventsCalls === readsBeforeActivity, 'activity heartbeats must not read session events');

    // getSnapshot within a pending broadcast window must reuse one build instead
    // of rebuilding for every call (the pre-fix `!emitTimer` condition).
    emit('agent/status', { agent: { id: 'session-w1-a' }, status: 'running' });
    const cachedA = hub.getSnapshot();
    const cachedB = hub.getSnapshot();
    assert(cachedA === cachedB, 'getSnapshot must return the same cached reference while broadcast is pending');
    assert(
      reconcileCalls === 0,
      `buildSnapshot/getSnapshot must not trigger worktree reconcile, got ${reconcileCalls} calls`
    );

    // A real state transition still broadcasts promptly.
    emit('agent/status', { agent: { id: 'session-w1-a' }, status: 'idle' });
    await wait(260);
    assert(broadcasts >= 1, `agent/status transition should broadcast promptly, got ${broadcasts}`);

    unsubscribe();
    detach();
    console.log(
      `[PASS] PM history loading test passed: 10 workspaces, 500-message history, 12-file task branch; warm buildSnapshot=${warmAvg.toFixed(2)}ms, hydrate titleSnapshotCalls=0, buildSnapshot readEvents=0, payload=${payloadKb.toFixed(1)}KB.`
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
