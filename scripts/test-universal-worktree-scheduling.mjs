import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Universal Worktree Scheduling Test Failed: ${msg}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initCommittedGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test Bot']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Universal Scheduling Test\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'line 1\nline 2\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: initial commit']);
}

async function createHarness(workspacesSpec) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v2-wt-'));
  const fakeDshHome = path.join(tmpRoot, 'dsh-home');
  fs.mkdirSync(fakeDshHome, { recursive: true });
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = fakeDshHome;

  const distHost = pathToFileURL(path.resolve(process.cwd(), 'dist/host/index.js')).href;
  const hostMod = await import(distHost);

  const workspaces = [];
  const envPaths = {};
  const liveSessions = new Map();
  const liveAgents = new Map();
  const workingDirs = new Map();
  const worktreeStates = new Map();
  const worktreeCreateCalls = [];
  const worktreeExitCalls = [];
  const promptCalls = [];
  const listeners = new Map();
  const effectDisposers = [];

  function emit(event, ...args) {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of set) fn(...args);
  }

  for (const spec of workspacesSpec) {
    const wsDir = path.join(tmpRoot, spec.id);
    if (spec.git === 'committed') initCommittedGitRepo(wsDir);
    else fs.mkdirSync(wsDir, { recursive: true });
    const envId = `env-${spec.id}`;
    envPaths[envId] = wsDir;

    const sessionIds = [];
    for (const initSess of spec.initialSessions ?? []) {
      sessionIds.push(initSess.id);
      const session = {
        id: initSess.id,
        header: { id: initSess.id, title: initSess.title, cwd: initSess.cwd ?? wsDir },
        events: [{ seq: 1, type: 'user/message', data: { content: 'init' } }],
        snapshotEvents() {
          return this.events;
        },
        readEvents: async () => session.events
      };
      liveSessions.set(initSess.id, session);
      liveAgents.set(initSess.id, {
        id: initSess.id,
        status: initSess.status ?? 'idle',
        session
      });
      workingDirs.set(initSess.id, initSess.cwd ?? wsDir);
    }

    workspaces.push({
      id: spec.id,
      title: spec.title,
      directory: wsDir,
      defaultEnvironmentId: envId,
      sessionIds
    });
  }

  let seqCounter = 1;
  let registeredTool = null;
  let prefixHandler = null;

  const services = {
    profile: { root: tmpRoot, runtimeVersion: '0.4.0-rc.1' },
    workspaceRegistry: {
      environments: { mainDirectory: (id) => envPaths[id] },
      list: () => workspaces,
      get: (id) => workspaces.find((w) => w.id === id),
      resolveBySession: (sid) => workspaces.find((w) => w.sessionIds.includes(sid)),
      archiveSession: async (sid) => {
        liveSessions.delete(sid);
        liveAgents.delete(sid);
        for (const ws of workspaces) {
          ws.sessionIds = ws.sessionIds.filter((id) => id !== sid);
        }
      },
      unarchiveSession: async () => undefined
    },
    sessions: {
      get: (sid) => liveSessions.get(sid),
      list: () => [...liveSessions.values()]
    },
    agents: {
      list: () => [...liveAgents.values()],
      get: (sid) => liveAgents.get(sid)
    },
    sessionController: {
      create: async ({ workspaceId, cwd }) => {
        const ws = workspaceId ? workspaces.find((w) => w.id === workspaceId) : workspaces.find((w) => w.directory === cwd);
        const sid = `sess-v2-${seqCounter++}`;
        const session = {
          id: sid,
          header: { id: sid, title: '新会话' },
          events: [],
          snapshotEvents() {
            return this.events;
          },
          readEvents: async () => session.events
        };
        liveSessions.set(sid, session);
        liveAgents.set(sid, { id: sid, status: 'idle', session });
        workingDirs.set(sid, ws ? ws.directory : cwd);
        if (ws && !ws.sessionIds.includes(sid)) ws.sessionIds.push(sid);
        return { sessionId: sid };
      },
      rename: async ({ sessionId, title }) => {
        const s = liveSessions.get(sessionId);
        if (s) s.header.title = title;
      },
      prompt: async ({ sessionId, content, prompt, text }) => {
        const str =
          typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).join('\n')
              : (prompt ?? text ?? '');
        promptCalls.push({ sessionId, text: str, cwd: workingDirs.get(sessionId) });
        const ag = liveAgents.get(sessionId);
        if (ag) ag.status = 'running';
        emit('api-session/status', { sessionId, status: 'running' });
        return { ok: true };
      },
      archive: async ({ sessionId }) => {
        liveSessions.delete(sessionId);
        liveAgents.delete(sessionId);
        for (const ws of workspaces) {
          const idx = ws.sessionIds.indexOf(sessionId);
          if (idx >= 0) ws.sessionIds.splice(idx, 1);
        }
      }
    },
    workingDirectory: {
      get: (session) => workingDirs.get(session.id),
      set: async (agent, dir) => {
        const sid = agent.id ?? agent.session?.id;
        workingDirs.set(sid, dir);
        return dir;
      }
    },
    worktrees: {
      sessionState: (session) => worktreeStates.get(session.id),
      create: async (agent, options) => {
        const sid = agent.id ?? agent.session?.id;
        worktreeCreateCalls.push({ sid, name: options.name });
        const cwd = workingDirs.get(sid);
        const repoRoot = git(cwd, ['rev-parse', '--show-toplevel']);
        const baseCommit = git(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
        const pool = path.join(repoRoot, '.agents', 'worktrees');
        fs.mkdirSync(pool, { recursive: true });
        const targetPath = path.resolve(pool, ...options.name.split('/'));
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        git(repoRoot, ['worktree', 'add', '-b', options.name, '--', targetPath, baseCommit]);
        const info = { path: targetPath, branch: options.name, repositoryRoot: repoRoot };
        worktreeStates.set(sid, { created: info, entered: info });
        workingDirs.set(sid, targetPath);
        emit('worktree/session-changed', { sessionId: sid });
        return info;
      },
      enter: async (agent, options) => {
        const sid = agent.id ?? agent.session?.id;
        const cwd = workingDirs.get(sid);
        const repoRoot = git(cwd, ['rev-parse', '--show-toplevel']);
        const targetPath = path.resolve(repoRoot, '.agents', 'worktrees', ...options.name.split('/'));
        assert(fs.existsSync(targetPath), `worktrees.enter missing target ${targetPath}`);
        const info = { path: targetPath, branch: options.name, repositoryRoot: repoRoot };
        worktreeStates.set(sid, { ...(worktreeStates.get(sid) ?? {}), entered: info });
        workingDirs.set(sid, targetPath);
        emit('worktree/session-changed', { sessionId: sid });
        return info;
      },
      exit: async (agent) => {
        const sid = agent.id ?? agent.session?.id;
        worktreeExitCalls.push(sid);
        const prev = worktreeStates.get(sid);
        const repoRoot = prev?.entered?.repositoryRoot ?? prev?.created?.repositoryRoot;
        worktreeStates.delete(sid);
        if (repoRoot) workingDirs.set(sid, repoRoot);
      }
    },
    tools: {
      register: (def) => {
        registeredTool = def;
        return () => {};
      }
    },
    webServer: {
      register: (route) => {
        prefixHandler = route.handler;
        return () => {
          prefixHandler = null;
        };
      }
    }
  };

  const ctx = {
    get: (name) => services[name],
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') effectDisposers.push(d);
    }
  };

  hostMod.apply(ctx);
  await new Promise((r) => setTimeout(r, 80));

  async function callApi(method, subPath, body) {
    let statusCode = 200;
    let raw = '';
    const req = {
      method,
      url: `/api/pixel-office-pm${subPath}`,
      headers: {},
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
      },
      on(ev, cb) {
        if (ev === 'data' && body !== undefined) cb(Buffer.from(JSON.stringify(body), 'utf8'));
        if (ev === 'end') cb();
      }
    };
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      end(chunk) {
        if (chunk) raw += String(chunk);
      }
    };
    await prefixHandler(req, res);
    return { statusCode, json: raw ? JSON.parse(raw) : null };
  }

  function setStatus(sid, status) {
    const ag = liveAgents.get(sid);
    if (ag) ag.status = status;
    emit('api-session/status', { sessionId: sid, status });
  }

  function cleanup() {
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
      // ignore
    }
  }

  return {
    tmpRoot,
    fakeDshHome,
    workspaces,
    tool: registeredTool,
    callApi,
    setStatus,
    liveAgents,
    liveSessions,
    workingDirs,
    worktreeStates,
    worktreeCreateCalls,
    worktreeExitCalls,
    promptCalls,
    cleanup
  };
}

