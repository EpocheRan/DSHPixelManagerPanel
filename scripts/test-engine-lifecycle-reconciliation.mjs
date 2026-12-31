import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = await import(pathToFileURL(path.join(ROOT, 'dist', 'index.js')).href);
const hostMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeoutMs = 3000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(stepMs);
  }
  return Boolean(fn());
}

function safeRm(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch {
    // Best-effort temp cleanup on Windows
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initTempGitRepo(rootDir, name) {
  const repoDir = path.join(rootDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'chore: init']);
  return repoDir;
}

function createWorktreeWithCommit(repoDir, branch, fileName, content, commitMsg, dirtyFileName = null) {
  const wtDir = path.join(repoDir, '.agents', 'worktrees', 'pm', branch.replace(/^pm\//, ''));
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });
  git(repoDir, ['worktree', 'add', '-b', branch, wtDir, 'main']);
  if (fileName) {
    fs.writeFileSync(path.join(wtDir, fileName), content, 'utf8');
    git(wtDir, ['add', fileName]);
    git(wtDir, ['commit', '-m', commitMsg]);
  }
  if (dirtyFileName) {
    fs.writeFileSync(path.join(wtDir, dirtyFileName), 'uncommitted dirty edit\n', 'utf8');
  }
  return wtDir;
}

function createUnitHostCtx({ workspaceId, workspaceName, workspacePath }) {
  const listeners = new Map();
  const sessions = new Map();
  const agents = new Map();
  const worktreeCwdBySession = new Map();
  const workspaceSessions = [];
  const nextSeqBySession = new Map();
  const controllerSummaries = new Map();

  const ctx = {
    services: new Map(),
    get(name) {
      return this.services.get(name);
    },
    on(event, fn) {
      let arr = listeners.get(event);
      if (!arr) {
        arr = [];
        listeners.set(event, arr);
      }
      arr.push(fn);
      return () => {
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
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
    const cwd = opts.cwd ?? workspacePath;
    const sess = {
      id: sessionId,
      seq: 0,
      header: {
        id: sessionId,
        cwd,
        ...(opts.origin ? { origin: opts.origin } : {}),
        ...(opts.parentSession ? { parentSession: opts.parentSession } : {})
      },
      snapshotEvents() {
        return [...events];
      },
      async readEvents() {
        return [...events];
      },
      pushEvent(type, data, extra = {}) {
        const seq = nextSeqBySession.get(sessionId) ?? 0;
        nextSeqBySession.set(sessionId, seq + 1);
        sess.seq = seq + 1;
        const ev = { type, seq, time: extra.time ?? Date.now(), data, ...extra };
        events.push(ev);
        ctx.emit('session/event', sess, ev);
        return ev;
      },
      pushEventSilent(type, data, extra = {}) {
        const seq = nextSeqBySession.get(sessionId) ?? 0;
        nextSeqBySession.set(sessionId, seq + 1);
        sess.seq = seq + 1;
        const ev = { type, seq, time: extra.time ?? Date.now(), data, ...extra };
        events.push(ev);
        return ev;
      }
    };
    sessions.set(sessionId, sess);
    if (opts.cwd) worktreeCwdBySession.set(sessionId, opts.cwd);
    if (!opts.origin && !workspaceSessions.includes(sessionId)) {
      workspaceSessions.push(sessionId);
    }
    const agent = {
      id: sessionId,
      session: sess,
      status: opts.initialStatus ?? 'idle'
    };
    agents.set(sessionId, agent);
    controllerSummaries.set(sessionId, {
      sessionId,
      id: sessionId,
      running: opts.summaryRunning ?? false,
      archived: false,
      blank: false,
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now()
    });
    return sess;
  }

  const wsEntity = {
    id: workspaceId,
    title: workspaceName,
    defaultEnvironmentId: `env-${workspaceId}`,
    sessionIds: workspaceSessions
  };

  ctx.services.set('workspaceRegistry', {
    environments: { mainDirectory: () => workspacePath },
    list: () => [wsEntity],
    get: (id) => (id === workspaceId ? wsEntity : undefined),
    resolveBySession: (sid) => (workspaceSessions.includes(sid) || sessions.has(sid) ? wsEntity : undefined)
  });
  ctx.services.set('sessions', {
    get: (id) => sessions.get(id),
    list: () => [...sessions.values()]
  });
  ctx.services.set('agents', {
    get: (id) => agents.get(id),
    list: () => [...agents.values()]
  });
  ctx.services.set('workingDirectory', {
    get: (sess) => worktreeCwdBySession.get(sess.id) ?? sess.header?.cwd
  });
  ctx.services.set('sessionController', {
    list: async () => ({ items: [...controllerSummaries.values()] }),
    prompt: async (req) => {
      const sess = sessions.get(req.sessionId);
      if (sess) {
        const text = req.content?.map((c) => c.text ?? '').join('\n') ?? '';
        sess.pushEvent('user/message', {
          source: { kind: 'user' },
          content: [{ type: 'text', text }]
        });
      }
      const ag = agents.get(req.sessionId);
      if (ag) ag.status = 'running';
      ctx.emit('api-session/status', req.sessionId, true);
      return { accepted: true };
    }
  });

  return {
    ctx,
    sessions,
    agents,
    controllerSummaries,
    ensureSession,
    setAgentStatus(sid, status) {
      const ag = agents.get(sid);
      if (ag) ag.status = status;
    },
    setSummaryRunning(sid, running) {
      const cur = controllerSummaries.get(sid);
      if (cur) cur.running = running;
    }
  };
}

// ============================================================================
// 1. Restart / Hot-Reload Zombie `running` Convergence + Backfill Report +
//    Auto-Merge + Strict Idempotency (Never Double Report / Double Merge)
// ============================================================================
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-reconcile-1-'));
  try {
    const repoDir = initTempGitRepo(tmpRoot, 'repo-reconcile');
    const wtDir = createWorktreeWithCommit(
      repoDir,
      'pm/task-zombie',
      'zombie-fix.txt',
      'committed before reload\n',
      'fix(pm): zombie running convergence'
    );
    const committedSha = git(wtDir, ['rev-parse', 'HEAD']);

    const store = new pkg.PmStore(path.join(tmpRoot, 'store'));
    const bundle = store.ensureProjectArchive({
      workspaceId: 'ws-rec-1',
      name: 'ReconcileRepo',
      path: repoDir
    });
    const archiveId = bundle.meta.archiveId;

    // Persist a coding desk and a standing Quick QA as in-flight before simulated plugin reload.
    store.trackDispatchedSession(archiveId, 'desk-zombie-1', 'desk', '僵尸工位修复', 'repo_mutation');
    store.trackDispatchedSession(archiveId, 'qa-zombie-1', 'qa', '僵尸只读调研');
    store.upsertQuickQa(archiveId, 'qa-zombie-1', {
      sessionId: 'qa-zombie-1',
      title: '僵尸只读调研',
      updatedAt: new Date(Date.now() - 120_000).toISOString(),
      status: 'running',
      logs: [{ role: 'user', text: '排查根因', timestamp: new Date(Date.now() - 120_000).toISOString() }]
    });

    const host = createUnitHostCtx({
      workspaceId: 'ws-rec-1',
      workspaceName: 'ReconcileRepo',
      workspacePath: repoDir
    });

    // Both sessions already finished at the DSH host layer (agent.status === 'idle', turn/end on disk),
    // even though controller summary stale flag or prior reload left them seeming running.
    const deskSess = host.ensureSession('desk-zombie-1', {
      cwd: wtDir,
      initialStatus: 'idle',
      summaryRunning: true
    });
    deskSess.pushEventSilent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '修复僵尸状态' }] }, { time: Date.now() - 60_000 });
    deskSess.pushEventSilent('turn/start', { turn: 1 }, { time: Date.now() - 59_000 });
    deskSess.pushEventSilent('assistant/message', { message: { content: [{ type: 'text', text: '已完成提交 5787e81' }] } }, { time: Date.now() - 30_000 });
    deskSess.pushEventSilent('turn/end', { turn: 1, reason: { kind: 'completed' } }, { time: Date.now() - 29_000 });

    const qaSess = host.ensureSession('qa-zombie-1', {
      cwd: repoDir,
      initialStatus: 'idle',
      summaryRunning: false
    });
    qaSess.pushEventSilent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '排查根因' }] }, { time: Date.now() - 60_000 });
    qaSess.pushEventSilent('turn/start', { turn: 1 }, { time: Date.now() - 59_000 });
    qaSess.pushEventSilent('assistant/message', { message: { content: [{ type: 'text', text: '根因已确认：缺少启动对账' }] } }, { time: Date.now() - 40_000 });
    qaSess.pushEventSilent('turn/end', { turn: 1, reason: { kind: 'completed' } }, { time: Date.now() - 39_000 });

    const worktreeOrch = new pkg.WorktreeOrchestrator(host.ctx, store);
    const contextGov = new pkg.ContextGovernor(host.ctx, store);
    const waitGuard = new pkg.PmDispatchWaitGuard(store);
    const hub = new pkg.RuntimeHub(host.ctx, store, worktreeOrch, contextGov, waitGuard);

    const settledReports = [];
    const autoMergeCalls = [];
    hub.setWorkerSettledHandler(async (payload) => {
      settledReports.push(payload);
    });
    hub.setAutoMergeBranchHandler(async (ev) => {
      autoMergeCalls.push(ev);
      const res = await worktreeOrch.mergeApprovedBranch(ev.archiveId, ev.ws.name, ev.ws.path, ev.branch);
      assert.equal(res.ok, true, `Auto-merge should succeed for ${ev.branch}: ${res.message}`);
      if (res.card?.headCommit) {
        store.recordDispatchedSessionMergedCommit(ev.archiveId, ev.sessionId, res.card.headCommit);
      }
    });

    const detach = hub.attachHostEvents();
    await hub.waitForLiveHydration(2000);
    // Deterministically await startup lifecycle reconciliation (joins inflight boot reconcile)
    await hub.reconcileSessionLifecyclesAsync({ trigger: 'startup' });
    await sleep(80);

    const snapAfterBoot = hub.buildSnapshot();
    const deskTask = snapAfterBoot.tasks.find((t) => t.id === 'desk-zombie-1');
    const leaderAfterBoot = snapAfterBoot.leaders.find((l) => l.archiveId === archiveId);
    const qaView = (leaderAfterBoot?.quickQas ?? []).find((q) => q.sessionId === 'qa-zombie-1');

    assert.equal(deskTask?.status, 'done', `Zombie desk must converge to done on startup, got ${deskTask?.status}`);
    assert.equal(deskTask?.timer?.runningSinceMs, undefined, 'Converged desk canvas timer must be stopped');
    assert.equal(qaView?.status, 'done', `Persisted running Quick QA must converge to done, got ${qaView?.status}`);

    assert.equal(
      settledReports.filter((r) => r.sessionId === 'desk-zombie-1').length,
      1,
      'Desk completion feedback must be back-filled exactly once on startup recovery'
    );
    assert.equal(
      settledReports.filter((r) => r.sessionId === 'qa-zombie-1').length,
      1,
      'Quick QA completion feedback must be back-filled exactly once on startup recovery'
    );
    assert.equal(
      autoMergeCalls.filter((c) => c.branch === 'pm/task-zombie').length,
      1,
      'Committed auto_green branch must be auto-merged on startup recovery'
    );
    assert.equal(
      fs.existsSync(path.join(repoDir, 'zombie-fix.txt')),
      true,
      'Main branch must contain the auto-merged commit file'
    );
    const persistedMeta = store.getMetaByArchiveId(archiveId);
    assert.equal(
      persistedMeta.dispatchedSessions['desk-zombie-1'].lastMergedCommit,
      committedSha,
      'Persisted lastMergedCommit watermark must match merged commit SHA'
    );
    assert.equal(
      waitGuard.listAwaiting(archiveId).length,
      0,
      'WaitGuard must have 0 awaiting sessions after back-filling reports'
    );

    // Idempotency check: repeated periodic reconciles AND a second restart must NOT duplicate reports or merges!
    await hub.reconcileSessionLifecyclesAsync({ trigger: 'periodic' });
    await hub.reconcileCommittedWorktreesAsync(true);
    assert.equal(settledReports.length, 2, 'Repeated periodic reconcile must not duplicate PM reports');
    assert.equal(autoMergeCalls.length, 1, 'Repeated periodic reconcile must not duplicate auto-merge');
    detach();

    // Simulate second plugin reload with fresh RuntimeHub + WaitGuard instances
    const hub2 = new pkg.RuntimeHub(
      host.ctx,
      store,
      worktreeOrch,
      contextGov,
      new pkg.PmDispatchWaitGuard(store)
    );
    const reports2 = [];
    const merges2 = [];
    hub2.setWorkerSettledHandler(async (p) => reports2.push(p));
    hub2.setAutoMergeBranchHandler(async (e) => merges2.push(e));
    const detach2 = hub2.attachHostEvents();
    await hub2.waitForLiveHydration(2000);
    await sleep(120);
    assert.equal(reports2.length, 0, 'Second restart must not re-send already-reported sessions');
    assert.equal(merges2.length, 0, 'Second restart must not re-trigger already-merged commits');
    detach2();

    console.log('[PASS] 1. Startup/reload zombie running convergence (desk + QA), timer stop, report backfill, auto-merge & idempotency verified');
  } finally {
    safeRm(tmpRoot);
  }
}

