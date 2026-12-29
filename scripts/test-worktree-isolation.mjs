import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Worktree Isolation Test Failed: ${msg}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function initCommittedGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Temp Repo\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'chore: initial commit']);
}

function initUnbornGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
}

async function createHarness({ workspacesSpec, forceCreateError = null }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-wt-test-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;

  const envPaths = {};
  const workspaces = [];
  const liveSessions = new Map();
  const workingDirs = new Map();
  const worktreeProjections = new Map();
  const sessionWorktreeStates = new Map();
  const archivedSessions = [];
  const promptCalls = [];
  const createSessionCalls = [];
  const worktreeCreateCalls = [];
  const eventTimeline = [];
  const listeners = new Map();
  let nextSeq = 1;
  let registeredTool = null;
  let prefixHandler = null;

  for (const spec of workspacesSpec) {
    const wsDir = path.join(tmpRoot, 'repos', spec.id);
    if (spec.git === 'committed') initCommittedGitRepo(wsDir);
    else if (spec.git === 'unborn') initUnbornGitRepo(wsDir);
    else fs.mkdirSync(wsDir, { recursive: true });

    const envId = `env-${spec.id}`;
    envPaths[envId] = wsDir;
    workspaces.push({
      id: spec.id,
      defaultEnvironmentId: envId,
      title: spec.title,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: [...(spec.initialSessions ?? []).map((s) => s.id)]
    });

    for (const s of spec.initialSessions ?? []) {
      liveSessions.set(s.id, {
        id: s.id,
        title: s.title,
        running: Boolean(s.running),
        blank: false,
        cwd: wsDir,
        stepped: Boolean(s.stepped ?? true),
        updatedAt: Date.now()
      });
      workingDirs.set(s.id, wsDir);
    }
  }

  const emitEvent = (event, ...args) => {
    for (const fn of listeners.get(event) ?? []) {
      fn(...args);
    }
  };

  const services = {
    profile: { root: tmpRoot, runtimeVersion: '0.4.0-rc.1' },
    webServer: {
      register: (route) => {
        prefixHandler = route.handler;
        return () => {
          prefixHandler = null;
        };
      }
    },
    workspaceRegistry: {
      environments: { mainDirectory: (id) => envPaths[id] },
      list: () => workspaces,
      get: (id) => workspaces.find((w) => w.id === id),
      resolveBySession: (sid) => workspaces.find((w) => w.sessionIds.includes(sid)),
      archiveSession: async (sid) => {
        archivedSessions.push(sid);
        for (const ws of workspaces) {
          ws.sessionIds = ws.sessionIds.filter((id) => id !== sid);
        }
      },
      unarchiveSession: async () => undefined
    },
    sessions: {
      get: (id) => {
        const s = liveSessions.get(id);
        return s
          ? {
              id: s.id,
              header: { id: s.id, cwd: s.cwd, origin: s.origin },
              readEvents: async () => []
            }
          : undefined;
      },
      list: () =>
        [...liveSessions.values()].map((s) => ({
          id: s.id,
          header: { id: s.id, cwd: s.cwd, origin: s.origin }
        }))
    },
    sessionController: {
      list: async () => ({
        items: [...liveSessions.values()].map((s) => ({
          sessionId: s.id,
          id: s.id,
          title: s.title,
          running: s.running,
          blank: s.blank,
          cwd: s.cwd,
          updatedAt: s.updatedAt
        }))
      }),
      create: async ({ workspaceId, cwd }) => {
        const id = `session-new-${nextSeq++}`;
        const ws = workspaces.find((w) => w.id === workspaceId);
        const dir = cwd ?? (ws ? envPaths[ws.defaultEnvironmentId] : tmpRoot);
        if (ws) ws.sessionIds.push(id);
        liveSessions.set(id, {
          id,
          title: '新会话',
          running: false,
          blank: true,
          stepped: false,
          cwd: dir,
          updatedAt: Date.now()
        });
        workingDirs.set(id, dir);
        createSessionCalls.push({ sessionId: id, workspaceId, cwd: dir });
        eventTimeline.push(`create:${id}`);
        return { sessionId: id };
      },
      prompt: async (req) => {
        promptCalls.push(req);
        eventTimeline.push(`prompt:${req.sessionId}`);
        const s = liveSessions.get(req.sessionId);
        if (s) {
          s.blank = false;
          s.stepped = true;
          s.running = true;
        }
        return { accepted: true };
      },
      rename: async ({ sessionId, title }) => {
        const s = liveSessions.get(sessionId);
        if (s) s.title = title;
        return { ok: true };
      },
      resolveAgent: async (sessionId) => {
        if (!liveSessions.has(sessionId)) return { error: `Unknown session ${sessionId}` };
        return { agent: { id: sessionId } };
      }
    },
    sessionQuery: {
      readTitleSnapshots: async () => []
    },
    agents: {
      list: () => [...liveSessions.values()].map((s) => ({ id: s.id })),
      get: (id) => (liveSessions.has(id) ? { id } : undefined),
      create: async () => {
        const id = `pm-hidden-${nextSeq++}`;
        return { agent: { id }, dispose: async () => undefined };
      }
    },
    workingDirectory: {
      get: (session) => workingDirs.get(session.id)
    },
    sessionProjections: {
      getProjections: (session, keys) => {
        const values = {};
        if (keys.includes('worktree')) {
          values['worktree'] = worktreeProjections.get(session.id) ?? [];
        }
        return { values };
      }
    },
    worktrees: {
      sessionState: (session) => {
        const cur = sessionWorktreeStates.get(session.id);
        if (cur) return cur;
        const s = liveSessions.get(session.id);
        return { editable: !s?.stepped, created: null, request: null };
      },
      create: async (agent, options = {}) => {
        const sid = agent.id;
        worktreeCreateCalls.push({ sessionId: sid, name: options.name });
        eventTimeline.push(`worktree.create:${sid}`);
        if (forceCreateError) {
          throw forceCreateError;
        }
        const cwd = workingDirs.get(sid);
        assert(cwd, `Missing working dir for session ${sid}`);

        // Execute REAL git worktree add so unborn repos / non-git repos fail exactly like real DSH!
        const repoRoot = git(cwd, ['rev-parse', '--show-toplevel']);
        const baseCommit = git(repoRoot, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']);
        const branch = options.name || `pm/auto-${sid}`;
        const wtPath = path.join(repoRoot, '.agents', 'worktrees', branch.replace(/[^a-zA-Z0-9_-]+/g, '_'));
        fs.mkdirSync(path.dirname(wtPath), { recursive: true });
        git(repoRoot, ['worktree', 'add', '-b', branch, wtPath, baseCommit]);

        const created = { path: wtPath, branch, baseCommit, repositoryRoot: repoRoot };
        workingDirs.set(sid, wtPath);
        const s = liveSessions.get(sid);
        if (s) s.cwd = wtPath;

        // Mirror real DSH behavior:
        // - sessionState.created is only populated for pre-step sessions
        // - worktreeProjection records EVERY creation (including post-step followup sessions!)
        if (!s?.stepped) {
          sessionWorktreeStates.set(sid, { editable: false, created, request: null });
        }
        const prevProj = worktreeProjections.get(sid) ?? [];
        worktreeProjections.set(sid, [...prevProj, { worktree: created, owned: true }]);
        return created;
      }
    },
    tools: {
      register: (def) => {
        registeredTool = def;
        return () => {
          registeredTool = null;
        };
      }
    }
  };

  const effectDisposers = [];
  const hostCtx = {
    get: (name) => services[name],
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') effectDisposers.push(dispose);
      return () => undefined;
    }
  };

  const hostModule = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);
  hostModule.apply(hostCtx);

  // Allow initial hydrateLiveSessions() microtask to settle
  await new Promise((r) => setTimeout(r, 40));

  async function callApi(method, subPath, bodyObj) {
    assert(prefixHandler, 'HTTP prefix handler not registered');
    let statusCode = 200;
    let payload = '';
    const chunks = bodyObj ? [Buffer.from(JSON.stringify(bodyObj), 'utf8')] : [];
    const req = {
      method,
      url: `/api/pixel-office-pm${subPath}`,
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c;
      }
    };
    const res = {
      writeHead: (code) => {
        statusCode = code;
      },
      end: (text) => {
        payload = String(text ?? '');
      },
      write: () => undefined,
      on: () => undefined
    };
    await prefixHandler(req, res);
    return { statusCode, json: payload ? JSON.parse(payload) : null };
  }

  return {
    tmpRoot,
    envPaths,
    tool: registeredTool,
    emitEvent,
    callApi,
    liveSessions,
    workingDirs,
    archivedSessions,
    promptCalls,
    createSessionCalls,
    worktreeCreateCalls,
    eventTimeline,
    cleanup: () => {
      for (const d of effectDisposers) {
        try {
          d();
        } catch {
          // ignore
        }
      }
      if (prevDshHome === undefined) delete process.env['DSH_HOME'];
      else process.env['DSH_HOME'] = prevDshHome;
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        // ignore Windows git file lock leftovers
      }
    }
  };
}