async function run() {
  // =========================================================================
  // U-01: Non-Git folder workspace (e.g. Downloads / BMW Insurance)
  // =========================================================================
  {
    const h = await createHarness([{ id: 'ws-nongit', title: 'Downloads', git: 'none' }]);
    try {
      const snap = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap.leaders[0].id;

      const d1 = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: '整理下载目录',
        text: '整理文件夹中的文件清单'
      });
      const d2 = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: '生成汇总表',
        text: '把整理结果导出汇总表'
      });
      assert(d1.ok === true && d1.usedWorktree === false && d1.gitCapability === 'non_git', `U-01 d1 failed: ${JSON.stringify(d1)}`);
      assert(d2.ok === true && d2.usedWorktree === false && d2.gitCapability === 'non_git', `U-01 d2 failed: ${JSON.stringify(d2)}`);
      assert(h.worktreeCreateCalls.length === 0, 'U-01 must never invoke git worktree create on non_git');

      // Explicit worktree override on non-git fails clearly
      const forced = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: '强建隔间',
        text: '测试显式强制 worktree',
        isolationMode: 'worktree'
      });
      assert(forced.ok === false && forced.code === 'WORKTREE_NOT_A_GIT_REPO', `U-01 forced worktree should fail cleanly: ${JSON.stringify(forced)}`);
      console.log('[PASS] U-01 (non_git folder runs parallel desks with 0 WORKTREE_NOT_A_GIT_REPO; explicit worktree fails cleanly)');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // U-02 + U-05: Clean Main (1st & 2nd repo_mutation -> distinct worktrees),
  //              L0 readonly & L1 independent_artifact -> shared (0 worktree),
  //              2nd branch merges cleanly while 1st worktree is still dirty!
  // =========================================================================
  {
    const h = await createHarness([{ id: 'ws-cleanmain', title: 'AnyGitRepo', git: 'committed' }]);
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const repoDir = h.workspaces[0].directory;

      // 1st repo_mutation desk enters Worktree (Clean Main!)
      const code1 = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Feature Alpha',
        text: 'Implement feature alpha in src/alpha.ts',
        mutationClass: 'repo_mutation'
      });
      assert(code1.ok === true && code1.usedWorktree === true && code1.worktreeBranch?.startsWith('pm/'), `U-05 code1 failed: ${JSON.stringify(code1)}`);

      // 2nd repo_mutation desk enters distinct Worktree
      const code2 = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Feature Beta',
        text: 'Implement feature beta in src/beta.ts',
        mutationClass: 'repo_mutation'
      });
      assert(
        code2.ok === true && code2.usedWorktree === true && code2.worktreeBranch !== code1.worktreeBranch,
        `U-05 code2 failed: ${JSON.stringify(code2)}`
      );

      // L1 independent_artifact & L0 readonly during active parallel coding -> 0 Worktree!
      const wtCallsBeforeDocs = h.worktreeCreateCalls.length;
      const reportTask = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: '架构可视化报告',
        text: '产出独立 HTML 报告写入 reports/arch.html',
        mutationClass: 'independent_artifact'
      });
      const readonlyTask = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: '只读核查',
        text: '仅做只读分析，不改代码'
      });
      const reportFollowup = await h.tool.execute({
        action: 'followup_desk',
        pmId,
        sessionId: reportTask.sessionId,
        text: '补充第二章节，仅写报告不改代码',
        mutationClass: 'independent_artifact'
      });
      assert(reportTask.ok === true && reportTask.usedWorktree === false && reportTask.mutationClass === 'independent_artifact', `U-02 report failed: ${JSON.stringify(reportTask)}`);
      assert(readonlyTask.ok === true && readonlyTask.usedWorktree === false && readonlyTask.mutationClass === 'readonly', `U-02 readonly failed: ${JSON.stringify(readonlyTask)}`);
      assert(reportFollowup.ok === true && reportFollowup.usedWorktree === false, `U-02 followup failed: ${JSON.stringify(reportFollowup)}`);
      assert(h.worktreeCreateCalls.length === wtCallsBeforeDocs, 'U-02 must create ZERO worktrees for L0/L1 tasks');

      // Now: Task 1 leaves dirty edits in its OWN worktree while still running;
      // Task 2 commits cleanly & finishes -> Task 2 merges into main immediately without being blocked by Task 1!
      const wt1Path = h.workingDirs.get(code1.sessionId);
      const wt2Path = h.workingDirs.get(code2.sessionId);
      fs.writeFileSync(path.join(wt1Path, 'wip-alpha.ts'), 'export const wip = true;\n', 'utf8');
      fs.writeFileSync(path.join(wt2Path, 'beta.ts'), 'export const beta = 42;\n', 'utf8');
      git(wt2Path, ['add', 'beta.ts']);
      git(wt2Path, ['commit', '-m', 'feat: add beta']);
      h.setStatus(code2.sessionId, 'idle');

      // U-03: Also put arbitrary unrelated untracked files in main repo (any directory!)
      fs.mkdirSync(path.join(repoDir, 'notes'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'output'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'notes', 'a.md'), '# User note\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'output', 'report.html'), '<h1>Report</h1>\n', 'utf8');

      // Wait for reconcile to surface code2 pending card
      await new Promise((r) => setTimeout(r, 400));
      let snapReady = (await h.callApi('GET', '/snapshot')).json;
      for (let i = 0; i < 10; i++) {
        if ((snapReady.leaders[0].readyWorktrees ?? []).some((w) => w.branch === code2.worktreeBranch && w.status === 'pending')) break;
        await new Promise((r) => setTimeout(r, 150));
        snapReady = (await h.callApi('GET', '/snapshot')).json;
      }

      const mergeRes = await h.callApi('POST', '/worktree/merge', { pmId, branch: code2.worktreeBranch });
      assert(mergeRes.statusCode === 200 && mergeRes.json?.ok === true, `U-03/U-05 merge should succeed with unrelated untracked files & dirty Task 1 worktree, got: ${JSON.stringify(mergeRes)}`);
      assert(fs.existsSync(path.join(repoDir, 'beta.ts')), 'U-05 merged beta.ts must exist in main');
      assert(fs.existsSync(path.join(repoDir, 'notes', 'a.md')), 'U-03 unrelated notes/a.md must stay intact');
      assert(fs.existsSync(path.join(repoDir, 'output', 'report.html')), 'U-03 unrelated output/report.html must stay intact');
      assert(fs.existsSync(path.join(wt1Path, 'wip-alpha.ts')), 'U-05 Task 1 dirty worktree must stay untouched');

      console.log('[PASS] U-02 + U-03 + U-05 (Clean Main + L0/L1 zero-worktree + path-intersection merge allows unrelated untracked files + Task 2 merges while Task 1 is dirty)');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // U-04: Path-intersection precision block (same-path untracked & tracked dirty)
  // =========================================================================
  {
    const h = await createHarness([{ id: 'ws-intersect', title: 'IntersectRepo', git: 'committed' }]);
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const repoDir = h.workspaces[0].directory;

      const d = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Add Config',
        text: 'Create config/app.json'
      });
      const wtPath = h.workingDirs.get(d.sessionId);
      fs.mkdirSync(path.join(wtPath, 'config'), { recursive: true });
      fs.writeFileSync(path.join(wtPath, 'config', 'app.json'), '{"v":1}\n', 'utf8');
      git(wtPath, ['add', '.']);
      git(wtPath, ['commit', '-m', 'feat: add config/app.json']);
      h.setStatus(d.sessionId, 'idle');

      // Case 4a: Main has an untracked file at the EXACT colliding path config/app.json
      fs.mkdirSync(path.join(repoDir, 'config'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'config', 'app.json'), '{"local":true}\n', 'utf8');

      const blockedUntracked = await h.callApi('POST', '/worktree/merge', { pmId, branch: d.worktreeBranch });
      assert(
        blockedUntracked.statusCode === 409 &&
          blockedUntracked.json?.ok === false &&
          blockedUntracked.json?.message?.includes('config/app.json'),
        `U-04a colliding untracked file must block with exact filename, got: ${JSON.stringify(blockedUntracked)}`
      );
      assert(
        fs.readFileSync(path.join(repoDir, 'config', 'app.json'), 'utf8').includes('local'),
        'U-04a colliding local untracked file must NOT be overwritten'
      );

      // Remove colliding untracked file, add a tracked modification in README.md -> must still block
      fs.unlinkSync(path.join(repoDir, 'config', 'app.json'));
      fs.appendFileSync(path.join(repoDir, 'README.md'), 'local dirty tracked edit\n', 'utf8');

      const blockedTracked = await h.callApi('POST', '/worktree/merge', { pmId, branch: d.worktreeBranch });
      assert(
        blockedTracked.statusCode === 409 &&
          blockedTracked.json?.ok === false &&
          blockedTracked.json?.message?.includes('README.md'),
        `U-04b modified tracked file must block with exact filename, got: ${JSON.stringify(blockedTracked)}`
      );

      // Revert tracked edit -> merge now succeeds!
      git(repoDir, ['checkout', '--', 'README.md']);
      const okMerge = await h.callApi('POST', '/worktree/merge', { pmId, branch: d.worktreeBranch });
      assert(okMerge.statusCode === 200 && okMerge.json?.ok === true, `U-04c clean merge expected 200, got: ${JSON.stringify(okMerge)}`);
      console.log('[PASS] U-04 (colliding untracked & tracked dirty files accurately blocked with exact blocker list)');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // U-06 + U-07: WorktreeGC (lock release, external CLI merge sync, empty shell,
  //              orphan node_modules dir, dirty/unmerged/kept protection, anti-fake-merge)
  // =========================================================================
  {
    const distWt = pathToFileURL(path.resolve(process.cwd(), 'dist/host/worktree-orchestrator.js')).href;
    const distIndex = pathToFileURL(path.resolve(process.cwd(), 'dist/index.js')).href;
    const [wtMod, idxMod] = await Promise.all([import(distWt), import(distIndex)]);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v2-gc-'));
    const repoDir = path.join(tmpRoot, 'repo');
    const fakeDshHome = path.join(tmpRoot, 'dsh-home');
    initCommittedGitRepo(repoDir);

    const store = new idxMod.PmStore(fakeDshHome);
    const ws = { workspaceId: 'ws-gc', name: 'GcRepo', path: repoDir };
    const bundle = store.ensureProjectArchive(ws);
    const archiveId = bundle.meta.archiveId;

    const exitedSids = [];
    const movedCwds = new Map();
    const idleSession = { id: 'sess-cli-merged', header: { id: 'sess-cli-merged', title: 'CLI merged' } };
    const pmPool = path.join(repoDir, '.agents', 'worktrees', 'pm');
    fs.mkdirSync(pmPool, { recursive: true });

    // 1. Externally CLI-merged branch (pending card + idle agent still pointing inside it!)
    const cliDir = path.join(pmPool, 'task-cli-merged');
    git(repoDir, ['worktree', 'add', '-b', 'pm/task-cli-merged', cliDir, 'HEAD']);
    fs.writeFileSync(path.join(cliDir, 'cli.txt'), 'merged via cli\n', 'utf8');
    git(cliDir, ['add', '.']);
    git(cliDir, ['commit', '-m', 'feat: cli change']);
    git(repoDir, ['merge', '--no-ff', 'pm/task-cli-merged', '-m', 'merge: external cli']);
    store.upsertReadyWorktree(archiveId, {
      branch: 'pm/task-cli-merged',
      worktreePath: cliDir,
      baseBranch: 'main',
      titles: ['CLI Merge'],
      changedFiles: 1,
      conflicts: 0,
      testsPassed: true,
      sourceSessionId: 'sess-cli-merged',
      status: 'pending',
      updatedAt: new Date().toISOString()
    });
    movedCwds.set('sess-cli-merged', cliDir);

    // 2. Empty 0-commit 0-dirty shell
    const emptyDir = path.join(pmPool, 'task-empty-shell');
    git(repoDir, ['worktree', 'add', '-b', 'pm/task-empty-shell', emptyDir, 'HEAD']);

    // 3. Dirty protected worktree (must NEVER be merged or deleted!)
    const dirtyDir = path.join(pmPool, 'task-dirty-keep');
    git(repoDir, ['worktree', 'add', '-b', 'pm/task-dirty-keep', dirtyDir, 'HEAD']);
    fs.writeFileSync(path.join(dirtyDir, 'unsaved.ts'), 'export const precious = 1;\n', 'utf8');

    // 4. Unmerged committed worktree (must NEVER be deleted by GC!)
    const unmergedDir = path.join(pmPool, 'task-unmerged-keep');
    git(repoDir, ['worktree', 'add', '-b', 'pm/task-unmerged-keep', unmergedDir, 'HEAD']);
    fs.writeFileSync(path.join(unmergedDir, 'feat.ts'), 'export const keepMe = 2;\n', 'utf8');
    git(unmergedDir, ['add', '.']);
    git(unmergedDir, ['commit', '-m', 'feat: unmerged']);

    // 5. Orphan dir containing only node_modules (safe clean) + orphan dir containing user file (protected!)
    const orphanNmDir = path.join(pmPool, 'orphan-nm-only');
    fs.mkdirSync(path.join(orphanNmDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(orphanNmDir, 'node_modules', 'pkg', 'index.js'), '', 'utf8');

    const orphanSrcDir = path.join(pmPool, 'orphan-with-src');
    fs.mkdirSync(orphanSrcDir, { recursive: true });
    fs.writeFileSync(path.join(orphanSrcDir, 'user-draft.ts'), 'keep\n', 'utf8');

    const fakeCtx = {
      get: (name) => {
        if (name === 'agents') {
          return {
            list: () => [{ id: 'sess-cli-merged', status: 'idle', session: idleSession }],
            get: (id) => (id === 'sess-cli-merged' ? { id, status: 'idle', session: idleSession } : undefined)
          };
        }
        if (name === 'workingDirectory') {
          return {
            get: (s) => movedCwds.get(s.id),
            set: async (ag, dir) => {
              movedCwds.set(ag.id, dir);
              return dir;
            }
          };
        }
        if (name === 'worktrees') {
          return {
            sessionState: (s) =>
              s.id === 'sess-cli-merged' && movedCwds.get(s.id) === cliDir
                ? { entered: { path: cliDir, branch: 'pm/task-cli-merged', repositoryRoot: repoDir } }
                : undefined,
            exit: async (ag) => {
              exitedSids.push(ag.id);
              movedCwds.set(ag.id, repoDir);
            }
          };
        }
        return undefined;
      }
    };

    try {
      const orchestrator = new wtMod.WorktreeOrchestrator(fakeCtx, store);

      // U-07a: Anti-fake-merge on 0-commit empty branch & dirty branch
      const zeroMerge = await orchestrator.mergeApprovedBranch(archiveId, ws.name, repoDir, 'pm/task-empty-shell');
      assert(zeroMerge.ok === false, `U-07 zero-commit merge must fail: ${JSON.stringify(zeroMerge)}`);

      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/task-dirty-keep',
        worktreePath: dirtyDir,
        baseBranch: 'main',
        titles: ['Dirty'],
        changedFiles: 1,
        conflicts: 0,
        testsPassed: true,
        status: 'pending',
        updatedAt: new Date().toISOString()
      });
      const dirtyMerge = await orchestrator.mergeApprovedBranch(archiveId, ws.name, repoDir, 'pm/task-dirty-keep');
      assert(dirtyMerge.ok === false && /未提交修改/.test(dirtyMerge.message), `U-07 dirty merge must fail: ${JSON.stringify(dirtyMerge)}`);
      const dirtyCardAfter = store.getMetaByArchiveId(archiveId)?.readyWorktrees.find((w) => w.branch === 'pm/task-dirty-keep');
      assert(dirtyCardAfter?.status === 'pending', 'U-07 dirty card must NEVER become merged');

      // U-06 + U-07b: Run WorktreeGC with 0ms cooldown
      const report = await orchestrator.runWorktreeGcAsync(archiveId, ws.name, repoDir, {
        force: true,
        emptyCooldownMs: 0
      });
      assert(exitedSids.includes('sess-cli-merged'), `U-06 must release session lock via worktrees.exit before deleting dir`);
      assert(report.syncedExternalMerges.includes('pm/task-cli-merged'), `U-06 must sync externally CLI-merged branch: ${JSON.stringify(report)}`);
      assert(report.cleanedMerged.includes('pm/task-cli-merged'), `U-06 must clean CLI-merged worktree: ${JSON.stringify(report)}`);
      assert(!fs.existsSync(cliDir), 'U-06 CLI-merged dir must be deleted');
      assert(report.cleanedEmpty.includes('pm/task-empty-shell'), `U-06 must clean empty shell: ${JSON.stringify(report)}`);
      assert(!fs.existsSync(emptyDir), 'U-06 empty shell dir must be deleted');
      assert(report.cleanedOrphans.includes('orphan-nm-only'), `U-06 must clean node_modules-only orphan: ${JSON.stringify(report)}`);
      assert(!fs.existsSync(orphanNmDir), 'U-06 orphan-nm-only must be deleted');

      // Protected items MUST remain untouched!
      assert(report.protectedDirty.includes('pm/task-dirty-keep'), `U-07 must report dirty worktree as protected: ${JSON.stringify(report)}`);
      assert(fs.existsSync(path.join(dirtyDir, 'unsaved.ts')), 'U-07 dirty file MUST NOT be deleted');
      assert(report.protectedUnmerged.includes('pm/task-unmerged-keep'), `U-07 must report unmerged worktree as protected: ${JSON.stringify(report)}`);
      assert(fs.existsSync(path.join(unmergedDir, 'feat.ts')), 'U-07 unmerged file MUST NOT be deleted');
      assert(report.protectedDirty.includes('orphan:orphan-with-src'), `U-07 must protect orphan dir with user files: ${JSON.stringify(report)}`);
      assert(fs.existsSync(path.join(orphanSrcDir, 'user-draft.ts')), 'U-07 orphan user file MUST NOT be deleted');

      const syncedCard = store.getMetaByArchiveId(archiveId)?.readyWorktrees.find((w) => w.branch === 'pm/task-cli-merged');
      assert(syncedCard?.status === 'merged', `U-06 externally merged card must sync to merged: ${JSON.stringify(syncedCard)}`);

      console.log('[PASS] U-06 + U-07 (WorktreeGC lock release, external CLI merge sync, empty shell & orphan cleanup, strict dirty/unmerged protection, anti-fake-merge)');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // =========================================================================
  // U-08: Ask policy ignores done/error/L1 desks + One-Click Conflict Resolve
  // =========================================================================
  {
    const h = await createHarness([
      {
        id: 'ws-conflict',
        title: 'ConflictRepo',
        git: 'committed',
        initialSessions: [
          { id: 'desk-done-old', title: 'Done Old Desk', status: 'idle' }
        ]
      }
    ]);
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const repoDir = h.workspaces[0].directory;

      // Legacy ask migrates to V2 policy ('worktree'); shared stays in main workspace
      const migrateRes = await h.callApi('POST', '/prefs/set', { pmId, overrides: { isolation: 'ask' } });
      assert(migrateRes.statusCode === 200 && migrateRes.json?.snapshot?.leaders?.[0]?.prefOverrides?.isolation === 'worktree', `U-08a legacy ask must migrate to worktree: ${JSON.stringify(migrateRes)}`);
      await h.callApi('POST', '/prefs/set', { pmId, overrides: { isolation: 'shared' } });
      const soloUnderShared = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Solo Under Shared',
        text: 'Edit something in shared main workspace'
      });
      assert(soloUnderShared.ok === true && soloUnderShared.usedWorktree === false, `U-08a shared policy must run in main workspace: ${JSON.stringify(soloUnderShared)}`);

      // Now create a real branch conflict and verify POST /worktree/merge auto-dispatches conflict resolution
      await h.callApi('POST', '/prefs/set', { pmId, overrides: { isolation: 'worktree' } });
      h.setStatus(soloUnderShared.sessionId, 'idle');

      const d = await h.tool.execute({
        action: 'dispatch_desk',
        pmId,
        title: 'Conflict Feature',
        text: 'Update shared.txt on feature branch'
      });
      const wtPath = h.workingDirs.get(d.sessionId);
      fs.writeFileSync(path.join(wtPath, 'shared.txt'), 'feature branch change\nline 2\n', 'utf8');
      git(wtPath, ['add', 'shared.txt']);
      git(wtPath, ['commit', '-m', 'feat: edit shared.txt']);
      h.setStatus(d.sessionId, 'idle');

      // Advance main with conflicting edit on shared.txt
      fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'main branch conflicting change\nline 2\n', 'utf8');
      git(repoDir, ['add', 'shared.txt']);
      git(repoDir, ['commit', '-m', 'chore: conflicting main edit']);

      // Attempt merge -> under 'confirm' ("每次问我"), conflict automatically dispatches conflict resolution & locks card!
      await new Promise((r) => setTimeout(r, 350));
      let snapConflict = (await h.callApi('GET', '/snapshot')).json;
      for (let i = 0; i < 10; i++) {
        if ((snapConflict.leaders[0].readyWorktrees ?? []).some((w) => w.branch === d.worktreeBranch)) break;
        await new Promise((r) => setTimeout(r, 150));
        snapConflict = (await h.callApi('GET', '/snapshot')).json;
      }
      const promptsBefore = h.promptCalls.length;
      const mergeConflictRes = await h.callApi('POST', '/worktree/merge', { pmId, branch: d.worktreeBranch });
      assert(
        mergeConflictRes.statusCode === 200 &&
          mergeConflictRes.json?.ok === true &&
          mergeConflictRes.json?.conflictResolutionDispatched === true &&
          mergeConflictRes.json?.sessionId === d.sessionId,
        `U-08b conflict merge must auto-dispatch conflict resolution: ${JSON.stringify(mergeConflictRes)}`
      );

      const snapWithCard = (await h.callApi('GET', '/snapshot')).json;
      const card = (snapWithCard.leaders[0].readyWorktrees ?? []).find((w) => w.branch === d.worktreeBranch);
      assert(
        card &&
          card.conflicts >= 1 &&
          card.conflictResolving === true &&
          Array.isArray(card.conflictFiles) &&
          card.conflictFiles.includes('shared.txt'),
        `U-08b card must expose conflictResolving=true & conflictFiles=['shared.txt'], got: ${JSON.stringify(card)}`
      );

      assert(h.promptCalls.length === promptsBefore + 1, 'U-08c must send exactly one auto conflict-resolution prompt');
      const sent = h.promptCalls[h.promptCalls.length - 1];
      assert(sent.sessionId === d.sessionId, `U-08c must reuse original sourceSessionId ${d.sessionId}, got ${sent.sessionId}`);
      assert(sent.text.includes('shared.txt') && sent.text.includes('git merge main'), `U-08c prompt must mention shared.txt & git merge main: ${sent.text}`);

      console.log('[PASS] U-08 (legacy ask migrates to V2 worktree + conflict merge auto-dispatches conflict resolution & locks card)');
    } finally {
      h.cleanup();
    }
  }

  console.log('\n[OK] All Universal Worktree Scheduling V2 tests (U-01..U-08) passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