// ============================================================================
// 2. followup_desk Pre-Prompt Tagging (Not Misclassified as user_direct) +
//    Genuine Boss Direct Chat Producing New Commit Triggers Auto-Merge
// ============================================================================
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-reconcile-2-'));
  try {
    const repoDir = initTempGitRepo(tmpRoot, 'repo-followup-direct');
    const wtDir = createWorktreeWithCommit(
      repoDir,
      'pm/task-followup',
      'initial.txt',
      'v1\n',
      'feat: initial worktree commit'
    );

    const store = new pkg.PmStore(path.join(tmpRoot, 'store'));
    const wsDesc = { workspaceId: 'ws-rec-2', name: 'FollowupDirectRepo', path: repoDir };
    const bundle = store.ensureProjectArchive(wsDesc);
    const archiveId = bundle.meta.archiveId;

    const host = createUnitHostCtx({
      workspaceId: wsDesc.workspaceId,
      workspaceName: wsDesc.name,
      workspacePath: repoDir
    });
    const deskSess = host.ensureSession('desk-fu-1', { cwd: wtDir, initialStatus: 'idle' });
    deskSess.pushEventSilent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '初始任务' }] });
    deskSess.pushEventSilent('assistant/message', { message: { content: [{ type: 'text', text: '第一轮完成' }] } });
    deskSess.pushEventSilent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    store.trackDispatchedSession(archiveId, 'desk-fu-1', 'desk', '追问与直聊测试', 'repo_mutation');
    store.markDispatchedSessionReported(archiveId, 'desk-fu-1', 1);

    const worktreeOrch = new pkg.WorktreeOrchestrator(host.ctx, store);
    const contextGov = new pkg.ContextGovernor(host.ctx, store);
    const resourceGov = new pkg.ResourceGovernor();
    const waitGuard = new pkg.PmDispatchWaitGuard(store);
    const hub = new pkg.RuntimeHub(host.ctx, store, worktreeOrch, contextGov, waitGuard);
    const pmEngine = new pkg.PmEngine(host.ctx, store, worktreeOrch, contextGov, (sid) => {
      hub.markDispatchedSessionStarting(sid);
      resourceGov.clearUserDirectActive(archiveId, sid);
    });

    hub.setUserDirectOverrideHandler(({ archiveId: aid, sessionId: sid }) => {
      resourceGov.markUserDirectActive(aid, sid);
    });
    hub.setUserDirectClearHandler(({ archiveId: aid, sessionId: sid }) => {
      resourceGov.clearUserDirectActive(aid, sid);
    });

    const reports = [];
    const autoMerges = [];
    hub.setWorkerSettledHandler(async (payload) => {
      resourceGov.clearUserDirectActive(payload.archiveId, payload.sessionId);
      reports.push(payload);
    });
    hub.setAutoMergeBranchHandler(async (ev) => {
      if (resourceGov.isUserDirectActive(ev.archiveId, ev.sessionId) && hub.isSessionLiveRunning(ev.sessionId)) {
        return;
      }
      resourceGov.clearUserDirectActive(ev.archiveId, ev.sessionId);
      autoMerges.push(ev);
    });

    const detach = hub.attachHostEvents();
    await hub.waitForLiveHydration(2000);

    // 2A. PM calls followup_desk -> MUST NOT set userDirectActive or downgrade origin to user_direct!
    const fuRes = await pmEngine.followupCodingSession(
      wsDesc,
      archiveId,
      'desk-fu-1',
      '补齐边界单测并提交',
      () => hub.getSnapshot().tasks
    );
    assert.equal(fuRes.ok, true, `followupCodingSession failed: ${JSON.stringify(fuRes)}`);
    assert.equal(
      resourceGov.isUserDirectActive(archiveId, 'desk-fu-1'),
      false,
      'followup_desk must NEVER misclassify PM prompt as userDirectActive'
    );

    // Worker completes followup turn and makes a new commit
    fs.writeFileSync(path.join(wtDir, 'followup.txt'), 'from followup_desk\n', 'utf8');
    git(wtDir, ['add', 'followup.txt']);
    git(wtDir, ['commit', '-m', 'feat: followup commit']);
    deskSess.pushEvent('turn/start', { turn: 2 });
    deskSess.pushEvent('assistant/message', { message: { content: [{ type: 'text', text: '追问任务已提交 followup.txt' }] } });
    deskSess.pushEvent('turn/end', { turn: 2, reason: { kind: 'completed' } });
    host.setAgentStatus('desk-fu-1', 'idle');
    host.ctx.emit('api-session/status', 'desk-fu-1', false);

    await waitFor(() => reports.length >= 1 && autoMerges.length >= 1, 4000);
    assert.equal(reports.length, 1, 'followup_desk completion must report to PM');
    assert.equal(reports[0].origin, 'pm_dispatched', 'followup_desk report origin must stay pm_dispatched (not user_direct)');
    assert.equal(autoMerges.length, 1, 'followup_desk clean commit must trigger auto-merge');

    // 2B. Boss chats directly in the worker desk (bypassing PM) and produces a NEW commit!
    deskSess.pushEvent('user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: '老板直聊：再补一个 direct.txt 并提交' }]
    });
    assert.equal(
      resourceGov.isUserDirectActive(archiveId, 'desk-fu-1'),
      true,
      'Genuine boss direct chat must activate userDirectActive brake while running'
    );
    deskSess.pushEvent('turn/start', { turn: 3 });
    host.setAgentStatus('desk-fu-1', 'running');
    host.ctx.emit('api-session/status', 'desk-fu-1', true);

    fs.writeFileSync(path.join(wtDir, 'direct.txt'), 'from boss direct chat\n', 'utf8');
    git(wtDir, ['add', 'direct.txt']);
    git(wtDir, ['commit', '-m', 'feat: boss direct commit']);
    deskSess.pushEvent('assistant/message', { message: { content: [{ type: 'text', text: '老板直聊改动已提交 direct.txt' }] } });
    deskSess.pushEvent('turn/end', { turn: 3, reason: { kind: 'completed' } });
    host.setAgentStatus('desk-fu-1', 'idle');
    host.ctx.emit('api-session/status', 'desk-fu-1', false);

    await waitFor(() => reports.length >= 2 && autoMerges.length >= 2, 4000);
    assert.equal(
      resourceGov.isUserDirectActive(archiveId, 'desk-fu-1'),
      false,
      'Direct-chat running brake must release once worker settles idle'
    );
    assert.equal(reports.length, 2, 'Settled boss direct-chat turn must emit structured feedback');
    assert.equal(reports[1].origin, 'user_direct', 'Genuine boss direct chat must keep origin=user_direct (for cc_only)');
    assert.equal(
      autoMerges.length,
      2,
      'Boss direct-chat new commit MUST trigger auto_green auto-merge after turn settles'
    );

    detach();
    console.log('[PASS] 2. followup_desk pre-prompt tagging (no false user_direct) & boss direct-chat commit auto-merge verified');
  } finally {
    safeRm(tmpRoot);
  }
}

