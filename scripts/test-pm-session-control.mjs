import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM Session Control Test Failed: ${msg}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function gitOk(cwd, args) {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'app.txt'), 'line 1\nline 2\n', 'utf8');
  git(dir, ['add', 'app.txt']);
  git(dir, ['commit', '-m', 'chore: init']);
}

const hostMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);
const pkgMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'index.js')).href);

/**
 * Real-Git host harness with mocked DSH services (sessionController.state/cancel/updateQueue,
 * jobs.kill, subagents.interrupt, worktrees, workspaceRegistry.archiveSession).
 */
async function createHarness(repoName = 'SessionControlRepo') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pm-session-control-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(tmp, 'dsh-home');
  const repoDir = path.join(tmp, repoName);
  initGitRepo(repoDir);

  const listeners = new Map();
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(...args);
    }
  };

  let seq = 1;
  let routeHandler = null;
  let studioTool = null;
  const sessionMap = new Map();
  const agentMap = new Map();
  const workingDirs = new Map();
  const wtBindings = new Map();
  const activeSessionIds = [];
  const archivedSessionIds = new Set();
  const sessionStates = new Map();
  const jobs = new Map();
  const jobListeners = new Set();
  const descendants = new Map();
  const logs = { prompt: [], cancel: [], queueRemove: [], kill: [], interrupt: [], archive: [] };

  const wsEntity = () => ({
    id: 'ws-1',
    defaultEnvironmentId: 'env-1',
    title: repoName,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sessionIds: [...activeSessionIds]
  });

  const ensureState = (id) => {
    let st = sessionStates.get(id);
    if (!st) {
      st = { running: false, queue: [] };
      sessionStates.set(id, st);
    }
    return st;
  };

  const makeSession = (id, cwd) => {
    const events = [];
    const sess = {
      id,
      header: { id, cwd, origin: 'user' },
      title: '任务',
      seq: 0,
      snapshotEvents: () => events,
      readEvents: async () => events
    };
    sessionMap.set(id, sess);
    workingDirs.set(id, cwd);
    ensureState(id);
    return sess;
  };

  const makeAgent = (id, cwd) => {
    if (!sessionMap.has(id)) makeSession(id, cwd);
    const ag = {
      id,
      status: 'idle',
      session: sessionMap.get(id),
      ctx: { get: () => undefined, on: () => () => undefined },
      model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
      followup: () => undefined
    };
    agentMap.set(id, ag);
    return ag;
  };

  const setRunning = (id, running) => {
    const st = ensureState(id);
    st.running = running;
    const ag = agentMap.get(id) ?? makeAgent(id, workingDirs.get(id) ?? repoDir);
    ag.status = running ? 'running' : 'idle';
    emit('api-session/status', id, running);
  };

  const emitJob = (type, job, extra = {}) => {
    for (const fn of [...jobListeners]) {
      fn({ type, job, ...extra });
    }
  };

  const services = {
    webServer: {
      register: (route) => {
        routeHandler = route.handler;
        return () => {
          routeHandler = null;
        };
      }
    },
    tools: {
      register: (def) => {
        if (def.name === 'pixel_pm_studio') studioTool = def;
        return () => undefined;
      }
    },
    workspaceRegistry: {
      environments: { mainDirectory: () => repoDir },
      list: () => [wsEntity()],
      get: (id) => (id === 'ws-1' ? wsEntity() : undefined),
      resolveBySession: (sid) => (activeSessionIds.includes(sid) ? wsEntity() : undefined),
      archiveSession: async (sid, options) => {
        logs.archive.push({ sid, options });
        archivedSessionIds.add(sid);
        const idx = activeSessionIds.indexOf(sid);
        if (idx >= 0) activeSessionIds.splice(idx, 1);
        emit('workspace/session-archived', { sessionId: sid });
      },
      unarchiveSession: async (sid) => {
        archivedSessionIds.delete(sid);
        if (!activeSessionIds.includes(sid)) activeSessionIds.push(sid);
        emit('workspace/session-unarchiving', { sessionId: sid });
      }
    },
    sessions: {
      get: (id) => sessionMap.get(id),
      list: () => [...sessionMap.values()],
      flush: async () => true
    },
    agents: {
      get: (id) => agentMap.get(id),
      list: () => [...agentMap.values()],
      create: async (opts) => {
        const id = opts?.sessionId ?? `agent-${seq++}`;
        const ag = makeAgent(id, opts?.meta?.cwd ?? repoDir);
        return { agent: ag, dispose: async () => undefined };
      },
      resume: async (opts) => {
        const ag = agentMap.get(opts.resumeSessionId) ?? makeAgent(opts.resumeSessionId, repoDir);
        return { agent: ag, dispose: async () => undefined };
      }
    },
    sessionController: {
      list: async () => ({
        items: [...sessionMap.values()].map((s) => ({
          sessionId: s.id,
          running: ensureState(s.id).running,
          archived: archivedSessionIds.has(s.id)
        }))
      }),
      create: async ({ cwd } = {}) => {
        const id = `desk-${seq++}`;
        activeSessionIds.push(id);
        makeSession(id, cwd ?? repoDir);
        makeAgent(id, cwd ?? repoDir);
        return { sessionId: id };
      },
      rename: async ({ sessionId, title }) => {
        const s = sessionMap.get(sessionId);
        if (s) s.title = title;
        return { title };
      },
      resolveAgent: async (id) => ({ agent: agentMap.get(id) ?? makeAgent(id, workingDirs.get(id) ?? repoDir) }),
      prompt: async (req) => {
        logs.prompt.push(req);
        setRunning(req.sessionId, true);
        return { accepted: true };
      },
      state: async ({ sessionId }) => {
        const st = ensureState(sessionId);
        return { cursor: 0, active: st.running, running: st.running, queue: st.queue, pendingInput: [] };
      },
      cancel: ({ sessionId }) => {
        logs.cancel.push(sessionId);
        const st = ensureState(sessionId);
        const wasRunning = st.running;
        st.running = false;
        const ag = agentMap.get(sessionId);
        if (ag) ag.status = 'idle';
        const sess = sessionMap.get(sessionId);
        if (wasRunning && sess) {
          emit('session/event', sess, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
        }
        emit('api-session/status', sessionId, false);
        return { accepted: true };
      },
      updateQueue: async ({ sessionId, itemId, action }) => {
        const st = ensureState(sessionId);
        const next = st.queue.filter((item) => item.id !== itemId);
        if (next.length === st.queue.length) {
          throw new Error('queue item is not pending');
        }
        logs.queueRemove.push({ sessionId, itemId, action });
        st.queue = next;
        return { accepted: true };
      }
    },
    jobs: {
      events: {
        subscribe: (_filter, listener) => {
          jobListeners.add(listener);
          return () => jobListeners.delete(listener);
        }
      },
      list: (caller) => [...jobs.values()].filter((job) => !caller || job.owner === caller || !job.owner),
      kill: (id, caller, reason) => {
        const job = jobs.get(id);
        if (!job || (job.owner && job.owner !== caller)) {
          throw new Error('unknown or foreign job');
        }
        logs.kill.push({ id, caller, reason });
        if (job.status !== 'running' && job.status !== 'stopping') {
          return 'already-finished';
        }
        job.status = 'killed';
        job.finishedAt = Date.now();
        emitJob('settled', { ...job }, { cause: 'kill', awaited: false });
        return 'requested';
      }
    },
    subagents: {
      listDescendants: async (rootId) => descendants.get(rootId) ?? [],
      interrupt: (targetId, authority) => {
        const entry = [...descendants.values()].flat().find((item) => item.id === targetId);
        if (!entry) throw new Error('absent target');
        if (authority?.kind !== 'ancestor' || authority.agent?.id !== entry.parentId) {
          throw new Error('UNAUTHORIZED');
        }
        logs.interrupt.push(targetId);
        entry.activity = 'inactive';
        const ag = agentMap.get(targetId);
        if (ag) ag.status = 'idle';
        emit('subagent/end', {
          runId: targetId,
          childId: targetId,
          parentSessionId: entry.parentId,
          id: targetId,
          stopReason: 'aborted'
        });
      }
    },
    workingDirectory: {
      get: (sess) => workingDirs.get(sess?.id),
      set: async (agent, dir) => {
        workingDirs.set(agent.id, dir);
        return dir;
      }
    },
    worktrees: {
      sessionState: (sess) => {
        const b = wtBindings.get(sess?.id);
        return b
          ? {
              editable: true,
              created: { path: b.path, branch: b.branch, baseCommit: b.baseCommit, repositoryRoot: b.repositoryRoot }
            }
          : { editable: true, created: null, entered: null };
      },
      create: async (ag, request = {}) => {
        const branch = request.name ?? `pm/wt-${seq++}`;
        const wtPath = path.join(repoDir, '.agents', 'worktrees', ...branch.split('/'));
        fs.mkdirSync(path.join(repoDir, '.agents', 'worktrees'), { recursive: true });
        const ignorePath = path.join(repoDir, '.agents', 'worktrees', '.gitignore');
        if (!fs.existsSync(ignorePath)) fs.writeFileSync(ignorePath, '*\n', 'utf8');
        fs.mkdirSync(path.dirname(wtPath), { recursive: true });
        git(repoDir, ['worktree', 'add', '-b', branch, wtPath, 'main']);
        const baseCommit = git(repoDir, ['rev-parse', 'HEAD']);
        workingDirs.set(ag.id, wtPath);
        wtBindings.set(ag.id, { path: wtPath, branch, baseCommit, repositoryRoot: repoDir });
        return { path: wtPath, branch, baseCommit, repositoryRoot: repoDir };
      },
      enter: async (ag, request) => {
        const list = git(repoDir, ['worktree', 'list', '--porcelain']);
        const blocks = list.split('\n\n');
        const block = blocks.find((b) => b.includes(`branch refs/heads/${request.name}`));
        const wtPath = block?.split('\n').find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
        if (!wtPath) throw new Error(`worktree not found for ${request.name}`);
        workingDirs.set(ag.id, wtPath);
        wtBindings.set(ag.id, {
          path: wtPath,
          branch: request.name,
          baseCommit: git(repoDir, ['rev-parse', 'HEAD']),
          repositoryRoot: repoDir
        });
        return { path: wtPath, branch: request.name };
      },
      exit: async (ag) => {
        wtBindings.delete(ag.id);
        workingDirs.set(ag.id, repoDir);
      }
    }
  };

  const disposers = [];
  const ctx = {
    get: (name) => services[name],
    on: (event, fn) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
      return () => set.delete(fn);
    },
    effect: (fn) => {
      const dispose = fn();
      const fnDispose = typeof dispose === 'function' ? dispose : () => undefined;
      disposers.push(fnDispose);
      return fnDispose;
    }
  };

  hostMod.apply(ctx);
  assert(studioTool && studioTool.name === 'pixel_pm_studio', 'pixel_pm_studio tool must register');

  const callApi = async (method, subPath, payload) => {
    let statusCode = 200;
    let body = '';
    const chunks = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload), 'utf8')];
    const req = {
      method,
      url: `/api/pixel-office-pm${subPath}`,
      on: () => undefined,
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c;
      }
    };
    const res = {
      writeHead: (code) => {
        statusCode = code;
      },
      end: (chunk) => {
        body += chunk ?? '';
      }
    };
    await routeHandler(req, res);
    return { statusCode, json: body ? JSON.parse(body) : null };
  };

  const snapshot = async () => (await callApi('GET', '/snapshot')).json;
  const firstSnap = await snapshot();
  const pmId = firstSnap.leaders[0].id;
  const archiveId = firstSnap.leaders[0].archiveId;
  const store = new pkgMod.PmStore();
  const resultSchemaByAction = {
    stop_session: pkgMod.PmStopSessionResultSchema,
    revoke_desk: pkgMod.PmRevokeDeskResultSchema
  };

  /** Call the PM tool and validate stop/revoke results against the TypeBox contracts. */
  const tool = async (args) => {
    const result = await studioTool.execute({ pmId, ...args });
    const schema = resultSchemaByAction[args.action];
    if (schema) {
      pkgMod.assertValidContract(schema, result, `tool result (${args.action})`);
    }
    return result;
  };

  const harness = {
    repoDir,
    ctx,
    pmId,
    archiveId,
    store,
    logs,
    jobs,
    activeSessionIds,
    archivedSessionIds,
    sessionStates,
    descendants,
    wtBindings,
    workingDirs,
    tool,
    callApi,
    snapshot,
    toolDef: studioTool,
    setRunning,
    ensureState,
    emit,
    sessionMap,
    agentMap,
    /** Register a background job owned by the session (emits DSH job events like the real registry). */
    addJob: (sessionId) => {
      const job = {
        id: `bash-${seq++}`,
        kind: 'bash',
        label: 'long build',
        owner: sessionId,
        status: 'running',
        startedAt: Date.now()
      };
      jobs.set(job.id, job);
      emitJob('registered', { ...job });
      return job.id;
    },
    /** Register a running subagent child under the session. */
    addRunningChild: (sessionId) => {
      const childId = `${sessionId}-child-${seq++}`;
      const entry = {
        id: childId,
        kind: 'child',
        activity: 'running',
        parentId: sessionId,
        depth: 1,
        mode: 'continuable',
        label: 'child'
      };
      descendants.set(sessionId, [...(descendants.get(sessionId) ?? []), entry]);
      agentMap.set(childId, {
        id: childId,
        status: 'running',
        session: { id: childId, header: { id: childId, origin: 'subagent', parentSession: sessionId } }
      });
      emit('subagent/start', { runId: childId, childId, parentSessionId: sessionId, id: childId, local: true });
      return childId;
    },
    queuePrompt: (sessionId, itemId = `queued-${seq++}`) => {
      const st = ensureState(sessionId);
      st.queue.push({ id: itemId, placement: 'queued' });
      return itemId;
    },
    dispatch: (title, text) => tool({ action: 'dispatch_desk', title, text }),
    setPrefs: (overrides) => store.writePrefOverrides(archiveId, overrides),
    meta: () => store.getMetaByArchiveId(archiveId),
    taskOf: async (sessionId) => (await snapshot()).tasks.find((t) => t.sessionId === sessionId),
    leader: async () => (await snapshot()).leaders.find((l) => l.id === pmId),
    branchExists: (branch) => gitOk(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]),
    cleanup: () => {
      for (const d of disposers) {
        try {
          d();
        } catch {
          // ignore
        }
      }
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Best-effort temp cleanup on Windows.
      }
    }
  };
  return harness;
}

