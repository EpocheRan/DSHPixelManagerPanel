import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distRoot = path.resolve(process.cwd(), 'dist');
const { ContextGovernor, PmEngine, PmStore, RuntimeHub, WorktreeOrchestrator } = await import(
  pathToFileURL(path.join(distRoot, 'index.js')).href
);

const BRANCH = 'pm/pm-6dhwev';
const ORIGINAL_TITLE = '历史PM分段功能按原型改造落地';
const CLOSURE_PROMPT =
  '【一键同步主线解冲突】分支 `pm/pm-6dhwev` 在合并回 `main` 时检测到代码冲突，请你直接在当前 Worktree 分支中完成同步与解冲突：';
const GENERATED_TITLE = '同步主线并解决冲突';

function makeEngineHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-title-stability-'));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const store = new PmStore(path.join(tmp, 'dsh-home'));
  const ws = { workspaceId: 'ws-1', name: 'Demo', path: repo };
  const archiveId = store.ensureProjectArchive(ws).meta.archiveId;
  const prompts = [];
  const renames = [];
  const liveSessions = new Map();
  const liveAgents = new Map();
  let seq = 0;
  const makeAgent = (id) => {
    const session = {
      id,
      header: { id, cwd: repo, origin: 'user' },
      snapshotEvents: () => [],
      readEvents: async () => []
    };
    liveSessions.set(id, session);
    const agent = { id, status: 'idle', session };
    liveAgents.set(id, agent);
    return agent;
  };
  const services = {
    sessionController: {
      create: async () => {
        const id = `desk-${++seq}`;
        makeAgent(id);
        return { sessionId: id };
      },
      rename: async ({ sessionId, title }) => {
        renames.push({ sessionId, title });
      },
      prompt: async (req) => {
        prompts.push({ sessionId: req.sessionId, text: req.content.map((c) => c.text ?? '').join('\n') });
      }
    },
    sessions: { get: (id) => liveSessions.get(id), list: () => [...liveSessions.values()] },
    agents: { get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] },
    workspaceRegistry: { get: () => ({ id: 'ws-1', sessionIds: [...liveSessions.keys()] }), unarchiveSession: async () => {} }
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
    inspectSessionWorktreeAsync: async () => worktreeInfo,
    bindExistingWorktreeToSession: async () => ({ ok: true })
  };
  const engine = new PmEngine(ctx, store, orchestrator);
  const card = {
    branch: BRANCH,
    worktreePath: worktreeInfo.path,
    baseBranch: 'main',
    titles: [ORIGINAL_TITLE],
    changedFiles: 1,
    conflicts: 1,
    testsPassed: true,
    status: 'pending',
    sourceSessionId: 'desk-original',
    updatedAt: new Date().toISOString()
  };
  store.upsertReadyWorktree(archiveId, card);
  return {
    tmp,
    store,
    ws,
    archiveId,
    engine,
    prompts,
    renames,
    makeAgent,
    titleOf: (sessionId) => store.getMetaByArchiveId(archiveId)?.dispatchedSessions?.[sessionId]?.title,
    lifecycles: () => store.getMetaByArchiveId(archiveId)?.sessionLifecycles ?? {},
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  };
}

// 1. Conflict closure on the original desk keeps its task title.
{
  const h = makeEngineHarness();
  try {
    h.makeAgent('desk-original');
    h.store.trackDispatchedSession(h.archiveId, 'desk-original', 'desk', ORIGINAL_TITLE);
    const res = await h.engine.dispatchConflictResolution(h.ws, h.archiveId, BRANCH, []);
    assert.equal(res.ok, true, `dispatch must succeed: ${JSON.stringify(res)}`);
    assert.equal(res.sessionId, 'desk-original');
    assert.equal(h.prompts.length, 1);
    assert(h.prompts[0].text.startsWith(CLOSURE_PROMPT), 'the original desk receives the closure instruction');
    assert.equal(h.titleOf('desk-original'), ORIGINAL_TITLE, 'dispatched title must stay unchanged');
    assert.equal(
      h.renames.filter((r) => r.sessionId === 'desk-original').length,
      0,
      'an existing desk must never be renamed by the closure'
    );

    h.engine.noteSessionSettled('desk-original');
    const closure = await h.engine.dispatchMergeClosureAgent({
      ws: h.ws,
      archiveId: h.archiveId,
      branch: BRANCH,
      baseBranch: 'main',
      worktreePath: path.join(h.ws.path, '.agents', 'worktrees', 'pm', 'pm-6dhwev'),
      blocker: { blocker: 'gate_failed', message: '合并被仓库门禁阻断' },
      attempt: 1,
      maxAttempts: 3,
      activeTasks: []
    });
    assert.equal(closure.ok, true);
    assert.equal(h.titleOf('desk-original'), ORIGINAL_TITLE, 'merge closure follow-up must not rename the desk');
    assert.equal(h.prompts.length, 2);
    console.log('[PASS] 1. Conflict closure and merge closure follow-ups keep the original desk title');
  } finally {
    h.cleanup();
  }
}

