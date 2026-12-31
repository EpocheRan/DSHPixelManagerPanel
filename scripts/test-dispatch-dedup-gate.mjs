import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Dispatch Dedup Gate Test Failed: ${msg}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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

async function waitFor(check, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

const hostMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);
const pkgMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'index.js')).href);
const dedupMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'dispatch-dedup-governor.js')).href);
const orchMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'worktree-orchestrator.js')).href);
const storeMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'storage', 'pm-store.js')).href);

const { buildTaskFingerprint, classifyFailureReason, appendAntiDuplicateHint, DispatchDedupGovernor, ANTI_DUPLICATE_HINT, MAX_TASK_REDISPATCHES } =
  dedupMod;

// =========================================================================
// Part A: pure fingerprint / classification / hint semantics
// =========================================================================
{
  const a = buildTaskFingerprint({ title: '修复 登录 Bug', mutationClass: 'repo_mutation' });
  const b = buildTaskFingerprint({ title: '修复登录Bug', mutationClass: 'repo_mutation' });
  const c = buildTaskFingerprint({ title: '修复登录Bug', mutationClass: 'independent_artifact' });
  const d = buildTaskFingerprint({ title: '修复登录Bug', mutationClass: 'repo_mutation', artifactPath: 'docs/a.html' });
  assert(a.key === b.key && a.basis === 'title', 'normalized title + mutationClass must be a stable fingerprint');
  assert(a.key !== c.key, 'mutationClass must take part in the fingerprint');
  assert(a.key !== d.key, 'artifact path must take part in the fingerprint');

  const k1 = buildTaskFingerprint({ taskKey: 'proto-login', title: '标题一' });
  const k2 = buildTaskFingerprint({ taskKey: 'proto-login', title: '完全不同的标题', mutationClass: 'readonly' });
  assert(k1.key === k2.key && k1.basis === 'task_key', 'explicit taskKey must be authoritative on its own');
  const p = buildTaskFingerprint({ text: '把登录页原型重做一版' });
  assert(p.basis === 'prompt' && p.key.startsWith('p:'), 'title-less dispatch must fall back to the prompt basis');

  for (const reason of [
    'HTTP 429 Too Many Requests',
    'account pool cooldown, retry later',
    '账号池冷却中',
    'fetch failed: ECONNRESET',
    '网络抖动',
    'upstream 503 Service Unavailable',
    'Request timed out'
  ]) {
    assert(classifyFailureReason(reason) === 'self_healable', `must classify as self-healable: ${reason}`);
  }
  for (const reason of ['TypeError: x is not a function', '单测未通过：断言失败', 'pre-commit hook rejected']) {
    assert(classifyFailureReason(reason) === 'not_self_healable', `must classify as not self-healable: ${reason}`);
  }
  assert(classifyFailureReason('') === 'unknown' && classifyFailureReason(undefined) === 'unknown', 'empty reason must be unknown');

  const hinted = appendAntiDuplicateHint('请实现登录页原型');
  assert(hinted.includes(ANTI_DUPLICATE_HINT) && hinted.startsWith('请实现登录页原型'), 'dispatch text must carry the anti-duplicate hint');
  assert(appendAntiDuplicateHint(hinted) === hinted, 'hint injection must be idempotent');
  console.log('[PASS] A. fingerprint definition, failure classification and anti-duplicate hint');
}

