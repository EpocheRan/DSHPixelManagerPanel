import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Bridge PM Guard & AutoGreen Test Failed: ${msg}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function initGitRepo(dir, files = { 'app.txt': 'v1\n' }) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: init']);
}

async function waitFor(check, timeoutMs = 8000, label = 'condition') {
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
// 1. Generic external agent bridge classifier vs pure LLM API reverse proxies
// ============================================================================
{
  const bridgeCases = [
    'antigravity',
    'agy',
    'dsh-agy-link',
    'agy-link',
    'claude-code',
    'claude_code',
    'codex-cli',
    'cursor-agent',
    'gemini-cli',
    'gemini-app',
    'demo-acp',
    'my-custom-agent-bridge',
    'foo-cli-bridge',
    { id: 'custom-gw', name: 'Local Runner (ACP Bridge)' },
    { id: 'custom-gw2', name: 'Antigravity (agy CLI)' },
    { id: 'custom-gw3', name: 'External Agent Task Mode' }
  ];
  for (const item of bridgeCases) {
    assert(
      pkgMod.isExternalAgentBridgeProvider(item) === true,
      `Expected external agent bridge to be TRUE for ${JSON.stringify(item)}`
    );
  }

  const pureApiCases = [
    'dsh-connect-workbuddy',
    'workbuddy',
    'workbuddy-global',
    'deepseek-official',
    'deepseek',
    'aliyun',
    'dashscope',
    'kimi-coding',
    'moonshot',
    'minimax-cn',
    'minimax',
    'openai',
    'openai-proxy',
    'anthropic',
    'anthropic-relay',
    'claude-api',
    'google',
    'gemini',
    'openrouter',
    'siliconflow',
    { id: 'dsh-connect-workbuddy', name: 'WorkBuddy API Proxy' },
    { id: 'kimi-coding', name: 'Kimi Coding API' },
    { id: 'deepseek-official', name: 'DeepSeek Official' }
  ];
  for (const item of pureApiCases) {
    assert(
      pkgMod.isExternalAgentBridgeProvider(item) === false,
      `Expected pure LLM API / proxy to be FALSE for ${JSON.stringify(item)}`
    );
  }

  const mockCtx = {
    get: (name) =>
      name === 'llm'
        ? {
            listProviders: () => [
              { id: 'gw-bridge', name: 'My Custom CLI (Agent Bridge)' },
              { id: 'dsh-connect-workbuddy', name: 'WorkBuddy' }
            ]
          }
        : undefined
  };
  assert(
    pkgMod.isExternalAgentBridgeProviderInContext(mockCtx, 'gw-bridge') === true,
    'Context-aware lookup must detect bridge from live provider display name'
  );
  assert(
    pkgMod.isExternalAgentBridgeProviderInContext(mockCtx, 'dsh-connect-workbuddy') === false,
    'Context-aware lookup must never misclassify dsh-connect-workbuddy'
  );

  // Confirm duplicate regex was eliminated from index.ts and runtime-hub.ts
  const indexSrc = fs.readFileSync(path.join(ROOT, 'src', 'host', 'index.ts'), 'utf8');
  const hubSrc = fs.readFileSync(path.join(ROOT, 'src', 'host', 'runtime-hub.ts'), 'utf8');
  assert(!indexSrc.includes('/antigravity|agy/i'), 'src/host/index.ts must not hardcode /antigravity|agy/i');
  assert(!hubSrc.includes('/antigravity|agy/i'), 'src/host/runtime-hub.ts must not hardcode /antigravity|agy/i');
  console.log('[PASS] 1. External agent bridge vs pure API proxy classification & deduplication verified');
}

// ============================================================================
// 2. PM Bridge Anti-Amnesia Fallback Channel + dsh-agy-link filter compatibility + zero-pollution
// ============================================================================
{
  // Replicate dsh-agy-link's exact noise filter D_(e) / T_(e) so we prove the injected message
  // survives forwardSystemPrompt=false in real dsh-agy-link without ever being dropped.
  const AGY_NOISE_KINDS = new Set([
    'time-context',
    'skill-catalog',
    'runtime-context',
    'model-selection',
    'system-reminder',
    'dsh-session-title-llm',
    'tool-goal',
    'plan-mode',
    'agent-instructions',
    'synthetic',
    'tmux-context',
    'working-directory',
    'ptc-mode',
    'repeat-tool-reminder',
    'user-approval',
    'working-context',
    'tool-catalog'
  ]);
  const isDroppedByAgyLinkD = (msg) => {
    const src = msg.source;
    const kind = src?.kind;
    if (kind && kind !== 'user' && (kind === 'runtime-context' || kind === 'memory' || src?.form === 'snapshot')) {
      return true;
    }
    if (kind && kind !== 'user') {
      if (AGY_NOISE_KINDS.has(kind) || kind.endsWith('-working-context') || kind.endsWith('-tool-catalog')) {
        return true;
      }
      if (kind.startsWith('plugin:')) return true;
      if (src?.form === 'snapshot' || src?.form === 'catalog') return true;
    }
    const text = (msg.content ?? []).map((p) => p.text ?? '').join('\n').trim();
    return (
      text.startsWith('Time sampled while preparing') ||
      text.startsWith('<system-reminder>') ||
      text.startsWith('Current runtime context') ||
      text.startsWith('[model changed:') ||
      text.startsWith('[conversation so far]') ||
      text.startsWith('[Working Context:')
    );
  };

  const tracker = new pkgMod.PmBridgeGuardTracker();
  let surfaceReplaceGen = 1;
  let retainedEvents = [];
  const fakeSession = {
    surface: {
      get replaceGeneration() {
        return surfaceReplaceGen;
      },
      get nodes() {
        return retainedEvents.map((e) => e.seq);
      }
    },
    snapshotEvents: () => retainedEvents
  };

  // Turn 1 on antigravity -> full identity + redlines + state
  const r1 = tracker.prepareStepMessage({
    sessionId: 'pm-s1',
    provider: 'antigravity',
    workspaceName: 'DemoWS',
    pmId: 'pm-ws1',
    toolPolicy: 'full_access',
    activeDesks: ['[running] sessionId=d1 修复 SSE'],
    awaitingDispatches: [],
    session: fakeSession,
    trigger: 'user'
  });
  assert(r1.kind === 'full' && r1.message, `Turn 1 must emit full bridge guard, got ${r1.kind}`);
  assert(r1.message.source.kind === pkgMod.PM_BRIDGE_CONTEXT_SOURCE_KIND, 'Must use pixel-pm-bridge-context source kind');
  assert(r1.message.source.form === 'notice', 'Must use notice form (not snapshot)');
  assert(!isDroppedByAgyLinkD(r1.message), 'Injected bridge guard MUST pass dsh-agy-link D_(e) filter when forwardSystemPrompt=false');
  const r1Text = r1.message.content[0].text;
  assert(r1Text.includes('[PM 调度身份与红线]') && r1Text.includes('followup_desk') && r1Text.includes('plugin_manager'), 'Full guard must carry managed pm-bridge-guard redlines');
  retainedEvents.push({ seq: 1, type: 'user/message', data: r1.message });

  // Turn 2 same provider, unchanged state -> NONE (deduplicated, cache-friendly)
  const r2 = tracker.prepareStepMessage({
    sessionId: 'pm-s1',
    provider: 'antigravity',
    workspaceName: 'DemoWS',
    pmId: 'pm-ws1',
    toolPolicy: 'full_access',
    activeDesks: ['[running] sessionId=d1 修复 SSE'],
    awaitingDispatches: [],
    session: fakeSession,
    trigger: 'user'
  });
  assert(r2.kind === 'none' && !r2.message, 'Turn 2 with unchanged state must NOT repeat injection');

  // Turn 3 same provider, active desks changed -> compact state_update only
  const r3 = tracker.prepareStepMessage({
    sessionId: 'pm-s1',
    provider: 'antigravity',
    workspaceName: 'DemoWS',
    pmId: 'pm-ws1',
    toolPolicy: 'full_access',
    activeDesks: ['[done] sessionId=d1 修复 SSE', '[running] sessionId=d2 桥接兼容'],
    awaitingDispatches: ['sessionId=d2 桥接兼容'],
    session: fakeSession,
    trigger: 'user'
  });
  assert(r3.kind === 'state_update' && r3.message, `Turn 3 desk change must emit state_update, got ${r3.kind}`);
  assert(!isDroppedByAgyLinkD(r3.message), 'State update MUST pass dsh-agy-link D_(e) filter');
  assert(
    r3.message.content[0].text.startsWith('[PM 在岗状态更新]') &&
      !r3.message.content[0].text.includes('严禁亲自修改仓库文件'),
    'State update must stay lightweight without repeating full prompt rules'
  );

  // Compaction drops previous bridge message from surface -> auto re-injects full guard
  surfaceReplaceGen = 2;
  retainedEvents = [];
  const r4 = tracker.prepareStepMessage({
    sessionId: 'pm-s1',
    provider: 'antigravity',
    workspaceName: 'DemoWS',
    pmId: 'pm-ws1',
    toolPolicy: 'full_access',
    activeDesks: ['[done] sessionId=d1 修复 SSE'],
    awaitingDispatches: [],
    session: fakeSession,
    trigger: 'user'
  });
  assert(r4.kind === 'full' && r4.message, 'Post-compaction turn must re-inject full bridge guard');

  // Switching to another bridge provider (claude-code) -> fresh full guard
  const r5 = tracker.prepareStepMessage({
    sessionId: 'pm-s1',
    provider: 'claude-code',
    workspaceName: 'DemoWS',
    pmId: 'pm-ws1',
    toolPolicy: 'full_access',
    activeDesks: ['[done] sessionId=d1 修复 SSE'],
    awaitingDispatches: [],
    session: fakeSession,
    trigger: 'user'
  });
  assert(r5.kind === 'full' && r5.message, 'Provider switch to claude-code must inject full bridge guard');

  // Context governor must NOT count pixel-pm-bridge-context as humanUserMessages
  const metrics = pkgMod.analyzeSessionEvents([
    { type: 'user/message', seq: 1, data: r1.message },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真实用户消息' }] } }
  ]);
  assert(
    metrics.effectiveTurns === 1 && metrics.latestUserSeq === 2,
    `Expected effectiveTurns=1 & latestUserSeq=2, got ${JSON.stringify(metrics)}`
  );

  // UI hiding checks
  const nativeConvSrc = fs.readFileSync(path.join(ROOT, 'src', 'client', 'components', 'NativeConversationHost.ts'), 'utf8');
  const minimapSrc = fs.readFileSync(path.join(ROOT, 'src', 'client', 'components', 'PmTimelineMinimap.ts'), 'utf8');
  assert(nativeConvSrc.includes('pixel-pm-bridge-context'), 'NativeConversationHost must hide pixel-pm-bridge-context');
  assert(minimapSrc.includes('pixel-pm-bridge-context'), 'PmTimelineMinimap must hide pixel-pm-bridge-context');
  console.log('[PASS] 2. PM bridge anti-amnesia deduplication, compaction recovery, agy-link pass-through & UI hiding verified');
}

// ============================================================================
// 3. Pure auto_green feedback & post-merge dist refresh unit contracts
// ============================================================================
{
  const autoGreenPayload = pkgMod.buildWorkerSettledFeedbackPayload({
    kind: 'desk',
    sessionId: 'session-abcd1234',
    title: '实现桥接兼容',
    outputText: '已完成改造并提交',
    mergePolicy: 'auto_green',
    worktreeBranch: 'pm/task-abc',
    worktreeChangedFiles: 4
  });
  assert(
    !autoGreenPayload.messageText.includes('提醒分支合并确认') ||
      autoGreenPayload.messageText.includes('勿提醒分支合并确认'),
    `auto_green worker feedback must NOT ask PM to remind merge confirmation: ${autoGreenPayload.messageText}`
  );
  assert(
    autoGreenPayload.messageText.includes('勿提醒分支合并确认') &&
      autoGreenPayload.messageText.includes('自动合并'),
    `auto_green feedback must explicitly instruct not to prompt manual merge confirmation: ${autoGreenPayload.messageText}`
  );

  const confirmPayload = pkgMod.buildWorkerSettledFeedbackPayload({
    kind: 'desk',
    sessionId: 'session-abcd1234',
    title: '实现桥接兼容',
    outputText: '已完成改造并提交',
    mergePolicy: 'confirm',
    worktreeBranch: 'pm/task-abc',
    worktreeChangedFiles: 4
  });
  assert(
    confirmPayload.messageText.includes('并提醒分支合并确认'),
    `confirm mode must still remind branch merge confirmation: ${confirmPayload.messageText}`
  );

  const manualFallback = pkgMod.buildAutoMergeOutcomeFeedback({
    outcome: 'manual_fallback',
    branch: 'pm/task-abc',
    baseBranch: 'main',
    title: '实现桥接兼容',
    reason: '连续冲突转人工'
  });
  assert(
    manualFallback.messageText.includes('[系统自动回传·自动合并转人工确认]') &&
      manualFallback.messageText.includes('并提醒分支合并确认') &&
      manualFallback.messageText.includes('followup_desk'),
    `manual_fallback notice must remind merge confirmation & followup_desk: ${manualFallback.messageText}`
  );

  const mergedNotice = pkgMod.buildAutoMergeOutcomeFeedback({
    outcome: 'merged',
    branch: 'pm/task-abc',
    baseBranch: 'main',
    title: '实现桥接兼容',
    distRefresh: { status: 'rebuilt', isDshPlugin: true, durationMs: 42, command: 'node build.mjs' }
  });
  assert(
    mergedNotice.messageText.includes('[系统自动回传·自动合并已完成]') &&
      mergedNotice.messageText.includes('无需提醒分支合并确认') &&
      mergedNotice.messageText.includes('dist'),
    `merged notice must confirm dist refresh and forbid manual merge prompt: ${mergedNotice.messageText}`
  );
  console.log('[PASS] 3. auto_green vs confirm feedback prompt & auto-merge outcome notices verified');
}

// ============================================================================
// 4. Real Host E2E (strictly DSH_HOME-isolated):
//    - Host agent/pre-step bridge injection vs direct/pure-API zero-injection
//    - auto_green worktree settle -> no "并提醒分支合并确认" -> auto-merge -> main dist rebuilt -> closing notice!
//    - auto_green dirtyMain fallback -> manual confirmation notice sent to PM!
// ============================================================================
async function createIsolatedHostHarness(repoName, initFiles) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-autogreen-e2e-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(tmp, 'dsh-home');
  const repoDir = path.join(tmp, repoName);
  initGitRepo(repoDir, initFiles);

  const listeners = new Map();
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(...args);
    }
  };

  const sessionMap = new Map();
  const agentMap = new Map();
  const agentPreStepListeners = new Map();
  const pmFollowups = [];
  const workingDirs = new Map();
  const wtBindings = new Map();
  const sessionIds = [];
  let seqCounter = 1;
  let routeHandler = null;
  let studioTool = null;
  const disposers = [];

  const registerSession = (sid, opts = {}) => {
    const events = [];
    const sess = {
      id: sid,
      header: { id: sid, cwd: opts.cwd ?? repoDir, createdAt: Date.now() },
      surface: { replaceGeneration: 1, nodes: [] },
      snapshotEvents: () => [...events],
      readEvents: async () => [...events],
      pushEvent: (ev) => {
        const seq = events.length + 1;
        events.push({ ...ev, seq });
        sess.surface.nodes.push(seq);
      }
    };
    sessionMap.set(sid, sess);
    workingDirs.set(sid, opts.cwd ?? repoDir);
    if (!sessionIds.includes(sid)) sessionIds.push(sid);
    return sess;
  };

  const makeAgent = (sid, opts = {}) => {
    let status = 'idle';
    let currentSel = {
      provider: opts.provider ?? 'deepseek-official',
      model: opts.model ?? 'deepseek-chat'
    };
    const agentListeners = new Map();
    const agentCtx = {
      get: (name) => {
        if (name === 'systemPrompt') return { section: () => () => undefined };
        if (name === 'tools') return { restrict: () => () => undefined, guard: () => () => undefined };
        return undefined;
      },
      on: (ev, fn) => {
        if (!agentListeners.has(ev)) agentListeners.set(ev, new Set());
        agentListeners.get(ev).add(fn);
        if (ev === 'agent/pre-step') {
          agentPreStepListeners.set(sid, fn);
        }
        return () => agentListeners.get(ev)?.delete(fn);
      },
      effect: (fn) => {
        const d = fn();
        return typeof d === 'function' ? d : () => undefined;
      }
    };
    const agent = {
      id: sid,
      get status() {
        return status;
      },
      setStatus(next) {
        status = next;
      },
      options: currentSel,
      model: {
        current: () => currentSel,
        select: (sel) => {
          currentSel = { ...sel };
          agent.options = currentSel;
        }
      },
      ctx: agentCtx,
      session: sessionMap.get(sid),
      followup: (msg) => {
        pmFollowups.push({ sessionId: sid, message: msg });
        sessionMap.get(sid)?.pushEvent({ type: 'user/message', data: msg });
      }
    };
    agentMap.set(sid, agent);
    return agent;
  };

  const runPreStep = async (sid, { turn = 1, step = 1, provider, model, userText = '请帮我排查并修复' }) => {
    const fn = agentPreStepListeners.get(sid);
    assert(typeof fn === 'function', `No agent/pre-step listener bound for ${sid}`);
    const userMsg = {
      id: `u-${turn}-${step}`,
      role: 'user',
      content: [{ type: 'text', text: userText }],
      source: { kind: 'user' }
    };
    const baseDecision = { kind: 'enter', messages: [userMsg] };
    return await fn(
      {
        turn,
        step,
        messages: [userMsg],
        modelSelection: { provider, model: model ?? 'test-model' }
      },
      async () => baseDecision
    );
  };

  const workspaceEntity = {
    id: 'ws-e2e-1',
    defaultEnvironmentId: 'env-e2e-1',
    title: repoName,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    get sessionIds() {
      return [...sessionIds];
    }
  };

  const ctx = {
    get: (name) => {
      if (name === 'webServer') {
        return {
          register: (route) => {
            routeHandler = route.handler;
            return () => { routeHandler = null; };
          }
        };
      }
      if (name === 'workspaceRegistry') {
        return {
          environments: { mainDirectory: () => repoDir },
          list: () => [workspaceEntity],
          get: (id) => (id === workspaceEntity.id ? workspaceEntity : undefined),
          resolveBySession: (sid) => (sessionMap.has(sid) ? workspaceEntity : undefined),
          archiveSession: async () => undefined,
          unarchiveSession: async () => undefined
        };
      }
      if (name === 'sessions') {
        return {
          get: (sid) => sessionMap.get(sid),
          list: () => [...sessionMap.values()],
          flush: async () => undefined
        };
      }
      if (name === 'agents') {
        return {
          get: (sid) => agentMap.get(sid),
          list: () => [...agentMap.values()],
          create: async (opts = {}) => {
            const sid = `session-${seqCounter++}`;
            registerSession(sid, { cwd: opts.cwd ?? repoDir });
            const agent = makeAgent(sid, opts.options ?? {});
            if (typeof opts.setup === 'function') {
              opts.setup(agent.ctx, agent);
            }
            emit('agent/created', { agent });
            return { agent, dispose: async () => undefined };
          }
        };
      }
      if (name === 'sessionController') {
        return {
          list: async () => ({ items: [...sessionMap.values()].map((s) => ({ sessionId: s.id, cwd: s.header.cwd })) }),
          create: async (req) => {
            const sid = `session-${seqCounter++}`;
            registerSession(sid, { cwd: req.cwd ?? repoDir });
            makeAgent(sid);
            return { sessionId: sid };
          },
          prompt: async (req) => {
            const agent = agentMap.get(req.sessionId);
            if (agent) {
              agent.setStatus('running');
              emit('agent/status', { agent, status: 'running' });
            }
            return { ok: true };
          },
          rename: async () => ({ ok: true }),
          resolveAgent: async (sid) => {
            const a = agentMap.get(sid);
            return a ? { agent: a } : { error: { message: 'not found' } };
          }
        };
      }
      if (name === 'workingDirectory') {
        return {
          get: (sess) => workingDirs.get(sess.id) ?? sess.header?.cwd ?? repoDir,
          set: (sess, nextCwd) => {
            workingDirs.set(sess.id, nextCwd);
            sess.header.cwd = nextCwd;
          }
        };
      }
      if (name === 'worktrees') {
        return {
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
            const sid = ag?.id;
            const sess = sid ? sessionMap.get(sid) : undefined;
            if (sid) {
              workingDirs.set(sid, wtPath);
              wtBindings.set(sid, { path: wtPath, branch });
            }
            if (sess) {
              sess.header.cwd = wtPath;
            }
            return { path: wtPath, branch };
          },
          create: async (ag, opts) => {
            const branch = opts?.branch ?? `pm/wt-${seqCounter++}`;
            const wtPath = opts?.path ?? path.join(repoDir, '.agents', 'worktrees', 'pm', branch.replace(/\//g, '-'));
            fs.mkdirSync(path.dirname(wtPath), { recursive: true });
            git(repoDir, ['worktree', 'add', '-b', branch, wtPath, 'main']);
            const sid = ag?.id;
            const sess = sid ? sessionMap.get(sid) : undefined;
            if (sid) {
              workingDirs.set(sid, wtPath);
              wtBindings.set(sid, { path: wtPath, branch });
            }
            if (sess) {
              sess.header.cwd = wtPath;
            }
            return { path: wtPath, branch };
          },
          exit: async (ag) => {
            if (ag?.id) {
              workingDirs.set(ag.id, repoDir);
              wtBindings.delete(ag.id);
            }
          }
        };
      }
      if (name === 'llm') {
        return {
          listProviders: () => [
            { id: 'antigravity', name: 'Antigravity (agy CLI)' },
            { id: 'dsh-connect-workbuddy', name: 'WorkBuddy' },
            { id: 'deepseek-official', name: 'DeepSeek Official' }
          ],
          listModels: async (provider) => {
            if (provider === 'deepseek-official') return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }];
            if (provider === 'dsh-connect-workbuddy') return [{ id: 'claude-sonnet', name: 'Claude Sonnet' }];
            return [{ id: 'gemini-neon', name: 'Gemini Neon' }];
          }
        };
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'antigravity', model: 'gemini-neon' }) };
      }
      if (name === 'tools') {
        return {
          register: (tool) => {
            studioTool = tool;
            return () => { studioTool = null; };
          }
        };
      }
      return undefined;
    },
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev)?.delete(fn);
    },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => {
        if (typeof d === 'function') d();
      };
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

  const setSessionIdle = (sid, assistantText = '已完成全部改动并跑通测试。') => {
    const sess = sessionMap.get(sid);
    if (sess) {
      sess.pushEvent({
        type: 'assistant/message',
        data: {
          message: { role: 'assistant', content: [{ type: 'text', text: assistantText }] }
        }
      });
    }
    const agent = agentMap.get(sid);
    if (agent) {
      agent.setStatus('idle');
      emit('agent/status', { agent, status: 'idle' });
    }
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
      // Best-effort temp cleanup
    }
  };

  return { repoDir, callApi, tool: studioTool, agentMap, pmFollowups, workingDirs, runPreStep, setSessionIdle, cleanup };
}