async function run() {
  // =========================================================================
  // 1. Running desk exists -> dispatch_desk MUST create real Git Worktree before prompt
  // 2. Done (unread) desk exists -> dispatch_desk MUST also create real Git Worktree
  // 3. followup_desk on non-Worktree session while another desk is occupied -> MUST create & bind Worktree
  //    and second followup_desk to same session -> MUST reuse existing Worktree
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [
        {
          id: 'ws-committed',
          title: 'CommittedRepo',
          git: 'committed',
          initialSessions: [
            { id: 'desk-run-1', title: '正在开发任务', running: true, stepped: true },
            { id: 'desk-main-target', title: '老工位无WT', running: false, stepped: true }
          ]
        }
      ]
    });

    try {
      const snapRes = await h.callApi('GET', '/snapshot');
      const pmId = snapRes.json.leaders[0].id;
      const repoDir = h.envPaths['env-ws-committed'];

      // Scenario 1: running desk exists -> new dispatch_desk
      const r1 = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Parallel Running Task',
        text: 'Implement feature while desk-run-1 is running'
      });
      assert(r1.ok === true && r1.usedWorktree === true && r1.worktreeBranch?.startsWith('pm/'), `Scenario 1 failed: ${JSON.stringify(r1)}`);
      const wt1Dir = h.workingDirs.get(r1.sessionId);
      assert(wt1Dir && wt1Dir !== repoDir && fs.existsSync(wt1Dir), `Scenario 1 worktree dir missing: ${wt1Dir}`);
      const wtList1 = git(repoDir, ['worktree', 'list', '--porcelain']);
      assert(wtList1.includes(r1.worktreeBranch), `Scenario 1 branch not in git worktree list: ${wtList1}`);
      const idxCreateWt1 = h.eventTimeline.indexOf(`worktree.create:${r1.sessionId}`);
      const idxPrompt1 = h.eventTimeline.indexOf(`prompt:${r1.sessionId}`);
      assert(idxCreateWt1 >= 0 && idxPrompt1 > idxCreateWt1, `Scenario 1 must create worktree BEFORE prompt: ${JSON.stringify(h.eventTimeline)}`);

      // Transition desk-run-1 and r1.sessionId to DONE (unread), so NO running desk exists, only done (待查阅)!
      h.emitEvent('api-session/status', 'desk-run-1', false);
      h.emitEvent('api-session/status', r1.sessionId, false);
      await new Promise((r) => setTimeout(r, 30));

      const afterDoneSnap = await h.callApi('GET', '/snapshot');
      const doneTasks = afterDoneSnap.json.tasks.filter((t) => t.pmId === pmId);
      assert(
        doneTasks.length >= 1 && doneTasks.every((t) => t.status === 'done'),
        `Expected only done (unread) tasks before Scenario 2, got: ${JSON.stringify(doneTasks.map((t) => ({ id: t.id, status: t.status })))}`
      );

      // Scenario 2: done (待查阅) desk exists -> new dispatch_desk MUST still isolate in Git Worktree
      const r2 = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Parallel Done Task',
        text: 'Implement feature while previous desk is done & unread'
      });
      assert(r2.ok === true && r2.usedWorktree === true && r2.worktreeBranch?.startsWith('pm/'), `Scenario 2 failed: ${JSON.stringify(r2)}`);
      assert(h.workingDirs.get(r2.sessionId) !== repoDir, 'Scenario 2 session must move into isolated worktree');

      // Scenario 3a: followup_desk to desk-main-target (currently NO worktree) while other desks are occupied
      const wtCallsBeforeFollowup = h.worktreeCreateCalls.length;
      const f1 = await h.tool.execute({
        action: 'followup_desk',
        pmId,
        sessionId: 'desk-main-target',
        text: 'Continue coding on desk-main-target'
      });
      assert(
        f1.ok === true &&
          f1.usedWorktree === true &&
          f1.worktreeReused === false &&
          f1.worktreeBranch?.startsWith('pm/'),
        `Scenario 3a failed: ${JSON.stringify(f1)}`
      );
      assert(h.worktreeCreateCalls.length === wtCallsBeforeFollowup + 1, 'Scenario 3a must call worktrees.create once');
      assert(h.workingDirs.get('desk-main-target') !== repoDir, 'Scenario 3a must bind desk-main-target to new worktree');
      const idxFollowupWt = h.eventTimeline.indexOf('worktree.create:desk-main-target');
      const idxFollowupPrompt = h.eventTimeline.indexOf('prompt:desk-main-target');
      assert(idxFollowupWt >= 0 && idxFollowupPrompt > idxFollowupWt, 'Scenario 3a must bind worktree BEFORE prompt');

      // Scenario 3b: second followup_desk to desk-main-target MUST reuse its existing Worktree
      const f2 = await h.tool.execute({
        action: 'followup_desk',
        pmId,
        sessionId: 'desk-main-target',
        text: 'Add unit tests in the same worktree'
      });
      assert(
        f2.ok === true &&
          f2.usedWorktree === true &&
          f2.worktreeReused === true &&
          f2.worktreeBranch === f1.worktreeBranch,
        `Scenario 3b failed: ${JSON.stringify(f2)}`
      );
      assert(h.worktreeCreateCalls.length === wtCallsBeforeFollowup + 1, 'Scenario 3b must NOT create a duplicate worktree');

      console.log('[PASS] Scenarios 1, 2, 3a, 3b (running + done dispatch_desk + followup_desk bind & reuse)');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 4. Fail-closed when Worktree creation fails (real unborn Git repo with 0 commits)
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [
        {
          id: 'ws-unborn',
          title: 'UnbornRepo',
          git: 'unborn',
          initialSessions: [
            { id: 'desk-unborn-run', title: '首个工位', running: true, stepped: true },
            { id: 'desk-unborn-old', title: '旧工位无WT', running: false, stepped: true }
          ]
        }
      ]
    });

    try {
      const snapRes = await h.callApi('GET', '/snapshot');
      const pmId = snapRes.json.leaders[0].id;

      // 4a: dispatch_desk fails closed (ZERO prompt calls, abandoned blank session archived)
      const promptsBefore = h.promptCalls.length;
      const failDispatch = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Should Fail Closed',
        text: 'Try coding in unborn repo'
      });
      assert(
        failDispatch.ok === false &&
          failDispatch.async === false &&
          failDispatch.sessionId === null &&
          failDispatch.code === 'WORKTREE_NO_INITIAL_COMMIT' &&
          typeof failDispatch.error === 'string' &&
          typeof failDispatch.hint === 'string' &&
          failDispatch.hint.includes('shared'),
        `Scenario 4a failed: ${JSON.stringify(failDispatch)}`
      );
      assert(h.promptCalls.length === promptsBefore, 'Scenario 4a MUST NOT send any prompt to main workspace!');
      assert(h.archivedSessions.length === 1, `Scenario 4a must archive abandoned blank session, got: ${JSON.stringify(h.archivedSessions)}`);

      // 4b: followup_desk fails closed (ZERO prompt calls)
      const failFollowup = await h.tool.execute({
        action: 'followup_desk',
        pmId,
        sessionId: 'desk-unborn-old',
        text: 'Try followup in unborn repo'
      });
      assert(
        failFollowup.ok === false &&
          failFollowup.async === false &&
          failFollowup.code === 'WORKTREE_NO_INITIAL_COMMIT',
        `Scenario 4b failed: ${JSON.stringify(failFollowup)}`
      );
      assert(h.promptCalls.length === promptsBefore, 'Scenario 4b MUST NOT send any prompt on failed followup isolation!');

      console.log('[PASS] Scenarios 4a & 4b (fail-closed on unborn Git repo with zero main-workspace prompts)');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 5. isolation === 'shared' is NOT mis-isolated
  // 6. isolation === 'ask' blocks fail-closed until explicitly confirmed via isolationMode
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [
        {
          id: 'ws-policy',
          title: 'PolicyRepo',
          git: 'committed',
          initialSessions: [
            { id: 'desk-policy-run', title: '在岗工位', running: true, stepped: true },
            { id: 'desk-policy-old', title: '旧工位', running: false, stepped: true }
          ]
        }
      ]
    });

    try {
      const snapRes = await h.callApi('GET', '/snapshot');
      const pmId = snapRes.json.leaders[0].id;

      // Switch to shared
      const sharedPrefRes = await h.callApi('POST', '/prefs/set', { pmId, overrides: { isolation: 'shared' } });
      assert(sharedPrefRes.statusCode === 200, `Failed to set shared pref: ${JSON.stringify(sharedPrefRes)}`);
      const sharedDispatch = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Shared Task',
        text: 'Work directly in shared main workspace'
      });
      assert(
        sharedDispatch.ok === true && sharedDispatch.usedWorktree === false && h.worktreeCreateCalls.length === 0,
        `Scenario 5 (dispatch shared) failed: ${JSON.stringify(sharedDispatch)}`
      );
      const sharedFollowup = await h.tool.execute({
        action: 'followup_desk',
        pmId,
        sessionId: 'desk-policy-old',
        text: 'Followup in shared main workspace'
      });
      assert(
        sharedFollowup.ok === true && sharedFollowup.usedWorktree === false && h.worktreeCreateCalls.length === 0,
        `Scenario 5 (followup shared) failed: ${JSON.stringify(sharedFollowup)}`
      );

      // Switch to ask
      const askPrefRes = await h.callApi('POST', '/prefs/set', { pmId, overrides: { isolation: 'ask' } });
      assert(askPrefRes.statusCode === 200, `Failed to set ask pref: ${JSON.stringify(askPrefRes)}`);
      const promptsBeforeAsk = h.promptCalls.length;
      const createsBeforeAsk = h.createSessionCalls.length;
      const askDispatch = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Ask Blocked Task',
        text: 'Should ask before deciding'
      });
      assert(
        askDispatch.ok === false &&
          askDispatch.needsConfirmation === true &&
          askDispatch.code === 'ISOLATION_CONFIRMATION_REQUIRED' &&
          h.promptCalls.length === promptsBeforeAsk &&
          h.createSessionCalls.length === createsBeforeAsk,
        `Scenario 6a (ask dispatch block) failed: ${JSON.stringify(askDispatch)}`
      );

      const askFollowup = await h.tool.execute({
        action: 'followup_desk',
        pmId,
        sessionId: 'desk-policy-old',
        text: 'Should ask before followup'
      });
      assert(
        askFollowup.ok === false &&
          askFollowup.needsConfirmation === true &&
          askFollowup.code === 'ISOLATION_CONFIRMATION_REQUIRED' &&
          h.promptCalls.length === promptsBeforeAsk,
        `Scenario 6b (ask followup block) failed: ${JSON.stringify(askFollowup)}`
      );

      // Explicit confirmation -> worktree
      const askConfirmedWt = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Ask Confirmed WT',
        text: 'User confirmed worktree',
        isolationMode: 'worktree'
      });
      assert(
        askConfirmedWt.ok === true && askConfirmedWt.usedWorktree === true && askConfirmedWt.worktreeBranch?.startsWith('pm/'),
        `Scenario 6c (ask confirm worktree) failed: ${JSON.stringify(askConfirmedWt)}`
      );

      // Explicit confirmation -> shared
      const askConfirmedShared = await h.tool.execute({
        action: 'followup_desk',
        pmId,
        sessionId: 'desk-policy-old',
        text: 'User confirmed shared',
        isolationMode: 'shared'
      });
      assert(
        askConfirmedShared.ok === true && askConfirmedShared.usedWorktree === false,
        `Scenario 6d (ask confirm shared) failed: ${JSON.stringify(askConfirmedShared)}`
      );

      console.log('[PASS] Scenarios 5 & 6 (shared untouched + ask fail-closed & explicit confirmation)');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 7. Concurrent back-to-back dispatch_desk race guard (before api-session/status arrives)
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [
        {
          id: 'ws-race',
          title: 'RaceRepo',
          git: 'committed',
          initialSessions: []
        }
      ]
    });

    try {
      const snapRes = await h.callApi('GET', '/snapshot');
      const pmId = snapRes.json.leaders[0].id;

      const [first, second] = await Promise.all([
        h.tool.execute({ action: 'dispatch_desk', pmId, title: 'Burst One', text: 'First burst task' }),
        h.tool.execute({ action: 'dispatch_desk', pmId, title: 'Burst Two', text: 'Second burst task' })
      ]);
      assert(
        first.ok === true && first.usedWorktree === false,
        `Scenario 7 first solo dispatch expected main workspace: ${JSON.stringify(first)}`
      );
      assert(
        second.ok === true && second.usedWorktree === true && second.worktreeBranch?.startsWith('pm/'),
        `Scenario 7 second concurrent dispatch MUST isolate in worktree: ${JSON.stringify(second)}`
      );

      console.log('[PASS] Scenario 7 (concurrent back-to-back dispatch serialization & isolation)');
    } finally {
      h.cleanup();
    }
  }

  console.log('[OK] All 7 parallel Git Worktree isolation test suites passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