// =========================================================================
// Part B: governor-level gate decisions (real store + real git repo)
// =========================================================================
function createGovernorHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dedup-gate-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(tmp, 'dsh-home');
  const repoDir = path.join(tmp, 'repo');
  initGitRepo(repoDir);
  const store = new storeMod.PmStore();
  const bundle = store.ensureProjectArchive({ workspaceId: 'ws-1', name: 'GateRepo', path: repoDir });
  const archiveId = bundle.meta.archiveId;
  const orchestrator = new orchMod.WorktreeOrchestrator({ get: () => undefined }, store);
  const live = new Set();
  const queued = [];
  const governor = new DispatchDedupGovernor(store, orchestrator, {
    isSessionLiveRunning: (sessionId) => live.has(sessionId),
    listPendingQueuedFingerprints: () => queued
  });
  const fp = (title, extra = {}) => buildTaskFingerprint({ title, mutationClass: 'repo_mutation', ...extra });
  const evaluate = (fingerprint, extra = {}) =>
    governor.evaluate({ archiveId, wsPath: repoDir, fingerprint, confirmRedispatch: false, ...extra });
  return {
    tmp,
    repoDir,
    store,
    archiveId,
    governor,
    live,
    queued,
    fp,
    evaluate,
    dispatch: (fingerprint, sessionId, extra = {}) =>
      governor.recordDispatch({ archiveId, fingerprint, title: fingerprint.label, sessionId, ...extra }),
    meta: () => store.getMetaByArchiveId(archiveId),
    cleanup: () => {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // best-effort temp cleanup
      }
    }
  };
}

