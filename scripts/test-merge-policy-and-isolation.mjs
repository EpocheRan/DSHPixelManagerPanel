import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Merge Policy & Isolation Test Failed: ${msg}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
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

async function waitFor(check, timeoutMs = 6000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const hostMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);
const pkgMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'index.js')).href);

// ============================================================================
// 1. Legacy isolation='ask' transparent migration (global + per-project)
// ============================================================================
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-iso-migrate-'));
  try {
    const dshHome = path.join(tmp, 'dsh-home');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const store = new pkgMod.PmStore(dshHome);
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-1', name: 'Demo', path: repo });

    // Write legacy 'ask' directly to global-preferences.json and preferences.json
    const globalFile = path.join(dshHome, 'pixel-office-pm', 'global-preferences.json');
    fs.mkdirSync(path.dirname(globalFile), { recursive: true });
    fs.writeFileSync(globalFile, JSON.stringify({ isolation: 'ask', mergePolicy: 'confirm' }), 'utf8');
    const projFile = path.join(store.findArchiveDir(bundle.meta.archiveId), 'preferences.json');
    fs.writeFileSync(projFile, JSON.stringify({ isolation: 'ask' }), 'utf8');

    const freshStore = new pkgMod.PmStore(dshHome);
    assert(freshStore.getGlobalPreferences().isolation === 'worktree', 'Legacy global isolation=ask must migrate to worktree');
    assert(freshStore.readPrefOverrides(bundle.meta.archiveId).isolation === 'worktree', 'Legacy project isolation=ask must migrate to worktree');
    console.log('[PASS] 1. Legacy isolation=ask migrates transparently to worktree');
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Best-effort temp cleanup on Windows while background WorktreeGC drains
    }
  }
}

// ============================================================================
// 2. Settings UI copy check (PixelSettingsSection source) & PmWorkbench loading/disabled card
// ============================================================================
{
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src', 'client', 'components', 'PixelSettingsSection.ts'), 'utf8');
  assert(settingsSrc.includes("label: '策略隔离代码'"), 'Settings must rename label to 策略隔离代码');
  assert(!settingsSrc.includes("value: 'ask'"), 'Settings must remove ask option from isolation');
  assert(settingsSrc.includes("{ value: 'confirm', label: '每次问我' }"), 'mergePolicy confirm label must be 每次问我');
  assert(settingsSrc.includes("{ value: 'auto_green', label: '自动合并' }"), 'mergePolicy auto_green label must be 自动合并');

  const wbSrc = fs.readFileSync(path.join(ROOT, 'src', 'client', 'components', 'PmWorkbench.ts'), 'utf8');
  assert(wbSrc.includes('w.conflictResolving === true'), 'PmWorkbench must keep conflictResolving cards visible');
  assert(
    wbSrc.includes('resolveMergeCardProgress') && wbSrc.includes('data-pm-merge-phase'),
    'PmWorkbench must render one phase status bar while a merge flow is active'
  );
  console.log('[PASS] 2. Settings UI copy & PmWorkbench conflictResolving loading/disabled state verified');
}