// ============================================================================
// 3. Idle Local Subagent Immediate Reclamation + `turn/end` Missed Status Fallback
// ============================================================================
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-reconcile-3-'));
  try {
    const repoDir = initTempGitRepo(tmpRoot, 'repo-sub-fallback');
    const store = new pkg.PmStore(path.join(tmpRoot, 'store'));
    const bundle = store.ensureProjectArchive({
      workspaceId: 'ws-rec-3',
      name: 'SubFallbackRepo',
      path: repoDir
    });
    const archiveId = bundle.meta.archiveId;

    const host = createUnitHostCtx({
      workspaceId: 'ws-rec-3',
      workspaceName: 'SubFallbackRepo',
      workspacePath: repoDir
    });
    const parentSess = host.ensureSession('desk-parent-1', { cwd: repoDir, initialStatus: 'idle' });
    const childSess = host.ensureSession('sub-child-1', {
      cwd: repoDir,
      origin: 'subagent',
      parentSession: 'desk-parent-1',
      initialStatus: 'running'
    });
    store.trackDispatchedSession(archiveId, 'desk-parent-1', 'desk', '子任务与漏事件兜底');

    const worktreeOrch = new pkg.WorktreeOrchestrator(host.ctx, store);
    const contextGov = new pkg.ContextGovernor(host.ctx, store);
    const hub = new pkg.RuntimeHub(host.ctx, store, worktreeOrch, contextGov);
    const reports = [];
    hub.setWorkerSettledHandler(async (p) => reports.push(p));

    const detach = hub.attachHostEvents();
    await hub.waitForLiveHydration(2000);

    // 3A. Local subagent finishes to idle WITHOUT emitting subagent/end -> reconcileStaleRuns must retire immediately!
    host.ctx.emit('api-session/status', 'desk-parent-1', true);
    host.ctx.emit('subagent/start', {
      runId: 'run-sub-1',
      id: 'sub-child-1',
      parentSessionId: 'desk-parent-1',
      local: true
    });
    host.ctx.emit('api-session/status', 'desk-parent-1', false);
    assert.equal(hub.getChildActivityTracker().hasBlockingActivity('desk-parent-1'), true);

    // Child emits turn/end and becomes idle, but subagent/end is dropped
    childSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    host.setAgentStatus('sub-child-1', 'idle');

    const retired = await hub.getChildActivityTracker().reconcileStaleRuns();
    assert(retired >= 1, `Idle local subagent with durable turn/end must be retired immediately (not 30m timeout), got ${retired}`);
    assert.equal(hub.getChildActivityTracker().hasBlockingActivity('desk-parent-1'), false);

    // 3B. Desk runs Turn 2, emits turn/end(completed) and agent becomes idle, but api-session/status(false) is NEVER emitted!
    store.trackDispatchedSession(archiveId, 'desk-parent-1', 'desk', '漏空闲事件兜底测试');
    parentSess.pushEvent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '继续执行' }] });
    host.setAgentStatus('desk-parent-1', 'running');
    host.ctx.emit('api-session/status', 'desk-parent-1', true);
    parentSess.pushEvent('turn/start', { turn: 2 });
    parentSess.pushEvent('assistant/message', { message: { content: [{ type: 'text', text: '漏 status 事件也能自动收尾' }] } });
    host.setAgentStatus('desk-parent-1', 'idle');
    parentSess.pushEvent('turn/end', { turn: 2, reason: { kind: 'completed' } });

    // Wait past the 1200ms turn/end idle verification fallback
    await sleep(1450);
    const snap = hub.buildSnapshot();
    const task = snap.tasks.find((t) => t.id === 'desk-parent-1');
    assert.equal(task?.status, 'done', `turn/end fallback must converge desk to done even if status(false) is missed, got ${task?.status}`);
    assert.equal(
      reports.some((r) => r.outputText.includes('漏 status 事件也能自动收尾')),
      true,
      'turn/end fallback must deliver PM completion feedback'
    );

    detach();
    console.log('[PASS] 3. Idle local subagent immediate retirement & turn/end missed-status fallback verified');
  } finally {
    safeRm(tmpRoot);
  }
}