{
  const h = createGovernorHarness();
  try {
    // B1. first dispatch is allowed; a live same-fingerprint desk hard-blocks the second one.
    const fingerprint = h.fp('修复登录');
    const first = await h.evaluate(fingerprint);
    assert(first.allowed === true && first.isRedispatch === false, `first dispatch must be allowed: ${JSON.stringify(first)}`);
    h.dispatch(fingerprint, 'sess-1');
    h.live.add('sess-1');
    const dup = await h.evaluate(fingerprint);
    assert(dup.allowed === false && dup.code === 'DUPLICATE_TASK_RUNNING', `live duplicate must hard-block: ${JSON.stringify(dup)}`);
    assert(dup.duplicateOf?.sessionId === 'sess-1' && dup.duplicateOf.status === 'running', 'duplicate block must name the running desk');
    assert(h.meta().taskDispatchLedger[fingerprint.key].attempts.length === 1, 'blocked dispatch must not create an attempt');

    // B2. background-queued same fingerprint hard-blocks too.
    const queuedFp = h.fp('排队中的任务');
    h.queued.push(queuedFp.key);
    const queuedDup = await h.evaluate(queuedFp);
    assert(queuedDup.allowed === false && queuedDup.code === 'DUPLICATE_TASK_RUNNING', 'queued duplicate must hard-block');
    h.queued.length = 0;

    // B3. explicit artifact / branch existence hard-blocks before any ledger lookup.
    fs.mkdirSync(path.join(h.repoDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(h.repoDir, 'docs', 'report.html'), '<!doctype html>', 'utf8');
    const artifactBlock = await h.evaluate(h.fp('产出报告'), { artifactPath: 'docs/report.html' });
    assert(
      artifactBlock.allowed === false && artifactBlock.code === 'ARTIFACT_ALREADY_EXISTS',
      `existing artifact must hard-block: ${JSON.stringify(artifactBlock)}`
    );
    git(h.repoDir, ['branch', 'pm/already-there']);
    const branchBlock = await h.evaluate(h.fp('重做分支'), { branch: 'pm/already-there' });
    assert(
      branchBlock.allowed === false && branchBlock.code === 'BRANCH_ALREADY_EXISTS',
      `existing branch must hard-block: ${JSON.stringify(branchBlock)}`
    );
    h.store.upsertDeliverables(h.archiveId, [
      {
        id: 'deliv-1',
        filePath: path.join(h.repoDir, 'deliverables', 'proto.html'),
        displayPath: 'deliverables/proto.html',
        fileName: 'proto.html',
        extension: '.html',
        category: 'html',
        sizeBytes: 12,
        sourceKind: 'present',
        sourceSessionId: 'sess-other',
        sourceTitle: '原型',
        sourceRole: 'desk',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }
    ]);
    const ledgerArtifactBlock = await h.evaluate(h.fp('重做原型'), { artifactPath: 'deliverables/proto.html' });
    assert(
      ledgerArtifactBlock.allowed === false && ledgerArtifactBlock.code === 'ARTIFACT_ALREADY_EXISTS',
      'artifact already recorded in the deliverable ledger must hard-block'
    );

    // B4. PM-stopped desk without output: blocked with the followup/revoke hint.
    h.live.delete('sess-1');
    h.store.markSessionStoppedByPm(h.archiveId, 'sess-1', null);
    const stopped = await h.evaluate(fingerprint);
    assert(stopped.allowed === false && stopped.code === 'DUPLICATE_TASK_STOPPED', `stopped desk must block: ${JSON.stringify(stopped)}`);
    assert(stopped.duplicateOf?.status === 'stopped', 'stopped block must report the stopped status');
    console.log('[PASS] B1-B4. running / queued / artifact / branch / stopped duplicates are hard-blocked');
  } finally {
    h.cleanup();
  }
}

{
  const h = createGovernorHarness();
  try {
    // B5. produced output (branch commits) is never a failure: duplicate dispatch stays blocked as unsettled.
    git(h.repoDir, ['checkout', '-b', 'pm/produced']);
    fs.writeFileSync(path.join(h.repoDir, 'produced.txt'), 'done\n', 'utf8');
    git(h.repoDir, ['add', 'produced.txt']);
    git(h.repoDir, ['commit', '-m', 'feat: produced']);
    git(h.repoDir, ['checkout', 'main']);
    const fingerprint = h.fp('产出任务');
    h.dispatch(fingerprint, 'sess-prod', { branch: 'pm/produced' });
    h.governor.recordFailureSignal(h.archiveId, 'sess-prod', 'HTTP 429 rate limit exceeded');
    const produced = await h.evaluate(fingerprint);
    assert(
      produced.allowed === false && produced.code === 'DUPLICATE_TASK_UNSETTLED',
      `produced attempt must block duplicates as unsettled: ${JSON.stringify(produced)}`
    );
    assert(produced.duplicateOf?.status === 'unsettled', 'unsettled block must report the unsettled status');

    // B6. self-healable failure with no output: human confirmation required, never auto re-dispatch.
    const healFp = h.fp('限流任务');
    h.dispatch(healFp, 'sess-429');
    h.governor.recordFailureSignal(h.archiveId, 'sess-429', 'HTTP 429 Too Many Requests');
    h.governor.recordAttemptSettled({ archiveId: h.archiveId, sessionId: 'sess-429', produced: false, errored: true, stillRunning: false });
    const heal = await h.evaluate(healFp);
    assert(
      heal.allowed === false && heal.code === 'FAILURE_SELF_HEALABLE_NEEDS_HUMAN' && heal.needsConfirmation === true,
      `self-healable failure must not auto re-dispatch: ${JSON.stringify(heal)}`
    );
    const healConfirmed = await h.evaluate(healFp, { confirmRedispatch: true });
    assert(
      healConfirmed.allowed === true && healConfirmed.isRedispatch === true && healConfirmed.previousSessionId === 'sess-429',
      `human-confirmed re-dispatch must be allowed: ${JSON.stringify(healConfirmed)}`
    );

    // B7. unknown failure reason: human confirmation required.
    const unknownFp = h.fp('未知原因任务');
    h.dispatch(unknownFp, 'sess-unknown');
    h.governor.recordAttemptSettled({ archiveId: h.archiveId, sessionId: 'sess-unknown', produced: false, errored: false, stillRunning: false });
    const unknown = await h.evaluate(unknownFp);
    assert(
      unknown.allowed === false && unknown.code === 'REDISPATCH_REASON_UNKNOWN' && unknown.needsConfirmation === true,
      `unknown failure reason must need a human: ${JSON.stringify(unknown)}`
    );

    // B8. not-self-healable failure with no output and an ended session is the only auto-allowed re-dispatch.
    const hardFp = h.fp('断言失败任务');
    h.dispatch(hardFp, 'sess-hard');
    h.governor.recordFailureSignal(h.archiveId, 'sess-hard', '单测未通过：断言失败');
    h.governor.recordAttemptSettled({ archiveId: h.archiveId, sessionId: 'sess-hard', produced: false, errored: true, stillRunning: false });
    const hard = await h.evaluate(hardFp);
    assert(hard.allowed === true && hard.isRedispatch === true, `not-self-healable failure must allow one re-dispatch: ${JSON.stringify(hard)}`);

    // B9. redispatch ledger + limit: the second re-dispatch needs a human.
    h.dispatch(hardFp, 'sess-hard-2', { redispatchOf: 'sess-hard', redispatchReason: '单测未通过：断言失败' });
    h.governor.recordFailureSignal(h.archiveId, 'sess-hard-2', '单测未通过：断言失败');
    h.governor.recordAttemptSettled({ archiveId: h.archiveId, sessionId: 'sess-hard-2', produced: false, errored: true, stillRunning: false });
    const entry = h.meta().taskDispatchLedger[hardFp.key];
    assert(entry.redispatchCount === 1 && entry.attempts.length === 2, 'redispatch ledger must persist attempts and count');
    assert(entry.attempts[1].redispatchOf === 'sess-hard' && entry.attempts[1].redispatchReason, 'ledger must record the original session and reason');
    assert(MAX_TASK_REDISPATCHES === 1, 'default redispatch limit must be 1');
    const limited = await h.evaluate(hardFp);
    assert(
      limited.allowed === false && limited.code === 'REDISPATCH_LIMIT_REACHED' && limited.needsConfirmation === true,
      `redispatch limit must need a human: ${JSON.stringify(limited)}`
    );

    // B10. revoked attempts are explicit human decisions (never self-healable) and still count toward the limit.
    const revokedFp = h.fp('被撤销任务');
    h.dispatch(revokedFp, 'sess-revoked');
    h.governor.recordAttemptRevoked(h.archiveId, 'sess-revoked');
    const afterRevoke = await h.evaluate(revokedFp);
    assert(afterRevoke.allowed === true && afterRevoke.isRedispatch === true, 'first re-dispatch after a revoke is allowed');
    h.dispatch(revokedFp, 'sess-revoked-2', { redispatchOf: 'sess-revoked' });
    h.governor.recordAttemptRevoked(h.archiveId, 'sess-revoked-2');
    const afterSecondRevoke = await h.evaluate(revokedFp);
    assert(
      afterSecondRevoke.allowed === false && afterSecondRevoke.code === 'REDISPATCH_LIMIT_REACHED',
      `revoked attempts must still respect the redispatch limit: ${JSON.stringify(afterSecondRevoke)}`
    );

    // B11. an anomaly signal while the session is still running never settles the attempt as failed.
    const runningFp = h.fp('仍在跑的任务');
    h.dispatch(runningFp, 'sess-running');
    h.live.add('sess-running');
    h.governor.recordFailureSignal(h.archiveId, 'sess-running', 'fetch failed: ECONNRESET');
    h.governor.recordAttemptSettled({ archiveId: h.archiveId, sessionId: 'sess-running', produced: false, errored: true, stillRunning: true });
    assert(
      h.meta().taskDispatchLedger[runningFp.key].attempts[0].outcome === 'running',
      'an anomaly notice while running must not mark the attempt failed'
    );
    const stillRunning = await h.evaluate(runningFp);
    assert(stillRunning.allowed === false && stillRunning.code === 'DUPLICATE_TASK_RUNNING', 'running attempt must block duplicates');
    console.log('[PASS] B5-B11. produced / self-healable / unknown / limit / revoke / anomaly-signal semantics');
  } finally {
    h.cleanup();
  }
}

// =========================================================================
// Part C: host-level dispatch path (real apply(ctx) + mocked DSH services)
// =========================================================================
async function createHostHarness(repoName) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dedup-host-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(tmp, 'dsh-home');
  const repoDir = path.join(tmp, repoName);
  initGitRepo(repoDir);

  const listeners = new Map();
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };

  let seq = 1;
  let routeHandler = null;
  let studioTool = null;
  const sessionMap = new Map();
  const agentMap = new Map();
  const workingDirs = new Map();
  const wtBindings = new Map();
  const activeSessionIds = [];
  const createdIds = [];
  const promptCalls = [];
  const states = new Map();

  const wsEntity = () => ({
    id: 'ws-1',
    defaultEnvironmentId: 'env-1',
    title: repoName,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sessionIds: [...activeSessionIds]
  });
  const ensureState = (id) => {
    let st = states.get(id);
    if (!st) {
      st = { running: false, queue: [] };
      states.set(id, st);
    }
    return st;
  };
  const makeSession = (id, cwd) => {
    const events = [];
    const sess = { id, header: { id, cwd, origin: 'user' }, title: '任务', seq: 0, snapshotEvents: () => events, readEvents: async () => events };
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
      archiveSession: async (sid) => {
        const idx = activeSessionIds.indexOf(sid);
        if (idx >= 0) activeSessionIds.splice(idx, 1);
        emit('workspace/session-archived', { sessionId: sid });
      },
      unarchiveSession: async (sid) => {
        if (!activeSessionIds.includes(sid)) activeSessionIds.push(sid);
      }
    },
    sessions: { get: (id) => sessionMap.get(id), list: () => [...sessionMap.values()], flush: async () => true },
    agents: {
      get: (id) => agentMap.get(id),
      list: () => [...agentMap.values()],
      create: async (opts) => {
        const id = opts?.sessionId ?? `agent-${seq++}`;
        const ag = makeAgent(id, opts?.meta?.cwd ?? repoDir);
        return { agent: ag, dispose: async () => undefined };
      },
      resume: async (opts) => ({ agent: agentMap.get(opts.resumeSessionId) ?? makeAgent(opts.resumeSessionId, repoDir), dispose: async () => undefined })
    },
    sessionController: {
      list: async () => ({ items: [...sessionMap.values()].map((s) => ({ sessionId: s.id, running: ensureState(s.id).running })) }),
      create: async ({ cwd } = {}) => {
        const id = `desk-${seq++}`;
        createdIds.push(id);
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
        promptCalls.push({ sessionId: req.sessionId, text: req.content.map((c) => c.text ?? '').join('\n') });
        setRunning(req.sessionId, true);
        return { accepted: true };
      },
      state: async ({ sessionId }) => {
        const st = ensureState(sessionId);
        return { cursor: 0, active: st.running, running: st.running, queue: st.queue, pendingInput: [] };
      },
      cancel: ({ sessionId }) => {
        const st = ensureState(sessionId);
        st.running = false;
        const ag = agentMap.get(sessionId);
        if (ag) ag.status = 'idle';
        emit('api-session/status', sessionId, false);
        return { accepted: true };
      },
      updateQueue: async () => ({ accepted: true })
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
        return b ? { editable: true, created: { path: b.path, branch: b.branch, baseCommit: b.baseCommit, repositoryRoot: b.repositoryRoot } } : { editable: true, created: null, entered: null };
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
        const block = list.split('\n\n').find((b) => b.includes(`branch refs/heads/${request.name}`));
        const wtPath = block?.split('\n').find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
        if (!wtPath) throw new Error(`worktree not found for ${request.name}`);
        workingDirs.set(ag.id, wtPath);
        wtBindings.set(ag.id, { path: wtPath, branch: request.name, baseCommit: git(repoDir, ['rev-parse', 'HEAD']), repositoryRoot: repoDir });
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
    const req = { method, url: `/api/pixel-office-pm${subPath}`, on: () => undefined, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; } };
    const res = { writeHead: (code) => { statusCode = code; }, end: (chunk) => { body += chunk ?? ''; } };
    await routeHandler(req, res);
    return { statusCode, json: body ? JSON.parse(body) : null };
  };
  const snapshot = async () => (await callApi('GET', '/snapshot')).json;
  const first = await snapshot();
  const pmId = first.leaders[0].id;
  const archiveId = first.leaders[0].archiveId;
  const store = new pkgMod.PmStore();
  store.writePrefOverrides(archiveId, { mergePolicy: 'confirm' });

  return {
    repoDir,
    pmId,
    archiveId,
    store,
    createdIds,
    promptCalls,
    wtBindings,
    tool: (args) => studioTool.execute({ pmId, ...args }),
    toolDef: studioTool,
    snapshot,
    emit,
    setRunning,
    ensureState,
    agentMap,
    ledgerAttempt: (fingerprintKey, sessionId) =>
      store.getMetaByArchiveId(archiveId).taskDispatchLedger?.[fingerprintKey]?.attempts.find((a) => a.sessionId === sessionId),
    /** End a session without output (no commits, no deliverables). */
    endSession: (sid) => {
      const st = ensureState(sid);
      st.running = false;
      const ag = agentMap.get(sid);
      if (ag) ag.status = 'idle';
      store.markDispatchedSessionReported(archiveId, sid);
      emit('api-session/status', sid, false);
    },
    /** Emit a host error notification for the session (signal only). */
    failSession: (sid, message, { keepRunning = false } = {}) => {
      const st = ensureState(sid);
      st.running = keepRunning;
      const ag = agentMap.get(sid);
      if (ag) ag.status = keepRunning ? 'running' : 'idle';
      emit('api-session/error', sid, message);
    },
    commitInWorktree: (sid, file, content) => {
      const wtPath = wtBindings.get(sid).path;
      fs.writeFileSync(path.join(wtPath, file), content, 'utf8');
      git(wtPath, ['add', file]);
      git(wtPath, ['commit', '-m', `feat: ${file}`]);
    },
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
        // best-effort temp cleanup
      }
    }
  };
}