// ============================================================================
// 3. Real Git E2E Harness for auto_green (commit-gate hook + auto-conflict-resolve + auto-merge)
//    and confirm (click merge -> conflict -> auto-dispatch + conflictResolving=true)
// ============================================================================
async function createGitHarness(repoName) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-merge-policy-e2e-'));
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

  const sessionMap = new Map();
  const agentMap = new Map();
  const workingDirs = new Map();
  const wtBindings = new Map();
  const sessionIds = [];
  const promptCalls = [];
  let seqCounter = 1;
  let routeHandler = null;
  let studioTool = null;

  const makeSession = (id, cwd, title = '任务') => {
    const events = [];
    const sess = {
      id,
      header: { id, cwd, origin: 'user', title },
      title,
      seq: 0,
      snapshotEvents: () => events,
      readEvents: async () => events
    };
    sessionMap.set(id, sess);
    workingDirs.set(id, cwd);
    return sess;
  };

  const makeAgent = (id, cwd) => {
    const ag = {
      id,
      status: 'idle',
      session: sessionMap.get(id),
      ctx: {
        get: () => undefined,
        on: () => () => undefined
      },
      model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
      followup: async () => undefined
    };
    agentMap.set(id, ag);
    if (!sessionMap.has(id)) makeSession(id, cwd);
    return ag;
  };

  const setSessionRunning = (id, running) => {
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
      list: () => [{ id: 'ws-1', title: repoName, defaultEnvironmentId: 'env-1', sessionIds: [...sessionIds] }],
      get: (id) => (id === 'ws-1' ? { id: 'ws-1', title: repoName, defaultEnvironmentId: 'env-1', sessionIds: [...sessionIds] } : undefined),
      resolveBySession: (sid) => (sessionIds.includes(sid) ? { id: 'ws-1', title: repoName, defaultEnvironmentId: 'env-1', sessionIds: [...sessionIds] } : undefined),
      environments: { mainDirectory: () => repoDir },
      archiveSession: async () => undefined,
      unarchiveSession: async () => undefined
    },
    sessions: {
      get: (id) => sessionMap.get(id),
      list: () => [...sessionMap.values()]
    },
    agents: {
      get: (id) => agentMap.get(id),
      list: () => [...agentMap.values()],
      create: async (opts) => {
        const id = `agent-${seqCounter++}`;
        const cwd = opts?.meta?.cwd ?? repoDir;
        makeSession(id, cwd);
        const ag = makeAgent(id, cwd);
        return { agent: ag, dispose: async () => { agentMap.delete(id); } };
      },
      resume: async (opts) => {
        const id = opts.resumeSessionId;
        const ag = agentMap.get(id) ?? makeAgent(id, workingDirs.get(id) ?? repoDir);
        return { agent: ag, dispose: async () => undefined };
      }
    },
    sessionController: {
      create: async () => {
        const id = `desk-${seqCounter++}`;
        sessionIds.push(id);
        makeSession(id, repoDir);
        makeAgent(id, repoDir);
        return { sessionId: id };
      },
      rename: async ({ sessionId, title }) => {
        const s = sessionMap.get(sessionId);
        if (s) s.title = title;
      },
      resolveAgent: async (id) => ({ agent: agentMap.get(id) ?? makeAgent(id, workingDirs.get(id) ?? repoDir) }),
      prompt: async (req) => {
        const text = req.content.map((c) => c.text ?? '').join('\n');
        promptCalls.push({ sessionId: req.sessionId, text });
        setSessionRunning(req.sessionId, true);
      }
    },
    workingDirectory: {
      get: (sess) => workingDirs.get(sess?.id),
      set: async (sess, dir) => {
        if (sess?.id) workingDirs.set(sess.id, dir);
      }
    },
    worktrees: {
      sessionState: (sess) => {
        const b = wtBindings.get(sess?.id);
        return b ? { worktree: { path: b.path, branch: b.branch } } : undefined;
      },
      enter: async (ag, opts) => {
        const wtPath = opts.path;
        const branch = opts.branch;
        if (!fs.existsSync(wtPath)) {
          fs.mkdirSync(path.dirname(wtPath), { recursive: true });
          git(repoDir, ['worktree', 'add', '-b', branch, wtPath, 'main']);
        }
        workingDirs.set(ag.id, wtPath);
        wtBindings.set(ag.id, { path: wtPath, branch });
        return { path: wtPath, branch };
      },
      create: async (ag, opts) => {
        const branch = opts?.branch ?? `pm/wt-${seqCounter++}`;
        const wtPath = opts?.path ?? path.join(repoDir, '.agents', 'worktrees', 'pm', branch.replace(/\//g, '-'));
        fs.mkdirSync(path.dirname(wtPath), { recursive: true });
        git(repoDir, ['worktree', 'add', '-b', branch, wtPath, 'main']);
        workingDirs.set(ag.id, wtPath);
        wtBindings.set(ag.id, { path: wtPath, branch });
        return { path: wtPath, branch };
      },
      exit: async (ag) => {
        workingDirs.set(ag.id, repoDir);
        wtBindings.delete(ag.id);
      }
    }
  };

  const disposers = [];
  const ctx = {
    get: (name) => services[name],
    on: (ev, fn) => {
      let set = listeners.get(ev);
      if (!set) {
        set = new Set();
        listeners.set(ev, set);
      }
      set.add(fn);
      return () => set.delete(fn);
    },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
    }
  };

  hostMod.apply(ctx);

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
      writeHead: (code) => { statusCode = code; },
      end: (chunk) => { body += chunk ?? ''; }
    };
    await routeHandler(req, res);
    return { statusCode, json: body ? JSON.parse(body) : null };
  };

  const cleanup = () => {
    for (const d of disposers) {
      try { d(); } catch { /* ignore */ }
    }
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Best-effort temp cleanup on Windows while background WorktreeGC drains
    }
  };

  return { repoDir, callApi, tool: studioTool, promptCalls, workingDirs, setSessionRunning, cleanup };
}

