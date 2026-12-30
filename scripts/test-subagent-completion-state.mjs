import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distMod = await import(pathToFileURL(path.resolve(process.cwd(), 'dist/index.js')).href);
const synthesisMod = await import(pathToFileURL(path.resolve(process.cwd(), 'dist/client/task-synthesis.js')).href);

const {
  PmStore,
  WorktreeOrchestrator,
  ContextGovernor,
  PmDispatchWaitGuard,
  RuntimeHub,
  OutputTruncationGovernor,
  OfficeTaskSchema,
  QuickQaSessionSchema,
  PmMetaSchema,
  StudioSnapshotSchema,
  SessionChildActivitySchema,
  assertValidContract,
  computeSessionDebts
} = distMod;
const { synthesizeDeskTasks } = synthesisMod;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createFakeHostEnv({ workspaceId = 'ws-sub', workspaceName = 'SubagentDemo', workspacePath }) {
  const listeners = new Map();
  const jobListeners = new Set();
  const sessions = new Map();
  const agents = new Map();
  const jobsByOwner = new Map();
  const descendantsByRoot = new Map();
  const workspaceSessions = [];
  const nextSeqBySession = new Map();
  const worktreeStateBySession = new Map();
  const promptCalls = [];

  const ctx = {
    services: new Map(),
    get(name) {
      return this.services.get(name);
    },
    on(event, listener) {
      let arr = listeners.get(event);
      if (!arr) {
        arr = [];
        listeners.set(event, arr);
      }
      arr.push(listener);
      return () => {
        const idx = arr.indexOf(listener);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
    effect(fn) {
      const cleanup = fn();
      return () => {
        if (typeof cleanup === 'function') cleanup();
      };
    },
    emit(event, ...args) {
      const arr = listeners.get(event) ?? [];
      for (const fn of [...arr]) {
        fn(...args);
      }
    }
  };

  function ensureSession(sessionId, opts = {}) {
    if (sessions.has(sessionId)) return sessions.get(sessionId);
    const events = [];
    const sess = {
      id: sessionId,
      header: {
        id: sessionId,
        cwd: opts.cwd ?? workspacePath,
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
        const ev = { type, seq, time: extra.time ?? Date.now(), data, ...extra };
        events.push(ev);
        ctx.emit('session/event', sess, ev);
        return ev;
      },
      pushEventSilent(type, data, extra = {}) {
        const seq = nextSeqBySession.get(sessionId) ?? 0;
        nextSeqBySession.set(sessionId, seq + 1);
        const ev = { type, seq, time: extra.time ?? Date.now(), data, ...extra };
        events.push(ev);
        return ev;
      }
    };
    sessions.set(sessionId, sess);
    if (!opts.origin && !workspaceSessions.includes(sessionId)) {
      workspaceSessions.push(sessionId);
    }

    const agent = {
      id: sessionId,
      session: sess,
      status: opts.initialStatus ?? 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      followup(msg) {
        this.inbox.nextTurn.push(msg);
      }
    };
    agents.set(sessionId, agent);
    return sess;
  }

  function removeAgent(sessionId) {
    agents.delete(sessionId);
  }

  function setAgentStatus(sessionId, status) {
    const agent = agents.get(sessionId);
    if (agent) agent.status = status;
  }

  function emitJobEvent(event) {
    if (event.job && event.job.owner) {
      let arr = jobsByOwner.get(event.job.owner);
      if (!arr) {
        arr = [];
        jobsByOwner.set(event.job.owner, arr);
      }
      const idx = arr.findIndex((j) => j.id === event.job.id);
      if (event.type === 'removed') {
        if (idx >= 0) arr.splice(idx, 1);
      } else if (idx >= 0) {
        arr[idx] = event.job;
      } else {
        arr.push(event.job);
      }
    }
    for (const fn of [...jobListeners]) {
      fn(event);
    }
  }

  ctx.services.set('sessions', {
    get: (id) => sessions.get(id),
    list: () => [...sessions.values()],
    flush: async () => true
  });

  ctx.services.set('agents', {
    get: (id) => agents.get(id),
    list: () => [...agents.values()]
  });

  ctx.services.set('subagents', {
    rootOf(caller) {
      let cur = caller;
      const seen = new Set();
      while (cur?.session?.header?.origin === 'subagent' && cur.session.header.parentSession) {
        const pid = cur.session.header.parentSession;
        if (seen.has(pid)) break;
        seen.add(pid);
        const parentAgent = agents.get(pid);
        if (!parentAgent) break;
        cur = parentAgent;
      }
      return cur;
    },
    async listDescendants(rootId) {
      return descendantsByRoot.get(rootId) ?? [];
    }
  });

  ctx.services.set('jobs', {
    events: {
      subscribe(_filter, listener) {
        jobListeners.add(listener);
        return () => jobListeners.delete(listener);
      }
    },
    list(owner) {
      return owner ? [...(jobsByOwner.get(owner) ?? [])] : [];
    }
  });

  ctx.services.set('sessionController', {
    async list() {
      return [...sessions.values()].map((s) => ({
        sessionId: s.id,
        id: s.id,
        running: agents.get(s.id)?.status === 'running',
        blank: false,
        archived: false,
        updatedAt: Date.now(),
        createdAt: Date.now() - 10_000,
        ...(s.header.origin ? { origin: s.header.origin } : {}),
        ...(s.header.parentSession ? { parentSession: s.header.parentSession } : {})
      }));
    },
    async prompt(req) {
      promptCalls.push(req);
      return { ok: true };
    }
  });

  ctx.services.set('workspaceRegistry', {
    environments: {
      mainDirectory: () => workspacePath
    },
    list: () => [
      {
        id: workspaceId,
        defaultEnvironmentId: 'env-1',
        title: workspaceName,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        sessionIds: [...workspaceSessions]
      }
    ],
    get: (id) =>
      id === workspaceId
        ? {
            id: workspaceId,
            defaultEnvironmentId: 'env-1',
            title: workspaceName,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            sessionIds: [...workspaceSessions]
          }
        : undefined,
    resolveBySession: (sid) =>
      workspaceSessions.includes(sid)
        ? {
            id: workspaceId,
            defaultEnvironmentId: 'env-1',
            title: workspaceName,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            sessionIds: [...workspaceSessions]
          }
        : undefined
  });

  ctx.services.set('worktrees', {
    sessionState: (sess) => worktreeStateBySession.get(sess.id)
  });

  return {
    ctx,
    sessions,
    agents,
    jobsByOwner,
    descendantsByRoot,
    worktreeStateBySession,
    promptCalls,
    ensureSession,
    removeAgent,
    setAgentStatus,
    emitJobEvent
  };
}

function createHub(env, store, opts = {}) {
  const worktrees = new WorktreeOrchestrator(env.ctx, store);
  const contextGov = new ContextGovernor(env.ctx);
  const waitGuard = new PmDispatchWaitGuard(store);
  const truncGov = new OutputTruncationGovernor(store, { debounceMs: 25 });
  const hub = new RuntimeHub(
    env.ctx,
    store,
    worktrees,
    contextGov,
    waitGuard,
    undefined,
    undefined,
    truncGov,
    {
      wakeGraceMs: opts.wakeGraceMs ?? 80,
      localMissingGraceMs: opts.localMissingGraceMs ?? 50,
      orphanInactivityMs: opts.orphanInactivityMs ?? 200,
      orphanPausedMs: opts.orphanPausedMs ?? 400,
      reconcileIntervalMs: 0,
      ...(opts.now ? { now: opts.now } : {})
    }
  );
  const reports = [];
  hub.setWorkerSettledHandler(async (payload) => {
    reports.push(payload);
    store.markDispatchedSessionReported(payload.archiveId, payload.sessionId, -1);
  });
  const detach = hub.attachHostEvents();
  return { hub, worktrees, reports, detach };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-state-test-'));

try {
  // =========================================================================
  // 1. Parent turn/end + subagent running -> stays running, no settle, no PM
  //    report, read rejected (409), archive protected; then subagent finishes,
  //    parent wakes for Turn 2 and finishes -> settles & reports ONCE with Turn 2 reply.
  // =========================================================================
  {
    const dshHome = path.join(tmpRoot, 't1-home');
    const wsPath = path.join(tmpRoot, 't1-repo');
    fs.mkdirSync(wsPath, { recursive: true });
    const store = new PmStore(dshHome);
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-1', name: 'DSHProductManager', path: wsPath });
    const env = createFakeHostEnv({ workspaceId: 'ws-1', workspaceName: 'DSHProductManager', workspacePath: wsPath });
    const { hub, reports, detach } = createHub(env, store);

    const parentSid = 'sess-parent-1';
    const childSid = 'sess-child-1';
    const parentSess = env.ensureSession(parentSid);
    env.ensureSession(childSid, { origin: 'subagent', parentSession: parentSid, initialStatus: 'running' });

    store.trackDispatchedSession(bundle.meta.archiveId, parentSid, 'desk', '主工位任务');

    // Turn 1 starts
    env.setAgentStatus(parentSid, 'running');
    env.ctx.emit('agent/status', { agent: { id: parentSid }, status: 'running' });
    env.ctx.emit('api-session/status', parentSid, true);
    parentSess.pushEvent('turn/start', { turn: 1 });

    // Subagent starts
    env.ctx.emit('subagent/start', {
      runId: 'run-1',
      provider: 'spawn',
      parentSessionId: parentSid,
      id: childSid,
      local: true
    });

    // Parent ends Turn 1 while subagent is still running
    parentSess.pushEvent('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '已派发子 Agent，等待结果...' }] }
    });
    parentSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(parentSid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: parentSid }, status: 'idle' });
    env.ctx.emit('api-session/status', parentSid, false);

    await sleep(140);

    // Assertions while child is still running
    const snap1 = hub.buildSnapshot();
    const task1 = snap1.tasks.find((t) => t.id === parentSid);
    assert.ok(task1, 'Parent task must remain visible in snapshot');
    assert.equal(task1.status, 'running', 'Parent task MUST stay running while subagent runs');
    assert.equal(task1.read, undefined, 'Parent task MUST NOT be marked read');
    assert.equal(task1.subagents, 1, 'Parent task must expose active subagent count');
    assert.equal(task1.childActivity?.waitingForChildren, true);
    assert.match(task1.progress, /子 Agent 运行中/);
    assert.ok(task1.timer?.runningSinceMs !== undefined, 'Worker timer must keep ticking while subagent runs');
    assert.equal(reports.length, 0, 'MUST NOT auto-report premature half-answer to PM');

    // Read mark MUST be rejected with HTTP 409
    const readRes = await hub.markTaskRead('pm-ws-1', parentSid);
    assert.equal(readRes.ok, false);
    assert.equal(readRes.statusCode, 409);
    assert.match(readRes.error ?? '', /子 Agent/);

    // Merge card / worktree branch MUST remain in-progress while subagent runs
    store.upsertReadyWorktree(bundle.meta.archiveId, {
      branch: 'pm/subagent-branch',
      worktreePath: path.join(wsPath, '.agents', 'worktrees', 'pm', 'subagent-branch'),
      baseBranch: 'main',
      titles: ['主工位任务'],
      changedFiles: 2,
      conflicts: 0,
      testsPassed: true,
      sourceSessionId: parentSid,
      status: 'pending',
      updatedAt: new Date().toISOString()
    });
    assert.equal(
      hub.isBranchInProgress('ws-1', 'pm/subagent-branch'),
      true,
      'Worktree branch MUST remain inProgress while parent has active subagents'
    );
    const snapWithCard = hub.buildSnapshot();
    const pendingCard = snapWithCard.leaders[0]?.readyWorktrees?.find((c) => c.branch === 'pm/subagent-branch');
    assert.equal(pendingCard?.inProgress, true, 'Acceptance card MUST show inProgress=true while subagent runs');

    // Archive protection MUST hold
    const provider = hub.createWorkspaceStateProvider();
    const rtView = provider.getSessionRuntimeView(bundle.meta.archiveId, parentSid);
    assert.ok(rtView);
    assert.equal(rtView.running, true, 'Archive runtime view must treat session as running');
    assert.equal(rtView.completed, false, 'Archive runtime view must NOT treat session as completed');
    const debts = computeSessionDebts(store.getMetaByArchiveId(bundle.meta.archiveId), rtView, true);
    assert.ok(debts.includes('running'), 'Session must hold running debt preventing archive');

    // Subagent finishes -> enters brief awaitingParentWake window, does NOT prematurely report Turn 1!
    env.setAgentStatus(childSid, 'idle');
    env.ctx.emit('subagent/end', {
      runId: 'run-1',
      provider: 'spawn',
      parentSessionId: parentSid,
      id: childSid,
      local: true,
      stopReason: 'completed'
    });
    assert.equal(reports.length, 0, 'MUST NOT immediately report Turn 1 before parent wakes to summarize');
    assert.equal(hub.buildSnapshot().tasks.find((t) => t.id === parentSid)?.status, 'running');

    // Parent wakes within grace window for Turn 2 and delivers final synthesized answer
    await sleep(25);
    env.setAgentStatus(parentSid, 'running');
    env.ctx.emit('agent/status', { agent: { id: parentSid }, status: 'running' });
    env.ctx.emit('api-session/status', parentSid, true);
    parentSess.pushEvent('turn/start', { turn: 2 });
    parentSess.pushEvent('assistant/message', {
      turn: 2,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '全部子任务完成，最终汇总结论：修复已验证通过。' }] }
    });
    parentSess.pushEvent('turn/end', { turn: 2, reason: { kind: 'completed' } });
    env.setAgentStatus(parentSid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: parentSid }, status: 'idle' });
    env.ctx.emit('api-session/status', parentSid, false);

    await sleep(140);

    const snap2 = hub.buildSnapshot();
    const task2 = snap2.tasks.find((t) => t.id === parentSid);
    assert.equal(task2?.status, 'done', 'Parent must settle to done after all children + final Turn 2 complete');
    assert.equal(task2?.subagents, 0);
    assert.equal(reports.length, 1, 'PM auto-feedback MUST fire exactly once');
    assert.match(reports[0].outputText, /最终汇总结论/);
    assert.match(reports[0].childActivitySummary ?? '', /完成 1 个/);

    detach();
    console.log('[PASS] 1. Parent turn/end + active subagent -> stays running -> wakes Turn 2 -> settles once');
  }

  // =========================================================================
  // 2. Multi-level nested subagents (Root -> B -> C, B ends before C!) +
  //    child paused (awaiting confirmation) + Quick QA with active subagent
  // =========================================================================
  {
    const dshHome = path.join(tmpRoot, 't2-home');
    const wsPath = path.join(tmpRoot, 't2-repo');
    fs.mkdirSync(wsPath, { recursive: true });
    const store = new PmStore(dshHome);
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-2', name: 'NestedDemo', path: wsPath });
    const env = createFakeHostEnv({ workspaceId: 'ws-2', workspaceName: 'NestedDemo', workspacePath: wsPath });
    const { hub, reports, detach } = createHub(env, store);

    const rootSid = 'sess-root-2';
    const childB = 'sess-child-b';
    const grandC = 'sess-grand-c';
    const rootSess = env.ensureSession(rootSid);
    env.ensureSession(childB, { origin: 'subagent', parentSession: rootSid, initialStatus: 'running' });
    env.ensureSession(grandC, { origin: 'subagent', parentSession: childB, initialStatus: 'running' });

    store.trackDispatchedSession(bundle.meta.archiveId, rootSid, 'desk', '多级嵌套任务');

    env.setAgentStatus(rootSid, 'running');
    env.ctx.emit('agent/status', { agent: { id: rootSid }, status: 'running' });
    env.ctx.emit('subagent/start', { runId: 'r-b', parentSessionId: rootSid, id: childB, local: true });
    env.ctx.emit('subagent/start', { runId: 'r-c', parentSessionId: childB, id: grandC, local: true });

    // Root ends Turn 1
    rootSess.pushEvent('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '已派发嵌套子 Agent B 与 C 执行分析。' }] }
    });
    rootSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(rootSid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: rootSid }, status: 'idle' });

    let task = hub.buildSnapshot().tasks.find((t) => t.id === rootSid);
    assert.equal(task?.status, 'running');
    assert.equal(task?.subagents, 2, 'Root must count both direct child B and nested grandchild C');

    // Grandchild C pauses awaiting user approval
    env.ctx.emit('agent/paused', { agent: { id: grandC } });
    task = hub.buildSnapshot().tasks.find((t) => t.id === rootSid);
    assert.equal(task?.status, 'running');
    assert.equal(task?.childActivity?.pausedSubagents, 1);
    assert.match(task?.progress ?? '', /待确认/);

    env.ctx.emit('agent/resumed', { agent: { id: grandC } });
    // Direct child B ends BEFORE grandchild C finishes!
    env.setAgentStatus(childB, 'idle');
    env.ctx.emit('subagent/end', { runId: 'r-b', parentSessionId: rootSid, id: childB, local: true, stopReason: 'completed' });

    await sleep(130);
    task = hub.buildSnapshot().tasks.find((t) => t.id === rootSid);
    assert.equal(task?.status, 'running', 'Root MUST stay running while grandchild C is still running');
    assert.equal(task?.subagents, 1);
    assert.equal(reports.length, 0);

    // Grandchild C finishes, parent stays idle (e.g. caller delivery) -> settles ONCE after wake grace
    env.setAgentStatus(grandC, 'idle');
    env.ctx.emit('subagent/end', { runId: 'r-c', parentSessionId: childB, id: grandC, local: true, stopReason: 'completed' });
    await sleep(140);

    task = hub.buildSnapshot().tasks.find((t) => t.id === rootSid);
    assert.equal(task?.status, 'done');
    assert.equal(reports.length, 1);
    assert.match(reports[0].childActivitySummary ?? '', /完成 2 个/);

    // Quick QA with active subagent also stays running
    const qaSid = 'sess-qa-2';
    const qaChild = 'sess-qa-child-2';
    const qaSess = env.ensureSession(qaSid);
    env.ensureSession(qaChild, { origin: 'subagent', parentSession: qaSid, initialStatus: 'running' });
    store.upsertQuickQa(bundle.meta.archiveId, qaSid, {
      sessionId: qaSid,
      title: '只读调研',
      updatedAt: new Date().toISOString(),
      status: 'running',
      logs: []
    });
    store.trackDispatchedSession(bundle.meta.archiveId, qaSid, 'qa', '只读调研');
    env.setAgentStatus(qaSid, 'running');
    env.ctx.emit('agent/status', { agent: { id: qaSid }, status: 'running' });
    env.ctx.emit('subagent/start', { runId: 'r-qa', parentSessionId: qaSid, id: qaChild, local: true });
    qaSess.pushEvent('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '只读调研结论汇总完成。' }] }
    });
    qaSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(qaSid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: qaSid }, status: 'idle' });
    await sleep(120);

    const leaderQa = hub.buildSnapshot().leaders[0].quickQas?.find((q) => q.sessionId === qaSid);
    assert.equal(leaderQa?.status, 'running', 'Quick QA MUST stay running while its subagent runs');
    assert.equal(leaderQa?.subagents, 1);
    assert.equal(reports.length, 1, 'Quick QA MUST NOT auto-report while subagent runs');

    env.setAgentStatus(qaChild, 'idle');
    env.ctx.emit('subagent/end', { runId: 'r-qa', parentSessionId: qaSid, id: qaChild, local: true, stopReason: 'completed' });
    await sleep(140);
    assert.equal(reports.length, 2, 'Quick QA settles once after subagent completes');

    detach();
    console.log('[PASS] 2. Nested subagents (A->B->C), paused child, and Quick QA active subagent');
  }

  // =========================================================================
  // 3. Subagent error / abort & background jobs -> real terminal state (error),
  //    not done, PM notified of error; normal session with no subagents unaffected.
  // =========================================================================
  {
    const dshHome = path.join(tmpRoot, 't3-home');
    const wsPath = path.join(tmpRoot, 't3-repo');
    fs.mkdirSync(wsPath, { recursive: true });
    const store = new PmStore(dshHome);
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-3', name: 'ErrAndJobDemo', path: wsPath });
    const env = createFakeHostEnv({ workspaceId: 'ws-3', workspaceName: 'ErrAndJobDemo', workspacePath: wsPath });
    const { hub, reports, detach } = createHub(env, store);

    // 3a. Subagent error while parent idle -> marks error & notifies PM with errorMsg
    const errParent = 'sess-err-parent';
    const errChild = 'sess-err-child';
    const errSess = env.ensureSession(errParent);
    env.ensureSession(errChild, { origin: 'subagent', parentSession: errParent, initialStatus: 'running' });
    store.trackDispatchedSession(bundle.meta.archiveId, errParent, 'desk', '子任务失败用例');
    env.setAgentStatus(errParent, 'running');
    env.ctx.emit('agent/status', { agent: { id: errParent }, status: 'running' });
    env.ctx.emit('subagent/start', { runId: 'r-err', parentSessionId: errParent, id: errChild, local: true });
    errSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(errParent, 'idle');
    env.ctx.emit('agent/status', { agent: { id: errParent }, status: 'idle' });
    env.setAgentStatus(errChild, 'idle');
    env.ctx.emit('subagent/end', { runId: 'r-err', parentSessionId: errParent, id: errChild, local: true, stopReason: 'error' });

    await sleep(140);
    const errTask = hub.buildSnapshot().tasks.find((t) => t.id === errParent);
    assert.equal(errTask?.status, 'error', 'Failed subagent MUST mark parent as error, never done');
    assert.equal(reports.length, 1);
    assert.ok(reports[0].errorMsg, 'PM must receive explicit errorMsg on child failure');

    // 3b. Background job keeps parent running until job finishes
    const jobParent = 'sess-job-parent';
    const jobSess = env.ensureSession(jobParent);
    store.trackDispatchedSession(bundle.meta.archiveId, jobParent, 'desk', '后台构建任务');
    env.setAgentStatus(jobParent, 'running');
    env.ctx.emit('agent/status', { agent: { id: jobParent }, status: 'running' });
    env.emitJobEvent({
      type: 'registered',
      job: { id: 'bash-1', kind: 'bash', label: 'pnpm test', owner: jobParent, status: 'running', startedAt: Date.now() }
    });
    jobSess.pushEvent('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '后台测试任务已启动并执行完成。' }] }
    });
    jobSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(jobParent, 'idle');
    env.ctx.emit('agent/status', { agent: { id: jobParent }, status: 'idle' });
    await sleep(120);

    let jobTask = hub.buildSnapshot().tasks.find((t) => t.id === jobParent);
    assert.equal(jobTask?.status, 'running', 'Background job MUST keep parent running');
    assert.equal(jobTask?.childActivity?.activeJobs, 1);
    assert.equal(reports.length, 1);

    env.emitJobEvent({
      type: 'settled',
      cause: 'producer',
      awaited: false,
      job: { id: 'bash-1', kind: 'bash', label: 'pnpm test', owner: jobParent, status: 'completed', startedAt: Date.now() - 500, finishedAt: Date.now() }
    });
    await sleep(140);
    jobTask = hub.buildSnapshot().tasks.find((t) => t.id === jobParent);
    assert.equal(jobTask?.status, 'done');
    assert.equal(reports.length, 2);

    // 3c. Normal parent with NO subagents -> settles immediately with zero regression
    const normalSid = 'sess-normal-3';
    const normalSess = env.ensureSession(normalSid);
    store.trackDispatchedSession(bundle.meta.archiveId, normalSid, 'desk', '普通无子任务');
    env.setAgentStatus(normalSid, 'running');
    env.ctx.emit('agent/status', { agent: { id: normalSid }, status: 'running' });
    normalSess.pushEvent('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '普通任务完成。' }] }
    });
    normalSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(normalSid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: normalSid }, status: 'idle' });
    await sleep(60);

    const normalTask = hub.buildSnapshot().tasks.find((t) => t.id === normalSid);
    assert.equal(normalTask?.status, 'done', 'Normal task without subagents must settle immediately');
    assert.equal(reports.length, 3);

    detach();
    console.log('[PASS] 3. Subagent error/abort, background jobs, and normal no-subagent regression');
  }

  // =========================================================================
  // 4. Restart / hot-reload recovery + orphan reconciliation + session cleanup
  // =========================================================================
  {
    const dshHome = path.join(tmpRoot, 't4-home');
    const wsPath = path.join(tmpRoot, 't4-repo');
    fs.mkdirSync(wsPath, { recursive: true });
    let fakeNow = Date.now();
    const store1 = new PmStore(dshHome);
    const bundle = store1.ensureProjectArchive({ workspaceId: 'ws-4', name: 'ReloadDemo', path: wsPath });
    const env = createFakeHostEnv({ workspaceId: 'ws-4', workspaceName: 'ReloadDemo', workspacePath: wsPath });
    const h1 = createHub(env, store1, { now: () => fakeNow });

    const rootSid = 'sess-reload-parent';
    const localChild = 'sess-reload-local-child';
    const extChild = 'sess-reload-ext-child';
    const rootSess = env.ensureSession(rootSid);
    env.ensureSession(localChild, { origin: 'subagent', parentSession: rootSid, initialStatus: 'running' });
    env.descendantsByRoot.set(rootSid, [
      { kind: 'child', id: localChild, parentId: rootSid, depth: 1, activity: 'running', mode: 'continuable' },
      { kind: 'child', id: extChild, parentId: rootSid, depth: 1, activity: 'running', mode: 'external' }
    ]);

    store1.trackDispatchedSession(bundle.meta.archiveId, rootSid, 'desk', '热重载恢复任务');
    env.setAgentStatus(rootSid, 'running');
    env.ctx.emit('agent/status', { agent: { id: rootSid }, status: 'running' });
    env.ctx.emit('subagent/start', { runId: 'r-loc', parentSessionId: rootSid, id: localChild, local: true });
    env.ctx.emit('subagent/start', { runId: 'r-ext', parentSessionId: rootSid, id: extChild, local: false });
    rootSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(rootSid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: rootSid }, status: 'idle' });

    // Confirm persisted in meta.json
    const savedMeta = store1.getMetaByArchiveId(bundle.meta.archiveId);
    assert.ok(savedMeta?.sessionChildActivities?.[rootSid], 'Child activity MUST be persisted to PmMeta');
    assert.equal(savedMeta.sessionChildActivities[rootSid].activeSubagents, 2);

    // Simulate plugin hot reload / restart with brand new PmStore & RuntimeHub!
    h1.detach();
    const store2 = new PmStore(dshHome);
    const h2 = createHub(env, store2, { now: () => fakeNow });
    await sleep(60);

    const reloadedTask = h2.hub.buildSnapshot().tasks.find((t) => t.id === rootSid);
    assert.equal(reloadedTask?.status, 'running', 'Reloaded hub MUST recover running child activity and NEVER mis-mark done');
    assert.equal(reloadedTask?.subagents, 2);
    assert.equal(h2.reports.length, 0, 'Reload MUST NOT trigger duplicate or premature feedback');

    // Simulate local agent crash/disappearance AND external child inactivity timeout (orphan reclamation)
    env.removeAgent(localChild);
    env.descendantsByRoot.set(rootSid, [
      { kind: 'child', id: localChild, parentId: rootSid, depth: 1, activity: 'inactive', mode: 'continuable' },
      { kind: 'child', id: extChild, parentId: rootSid, depth: 1, activity: 'inactive', mode: 'external' }
    ]);
    fakeNow += 500;
    const reconciled = await h2.hub.getChildActivityTracker().reconcileStaleRuns(fakeNow);
    assert.equal(reconciled, 2, 'Both missing local child and timed-out external child must be reconciled');
    await sleep(30);

    const afterOrphan = h2.hub.buildSnapshot().tasks.find((t) => t.id === rootSid);
    assert.equal(afterOrphan?.status, 'error', 'Orphaned children must settle conservatively as error, not stuck running or silent done');
    assert.equal(h2.reports.length, 1);
    assert.match(h2.reports[0].errorMsg ?? '', /失联|孤儿|不存在|无活动/);

    // Verify cleanup on session archive/delete
    env.ctx.emit('subagent/start', { runId: 'r-clean', parentSessionId: rootSid, id: 'sess-clean-child', local: false });
    assert.equal(h2.hub.getChildActivityTracker().hasBlockingActivity(rootSid), true);
    env.ctx.emit('workspace/session-archived', { sessionId: rootSid });
    assert.equal(h2.hub.getChildActivityTracker().hasBlockingActivity(rootSid), false);

    h2.detach();
    console.log('[PASS] 4. Restart/hot-reload recovery, orphan reconciliation, and archive cleanup');
  }

  // =========================================================================
  // 5. Interaction with max-tokens output truncation (never bypassed!)
  // =========================================================================
  {
    const dshHome = path.join(tmpRoot, 't5-home');
    const wsPath = path.join(tmpRoot, 't5-repo');
    fs.mkdirSync(wsPath, { recursive: true });
    const store = new PmStore(dshHome);
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-5', name: 'TruncSubDemo', path: wsPath });
    const env = createFakeHostEnv({ workspaceId: 'ws-5', workspaceName: 'TruncSubDemo', workspacePath: wsPath });
    const { hub, reports, detach } = createHub(env, store);

    const sid = 'sess-trunc-sub';
    const childSid = 'sess-trunc-child';
    const sess = env.ensureSession(sid);
    env.ensureSession(childSid, { origin: 'subagent', parentSession: sid, initialStatus: 'running' });
    store.trackDispatchedSession(bundle.meta.archiveId, sid, 'desk', '截断与子Agent叠加');

    env.setAgentStatus(sid, 'running');
    env.ctx.emit('agent/status', { agent: { id: sid }, status: 'running' });
    env.ctx.emit('subagent/start', { runId: 'r-t', parentSessionId: sid, id: childSid, local: true });
    sess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(sid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: sid }, status: 'idle' });
    env.setAgentStatus(childSid, 'idle');
    env.ctx.emit('subagent/end', { runId: 'r-t', parentSessionId: sid, id: childSid, local: true, stopReason: 'completed' });

    // Parent wakes for Turn 2 and hits max-tokens truncation!
    await sleep(20);
    env.setAgentStatus(sid, 'running');
    env.ctx.emit('agent/status', { agent: { id: sid }, status: 'running' });
    sess.pushEvent('turn/start', { turn: 2 });
    sess.pushEvent('assistant/message', {
      turn: 2,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '长输出被截断了一半...' }] }
    });
    sess.pushEvent('turn/end', { turn: 2, reason: { kind: 'max-tokens' } });
    env.setAgentStatus(sid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: sid }, status: 'idle' });

    await sleep(100);
    const t = hub.buildSnapshot().tasks.find((item) => item.id === sid);
    assert.equal(t?.status, 'running', 'max-tokens auto-continuation MUST stay running and NEVER be bypassed');
    assert.equal(t?.truncation?.phase, 'continuing');
    assert.equal(reports.length, 0, 'Truncated turn MUST NOT report completed');
    assert.ok(env.promptCalls.length >= 1, 'Auto-continuation prompt must have been dispatched');

    detach();
    console.log('[PASS] 5. max-tokens truncation auto-continuation preserved alongside subagent flow');
  }

  // =========================================================================
  // 6. Backwards compatibility with legacy snapshots & PmMeta + Client
  //    synthesizeDeskTasks (parent unread=true + active child -> running!) +
  //    35-session scale performance smoke check
  // =========================================================================
  {
    // Legacy OfficeTask / QuickQaSession / PmMeta without new fields MUST pass TypeBox validation
    assertValidContract(
      OfficeTaskSchema,
      { id: 'legacy-1', pmId: 'pm-1', status: 'done', subagents: 0, title: '旧工位', progress: '完成', logs: [] },
      'LegacyOfficeTask'
    );
    assertValidContract(
      QuickQaSessionSchema,
      { sessionId: 'qa-old', title: '旧调研', updatedAt: new Date().toISOString(), status: 'done', logs: [] },
      'LegacyQuickQa'
    );
    assertValidContract(
      SessionChildActivitySchema,
      { activeSubagents: 2, activeJobs: 1, waitingForChildren: true, updatedAt: new Date().toISOString() },
      'SessionChildActivity'
    );
    const legacyMeta = {
      archiveId: 'arch-old',
      workspaceId: 'ws-old',
      workspaceName: 'LegacyWS',
      lastPath: 'D:/LegacyWS',
      gitRemoteUrl: null,
      repoRootCommit: null,
      unboundAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      customRepoSources: [],
      excludedRepoSources: [],
      pendingNotes: [],
      readyWorktrees: [],
      readCompletedSessionIds: [],
      quickQa: null
    };
    assertValidContract(PmMetaSchema, legacyMeta, 'LegacyPmMeta');
    assertValidContract(
      StudioSnapshotSchema,
      {
        revision: 1,
        hostInstanceId: 'inst-1',
        serverTimeMs: Date.now(),
        dshVersion: '0.4.0-rc.2',
        globalPreferences: {
          isolation: 'worktree',
          mergePolicy: 'confirm',
          contextPolicy: 'auto',
          archivePolicy: 'rounds',
          reportStyle: 'urgent',
          pmRollover: 'day_and_ctx',
          pmToolPolicy: 'full_access',
          taskModel: { mode: 'follow_pm' }
        },
        availableModels: [],
        leaders: [],
        tasks: [],
        unboundArchives: []
      },
      'LegacySnapshot'
    );

    // Client synthesizeDeskTasks: DSH reports parent running=false & unread=true,
    // while nested grandchild C is running AND Host childActivity reports activeSubagents=2
    const synthesized = synthesizeDeskTasks({
      leaders: [
        {
          id: 'pm-ws-ui',
          workspaceId: 'ws-ui',
          name: 'DSHProductManager',
          short: 'ProductMgr',
          accent: '#38bdf8',
          quickQa: null,
          readCompletedSessionIds: ['sess-ui-parent'] // even if stale read id existed!
        }
      ],
      hostTasks: [
        {
          id: 'sess-ui-parent',
          pmId: 'pm-ws-ui',
          sessionId: 'sess-ui-parent',
          status: 'running',
          subagents: 2,
          title: '虚拟工作室修复',
          progress: '子 Agent 运行中（2 个）...',
          childActivity: {
            activeSubagents: 2,
            activeJobs: 0,
            waitingForChildren: true,
            updatedAt: new Date().toISOString()
          },
          logs: []
        }
      ],
      workspaces: {
        phase: 'ready',
        items: [{ workspaceId: 'ws-ui', sessionIds: ['sess-ui-parent'] }]
      },
      sessions: {
        phase: 'ready',
        byId: {
          'sess-ui-parent': { running: false, blank: false, title: '虚拟工作室修复' },
          'sess-ui-child': { running: false, blank: false, origin: 'subagent', parentId: 'sess-ui-parent' },
          'sess-ui-grand': { running: true, blank: false, origin: 'subagent', parentId: 'sess-ui-child' }
        }
      },
      statuses: {
        byId: {
          'sess-ui-parent': { running: false, unread: true, pending: false, failed: false }
        }
      },
      locallyReadIds: ['sess-ui-parent'],
      activeTarget: null
    });

    assert.equal(synthesized.length, 1);
    assert.equal(synthesized[0].status, 'running', 'Client synthesis MUST keep desk running when subagents active');
    assert.equal(synthesized[0].read, undefined, 'Client synthesis MUST NOT mark desk read while subagents run');
    assert.equal(synthesized[0].subagents, 2);
    assert.match(synthesized[0].progress, /子 Agent 运行中/);

    // Also verify client-only nested detection (even if hostTask wasn't received yet!)
    const clientOnlySynth = synthesizeDeskTasks({
      leaders: [
        {
          id: 'pm-ws-ui',
          workspaceId: 'ws-ui',
          name: 'DSHProductManager',
          short: 'ProductMgr',
          accent: '#38bdf8',
          quickQa: null
        }
      ],
      hostTasks: [],
      workspaces: {
        phase: 'ready',
        items: [{ workspaceId: 'ws-ui', sessionIds: ['sess-ui-parent'] }]
      },
      sessions: {
        phase: 'ready',
        byId: {
          'sess-ui-parent': { running: false, blank: false, title: '仅客户端感知嵌套子Agent' },
          'sess-ui-child': { running: false, blank: false, origin: 'subagent', parentId: 'sess-ui-parent' },
          'sess-ui-grand': { running: true, blank: false, origin: 'subagent', parentId: 'sess-ui-child' }
        }
      },
      statuses: {
        byId: {
          'sess-ui-parent': { running: false, unread: true, pending: false, failed: false }
        }
      },
      locallyReadIds: [],
      activeTarget: null
    });
    assert.equal(clientOnlySynth.length, 1);
    assert.equal(clientOnlySynth[0].status, 'running', 'Client nested ancestor walk must keep root running');
    assert.equal(clientOnlySynth[0].subagents, 1);

    // 35-session scale performance smoke check
    const perfHome = path.join(tmpRoot, 't6-perf-home');
    const perfWs = path.join(tmpRoot, 't6-perf-repo');
    fs.mkdirSync(perfWs, { recursive: true });
    const perfStore = new PmStore(perfHome);
    perfStore.ensureProjectArchive({ workspaceId: 'ws-perf', name: 'PerfWS', path: perfWs });
    const perfEnv = createFakeHostEnv({ workspaceId: 'ws-perf', workspaceName: 'PerfWS', workspacePath: perfWs });
    const perfHub = createHub(perfEnv, perfStore);
    const t0 = performance.now();
    for (let i = 0; i < 35; i += 1) {
      const pSid = `sess-perf-${i}`;
      const cSid = `sess-perf-child-${i}`;
      perfEnv.ensureSession(pSid);
      perfEnv.ensureSession(cSid, { origin: 'subagent', parentSession: pSid, initialStatus: 'running' });
      perfEnv.ctx.emit('subagent/start', { runId: `rp-${i}`, parentSessionId: pSid, id: cSid, local: true });
    }
    const perfSnap = perfHub.hub.buildSnapshot();
    const elapsedMs = performance.now() - t0;
    assert.equal(perfSnap.tasks.filter((x) => x.status === 'running').length, 35);
    assert.ok(elapsedMs < 1500, `35-session incremental tracking & snapshot took ${elapsedMs.toFixed(1)}ms`);
    perfHub.detach();
    console.log(`[PASS] 6. Legacy compat, client synthesis UI state, and 35-session scale (${elapsedMs.toFixed(1)}ms)`);
  }

  // =========================================================================
  // 7. Multiple concurrent subagents (B1 ends & wakes parent while B2 still runs)
  //    + subagent abort + parent recovery after child error
  // =========================================================================
  {
    const dshHome = path.join(tmpRoot, 't7-home');
    const wsPath = path.join(tmpRoot, 't7-repo');
    fs.mkdirSync(wsPath, { recursive: true });
    const store = new PmStore(dshHome);
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-7', name: 'MultiChildDemo', path: wsPath });
    const env = createFakeHostEnv({ workspaceId: 'ws-7', workspaceName: 'MultiChildDemo', workspacePath: wsPath });
    const { hub, reports, detach } = createHub(env, store);

    // 7a. B1 & B2 run concurrently; B1 ends and wakes parent for Turn 2 while B2 still runs!
    const pSid = 'sess-multi-parent';
    const b1 = 'sess-multi-b1';
    const b2 = 'sess-multi-b2';
    const pSess = env.ensureSession(pSid);
    env.ensureSession(b1, { origin: 'subagent', parentSession: pSid, initialStatus: 'running' });
    env.ensureSession(b2, { origin: 'subagent', parentSession: pSid, initialStatus: 'running' });
    store.trackDispatchedSession(bundle.meta.archiveId, pSid, 'desk', '双子Agent并行');

    env.setAgentStatus(pSid, 'running');
    env.ctx.emit('agent/status', { agent: { id: pSid }, status: 'running' });
    env.ctx.emit('subagent/start', { runId: 'r-m1', parentSessionId: pSid, id: b1, local: true });
    env.ctx.emit('subagent/start', { runId: 'r-m2', parentSessionId: pSid, id: b2, local: true });
    pSess.pushEvent('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '已启动 B1 和 B2。' }] }
    });
    pSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(pSid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: pSid }, status: 'idle' });

    // B1 finishes -> parent wakes for Turn 2 -> ends Turn 2 while B2 STILL running!
    env.setAgentStatus(b1, 'idle');
    env.ctx.emit('subagent/end', { runId: 'r-m1', parentSessionId: pSid, id: b1, local: true, stopReason: 'completed' });
    env.setAgentStatus(pSid, 'running');
    env.ctx.emit('agent/status', { agent: { id: pSid }, status: 'running' });
    pSess.pushEvent('turn/start', { turn: 2 });
    pSess.pushEvent('assistant/message', {
      turn: 2,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '收到 B1，继续等待 B2。' }] }
    });
    pSess.pushEvent('turn/end', { turn: 2, reason: { kind: 'completed' } });
    env.setAgentStatus(pSid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: pSid }, status: 'idle' });

    await sleep(120);
    let task = hub.buildSnapshot().tasks.find((t) => t.id === pSid);
    assert.equal(task?.status, 'running', 'Parent MUST stay running after Turn 2 while B2 still runs');
    assert.equal(task?.subagents, 1);
    assert.equal(reports.length, 0);

    // B2 finishes -> parent wakes Turn 3 -> final answer -> settles ONCE!
    env.setAgentStatus(b2, 'idle');
    env.ctx.emit('subagent/end', { runId: 'r-m2', parentSessionId: pSid, id: b2, local: true, stopReason: 'completed' });
    await sleep(20);
    env.setAgentStatus(pSid, 'running');
    env.ctx.emit('agent/status', { agent: { id: pSid }, status: 'running' });
    pSess.pushEvent('turn/start', { turn: 3 });
    pSess.pushEvent('assistant/message', {
      turn: 3,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'B1 和 B2 均已完成，全部验收通过。' }] }
    });
    pSess.pushEvent('turn/end', { turn: 3, reason: { kind: 'completed' } });
    env.setAgentStatus(pSid, 'idle');
    env.ctx.emit('agent/status', { agent: { id: pSid }, status: 'idle' });

    await sleep(120);
    task = hub.buildSnapshot().tasks.find((t) => t.id === pSid);
    assert.equal(task?.status, 'done');
    assert.equal(reports.length, 1);
    assert.match(reports[0].outputText, /B1 和 B2 均已完成/);
    assert.match(reports[0].childActivitySummary ?? '', /完成 2 个/);

    // 7b. Subagent aborted -> parent wakes without recovery tool call -> error
    const abParent = 'sess-abort-parent';
    const abChild = 'sess-abort-child';
    const abSess = env.ensureSession(abParent);
    env.ensureSession(abChild, { origin: 'subagent', parentSession: abParent, initialStatus: 'running' });
    store.trackDispatchedSession(bundle.meta.archiveId, abParent, 'desk', '子任务中止');
    env.setAgentStatus(abParent, 'running');
    env.ctx.emit('agent/status', { agent: { id: abParent }, status: 'running' });
    env.ctx.emit('subagent/start', { runId: 'r-ab', parentSessionId: abParent, id: abChild, local: true });
    abSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(abParent, 'idle');
    env.ctx.emit('agent/status', { agent: { id: abParent }, status: 'idle' });
    env.setAgentStatus(abChild, 'idle');
    env.ctx.emit('subagent/end', { runId: 'r-ab', parentSessionId: abParent, id: abChild, local: true, stopReason: 'aborted' });
    await sleep(20);
    env.setAgentStatus(abParent, 'running');
    env.ctx.emit('agent/status', { agent: { id: abParent }, status: 'running' });
    abSess.pushEvent('turn/start', { turn: 2 });
    abSess.pushEvent('assistant/message', {
      turn: 2,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '子任务已被用户中止，无法继续。' }] }
    });
    abSess.pushEvent('turn/end', { turn: 2, reason: { kind: 'completed' } });
    env.setAgentStatus(abParent, 'idle');
    env.ctx.emit('agent/status', { agent: { id: abParent }, status: 'idle' });
    await sleep(100);
    const abTask = hub.buildSnapshot().tasks.find((t) => t.id === abParent);
    assert.equal(abTask?.status, 'error', 'Aborted child without parent recovery must mark error');
    assert.equal(reports.length, 2);
    assert.match(reports[1].errorMsg ?? '', /中止/);

    // 7c. Child failed -> parent wakes AND performs recovery tool call -> completes cleanly with child summary
    const recParent = 'sess-rec-parent';
    const recChild = 'sess-rec-child';
    const recSess = env.ensureSession(recParent);
    env.ensureSession(recChild, { origin: 'subagent', parentSession: recParent, initialStatus: 'running' });
    store.trackDispatchedSession(bundle.meta.archiveId, recParent, 'desk', '父会话接管恢复');
    env.setAgentStatus(recParent, 'running');
    env.ctx.emit('agent/status', { agent: { id: recParent }, status: 'running' });
    env.ctx.emit('subagent/start', { runId: 'r-rec', parentSessionId: recParent, id: recChild, local: true });
    recSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
    env.setAgentStatus(recParent, 'idle');
    env.ctx.emit('agent/status', { agent: { id: recParent }, status: 'idle' });
    env.setAgentStatus(recChild, 'idle');
    env.ctx.emit('subagent/end', { runId: 'r-rec', parentSessionId: recParent, id: recChild, local: true, stopReason: 'error' });
    await sleep(20);
    env.setAgentStatus(recParent, 'running');
    env.ctx.emit('agent/status', { agent: { id: recParent }, status: 'running' });
    recSess.pushEvent('turn/start', { turn: 2 });
    recSess.pushEvent('tool/call', { turn: 2, step: 1, callId: 'tc-1', name: 'edit', arguments: '{}' });
    recSess.pushEvent('assistant/message', {
      turn: 2,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: '子任务失败后已由主会话亲自修复完成。' }] }
    });
    recSess.pushEvent('turn/end', { turn: 2, reason: { kind: 'completed' } });
    env.setAgentStatus(recParent, 'idle');
    env.ctx.emit('agent/status', { agent: { id: recParent }, status: 'idle' });
    await sleep(100);
    const recTask = hub.buildSnapshot().tasks.find((t) => t.id === recParent);
    assert.equal(recTask?.status, 'done', 'Parent that executed concrete recovery tool calls and finished cleanly succeeds');
    assert.equal(reports.length, 3);
    assert.equal(reports[2].errorMsg, undefined);
    assert.match(reports[2].childActivitySummary ?? '', /失败 1 个/);

    detach();
    console.log('[PASS] 7. Multi-child wake sequencing, subagent abort, and parent recovery tool call');
  }

  console.log('\n[ALL PASS] Subagent active completion state governance verified.');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