{
  const h = await createHostHarness('DedupHostRepo');
  try {
    const props = h.toolDef.parameters.properties;
    for (const key of ['taskKey', 'artifactPath', 'branch', 'confirmRedispatch']) {
      assert(props[key], `tool schema must expose ${key}`);
    }
    assert(/dedup|task fingerprint/i.test(h.toolDef.description), 'tool description must document the dedup gate');

    // C1. duplicate dispatch while the first desk is running is hard-blocked; nothing is created or prompted.
    const d1 = await h.tool({ action: 'dispatch_desk', title: '修复登录', text: '修复登录鉴权失效' });
    assert(d1.ok === true && d1.sessionId && d1.taskFingerprint, `first dispatch must succeed with a fingerprint: ${JSON.stringify(d1)}`);
    const sid = d1.sessionId;
    const createdAfterFirst = h.createdIds.length;
    const promptsAfterFirst = h.promptCalls.length;
    assert(
      h.promptCalls[promptsAfterFirst - 1].text.includes(ANTI_DUPLICATE_HINT),
      'dispatch instruction must automatically carry the anti-duplicate hint'
    );
    const dup = await h.tool({ action: 'dispatch_desk', title: '修复登录', text: '修复登录鉴权失效' });
    assert(dup.ok === false && dup.code === 'DUPLICATE_TASK_RUNNING', `duplicate dispatch must be hard-blocked: ${JSON.stringify(dup)}`);
    assert(dup.duplicateOf?.sessionId === sid && dup.duplicateOf.status === 'running', 'blocked dispatch must name the running desk');
    assert(dup.taskFingerprint === d1.taskFingerprint, 'both dispatches must share one fingerprint');
    assert(h.createdIds.length === createdAfterFirst && h.promptCalls.length === promptsAfterFirst, 'blocked dispatch must not create or prompt a session');

    // C2. the suggested alternative keeps working: followup to the existing desk.
    const f = await h.tool({ action: 'followup_desk', sessionId: sid, text: '补一条回归测试' });
    assert(f.ok === true && f.sessionId === sid, `followup must remain available: ${JSON.stringify(f)}`);
    assert(h.promptCalls[h.promptCalls.length - 1].text.includes(ANTI_DUPLICATE_HINT), 'followup instruction must carry the anti-duplicate hint');

    // C3. explicit taskKey dedups across different titles.
    const keyed = await h.tool({ action: 'dispatch_desk', taskKey: 'proto-login', title: '登录原型 A', text: '做登录原型' });
    assert(keyed.ok === true, `keyed dispatch must succeed: ${JSON.stringify(keyed)}`);
    const keyedDup = await h.tool({ action: 'dispatch_desk', taskKey: 'proto-login', title: '登录原型 B（改标题重试）', text: '再做一次' });
    assert(keyedDup.ok === false && keyedDup.code === 'DUPLICATE_TASK_RUNNING', 'same taskKey with a different title must still be blocked');

    // C4. existing artifact / branch hard-block before any session is created.
    const createdBeforeArtifact = h.createdIds.length;
    fs.mkdirSync(path.join(h.repoDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(h.repoDir, 'docs', 'proto.html'), '<!doctype html>', 'utf8');
    const artifact = await h.tool({ action: 'dispatch_desk', title: '重做原型', text: '重做原型', artifactPath: 'docs/proto.html' });
    assert(artifact.ok === false && artifact.code === 'ARTIFACT_ALREADY_EXISTS', `existing artifact must block: ${JSON.stringify(artifact)}`);
    git(h.repoDir, ['branch', 'pm/taken']);
    const branch = await h.tool({ action: 'dispatch_desk', title: '重做分支', text: '重做分支', branch: 'pm/taken' });
    assert(branch.ok === false && branch.code === 'BRANCH_ALREADY_EXISTS', `existing branch must block: ${JSON.stringify(branch)}`);
    assert(h.createdIds.length === createdBeforeArtifact, 'artifact / branch blocks must not create any session');
    console.log('[PASS] C1-C4. host dispatch path: duplicate hard-block, followup path, taskKey dedup, artifact/branch block, hint injection');
  } finally {
    h.cleanup();
  }
}

{
  const h = await createHostHarness('AnomalyHostRepo');
  try {
    // C5. an anomaly notice while the desk is still running is NOT a failure verdict.
    const d = await h.tool({ action: 'dispatch_desk', title: '原型任务', text: '做原型' });
    const sid = d.sessionId;
    h.failSession(sid, 'HTTP 429 Too Many Requests', { keepRunning: true });
    await waitFor(
      () => h.ledgerAttempt(d.taskFingerprint, sid)?.failureClass === 'self_healable',
      5000,
      'anomaly signal recorded'
    );
    assert(
      h.ledgerAttempt(d.taskFingerprint, sid).outcome === 'running',
      'anomaly while running must keep the attempt in flight'
    );
    const dupWhileRunning = await h.tool({ action: 'dispatch_desk', title: '原型任务', text: '做原型' });
    assert(
      dupWhileRunning.ok === false && dupWhileRunning.code === 'DUPLICATE_TASK_RUNNING',
      `anomaly while running must not unlock a parallel desk: ${JSON.stringify(dupWhileRunning)}`
    );

    // C6. the same attempt later produces output: still not a failure, duplicates stay blocked as unsettled.
    h.commitInWorktree(sid, 'proto.html', '<!doctype html>');
    h.endSession(sid);
    await waitFor(
      () => h.store.getMetaByArchiveId(h.archiveId).dispatchedSessions?.[sid]?.awaitingReport === false,
      5000,
      'first attempt reported'
    );
    const afterProduced = await h.tool({ action: 'dispatch_desk', title: '原型任务', text: '做原型' });
    assert(
      afterProduced.ok === false && afterProduced.code === 'DUPLICATE_TASK_UNSETTLED',
      `produced attempt must block duplicates as unsettled: ${JSON.stringify(afterProduced)}`
    );
    assert(afterProduced.duplicateOf?.sessionId === sid, 'unsettled block must name the producing desk');

    // C7. self-healable failure without output: human confirmation required; then the limit applies.
    const d2 = await h.tool({ action: 'dispatch_desk', title: '限流任务', text: '会被限流的任务' });
    const sid2 = d2.sessionId;
    h.failSession(sid2, 'upstream 503 Service Unavailable');
    await waitFor(
      () => h.ledgerAttempt(d2.taskFingerprint, sid2)?.outcome === 'failed',
      5000,
      'self-healable attempt settled as failed'
    );
    const selfHeal = await h.tool({ action: 'dispatch_desk', title: '限流任务', text: '会被限流的任务' });
    assert(
      selfHeal.ok === false && selfHeal.code === 'FAILURE_SELF_HEALABLE_NEEDS_HUMAN' && selfHeal.needsConfirmation === true,
      `self-healable failure must not auto re-dispatch: ${JSON.stringify(selfHeal)}`
    );
    assert(h.createdIds.length === 2, 'blocked re-dispatch must not create a session');
    const confirmed = await h.tool({ action: 'dispatch_desk', title: '限流任务', text: '会被限流的任务', confirmRedispatch: true });
    assert(
      confirmed.ok === true && confirmed.isRedispatch === true && confirmed.redispatchCount === 1,
      `human-confirmed re-dispatch must start: ${JSON.stringify(confirmed)}`
    );
    h.failSession(confirmed.sessionId, 'upstream 503 Service Unavailable');
    await waitFor(
      () => h.ledgerAttempt(d2.taskFingerprint, confirmed.sessionId)?.outcome === 'failed',
      5000,
      'second attempt settled as failed'
    );
    const limited = await h.tool({ action: 'dispatch_desk', title: '限流任务', text: '会被限流的任务' });
    assert(
      limited.ok === false && limited.code === 'REDISPATCH_LIMIT_REACHED' && limited.needsConfirmation === true,
      `redispatch limit must need a human: ${JSON.stringify(limited)}`
    );
    const ledger2 = h.store.getMetaByArchiveId(h.archiveId).taskDispatchLedger[d2.taskFingerprint];
    assert(ledger2.redispatchCount === 1 && ledger2.attempts.length === 2, 'redispatch ledger must persist both attempts');
    assert(ledger2.attempts[1].redispatchOf === sid2, 'ledger must record the original session of the re-dispatch');

    // C8. stop/revoke integration: a stopped desk without output blocks with the followup/revoke hint.
    const d3 = await h.tool({ action: 'dispatch_desk', title: '被停任务', text: '会被停止的任务' });
    const stopped = await h.tool({ action: 'stop_session', sessionId: d3.sessionId });
    assert(stopped.ok === true && stopped.status === 'stopped', `stop must succeed: ${JSON.stringify(stopped)}`);
    await waitFor(
      () => h.store.getMetaByArchiveId(h.archiveId).dispatchedSessions?.[d3.sessionId]?.awaitingReport === false,
      5000,
      'stopped attempt no longer awaiting'
    );
    const afterStop = await h.tool({ action: 'dispatch_desk', title: '被停任务', text: '会被停止的任务' });
    assert(
      afterStop.ok === false && afterStop.code === 'DUPLICATE_TASK_STOPPED' && /followup_desk|revoke_desk/.test(afterStop.hint),
      `stopped desk must block with a followup/revoke hint: ${JSON.stringify(afterStop)}`
    );
    console.log('[PASS] C5-C8. anomaly is not failure, produced blocks duplicates, self-healable needs human, redispatch limit, stop integration');
  } finally {
    h.cleanup();
  }
}

console.log('\n[PASS] All engine-level dispatch dedup / redispatch gate tests passed.');