async function run() {
  // =========================================================================
  // 1. stop_session: running desk -> stopped (turn + jobs + subagents + queued
  //    prompts), Worktree/branch/session kept, idempotent, still continuable
  // =========================================================================
  {
    const h = await createHarness('StopRunningRepo');
    try {
      h.setPrefs({ mergePolicy: 'confirm' });
      const actionEnum = h.toolDef.parameters.properties.action.enum;
      assert(
        actionEnum.includes('stop_session') && actionEnum.includes('revoke_desk'),
        'tool action enum must expose stop_session and revoke_desk'
      );
      assert(
        h.toolDef.parameters.properties.confirmUnmerged?.type === 'boolean',
        'tool schema must expose confirmUnmerged'
      );
      assert(
        /stop_session/.test(h.toolDef.description) && /revoke_desk/.test(h.toolDef.description),
        'tool description must document stop_session and revoke_desk'
      );

      const d = await h.dispatch('修复登录', '修复登录鉴权失效问题');
      assert(d.ok && d.usedWorktree && d.worktreeBranch, `dispatch must create an isolated Worktree: ${JSON.stringify(d)}`);
      const sid = d.sessionId;
      const branch = d.worktreeBranch;
      const wtPath = h.wtBindings.get(sid).path;
      assert((await h.taskOf(sid))?.status === 'running', 'dispatched desk must be running');
      assert(
        (await h.leader()).awaitingDispatches.some((a) => a.sessionId === sid),
        'dispatch must register an awaiting auto-return'
      );

      const jobId = h.addJob(sid);
      const childId = h.addRunningChild(sid);
      const queuedId = h.queuePrompt(sid);

      const s = await h.tool({ action: 'stop_session', sessionId: sid });
      assert(s.ok === true && s.status === 'stopped' && s.async === false, `stop must succeed: ${JSON.stringify(s)}`);
      assert(
        s.stop.turnCancelled === true &&
          s.stop.killedJobs === 1 &&
          s.stop.jobsStillStopping === 0 &&
          s.stop.interruptedSubagents === 1 &&
          s.stop.droppedQueuedPrompts === 1,
        `stop must cancel the turn, jobs, subagents and queued prompts: ${JSON.stringify(s.stop)}`
      );
      assert(s.worktreeBranch === branch && s.kind === 'desk' && s.title === '修复登录', 'stop must report the kept branch');
      assert(h.logs.cancel.includes(sid), 'stop must cancel the executing turn');
      assert(h.logs.queueRemove.some((q) => q.itemId === queuedId), 'stop must drop still-pending queued prompts');
      assert(h.logs.kill.some((k) => k.id === jobId && k.caller === sid), 'stop must kill jobs owned by the session');
      assert(h.logs.interrupt.includes(childId), 'stop must interrupt running subagents');
      assert(h.jobs.get(jobId).status === 'killed', 'background job must be killed');

      const task = await h.taskOf(sid);
      assert(task && task.status !== 'running', 'stopped desk must not stay running');
      assert(task.progress.includes('已由 PM 停止'), `stopped desk must show the PM-stopped state: ${task.progress}`);
      assert(fs.existsSync(wtPath) && h.branchExists(branch), 'stop must keep the Worktree and branch');
      assert(h.activeSessionIds.includes(sid), 'stop must keep the session itself');
      const leader = await h.leader();
      assert(!leader.awaitingDispatches.some((a) => a.sessionId === sid), 'stop must clear the awaiting auto-return');
      assert(
        !(leader.recentMessageEnvelopes ?? []).some((e) => e.sessionId === sid) &&
          !(leader.recentFeedbackEvents ?? []).some((e) => e.sessionId === sid),
        'stop must not leave a pending or duplicated auto-return'
      );
      const meta = h.meta();
      assert(meta.dispatchedSessions?.[sid]?.awaitingReport === false, 'stop must clear persisted awaitingReport');
      assert(meta.stoppedSessions?.[sid]?.branch === branch, 'stop must persist the freeze marker');

      const cancelCount = h.logs.cancel.length;
      const again = await h.tool({ action: 'stop_session', sessionId: sid });
      assert(
        again.ok === true && again.status === 'already_ended' && again.stop.turnCancelled === false,
        `stop of an already-ended session must be idempotent: ${JSON.stringify(again)}`
      );
      assert(h.logs.cancel.length === cancelCount, 'already-ended stop must be side-effect free');

      const f = await h.tool({ action: 'followup_desk', sessionId: sid, text: '继续收尾' });
      assert(f.ok === true && f.sessionId === sid, `stopped desk must stay continuable: ${JSON.stringify(f)}`);
      assert(h.meta().stoppedSessions?.[sid] === undefined, 'followup must lift the freeze');
      assert((await h.taskOf(sid))?.status === 'running', 'followup must resume the same session');
      console.log('[PASS] 1. stop running desk: stopped, idempotent for ended sessions, still continuable');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 2. stop_session / revoke_desk: nonexistent or unmanaged sessionId -> error
  // =========================================================================
  {
    const h = await createHarness('ControlErrorRepo');
    try {
      h.store.setPmSessionId(h.archiveId, 'pm-self-session');
      const missing = await h.tool({ action: 'stop_session', sessionId: 'desk-does-not-exist' });
      assert(
        missing.ok === false && missing.status === 'not_found' && missing.code === 'SESSION_NOT_FOUND',
        `nonexistent stop must fail loudly: ${JSON.stringify(missing)}`
      );
      assert(typeof missing.error === 'string' && missing.error.length > 0, 'failure must carry a readable reason');
      const empty = await h.tool({ action: 'stop_session' });
      assert(empty.ok === false && empty.code === 'SESSION_ID_REQUIRED', 'empty sessionId must be rejected');
      const pmSelf = await h.tool({ action: 'stop_session', sessionId: 'pm-self-session' });
      assert(pmSelf.ok === false && pmSelf.code === 'SESSION_NOT_MANAGED', 'PM must never stop its own session');
      const missingRevoke = await h.tool({ action: 'revoke_desk', sessionId: 'desk-does-not-exist' });
      assert(
        missingRevoke.ok === false && missingRevoke.status === 'not_found' && missingRevoke.code === 'SESSION_NOT_FOUND',
        `nonexistent revoke must fail loudly: ${JSON.stringify(missingRevoke)}`
      );
      assert(
        h.logs.cancel.length === 0 && h.logs.archive.length === 0 && h.logs.prompt.length === 0,
        'error paths must not touch any session'
      );
      console.log('[PASS] 2. nonexistent / unmanaged sessionId returns a readable error with zero side effects');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 3. revoke_desk: running desk -> cancelled, Worktree + branch reclaimed,
  //    session archived, canvas / task panel / read state / feedback purged
  // =========================================================================
  {
    const h = await createHarness('RevokeRunningRepo');
    try {
      h.setPrefs({ mergePolicy: 'confirm' });
      const d = await h.dispatch('重构缓存', '重构缓存模块');
      const sid = d.sessionId;
      const branch = d.worktreeBranch;
      const wtPath = h.wtBindings.get(sid).path;
      const jobId = h.addJob(sid);
      assert(h.meta().deskSeatOrder?.[sid] !== undefined, 'dispatched desk must own a canvas seat order');

      const r = await h.tool({ action: 'revoke_desk', sessionId: sid });
      assert(r.ok === true && r.status === 'revoked' && r.async === false, `revoke must succeed: ${JSON.stringify(r)}`);
      assert(r.stop.turnCancelled === true && r.stop.killedJobs === 1, 'revoke must cancel the running task first');
      assert(
        r.worktree.hadWorktree &&
          r.worktree.branch === branch &&
          r.worktree.worktreeRemoved === true &&
          r.worktree.branchDeleted === true &&
          r.worktree.dirtyFiles === 0,
        `revoke must reclaim the Worktree and branch: ${JSON.stringify(r.worktree)}`
      );
      assert(
        r.cleanup.sessionArchived && r.cleanup.canvasCleared && r.cleanup.readStateCleared && r.cleanup.awaitingCleared,
        `revoke must report full cleanup: ${JSON.stringify(r.cleanup)}`
      );
      assert(!fs.existsSync(wtPath), 'Worktree directory must be reclaimed');
      assert(!h.branchExists(branch), 'local branch must be deleted');
      assert(!h.activeSessionIds.includes(sid) && h.archivedSessionIds.has(sid), 'revoked session must be archived');
      assert((await h.taskOf(sid)) === undefined, 'revoked desk must leave the canvas and task panel');
      const leader = await h.leader();
      assert(leader.awaitingDispatches.length === 0, 'revoke must clear awaiting auto-return records');
      assert(
        !(leader.recentMessageEnvelopes ?? []).some((e) => e.sessionId === sid) &&
          !(leader.recentFeedbackEvents ?? []).some((e) => e.sessionId === sid),
        'revoke must purge structured feedback dynamics of the desk'
      );
      const meta = h.meta();
      assert(
        !meta.dispatchedSessions?.[sid] &&
          !(meta.dispatchedSessionIds ?? []).includes(sid) &&
          !meta.sessionLifecycles?.[sid],
        'revoke must drop dispatched record, id and lifecycle'
      );
      assert(
        !meta.readCompletedSessionIds.includes(sid) && !meta.deskSeatOrder?.[sid] && !meta.stoppedSessions?.[sid],
        'revoke must drop read state, seat order and stop marker'
      );
      assert(meta.revokedSessions?.[sid]?.branch === branch, 'revoke must record a tombstone');
      assert(h.jobs.get(jobId).status === 'killed', 'revoke must kill background jobs');

      const promptsBefore = h.logs.prompt.length;
      const f = await h.tool({ action: 'followup_desk', sessionId: sid, text: '继续' });
      assert(f.ok === false && f.code === 'DESK_REVOKED', `revoked desk must not be revived: ${JSON.stringify(f)}`);
      assert(
        h.logs.prompt.length === promptsBefore && !h.activeSessionIds.includes(sid),
        'followup on a revoked desk must not prompt or unarchive it'
      );
      const again = await h.tool({ action: 'revoke_desk', sessionId: sid });
      assert(again.ok === true && again.status === 'already_revoked', 'repeat revoke must return already_revoked');
      const stopped = await h.tool({ action: 'stop_session', sessionId: sid });
      assert(
        stopped.ok === true && stopped.status === 'already_ended' && stopped.code === 'SESSION_REVOKED',
        'stop of a revoked session must be idempotent'
      );
      console.log('[PASS] 3. revoke running desk: reclaimed, archived, purged, and not revivable');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 4. revoke_desk: completed but unmerged desk -> blocked until the human
  //    decision is passed explicitly, then reclaimed
  // =========================================================================
  {
    const h = await createHarness('RevokeUnmergedRepo');
    try {
      h.setPrefs({ mergePolicy: 'confirm' });
      const d = await h.dispatch('新增导出', '新增导出功能');
      const sid = d.sessionId;
      const branch = d.worktreeBranch;
      const wtPath = h.wtBindings.get(sid).path;
      h.setRunning(sid, false);
      fs.writeFileSync(path.join(wtPath, 'feature.txt'), 'done\n', 'utf8');
      git(wtPath, ['add', 'feature.txt']);
      git(wtPath, ['commit', '-m', 'feat: export']);

      const r1 = await h.tool({ action: 'revoke_desk', sessionId: sid });
      assert(
        r1.ok === false &&
          r1.status === 'blocked' &&
          r1.blocked === true &&
          r1.needsConfirmation === true &&
          r1.code === 'UNMERGED_COMMITS',
        `unmerged commits must block until confirmed: ${JSON.stringify(r1)}`
      );
      assert(
        r1.worktree.aheadCommits === 1 && r1.worktree.worktreeRemoved === false && r1.worktree.branchDeleted === false,
        `blocked revoke must report unmerged commits and reclaim nothing: ${JSON.stringify(r1.worktree)}`
      );
      assert(
        fs.existsSync(wtPath) && h.branchExists(branch) && h.activeSessionIds.includes(sid),
        'blocked revoke must keep Worktree, branch and session'
      );
      assert(r1.cleanup.sessionArchived === false, 'blocked revoke must not archive or purge');
      assert(h.ensureState(sid).running === false, 'blocked revoke must still stop the desk');

      const r2 = await h.tool({ action: 'revoke_desk', sessionId: sid, confirmUnmerged: true });
      assert(
        r2.ok === true && r2.status === 'revoked' && r2.worktree.branchDeleted === true,
        `confirmed revoke must reclaim: ${JSON.stringify(r2)}`
      );
      assert(
        !fs.existsSync(wtPath) && !h.branchExists(branch) && !h.activeSessionIds.includes(sid),
        'confirmed revoke must remove Worktree, branch and session'
      );
      console.log('[PASS] 4. revoke completed-but-unmerged desk: blocked until confirmed, then reclaimed');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 5. revoke_desk: already merged desk -> explicit already_merged status
  // =========================================================================
  {
    const h = await createHarness('RevokeMergedRepo');
    try {
      h.setPrefs({ mergePolicy: 'confirm' });
      const d = await h.dispatch('修文档', '修复文档');
      const sid = d.sessionId;
      const branch = d.worktreeBranch;
      const wtPath = h.wtBindings.get(sid).path;
      h.setRunning(sid, false);
      fs.writeFileSync(path.join(wtPath, 'doc.md'), 'doc\n', 'utf8');
      git(wtPath, ['add', 'doc.md']);
      git(wtPath, ['commit', '-m', 'docs: fix']);
      git(h.repoDir, ['merge', '--no-ff', '-m', `merge ${branch}`, branch]);
      // The merge pipeline already reclaimed the Worktree + branch and recorded the merged lifecycle.
      git(h.repoDir, ['worktree', 'remove', wtPath]);
      git(h.repoDir, ['branch', '-d', branch]);
      h.store.upsertSessionLifecycle(h.archiveId, sid, { missionEnded: 'merged' });

      const r = await h.tool({ action: 'revoke_desk', sessionId: sid });
      assert(r.ok === true && r.status === 'already_merged', `merged desk must return already_merged: ${JSON.stringify(r)}`);
      assert(r.cleanup.sessionArchived === true && r.cleanup.canvasCleared === true, 'merged revoke must finish residual cleanup');
      assert(
        !h.activeSessionIds.includes(sid) && (await h.taskOf(sid)) === undefined,
        'merged revoke must leave no residual canvas entry'
      );
      assert(h.meta().revokedSessions?.[sid], 'merged revoke must record a tombstone');
      console.log('[PASS] 5. revoke already-merged desk: explicit already_merged status with residual cleanup');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 6. revoke_desk: uncommitted changes -> hard block, nothing discarded
  // =========================================================================
  {
    const h = await createHarness('RevokeDirtyRepo');
    try {
      h.setPrefs({ mergePolicy: 'confirm' });
      const d = await h.dispatch('调整样式', '调整样式');
      const sid = d.sessionId;
      const branch = d.worktreeBranch;
      const wtPath = h.wtBindings.get(sid).path;
      fs.writeFileSync(path.join(wtPath, 'app.txt'), 'line 1\nline 2\nlocal edit\n', 'utf8');
      fs.writeFileSync(path.join(wtPath, 'scratch.txt'), 'untracked\n', 'utf8');

      const r = await h.tool({ action: 'revoke_desk', sessionId: sid });
      assert(
        r.ok === false && r.status === 'blocked' && r.blocked === true && r.code === 'UNCOMMITTED_CHANGES',
        `uncommitted changes must hard-block: ${JSON.stringify(r)}`
      );
      assert(r.needsConfirmation !== true, 'uncommitted changes must not offer a confirm escape');
      assert(
        r.worktree.dirtyFiles === 2 && r.worktree.worktreeRemoved === false && r.worktree.branchDeleted === false,
        `blocked revoke must report dirty files and reclaim nothing: ${JSON.stringify(r.worktree)}`
      );
      assert(
        r.dirtyPaths.includes('app.txt') && r.dirtyPaths.includes('scratch.txt'),
        'blocked revoke must name the uncommitted paths'
      );
      assert(r.stop.turnCancelled === true, 'blocked revoke must stop the desk first');
      assert(
        fs.readFileSync(path.join(wtPath, 'app.txt'), 'utf8').includes('local edit') &&
          fs.existsSync(path.join(wtPath, 'scratch.txt')),
        'uncommitted changes must never be discarded'
      );
      assert(h.branchExists(branch) && h.activeSessionIds.includes(sid), 'blocked revoke must keep branch and session');
      assert(Boolean(h.meta().stoppedSessions?.[sid]), 'blocked desk must stay frozen against GC / auto-merge');

      const forced = await h.tool({ action: 'revoke_desk', sessionId: sid, confirmUnmerged: true });
      assert(
        forced.ok === false && forced.status === 'blocked' && forced.code === 'UNCOMMITTED_CHANGES',
        'confirmUnmerged must never bypass uncommitted changes'
      );

      // Human decision: clean the Worktree, then revoke succeeds.
      git(wtPath, ['checkout', '--', '.']);
      git(wtPath, ['clean', '-fd']);
      const ok = await h.tool({ action: 'revoke_desk', sessionId: sid });
      assert(
        ok.ok === true && ok.status === 'revoked' && !fs.existsSync(wtPath) && !h.branchExists(branch),
        `revoke must succeed after the human cleaned the Worktree: ${JSON.stringify(ok)}`
      );
      console.log('[PASS] 6. revoke with uncommitted changes: hard-blocked, nothing discarded, succeeds after human cleanup');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 7. stop freeze: no acceptance card / auto-merge trigger / GC reclaim until
  //    the next followup lifts the freeze
  // =========================================================================
  {
    const h = await createHarness('StopFreezeRepo');
    try {
      h.setPrefs({ mergePolicy: 'confirm' });
      const { WorktreeOrchestrator } = await import(
        pathToFileURL(path.join(ROOT, 'dist', 'host', 'worktree-orchestrator.js')).href
      );
      const orchestrator = new WorktreeOrchestrator(h.ctx, h.store);
      const d = await h.dispatch('冻结验证', '验证冻结语义');
      const sid = d.sessionId;
      const branch = d.worktreeBranch;
      const wtPath = h.wtBindings.get(sid).path;

      const s = await h.tool({ action: 'stop_session', sessionId: sid });
      assert(s.ok === true && s.status === 'stopped', `stop must succeed: ${JSON.stringify(s)}`);
      fs.writeFileSync(path.join(wtPath, 'frozen.txt'), 'frozen\n', 'utf8');
      git(wtPath, ['add', 'frozen.txt']);
      git(wtPath, ['commit', '-m', 'feat: frozen']);

      const frozenMeta = h.meta();
      assert(
        h.store.isSessionStoppedByPm(frozenMeta, sid) && h.store.isBranchFrozenByPmStop(frozenMeta, branch),
        'stop must freeze the session and its branch'
      );
      const reconciled = await orchestrator.reconcileCommittedPmWorktreesAsync(
        h.archiveId,
        'StopFreezeRepo',
        h.repoDir,
        { force: true }
      );
      assert(
        reconciled === 0 && !h.meta().readyWorktrees.some((c) => c.branch === branch),
        'frozen branch must never get an acceptance card (no auto-merge trigger)'
      );
      const gc = await orchestrator.runWorktreeGcAsync(h.archiveId, 'StopFreezeRepo', h.repoDir, {
        force: true,
        emptyCooldownMs: 0
      });
      assert((gc.protectedPmStopped ?? []).includes(branch), 'Worktree GC must protect the frozen branch');
      assert(fs.existsSync(wtPath) && h.branchExists(branch), 'frozen Worktree and branch must survive GC');

      // Control: once followup lifts the freeze, the same reconcile surfaces the card again.
      const f = await h.tool({ action: 'followup_desk', sessionId: sid, text: '继续' });
      assert(f.ok === true, `followup must lift the freeze: ${JSON.stringify(f)}`);
      h.setRunning(sid, false);
      await orchestrator.reconcileCommittedPmWorktreesAsync(h.archiveId, 'StopFreezeRepo', h.repoDir, { force: true });
      assert(
        h.meta().readyWorktrees.some((c) => c.branch === branch && c.status === 'pending'),
        'unfrozen branch must surface its acceptance card again'
      );
      console.log('[PASS] 7. stopped desk stays frozen: no acceptance card, no auto-merge trigger, GC-protected until followup');
    } finally {
      h.cleanup();
    }
  }

  console.log('\n[PASS] All PM session control (stop_session / revoke_desk) tests passed.');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