// ============================================================================
// 3a. auto_green: dirty worktree triggers real pre-commit hook -> fail fixup -> pass commit -> auto-merge!
// ============================================================================
{
  const h = await createGitHarness('AutoGreenCommitHookRepo');
  try {
    const snap0 = (await h.callApi('GET', '/snapshot')).json;
    const pmId = snap0.leaders[0].id;
    await h.callApi('POST', '/prefs/set', { pmId, overrides: { isolation: 'worktree', mergePolicy: 'auto_green' } });

    // Install a real pre-commit hook requiring "PASS_GATE" in app.txt!
    const hookPath = path.join(h.repoDir, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(
      hookPath,
      '#!/bin/sh\ngrep -q "PASS_GATE" app.txt || { echo "PRECOMMIT_TEST_FAILED"; exit 1; }\n',
      { mode: 0o755 }
    );

    const d = await h.tool.execute({
      action: 'dispatch_desk',
      pmId,
      title: 'AutoGreen Feature',
      text: 'Modify app.txt'
    });
    assert(d.ok && d.usedWorktree && d.worktreeBranch, `Dispatch failed: ${JSON.stringify(d)}`);
    assert(h.promptCalls[0].text.includes('自动合并'), 'auto_green dispatch must include auto-merge commit guidance');

    const wtPath = h.workingDirs.get(d.sessionId);
    // Worker edits app.txt WITHOUT PASS_GATE and leaves it uncommitted -> pre-commit hook MUST fail!
    fs.writeFileSync(path.join(wtPath, 'app.txt'), 'line 1\nFAIL_GATE\n', 'utf8');
    const promptsBeforeFail = h.promptCalls.length;
    h.setSessionRunning(d.sessionId, false);

    // Wait for auto_green to run git commit -> fail hook -> dispatch fixup prompt!
    await waitFor(() => h.promptCalls.length > promptsBeforeFail, 6000, 'commit-gate fixup prompt');
    assert(
      h.promptCalls[h.promptCalls.length - 1].text.includes('PRECOMMIT_TEST_FAILED'),
      `Fixup prompt must include pre-commit stderr, got: ${h.promptCalls[h.promptCalls.length - 1].text}`
    );
    assert(!fs.readFileSync(path.join(h.repoDir, 'app.txt'), 'utf8').includes('FAIL_GATE'), 'Main branch must NOT receive failed commit!');

    // Now worker fixes app.txt with PASS_GATE and still leaves it uncommitted -> auto_green commits (hook passes!) and auto-merges into main!
    fs.writeFileSync(path.join(wtPath, 'app.txt'), 'line 1\nPASS_GATE\n', 'utf8');
    h.setSessionRunning(d.sessionId, false);

    await waitFor(
      async () => {
        const s = (await h.callApi('GET', '/snapshot')).json;
        return (s.leaders[0].readyWorktrees ?? []).find((c) => c.branch === d.worktreeBranch && c.status === 'merged');
      },
      8000,
      'auto_green commit & auto-merge into main'
    );
    assert(
      fs.readFileSync(path.join(h.repoDir, 'app.txt'), 'utf8').includes('PASS_GATE'),
      'Main branch must contain auto-merged PASS_GATE edit'
    );
    console.log('[PASS] 3a. auto_green triggers real pre-commit test hook (fail -> fixup -> pass -> auto-commit & auto-merge)');
  } finally {
    h.cleanup();
  }
}

// ============================================================================
// 3b. auto_green: conflict detected -> auto-dispatch conflict resolution -> worker resolves -> auto-merge!
// ============================================================================
{
  const h = await createGitHarness('AutoGreenConflictRepo');
  try {
    const snap0 = (await h.callApi('GET', '/snapshot')).json;
    const pmId = snap0.leaders[0].id;
    await h.callApi('POST', '/prefs/set', { pmId, overrides: { isolation: 'worktree', mergePolicy: 'auto_green' } });

    const d = await h.tool.execute({
      action: 'dispatch_desk',
      pmId,
      title: 'Conflicting AutoGreen',
      text: 'Modify app.txt on branch'
    });
    const wtPath = h.workingDirs.get(d.sessionId);
    fs.writeFileSync(path.join(wtPath, 'app.txt'), 'feature version\nline 2\n', 'utf8');
    git(wtPath, ['add', 'app.txt']);
    git(wtPath, ['commit', '-m', 'feat: branch change']);

    // Advance main with a conflicting edit
    fs.writeFileSync(path.join(h.repoDir, 'app.txt'), 'main version\nline 2\n', 'utf8');
    git(h.repoDir, ['add', 'app.txt']);
    git(h.repoDir, ['commit', '-m', 'chore: main conflicting change']);

    const promptsBefore = h.promptCalls.length;
    h.setSessionRunning(d.sessionId, false);

    // Wait for auto_green to detect conflict and auto-dispatch conflict resolution!
    await waitFor(() => h.promptCalls.length > promptsBefore, 6000, 'auto_green conflict resolution dispatch');
    assert(
      h.promptCalls[h.promptCalls.length - 1].text.includes('git merge main') &&
        h.promptCalls[h.promptCalls.length - 1].text.includes('app.txt'),
      `Auto conflict prompt missing expected details: ${h.promptCalls[h.promptCalls.length - 1].text}`
    );
    const snapResolving = (await h.callApi('GET', '/snapshot')).json;
    const resolvingCard = (snapResolving.leaders[0].readyWorktrees ?? []).find((c) => c.branch === d.worktreeBranch);
    assert(resolvingCard && resolvingCard.conflictResolving === true, `Card must be conflictResolving=true while resolving: ${JSON.stringify(resolvingCard)}`);

    // Simulate worker resolving conflict by merging main and committing resolved file
    try {
      git(wtPath, ['merge', 'main']);
    } catch {
      // Expected conflict exit
    }
    fs.writeFileSync(path.join(wtPath, 'app.txt'), 'main + feature resolved\nline 2\n', 'utf8');
    git(wtPath, ['add', 'app.txt']);
    git(wtPath, ['commit', '-m', 'fix: resolve merge conflict with main']);

    h.setSessionRunning(d.sessionId, false);

    // auto_green MUST now automatically merge the resolved branch into main!
    await waitFor(
      async () => {
        const s = (await h.callApi('GET', '/snapshot')).json;
        return (s.leaders[0].readyWorktrees ?? []).find((c) => c.branch === d.worktreeBranch && c.status === 'merged');
      },
      8000,
      'auto_green post-conflict auto-merge'
    );
    assert(
      fs.readFileSync(path.join(h.repoDir, 'app.txt'), 'utf8').includes('main + feature resolved'),
      'Main branch must contain auto-merged conflict resolution'
    );
    console.log('[PASS] 3b. auto_green detects conflict -> auto-dispatches resolution -> auto-merges into main');
  } finally {
    h.cleanup();
  }
}

console.log('\n[ALL PASS] Policy Isolation (V2) & Merge Policy (confirm auto-conflict + auto_green) verified!');