// 2. Replacement desk keeps the original task title and stays traceable to the original task.
{
  const h = makeEngineHarness();
  try {
    h.store.trackDispatchedSession(h.archiveId, 'desk-original', 'desk', ORIGINAL_TITLE);
    const res = await h.engine.dispatchConflictResolution(h.ws, h.archiveId, BRANCH, []);
    assert.equal(res.ok, true, `fallback dispatch must succeed: ${JSON.stringify(res)}`);
    assert.notEqual(res.sessionId, 'desk-original');
    assert.equal(res.title, ORIGINAL_TITLE, 'replacement desk result must carry the original task title');
    assert.equal(h.titleOf(res.sessionId), ORIGINAL_TITLE, 'replacement desk must be tracked with the original task title');
    assert.deepEqual(
      h.renames.filter((r) => r.sessionId === res.sessionId),
      [{ sessionId: res.sessionId, title: ORIGINAL_TITLE }],
      'replacement desk must be renamed to the original task title'
    );
    assert.equal(
      h.lifecycles()['desk-original']?.handoffChildSessionId,
      res.sessionId,
      'original task must stay traceable through the handoff link'
    );
    assert.equal(h.lifecycles()['desk-original']?.missionEnded, 'handed_off');
    console.log('[PASS] 2. Replacement desk keeps the original task title and links back to the original task');
  } finally {
    h.cleanup();
  }
}

// 3. RuntimeHub: PM-dispatched desks never get a prompt-derived title; user sessions still do.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-title-hub-'));
  const listeners = new Map();
  const sessions = new Map();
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
    environments: { mainDirectory: () => tmp },
    list: () => [],
    get: () => undefined,
    resolveBySession: () => undefined
  });
  fakeCtx.services.set('environments', { get: () => undefined });
  fakeCtx.services.set('sessions', { get: (id) => sessions.get(id), list: () => [...sessions.values()] });
  fakeCtx.services.set('agents', { get: () => undefined, list: () => [] });
  fakeCtx.services.set('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) });
  fakeCtx.services.set('llm', {
    prepareCall: async () => ({
      config: {},
      stream: async function* () {
        yield { type: 'text-delta', text: GENERATED_TITLE };
      }
    })
  });
  try {
    const store = new PmStore(path.join(tmp, 'dsh-home'));
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const archiveId = store.ensureProjectArchive({ workspaceId: 'ws-1', name: 'Demo', path: repo }).meta.archiveId;
    store.trackDispatchedSession(archiveId, 'desk-original', 'desk', ORIGINAL_TITLE);
    const orchestrator = new WorktreeOrchestrator(fakeCtx, store);
    const hub = new RuntimeHub(fakeCtx, store, orchestrator, new ContextGovernor(fakeCtx, store));
    const detach = hub.attachHostEvents();
    try {
      const emitPrompt = (sessionId, seq) => {
        const session = { id: sessionId, header: { id: sessionId, cwd: repo, origin: 'user' }, snapshotEvents: () => [] };
        sessions.set(sessionId, session);
        fakeCtx.emit('session/event', session, {
          type: 'user/message',
          seq,
          data: { message: { content: [{ type: 'text', text: CLOSURE_PROMPT }] } }
        });
      };
      const wait = () => new Promise((r) => setTimeout(r, 60));

      emitPrompt('desk-original', 5);
      await wait();
      assert.equal(
        hub.resolveSessionTitle('desk-original', { archiveId, meta: store.getMetaByArchiveId(archiveId), includeFallback: false }),
        ORIGINAL_TITLE,
        'PM-dispatched desk must keep its original title after an engine closure prompt'
      );
      assert.equal(store.getMetaByArchiveId(archiveId)?.dispatchedSessions?.['desk-original']?.title, ORIGINAL_TITLE);

      emitPrompt('user-own-session', 3);
      await wait();
      assert.equal(
        hub.resolveSessionTitle('user-own-session', { archiveId, meta: store.getMetaByArchiveId(archiveId), includeFallback: false }),
        GENERATED_TITLE,
        'a session PM did not dispatch still gets a generated task title'
      );
    } finally {
      detach();
    }
    console.log('[PASS] 3. RuntimeHub keeps PM-dispatched titles stable while user sessions still get generated titles');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

console.log('\n[ALL PASS] Task title stability across merge closure verified');