// 4a. Host E2E: PM bridge avoidance on init + agent/pre-step bridge injection vs pure-API zero-injection
{
  const h = await createIsolatedHostHarness('BridgePreStepRepo', { 'app.txt': 'v1\n' });
  try {
    const snap0 = (await h.callApi('GET', '/snapshot')).json;
    const pmId = snap0.leaders[0].id;
    const ensureRes = (await h.callApi('POST', '/pm/ensure-session', { pmId })).json;
    assert(ensureRes.ok && ensureRes.sessionId, `Failed to ensure PM session: ${JSON.stringify(ensureRes)}`);
    const pmSid = ensureRes.sessionId;
    const pmAgent = h.agentMap.get(pmSid);
    // Default model was antigravity (bridge), so PM initial session MUST avoid it and pick deepseek-official!
    assert(
      pmAgent.model.current().provider === 'deepseek-official',
      `PM initial model should avoid bridge antigravity and pick deepseek-official, got ${pmAgent.model.current().provider}`
    );

    // On direct provider (deepseek-official): zero bridge injection
    const directRes = await h.runPreStep(pmSid, { turn: 1, step: 1, provider: 'deepseek-official' });
    assert(directRes.messages.length === 1, `Direct provider must not inject bridge guard, got ${directRes.messages.length}`);

    // On pure LLM API proxy (dsh-connect-workbuddy): zero bridge injection
    const proxyRes = await h.runPreStep(pmSid, { turn: 2, step: 1, provider: 'dsh-connect-workbuddy' });
    assert(proxyRes.messages.length === 1, `Pure API proxy dsh-connect-workbuddy must not inject bridge guard, got ${proxyRes.messages.length}`);

    // User switches PM to antigravity -> step 1 injects full bridge guard before user message
    const bridgeRes1 = await h.runPreStep(pmSid, { turn: 3, step: 1, provider: 'antigravity' });
    assert(bridgeRes1.messages.length === 2, `Bridge turn 1 must prepend guard message, got ${bridgeRes1.messages.length}`);
    assert(
      bridgeRes1.messages[0].source.kind === pkgMod.PM_BRIDGE_CONTEXT_SOURCE_KIND &&
        bridgeRes1.messages[0].content[0].text.includes('[PM 调度身份与红线]') &&
        bridgeRes1.messages[1].source.kind === 'user',
      'Bridge guard must be prepended before user message'
    );

    // Step 2 in same turn -> zero injection
    const bridgeStep2 = await h.runPreStep(pmSid, { turn: 3, step: 2, provider: 'antigravity' });
    assert(bridgeStep2.messages.length === 1, 'step > 1 must never inject bridge guard');

    // Turn 4 on antigravity with unchanged state -> deduplicated (zero repeat)
    const bridgeRes2 = await h.runPreStep(pmSid, { turn: 4, step: 1, provider: 'antigravity' });
    assert(bridgeRes2.messages.length === 1, 'Turn 4 with unchanged state on same bridge provider must deduplicate');

    // User switches PM model via native bottom composer to antigravity / gemini-neon -> re-adopting MUST NOT overwrite it
    pmAgent.model.select({ provider: 'antigravity', model: 'gemini-neon' });
    pmAgent.ctx = { ...pmAgent.ctx };
    const reEnsure = (await h.callApi('POST', '/pm/ensure-session', { pmId })).json;
    assert(reEnsure.ok && reEnsure.sessionId === pmSid, `Re-ensure should keep same PM session: ${JSON.stringify(reEnsure)}`);
    assert(
      pmAgent.model.current().provider === 'antigravity' && pmAgent.model.current().model === 'gemini-neon',
      `Re-adopting live PM session must preserve user-chosen bottom-composer model, got ${JSON.stringify(pmAgent.model.current())}`
    );
    const snapAfterSwitch = (await h.callApi('GET', '/snapshot')).json;
    assert(
      snapAfterSwitch.leaders[0]?.pmModelSelection?.provider === 'antigravity' &&
        snapAfterSwitch.leaders[0]?.pmModelSelection?.model === 'gemini-neon',
      `Snapshot pmModelSelection must reflect live bottom-composer model, got ${JSON.stringify(snapAfterSwitch.leaders[0]?.pmModelSelection)}`
    );

    console.log('[PASS] 4a. Host agent/pre-step bridge guard injection, deduplication & pure-API zero-interference verified');
  } finally {
    h.cleanup();
  }
}