// ============================================================================
// 4. MessageEngine Persisted Unconsumed Envelopes Replay Across Restart +
//    Serial Merge Queue Isolation (Single Failure Doesn't Block Next Branch)
// ============================================================================
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-reconcile-4-'));
  try {
    const repoDir = initTempGitRepo(tmpRoot, 'repo-queue-msg');
    const store = new pkg.PmStore(path.join(tmpRoot, 'store'));
    const bundle = store.ensureProjectArchive({
      workspaceId: 'ws-rec-4',
      name: 'QueueMsgRepo',
      path: repoDir
    });
    const archiveId = bundle.meta.archiveId;

    // 4A. MessageEngine persists pending envelope before crash/reload -> replays on next boot
    const gov1 = new pkg.ResourceGovernor();
    const me1 = new pkg.MessageEngine({
      resourceGovernor: gov1,
      coalesceWindowMs: 5_000,
      persistConsumedRev: (aid, rev) => store.updateLastConsumedMessageRev(aid, rev),
      persistPendingEnvelopes: (aid, envs) => store.savePendingMessageEnvelopes(aid, envs),
      onWakePm: async () => false // simulate interrupted delivery before reload
    });
    me1.ingest({
      archiveId,
      workspaceId: 'ws-rec-4',
      topic: 'worker_done',
      origin: 'pm_dispatched',
      sessionId: 'sess-lost-1',
      title: '重载前未达回传',
      summary: '已完成但恰好遇热重载'
    });
    await sleep(30);
    store.flushDeferredWrites();
    me1.dispose();

    const metaReloaded = store.getMetaByArchiveId(archiveId);
    assert.equal(
      (metaReloaded.pendingMessageEnvelopes ?? []).length,
      1,
      'Unconsumed envelope must be persisted to PmMeta across reload'
    );

    const replayedBatches = [];
    const me2 = new pkg.MessageEngine({
      resourceGovernor: new pkg.ResourceGovernor(),
      coalesceWindowMs: 10,
      persistConsumedRev: (aid, rev) => store.updateLastConsumedMessageRev(aid, rev),
      persistPendingEnvelopes: (aid, envs) => store.savePendingMessageEnvelopes(aid, envs),
      onWakePm: async (batch) => {
        replayedBatches.push(batch);
        return true;
      }
    });
    me2.hydrateConsumedRev(archiveId, metaReloaded.lastConsumedMessageRev ?? 0, 'ws-rec-4');
    const hydratedCount = me2.hydratePendingEnvelopes(
      archiveId,
      metaReloaded.pendingMessageEnvelopes ?? [],
      'ws-rec-4'
    );
    assert.equal(hydratedCount, 1, 'Restarted MessageEngine must hydrate persisted unconsumed envelope');
    me2.replayPendingWakeups(archiveId);
    await sleep(40);
    assert.equal(replayedBatches.length, 1, 'Persisted unconsumed wakeup must replay after restart');
    me2.onPmTurnSettled(archiveId, true);
    store.flushDeferredWrites();
    assert.equal(
      (store.getMetaByArchiveId(archiveId).pendingMessageEnvelopes ?? []).length,
      0,
      'Consumed envelopes must be cleared from persisted pendingMessageEnvelopes'
    );
    me2.dispose();

    // 4B. Serial merge lock: error in Branch A MUST NOT poison/block Branch B!
    const gov2 = new pkg.ResourceGovernor();
    const events = [];
    let caughtA = '';
    const pA = gov2
      .withBranchMergeLock(archiveId, async () => {
        events.push('A-start');
        await sleep(20);
        events.push('A-throw');
        throw new Error('simulated branch A failure');
      })
      .catch((err) => {
        caughtA = err.message;
      });
    const pB = gov2.withBranchMergeLock(archiveId, async () => {
      events.push('B-start');
      await sleep(10);
      events.push('B-done');
    });
    await Promise.all([pA, pB]);
    assert.equal(caughtA, 'simulated branch A failure');
    assert.deepEqual(events, ['A-start', 'A-throw', 'B-start', 'B-done']);
    assert.equal(gov2.getActiveMergeLockCount(archiveId), 0, 'Merge lock count must drop to 0 after failure + recovery');

    // 4C. Dirty worktree auto_green fallback visibility via real host apply()
    const prevDshHome = process.env['DSH_HOME'];
    const dshTmp = path.join(tmpRoot, 'dsh-home');
    fs.mkdirSync(dshTmp, { recursive: true });
    process.env['DSH_HOME'] = dshTmp;
    try {
      const repoDirty = initTempGitRepo(tmpRoot, 'repo-dirty-fallback');
      const dirtyWt = createWorktreeWithCommit(
        repoDirty,
        'pm/task-dirty',
        null,
        null,
        null,
        'dirty-uncommitted.txt'
      );
      // Put a failing pre-commit hook in the git repo so dirty_auto_commit fails deterministically
      const hooksDir = path.join(repoDirty, '.git', 'hooks');
      fs.mkdirSync(hooksDir, { recursive: true });
      const hookPath = path.join(hooksDir, 'pre-commit');
      fs.writeFileSync(hookPath, '#!/bin/sh\necho "blocked by test gate" >&2\nexit 1\n', { mode: 0o755 });

      const listeners = new Map();
      const wsSessions = ['desk-dirty-1'];
      const dirtySess = {
        id: 'desk-dirty-1',
        seq: 2,
        header: { id: 'desk-dirty-1', cwd: dirtyWt },
        snapshotEvents: () => [
          { type: 'user/message', seq: 0, time: Date.now() - 5000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '修改文件' }] } },
          { type: 'assistant/message', seq: 1, time: Date.now() - 1000, data: { message: { content: [{ type: 'text', text: '已修改未提交' }] } } }
        ],
        readEvents: async () => [
          { type: 'user/message', seq: 0, time: Date.now() - 5000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '修改文件' }] } },
          { type: 'assistant/message', seq: 1, time: Date.now() - 1000, data: { message: { content: [{ type: 'text', text: '已修改未提交' }] } } }
        ]
      };
      const dirtyAgent = { id: 'desk-dirty-1', session: dirtySess, status: 'idle' };
      const wsObj = {
        id: 'ws-dirty',
        title: 'DirtyFallbackRepo',
        defaultEnvironmentId: 'env-dirty',
        sessionIds: wsSessions
      };
      let httpHandler = null;
      const disposers = [];
      const mockCtx = {
        get(name) {
          if (name === 'workspaceRegistry') {
            return {
              environments: { mainDirectory: () => repoDirty },
              list: () => [wsObj],
              get: (id) => (id === 'ws-dirty' ? wsObj : undefined),
              resolveBySession: (sid) => (sid === 'desk-dirty-1' ? wsObj : undefined)
            };
          }
          if (name === 'sessions') {
            return { get: (id) => (id === 'desk-dirty-1' ? dirtySess : undefined), list: () => [dirtySess] };
          }
          if (name === 'agents') {
            return { get: (id) => (id === 'desk-dirty-1' ? dirtyAgent : undefined), list: () => [dirtyAgent] };
          }
          if (name === 'workingDirectory') {
            return { get: () => dirtyWt };
          }
          if (name === 'sessionController') {
            return {
              list: async () => ({ items: [{ id: 'desk-dirty-1', sessionId: 'desk-dirty-1', running: false }] }),
              prompt: async () => {
                throw new Error('simulated fixup dispatch blocked');
              }
            };
          }
          if (name === 'webServer') {
            return {
              register: (route) => {
                httpHandler = route.handler;
                return () => undefined;
              }
            };
          }
          return undefined;
        },
        on(ev, fn) {
          let arr = listeners.get(ev);
          if (!arr) {
            arr = [];
            listeners.set(ev, arr);
          }
          arr.push(fn);
          return () => {
            const idx = arr.indexOf(fn);
            if (idx >= 0) arr.splice(idx, 1);
          };
        },
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') disposers.push(d);
        }
      };

      hostMod.apply(mockCtx);
      const emit = (ev, ...args) => {
        for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args);
      };
      const getSnap = async () => {
        let body = '';
        await httpHandler(
          { method: 'GET', url: '/api/pixel-office-pm/snapshot' },
          { writeHead: () => {}, end: (b) => { body = String(b ?? ''); } }
        );
        return JSON.parse(body);
      };

      await sleep(150);
      emit('api-session/status', 'desk-dirty-1', true);
      await sleep(30);
      emit('api-session/status', 'desk-dirty-1', false);

      // Poll until dirty_auto_commit fails and surfaces visible fallback status
      let fallbackVisible = false;
      for (let i = 0; i < 40; i += 1) {
        const snap = await getSnap();
        const task = snap.tasks.find((t) => t.id === 'desk-dirty-1');
        const leader = snap.leaders.find((l) => l.workspaceId === 'ws-dirty');
        const hasFallbackFlag = Boolean(task?.worktree?.autoMergeFallback);
        const hasBlockedMsg = Boolean(
          (leader?.recentMessageEnvelopes ?? []).some((e) => e.topic === 'branch_blocked')
        );
        if (hasFallbackFlag && hasBlockedMsg) {
          fallbackVisible = true;
          break;
        }
        await sleep(100);
      }
      assert.equal(
        fallbackVisible,
        true,
        'Dirty worktree that cannot auto-commit must expose clear autoMergeFallback & branch_blocked status instead of hanging'
      );

      for (const d of disposers) d();
    } finally {
      if (prevDshHome === undefined) delete process.env['DSH_HOME'];
      else process.env['DSH_HOME'] = prevDshHome;
    }

    console.log('[PASS] 4. MessageEngine persisted envelope replay, serial merge error isolation & dirty worktree visible fallback verified');
  } finally {
    safeRm(tmpRoot);
  }
}