// 4b. Host E2E: auto_green settle -> NO premature merge-confirm prompt -> auto-merge -> main dist rebuilt -> closing notice!
{
  const h = await createIsolatedHostHarness('AutoGreenDistClosureRepo', {
    '.gitignore': 'dist/\n',
    'src.txt': 'v1\n',
    'package.json': JSON.stringify(
      {
        name: 'demo-plugin',
        version: '1.0.0',
        scripts: { build: 'node build.mjs' },
        dsh: { bundle: { patch: './cordis.patch.yml' } }
      },
      null,
      2
    ),
    'build.mjs': [
      "import fs from 'node:fs';",
      "fs.mkdirSync('dist', { recursive: true });",
      "const v = fs.readFileSync('src.txt', 'utf8').trim();",
      "fs.writeFileSync('dist/stamp.txt', `built:${v}\\n`, 'utf8');"
    ].join('\n')
  });
  try {
    // Seed an existing stale dist/ in main repo (gitignored, mimicking real built DSH plugin workspace)
    fs.mkdirSync(path.join(h.repoDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(h.repoDir, 'dist', 'stamp.txt'), 'stale:v1\n', 'utf8');

    const snap0 = (await h.callApi('GET', '/snapshot')).json;
    const pmId = snap0.leaders[0].id;
    await h.callApi('POST', '/prefs/set', { pmId, overrides: { isolation: 'worktree', mergePolicy: 'auto_green' } });
    await h.callApi('POST', '/pm/ensure-session', { pmId });

    const d = await h.tool.execute({
      action: 'dispatch_desk',
      pmId,
      title: '更新源码并触发自动合入重建',
      text: '将 src.txt 改为 v2'
    });
    assert(d.ok && d.usedWorktree && d.worktreeBranch, `Dispatch failed: ${JSON.stringify(d)}`);
    const wtPath = h.workingDirs.get(d.sessionId);
    fs.writeFileSync(path.join(wtPath, 'src.txt'), 'v2\n', 'utf8');
    git(wtPath, ['add', 'src.txt']);
    git(wtPath, ['commit', '-m', 'feat: bump src to v2']);

    h.setSessionIdle(d.sessionId, '已将 src.txt 升级到 v2 并提交。');

    // Wait for auto_green merge + post-merge dist refresh + closing notice
    await waitFor(
      async () => {
        const s = (await h.callApi('GET', '/snapshot')).json;
        const mergedCard = (s.leaders[0].readyWorktrees ?? []).find(
          (c) => c.branch === d.worktreeBranch && c.status === 'merged'
        );
        const hasMergedNotice = h.pmFollowups.some((f) => {
          const text = f.message.content[0].text;
          return text.includes('已静默合并') || text.includes('[系统自动回传·自动合并已完成]');
        });
        return mergedCard && hasMergedNotice;
      },
      10000,
      'auto_green merge, dist rebuild, and PM closing notice'
    );

    const texts = h.pmFollowups.map((f) => f.message.content[0].text);
    const workerDoneMsg = texts.find(
      (t) => t.includes('任务完工') || t.includes('[系统自动回传·工位任务已完成]')
    );
    assert(workerDoneMsg, `Expected worker done feedback, got: ${JSON.stringify(texts)}`);
    assert(
      !workerDoneMsg.includes('并提醒分支合并确认'),
      `auto_green worker done message MUST NOT ask PM to remind merge confirmation: ${workerDoneMsg}`
    );

    const stampAfter = fs.readFileSync(path.join(h.repoDir, 'dist', 'stamp.txt'), 'utf8').trim();
    assert(
      stampAfter === 'built:v2',
      `Main repo dist/stamp.txt MUST be automatically rebuilt after auto_green merge, got: ${JSON.stringify(stampAfter)}`
    );

    const mergedMsg = texts.find(
      (t) => t.includes('已静默合并') || t.includes('[系统自动回传·自动合并已完成]')
    );
    assert(
      mergedMsg && mergedMsg.includes('dist') && !mergedMsg.includes('并提醒分支合并确认'),
      `Expected closing notice confirming dist rebuild & forbidding manual merge prompt: ${mergedMsg}`
    );
    console.log('[PASS] 4b. auto_green skips premature merge-confirm, auto-merges, rebuilds main dist/, and sends closing notice');
  } finally {
    h.cleanup();
  }
}

// 4c. Host E2E: auto_green blocked by dirtyMain -> PM receives manual fallback confirmation notice!
{
  const h = await createIsolatedHostHarness('AutoGreenDirtyMainFallbackRepo', { 'app.txt': 'v1\n' });
  try {
    const snap0 = (await h.callApi('GET', '/snapshot')).json;
    const pmId = snap0.leaders[0].id;
    await h.callApi('POST', '/prefs/set', { pmId, overrides: { isolation: 'worktree', mergePolicy: 'auto_green' } });
    await h.callApi('POST', '/pm/ensure-session', { pmId });

    const d = await h.tool.execute({
      action: 'dispatch_desk',
      pmId,
      title: '被脏主分支阻断的自动合并',
      text: '修改 app.txt'
    });
    const wtPath = h.workingDirs.get(d.sessionId);
    fs.writeFileSync(path.join(wtPath, 'app.txt'), 'branch-v2\n', 'utf8');
    git(wtPath, ['add', 'app.txt']);
    git(wtPath, ['commit', '-m', 'feat: branch edit']);

    // Dirty the same tracked file in main so auto-merge must block and fall back to manual!
    fs.writeFileSync(path.join(h.repoDir, 'app.txt'), 'uncommitted-main-edit\n', 'utf8');

    h.setSessionIdle(d.sessionId, '已在分支提交改动。');

    await waitFor(
      () =>
        h.pmFollowups.some((f) => {
          const text = f.message.content[0].text;
          return text.includes('合并受阻') || text.includes('[系统自动回传·自动合并转人工确认]');
        }),
      8000,
      'auto_green dirtyMain manual fallback notice'
    );

    const fallbackMsg = h.pmFollowups
      .map((f) => f.message.content[0].text)
      .find((t) => t.includes('合并受阻') || t.includes('[系统自动回传·自动合并转人工确认]'));
    assert(
      fallbackMsg && (fallbackMsg.includes('转人工确认') || fallbackMsg.includes('并提醒分支合并确认')),
      `Manual fallback notice must prompt merge confirmation: ${fallbackMsg}`
    );
    console.log('[PASS] 4c. auto_green dirtyMain fallback sends manual confirmation notice to PM');
  } finally {
    h.cleanup();
  }
}

console.log('\n[ALL PASS] Bridge proxy compatibility, PM anti-amnesia/anti-overreach guard & auto_green closure verified!');