// ============================================================================
// 5. Lingering/Timed-Out Background `pwsh` Job on Settled Desk (Exact
//    session-c4285969 Hot-Reload Reproduction) + Detached Job + Timer Continuity
// ============================================================================
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-reconcile-5-'));
  try {
    const repoDir = initTempGitRepo(tmpRoot, 'repo-orphan-job');
    const store = new pkg.PmStore(path.join(tmpRoot, 'store'));
    const bundle = store.ensureProjectArchive({
      workspaceId: 'ws-rec-5',
      name: 'OrphanJobRepo',
      path: repoDir
    });
    const archiveId = bundle.meta.archiveId;
    const now = Date.now();
    const jobStartMs = now - 63 * 60_000; // 14:12 -> 15:15

    // 5A. Exact session-c4285969 state on disk right before plugin hot-reload:
    //     - missionEnded: 'merged', acknowledgedAt > jobStartMs, awaitingReport: false, readCompleted: true
    //     - stale sessionChildActivities with lingering job:pwsh-orphan-1
    //     - DSH jobsSvc.list(sid) STILL reports pwsh-orphan-1 as status='running'
    const sid = 'desk-c4285969-repro';
    store.trackDispatchedSession(archiveId, sid, 'desk', '精简浮层提示行复现', 'repo_mutation');
    store.markDispatchedSessionReported(archiveId, sid, 772);
    store.markSessionCompletedRead(archiveId, sid, 2);
    store.upsertSessionLifecycle(archiveId, sid, {
      sessionId: sid,
      dispatchedByPm: true,
      role: 'desk',
      acknowledgedAt: new Date(now - 45 * 60_000).toISOString(),
      lastTouchedAt: new Date(now - 2 * 60_000).toISOString(),
      missionEnded: 'merged',
      archivedAt: null,
      archivedBy: null
    });
    store.setSessionChildActivity(archiveId, sid, {
      activeSubagents: 0,
      activeJobs: 1,
      waitingForChildren: true,
      activeRuns: [
        {
          runId: 'job:pwsh-orphan-1',
          kind: 'job',
          childId: 'pwsh-orphan-1',
          parentSessionId: sid,
          rootSessionId: sid,
          provider: 'pwsh',
          local: true,
          depth: 1,
          startedAtMs: jobStartMs,
          lastActivityAtMs: now - 30_000
        }
      ],
      settledCompleted: 4,
      updatedAt: new Date(now - 30_000).toISOString()
    });

    const host = createUnitHostCtx({
      workspaceId: 'ws-rec-5',
      workspaceName: 'OrphanJobRepo',
      workspacePath: repoDir
    });
    const jobsByOwner = new Map([
      [
        sid,
        [
          {
            id: 'pwsh-orphan-1',
            kind: 'pwsh',
            label: 'pnpm verify',
            owner: sid,
            status: 'running',
            startedAt: jobStartMs
          }
        ]
      ]
    ]);
    const jobListeners = new Set();
    host.ctx.services.set('jobs', {
      events: {
        subscribe: (_filter, listener) => {
          jobListeners.add(listener);
          return () => jobListeners.delete(listener);
        }
      },
      list: (owner) => (owner ? [...(jobsByOwner.get(owner) ?? [])] : [])
    });

    const reproSess = host.ensureSession(sid, { cwd: repoDir, initialStatus: 'idle', summaryRunning: false });
    reproSess.pushEventSilent('turn/start', { turn: 2 }, { time: jobStartMs - 10_000 });
    reproSess.pushEventSilent('step/start', { turn: 2, step: 56 }, { time: jobStartMs });
    reproSess.pushEventSilent('step/start', { turn: 2, step: 57 }, { time: jobStartMs + 180_000 });
    reproSess.pushEventSilent('tool/call', { turn: 2, step: 57, name: 'pwsh' }, { time: jobStartMs + 185_000 });
    reproSess.pushEventSilent('assistant/message', { message: { content: [{ type: 'text', text: '已完成提交' }] } }, { time: jobStartMs + 280_000 });
    reproSess.pushEventSilent('turn/end', { turn: 2, reason: { kind: 'completed' } }, { time: jobStartMs + 290_000 });

    // Also create a second desk with a GENUINELY active subagent started 5 minutes ago to verify timer continuity on reload
    const activeSid = 'desk-active-child-repro';
    const activeChildSid = 'sub-active-5m';
    const activeStartMs = now - 5 * 60_000;
    const activeSess = host.ensureSession(activeSid, { cwd: repoDir, initialStatus: 'idle', summaryRunning: false });
    activeSess.pushEventSilent('turn/start', { turn: 1 }, { time: activeStartMs });
    activeSess.pushEventSilent('turn/end', { turn: 1, reason: { kind: 'completed' } }, { time: activeStartMs + 5_000 });
    host.ensureSession(activeChildSid, {
      cwd: repoDir,
      origin: 'subagent',
      parentSession: activeSid,
      initialStatus: 'running',
      summaryRunning: true
    });
    store.trackDispatchedSession(archiveId, activeSid, 'desk', '真实活跃子任务续表验证');
    store.setSessionChildActivity(archiveId, activeSid, {
      activeSubagents: 1,
      activeJobs: 0,
      waitingForChildren: true,
      activeRuns: [
        {
          runId: `live:${activeChildSid}`,
          kind: 'subagent',
          childId: activeChildSid,
          parentSessionId: activeSid,
          rootSessionId: activeSid,
          local: true,
          depth: 1,
          startedAtMs: activeStartMs,
          lastActivityAtMs: now - 10_000
        }
      ],
      updatedAt: new Date(now - 10_000).toISOString()
    });

    const worktreeOrch = new pkg.WorktreeOrchestrator(host.ctx, store);
    const contextGov = new pkg.ContextGovernor(host.ctx, store);
    const hub = new pkg.RuntimeHub(host.ctx, store, worktreeOrch, contextGov, new pkg.PmDispatchWaitGuard(store));
    const reports5 = [];
    hub.setWorkerSettledHandler(async (p) => reports5.push(p));

    const detach = hub.attachHostEvents();
    await hub.waitForLiveHydration(2000);
    await hub.reconcileSessionLifecyclesAsync({ trigger: 'startup' });

    const snap = hub.buildSnapshot();
    const reproTask = snap.tasks.find((t) => t.id === sid);
    assert.equal(
      hub.getChildActivityTracker().hasBlockingActivity(sid),
      false,
      'Lingering pwsh job on already-settled/merged desk must NOT block after hot-reload'
    );
    assert.notEqual(
      reproTask?.status,
      'running',
      `Settled desk with lingering pwsh job must NOT show [running] after hot-reload, got ${reproTask?.status}`
    );
    assert.equal(
      reproTask?.timer?.runningSinceMs,
      undefined,
      'Settled desk must NOT start a fresh 00:00 timer on hot-reload'
    );
    assert.equal(
      store.getMetaByArchiveId(archiveId).sessionChildActivities?.[sid],
      undefined,
      'Stale sessionChildActivities entry must be pruned from meta.json'
    );

    // Real active child desk MUST keep running AND anchor timer near activeStartMs (~5m ago), NOT 00:00!
    const activeTask = snap.tasks.find((t) => t.id === activeSid);
    assert.equal(activeTask?.status, 'running', 'Desk with genuinely active local subagent must stay running');
    assert(
      activeTask?.timer?.startedAtMs !== undefined && activeTask.timer.startedAtMs <= now - 4 * 60_000,
      `Active child desk timer must rehydrate to original start (~5m ago), not reset to 00:00; got startedAtMs=${activeTask?.timer?.startedAtMs} vs now=${now}`
    );

    // 5B. Live mid-turn timed-out pwsh job followed by recovery step + turn/end -> settles immediately without hanging!
    const sidLive = 'desk-live-timeout-job';
    const liveSess = host.ensureSession(sidLive, { cwd: repoDir, initialStatus: 'running', summaryRunning: true });
    store.trackDispatchedSession(archiveId, sidLive, 'desk', '运行中超时后台命令恢复');
    const t0 = Date.now() - 20_000;
    liveSess.pushEvent('turn/start', { turn: 1 }, { time: t0 });
    host.ctx.emit('api-session/status', sidLive, true);
    const hungJob = {
      id: 'pwsh-hung-live',
      kind: 'pwsh',
      label: 'pnpm verify',
      owner: sidLive,
      status: 'running',
      startedAt: t0 + 1_000
    };
    jobsByOwner.set(sidLive, [hungJob]);
    for (const fn of jobListeners) fn({ type: 'registered', job: hungJob });

    // Worker recovers in a later step, calls tool, finishes turn cleanly while pwsh-hung-live never settled
    liveSess.pushEvent('step/start', { turn: 1, step: 2 }, { time: t0 + 5_000 });
    liveSess.pushEvent('tool/call', { turn: 1, step: 2, name: 'pwsh' }, { time: t0 + 6_000 });
    liveSess.pushEvent('assistant/message', { message: { content: [{ type: 'text', text: '绕过超时命令并已完成交付' }] } }, { time: t0 + 10_000 });
    liveSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, { time: t0 + 11_000 });
    host.setAgentStatus(sidLive, 'idle');
    host.setSummaryRunning(sidLive, false);
    host.ctx.emit('api-session/status', sidLive, false);

    await waitFor(() => reports5.some((r) => r.sessionId === sidLive), 2000);
    const liveTask = hub.buildSnapshot().tasks.find((t) => t.id === sidLive);
    assert.equal(liveTask?.status, 'done', `Desk recovered past timed-out job must settle to done immediately, got ${liveTask?.status}`);
    assert.equal(hub.getChildActivityTracker().hasBlockingActivity(sidLive), false);

    // 5C. Explicit `detached` job event immediately releases blocking state
    const sidDet = 'desk-detached-job';
    host.ensureSession(sidDet, { cwd: repoDir, initialStatus: 'running', summaryRunning: true });
    const detJob = {
      id: 'pwsh-detached-1',
      kind: 'pwsh',
      label: 'dev server',
      owner: sidDet,
      status: 'running',
      startedAt: Date.now()
    };
    jobsByOwner.set(sidDet, [detJob]);
    for (const fn of jobListeners) fn({ type: 'registered', job: detJob });
    assert.equal(hub.getChildActivityTracker().hasBlockingActivity(sidDet), true);
    for (const fn of jobListeners) fn({ type: 'detached', job: detJob });
    assert.equal(
      hub.getChildActivityTracker().hasBlockingActivity(sidDet),
      false,
      'Detached background job event must immediately stop blocking parent desk'
    );

    detach();
    console.log('[PASS] 5. Exact session-c4285969 lingering pwsh job hot-reload fix, mid-turn recovery, detached job & active-child timer continuity verified');
  } finally {
    safeRm(tmpRoot);
  }
}

console.log('\n[ALL PASS] Engine lifecycle reconciliation, idempotent backfill & auto-merge hardening tests passed!');
