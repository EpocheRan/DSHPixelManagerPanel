import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distMod = await import(pathToFileURL(path.resolve(process.cwd(), 'dist/index.js')).href);
const hostMod = await import(pathToFileURL(path.resolve(process.cwd(), 'dist/host/index.js')).href);

const {
  PmStore,
  WorktreeOrchestrator,
  ContextGovernor,
  PmDispatchWaitGuard,
  RuntimeHub,
  OutputTruncationGovernor,
  OfficeTaskSchema,
  PmLeaderSchema,
  PmMetaSchema,
  PmPreferencesSchema,
  StudioSnapshotSchema,
  assertValidContract,
  detectTruncationFromTurnEnd,
  detectTruncationFromRequestFinish,
  detectTruncationFromSessionEvents,
  detectTruncationFromTextFallback,
  verifyAllManagedPrompts,
  GLOBAL_PROMPT_MAX_CHARS,
  loadManagedPrompt
} = distMod;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createFakeHostEnv({ workspaceId = 'ws-trunc', workspaceName = 'TruncDemo', workspacePath }) {
  const listeners = new Map();
  const sessions = new Map();
  const agents = new Map();
  const promptCalls = [];
  const followupCalls = [];
  const workspaceSessions = [];
  const registeredSections = new Map();
  const pressureBySession = new Map();
  let nextSeqBySession = new Map();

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
    },
    emitWaterfall(event, payload, fallback = () => undefined) {
      const arr = listeners.get(event) ?? [];
      let idx = 0;
      const next = () => {
        if (idx >= arr.length) return fallback();
        const fn = arr[idx++];
        return fn(payload, next);
      };
      return next();
    }
  };

  function ensureSession(sessionId, opts = {}) {
    if (sessions.has(sessionId)) return sessions.get(sessionId);
    const events = [];
    const sess = {
      id: sessionId,
      header: {
        id: sessionId,
        cwd: workspacePath,
        ...(opts.origin ? { origin: opts.origin } : {})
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
        const ev = { type, seq, time: Date.now(), data, ...extra };
        events.push(ev);
        ctx.emit('session/event', sess, ev);
        return ev;
      },
      pushEventSilent(type, data, extra = {}) {
        const seq = nextSeqBySession.get(sessionId) ?? 0;
        nextSeqBySession.set(sessionId, seq + 1);
        const ev = { type, seq, time: Date.now(), data, ...extra };
        events.push(ev);
        return ev;
      }
    };
    sessions.set(sessionId, sess);
    if (!opts.origin && !workspaceSessions.includes(sessionId)) {
      workspaceSessions.push(sessionId);
    }

    const agentSections = new Map();
    const agentCtx = {
      get(name) {
        if (name === 'systemPrompt') {
          return {
            section(def) {
              agentSections.set(def.name, def);
              registeredSections.set(sessionId, agentSections);
              return () => agentSections.delete(def.name);
            }
          };
        }
        return ctx.get(name);
      },
      on(ev, fn) {
        return ctx.on(ev, fn);
      },
      effect(fn) {
        const cleanup = fn();
        return () => {
          if (typeof cleanup === 'function') cleanup();
        };
      }
    };

    const agent = {
      id: sessionId,
      session: sess,
      status: 'idle',
      ctx: agentCtx,
      followup(message) {
        followupCalls.push({ sessionId, message });
      }
    };
    agents.set(sessionId, agent);
    return sess;
  }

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
        sessionIds: workspaceSessions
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
            sessionIds: workspaceSessions
          }
        : undefined,
    resolveBySession: (sid) =>
      workspaceSessions.includes(sid) || sessions.has(sid)
        ? {
            id: workspaceId,
            defaultEnvironmentId: 'env-1',
            title: workspaceName,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            sessionIds: workspaceSessions
          }
        : undefined,
    archiveSession: async () => undefined,
    unarchiveSession: async () => undefined
  });

  ctx.services.set('sessions', {
    get: (id) => sessions.get(id),
    list: () => [...sessions.values()],
    flush: async () => true
  });

  ctx.services.set('agents', {
    get: (id) => agents.get(id),
    list: () => [...agents.values()],
    create: async (opts) => {
      const sid = opts?.sessionId ?? `sess-${Math.random().toString(36).slice(2, 8)}`;
      const sess = ensureSession(sid, { origin: opts?.meta?.origin });
      const agent = agents.get(sid);
      opts?.setup?.(agent.ctx, agent);
      return { agent, dispose: async () => undefined };
    }
  });

  ctx.services.set('sessionController', {
    list: async () => [],
    create: async () => {
      const sid = `sess-${Math.random().toString(36).slice(2, 8)}`;
      ensureSession(sid);
      return { sessionId: sid };
    },
    prompt: async (req) => {
      promptCalls.push(req);
      return { ok: true };
    },
    rename: async () => ({ ok: true }),
    resolveAgent: async (sid) => {
      const agent = agents.get(sid);
      return agent ? { agent } : { error: { message: 'not found' } };
    }
  });

  ctx.services.set('tokenMeter', {
    contextPressure: (sess) => pressureBySession.get(sess.id) ?? { pressureTokens: 20_000, contextWindow: 100_000 }
  });

  ctx.services.set('webServer', {
    register: () => () => undefined
  });

  ctx.services.set('tools', {
    register: () => () => undefined
  });

  return {
    ctx,
    ensureSession,
    sessions,
    agents,
    promptCalls,
    followupCalls,
    registeredSections,
    pressureBySession,
    workspaceId,
    workspaceName
  };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trunc-test-'));
const fakeDshHome = path.join(tmpRoot, 'dsh-home');
const fakeRepo = path.join(tmpRoot, 'demo-repo');
fs.mkdirSync(fakeRepo, { recursive: true });

try {
  // -------------------------------------------------------------------------
  // 1. Pure detection tests (structured primary signals + strict fallback + zero false positives)
  // -------------------------------------------------------------------------
  {
    const rfHint = detectTruncationFromRequestFinish({
      turn: 3,
      step: 1,
      reason: { kind: 'max-tokens', maxTokens: 8192 },
      usage: { inputTokens: 12000, outputTokens: 8192 },
      config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8192 }
    });
    assert.equal(rfHint?.outputTokens, 8192);
    assert.equal(rfHint?.maxOutputTokens, 8192);

    const detected = detectTruncationFromTurnEnd(
      { type: 'turn/end', seq: 42, time: Date.now(), data: { turn: 3, reason: { kind: 'max-tokens' } } },
      { lastRequestFinish: rfHint }
    );
    assert.equal(detected?.source, 'turn_end_max_tokens');
    assert.equal(detected?.stopReason, 'max-tokens');
    assert.equal(detected?.turn, 3);
    assert.equal(detected?.turnEndSeq, 42);
    assert.equal(detected?.outputTokens, 8192);
    assert.equal(detected?.maxOutputTokens, 8192);

    // Normal completion NEVER triggers truncation
    const completed = detectTruncationFromTurnEnd({
      type: 'turn/end',
      seq: 43,
      time: Date.now(),
      data: { turn: 4, reason: { kind: 'completed' } }
    });
    assert.equal(completed, null);

    // Even if assistant prose mentions "已达到输出 token 上限", structured completed turn MUST NOT trigger!
    const fromCompletedLog = detectTruncationFromSessionEvents([
      {
        type: 'assistant/message',
        seq: 10,
        data: { message: { content: [{ type: 'text', text: '已达到输出 token 上限 回答被截断' }] } }
      },
      { type: 'turn/end', seq: 11, data: { turn: 1, reason: { kind: 'completed' } } }
    ]);
    assert.equal(fromCompletedLog, null);

    // Stream chunk finish reason max-tokens without turn/end -> request_finish_max_tokens
    const fromStreamChunk = detectTruncationFromSessionEvents([
      {
        type: 'assistant/message',
        seq: 12,
        data: {
          turn: 2,
          usage: { outputTokens: 4096 },
          stream: [
            { type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'max-tokens', maxTokens: 4096 } } }
          ]
        }
      }
    ]);
    assert.equal(fromStreamChunk?.source, 'request_finish_max_tokens');
    assert.equal(fromStreamChunk?.outputTokens, 4096);
    assert.equal(fromStreamChunk?.maxOutputTokens, 4096);

    // Strict text fallback only matches full DSH phrasing
    const fbHit = detectTruncationFromTextFallback(
      '已达到输出 token 上限 回答被截断，已有输出保留在对话中。发送“继续”可让模型接着输出。'
    );
    assert.equal(fbHit?.source, 'text_fallback');
    assert.equal(detectTruncationFromTextFallback('这段代码处理了字符串截断逻辑。'), null);
  }
  console.log('[PASS] 1. Structured truncation detection & zero-false-positive verification');

  // -------------------------------------------------------------------------
  // 2. Auto-continuation succeeds on desk & merges multi-segment output for PM
  // -------------------------------------------------------------------------
  {
    const store = new PmStore(path.join(fakeDshHome, 'case-2'));
    const env = createFakeHostEnv({ workspacePath: fakeRepo });
    const bundle = store.ensureProjectArchive({
      workspaceId: env.workspaceId,
      name: env.workspaceName,
      path: fakeRepo
    });
    const waitGuard = new PmDispatchWaitGuard(store);
    const wt = new WorktreeOrchestrator(env.ctx, store);
    const cg = new ContextGovernor(env.ctx, store);
    const truncGov = new OutputTruncationGovernor(store, { debounceMs: 15 });
    const hub = new RuntimeHub(env.ctx, store, wt, cg, waitGuard, undefined, undefined, truncGov);

    const settledReports = [];
    hub.setWorkerSettledHandler((payload) => {
      settledReports.push(payload);
    });
    const detach = hub.attachHostEvents();

    const deskId = 'desk-auto-ok';
    const sess = env.ensureSession(deskId);
    store.trackDispatchedSession(bundle.meta.archiveId, deskId, 'desk', '生成状态机 HTML');
    waitGuard.recordDispatchSuccess({
      archiveId: bundle.meta.archiveId,
      pmId: `pm-${env.workspaceId}`,
      sessionId: deskId,
      kind: 'desk',
      action: 'dispatch_desk',
      title: '生成状态机 HTML',
      sealTurn: false
    });

    // Turn 1 hits max-tokens
    env.ctx.emit('api-session/status', deskId, true);
    sess.pushEvent('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '生成完整 HTML 报告' }] });
    sess.pushEvent('turn/start', { turn: 1 });
    env.ctx.emitWaterfall('agent/request-finish', {
      agent: { id: deskId },
      turn: 1,
      step: 1,
      reason: { kind: 'max-tokens', maxTokens: 8192 },
      usage: { inputTokens: 10000, outputTokens: 8192 },
      config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8192 }
    });
    sess.pushEvent('assistant/message', {
      turn: 1,
      step: 1,
      usage: { outputTokens: 8192 },
      message: { content: [{ type: 'text', text: '第一部分：已完成 HTML 骨架与核心状态节点。' }] }
    });
    sess.pushEvent('turn/end', { turn: 1, reason: { kind: 'max-tokens' } });
    // DSH emits idle right after turn/end(max-tokens)
    env.ctx.emit('agent/status', { agent: { id: deskId }, status: 'idle' });
    env.ctx.emit('api-session/status', deskId, false);

    // Must NOT be marked done, must NOT notify PM yet, must stay running with continuing truncation state!
    const snapMid = hub.getSnapshot();
    const taskMid = snapMid.tasks.find((t) => t.id === deskId);
    assert.equal(taskMid?.status, 'running');
    assert.equal(taskMid?.truncation?.truncated, true);
    assert.equal(taskMid?.truncation?.phase, 'continuing');
    assert.equal(taskMid?.truncation?.continuationCount, 1);
    assert.equal(taskMid?.truncation?.outputTokens, 8192);
    assert.equal(settledReports.length, 0);

    // Must forbid marking truncated/continuing task as read
    const readRes = await hub.markTaskRead(`pm-${env.workspaceId}`, deskId);
    assert.equal(readRes.ok, false);
    assert.equal(readRes.statusCode, 409);

    // Wait for debounce to dispatch continuation prompt
    await sleep(60);
    assert.equal(env.promptCalls.length, 1);
    assert.equal(env.promptCalls[0].sessionId, deskId);
    assert.equal(env.promptCalls[0].mode, 'queue');
    assert.ok(env.promptCalls[0].content[0].text.includes('不要重复已输出内容'));
    assert.ok(env.promptCalls[0].content[0].text.includes('分批'));

    // Turn 2 completes normally
    env.ctx.emit('api-session/status', deskId, true);
    sess.pushEvent('user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: env.promptCalls[0].content[0].text }]
    });
    sess.pushEvent('turn/start', { turn: 2 });
    sess.pushEvent('assistant/message', {
      turn: 2,
      step: 1,
      message: { content: [{ type: 'text', text: '第二部分：已补齐剩余边与校验，文件位于 docs/fsm.html。' }] }
    });
    sess.pushEvent('turn/end', { turn: 2, reason: { kind: 'completed' } });
    env.ctx.emit('api-session/status', deskId, false);
    await sleep(40);

    const snapDone = hub.getSnapshot();
    const taskDone = snapDone.tasks.find((t) => t.id === deskId);
    assert.equal(taskDone?.status, 'done');
    assert.equal(taskDone?.truncation, undefined);
    assert.equal(settledReports.length, 1);
    assert.equal(settledReports[0].truncation, undefined);
    assert.ok(settledReports[0].outputText.includes('第一部分'));
    assert.ok(settledReports[0].outputText.includes('第二部分'));
    assert.equal(waitGuard.hasAwaitingSession(deskId), false);

    detach();
  }
  console.log('[PASS] 2. Desk auto-continuation succeeds & merges multi-segment output');

  // -------------------------------------------------------------------------
  // 3. Cap exhausted stops loop, sets error, notifies PM with truncated-incomplete report + high context
  // -------------------------------------------------------------------------
  {
    const store = new PmStore(path.join(fakeDshHome, 'case-3'));
    const env = createFakeHostEnv({ workspacePath: fakeRepo });
    const bundle = store.ensureProjectArchive({
      workspaceId: env.workspaceId,
      name: env.workspaceName,
      path: fakeRepo
    });
    const waitGuard = new PmDispatchWaitGuard(store);
    const wt = new WorktreeOrchestrator(env.ctx, store);
    const cg = new ContextGovernor(env.ctx, store);
    const truncGov = new OutputTruncationGovernor(store, { debounceMs: 10 });
    const hub = new RuntimeHub(env.ctx, store, wt, cg, waitGuard, undefined, undefined, truncGov);

    const settledReports = [];
    hub.setWorkerSettledHandler((payload) => {
      settledReports.push(payload);
    });
    const detach = hub.attachHostEvents();

    const deskId = 'desk-exhaust';
    const sess = env.ensureSession(deskId);
    env.pressureBySession.set(deskId, { pressureTokens: 82_000, contextWindow: 100_000 });
    store.trackDispatchedSession(bundle.meta.archiveId, deskId, 'desk', '超长重构任务');

    for (let turn = 1; turn <= 3; turn += 1) {
      env.ctx.emit('api-session/status', deskId, true);
      sess.pushEvent('turn/start', { turn });
      sess.pushEvent('assistant/message', {
        turn,
        step: 1,
        usage: { outputTokens: 8192 },
        message: { content: [{ type: 'text', text: `第 ${turn} 段未完结输出...` }] }
      });
      sess.pushEvent('turn/end', { turn, reason: { kind: 'max-tokens' } });
      env.ctx.emit('api-session/status', deskId, false);
      await sleep(45);
    }

    // Default maxAutoContinuations = 2 -> only 2 continuation prompts sent, NEVER 3!
    assert.equal(env.promptCalls.length, 2);
    assert.equal(settledReports.length, 1);
    assert.equal(settledReports[0].truncation?.phase, 'exhausted');
    assert.equal(settledReports[0].truncation?.continuationCount, 2);
    assert.equal(settledReports[0].truncation?.maxContinuations, 2);
    assert.ok(settledReports[0].errorMsg?.includes('输出达到 token 上限被截断'));
    assert.ok((settledReports[0].contextRatio ?? 0) >= 0.8);

    const snap = hub.getSnapshot();
    const task = snap.tasks.find((t) => t.id === deskId);
    assert.equal(task?.status, 'error');
    assert.equal(task?.truncation?.phase, 'exhausted');
    const readRes = await hub.markTaskRead(`pm-${env.workspaceId}`, deskId);
    assert.equal(readRes.ok, false);
    assert.equal(readRes.statusCode, 409);

    // Replay the exact same turn/end(max-tokens) -> MUST be idempotent (no 3rd prompt, no duplicate report!)
    const lastEv = sess.snapshotEvents().at(-1);
    env.ctx.emit('session/event', sess, lastEv);
    await sleep(30);
    assert.equal(env.promptCalls.length, 2);
    assert.equal(settledReports.length, 1);

    detach();

    // Simulate restart/reload with a fresh RuntimeHub + OutputTruncationGovernor reading persisted meta!
    const truncGov2 = new OutputTruncationGovernor(store, { debounceMs: 10 });
    const hub2 = new RuntimeHub(env.ctx, store, wt, cg, waitGuard, undefined, undefined, truncGov2);
    const detach2 = hub2.attachHostEvents();
    const promptCountBeforeReplay = env.promptCalls.length;
    env.ctx.emit('session/event', sess, lastEv);
    await sleep(30);
    assert.equal(env.promptCalls.length, promptCountBeforeReplay, 'Restart replay must NOT trigger duplicate continuation');
    const snapAfterRestart = hub2.getSnapshot();
    const taskAfterRestart = snapAfterRestart.tasks.find((t) => t.id === deskId);
    assert.equal(taskAfterRestart?.status, 'error');
    assert.equal(taskAfterRestart?.truncation?.phase, 'exhausted');
    detach2();
  }
  console.log('[PASS] 3. Cap exhaustion stops loop, reports truncated-incomplete, and stays idempotent across replay/restart');

  // -------------------------------------------------------------------------
  // 4. Followup conflict safety: user/PM followup arriving during debounce cancels auto-continuation
  // -------------------------------------------------------------------------
  {
    const store = new PmStore(path.join(fakeDshHome, 'case-4'));
    const env = createFakeHostEnv({ workspacePath: fakeRepo });
    const bundle = store.ensureProjectArchive({
      workspaceId: env.workspaceId,
      name: env.workspaceName,
      path: fakeRepo
    });
    const wt = new WorktreeOrchestrator(env.ctx, store);
    const cg = new ContextGovernor(env.ctx, store);
    const truncGov = new OutputTruncationGovernor(store, { debounceMs: 80 });
    const hub = new RuntimeHub(env.ctx, store, wt, cg, undefined, undefined, undefined, truncGov);
    const detach = hub.attachHostEvents();

    const deskId = 'desk-followup-race';
    const sess = env.ensureSession(deskId);
    store.trackDispatchedSession(bundle.meta.archiveId, deskId, 'desk', '并发测试工位');

    env.ctx.emit('api-session/status', deskId, true);
    sess.pushEvent('turn/start', { turn: 1 });
    sess.pushEvent('turn/end', { turn: 1, reason: { kind: 'max-tokens' } });
    env.ctx.emit('api-session/status', deskId, false);

    // User/PM injects a fresh followup within debounce window -> MUST cancel auto-continue!
    await sleep(20);
    env.ctx.emit('agent/inbox/inserted', {
      agent: { id: deskId },
      message: { source: { kind: 'user' }, content: [{ type: 'text', text: '停一下，先改用简化版输出' }] }
    });
    await sleep(100);
    assert.equal(env.promptCalls.length, 0, 'External followup must cancel pending auto-continuation');
    assert.equal(truncGov.isTruncated(deskId), false);
    detach();
  }
  console.log('[PASS] 4. External user/PM followup cancels pending auto-continuation cleanly');

  // -------------------------------------------------------------------------
  // 5. Quick Q&A & PM hidden session unified truncation handling + manual continue
  // -------------------------------------------------------------------------
  {
    const store = new PmStore(path.join(fakeDshHome, 'case-5'));
    const env = createFakeHostEnv({ workspacePath: fakeRepo });
    const bundle = store.ensureProjectArchive({
      workspaceId: env.workspaceId,
      name: env.workspaceName,
      path: fakeRepo
    });
    // Set maxAutoContinuations = 1 for fast exhaustion test
    store.saveGlobalPreferences({ ...store.getGlobalPreferences(), maxAutoContinuations: 1 });

    const wt = new WorktreeOrchestrator(env.ctx, store);
    const cg = new ContextGovernor(env.ctx, store);
    const truncGov = new OutputTruncationGovernor(store, { debounceMs: 10 });
    const hub = new RuntimeHub(env.ctx, store, wt, cg, undefined, undefined, undefined, truncGov);
    const settledReports = [];
    hub.setWorkerSettledHandler((p) => settledReports.push(p));
    const detach = hub.attachHostEvents();

    // 5a. Quick Q&A session
    const qaId = 'qa-trunc-1';
    const qaSess = env.ensureSession(qaId);
    store.upsertQuickQa(bundle.meta.archiveId, qaId, {
      sessionId: qaId,
      title: '长调研分析',
      updatedAt: new Date().toISOString(),
      status: 'running',
      logs: [{ role: 'user', text: '梳理全部事件链路' }]
    });
    store.trackDispatchedSession(bundle.meta.archiveId, qaId, 'qa', '长调研分析');

    qaSess.pushEvent('turn/start', { turn: 1 });
    qaSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'max-tokens' } });
    await sleep(35);
    assert.equal(env.promptCalls.length, 1);
    assert.ok(env.promptCalls[0].content[0].text.includes('只读调研'));

    qaSess.pushEvent('turn/start', { turn: 2 });
    qaSess.pushEvent('turn/end', { turn: 2, reason: { kind: 'max-tokens' } });
    await sleep(35);
    assert.equal(env.promptCalls.length, 1);
    assert.equal(settledReports.length, 1);
    assert.equal(settledReports[0].kind, 'qa');
    assert.equal(settledReports[0].truncation?.phase, 'exhausted');
    const qaSnap = hub.getSnapshot().leaders[0]?.quickQas?.find((q) => q.sessionId === qaId);
    assert.equal(qaSnap?.status, 'error');
    assert.equal(qaSnap?.truncation?.phase, 'exhausted');

    // 5b. PM hidden session uses non-human agent.followup & exposes leader.pmTruncation
    const pmId = 'pm-hidden-1';
    const pmSess = env.ensureSession(pmId, { origin: 'side' });
    store.setPmSessionId(bundle.meta.archiveId, pmId, 'deepseek / deepseek-chat');

    pmSess.pushEvent('turn/start', { turn: 1 });
    pmSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'max-tokens' } });
    await sleep(35);
    assert.equal(env.followupCalls.length, 1);
    assert.equal(env.followupCalls[0].sessionId, pmId);
    assert.equal(env.followupCalls[0].message.source.kind, 'pixel-pm-auto-continue');
    assert.equal(env.followupCalls[0].message.source.form, 'notice');

    pmSess.pushEvent('turn/start', { turn: 2 });
    pmSess.pushEvent('turn/end', { turn: 2, reason: { kind: 'max-tokens' } });
    await sleep(35);
    const pmLeaderSnap = hub.getSnapshot().leaders[0];
    assert.equal(pmLeaderSnap?.pmTruncation?.truncated, true);
    assert.equal(pmLeaderSnap?.pmTruncation?.phase, 'exhausted');

    // Manual continue clears exhausted badge and delivers manual resume prompt
    await hub.continueTruncatedSession(pmId, 'pm');
    assert.equal(env.followupCalls.length, 2);
    assert.equal(hub.getSnapshot().leaders[0]?.pmTruncation, undefined);

    detach();
  }
  console.log('[PASS] 5. Quick Q&A & PM hidden session unified truncation handling verified');

  // -------------------------------------------------------------------------
  // 6. Cross-provider batch-output system prompt injection + high-context notice + prompt budget
  // -------------------------------------------------------------------------
  {
    const totalChars = verifyAllManagedPrompts();
    assert.ok(totalChars > 0 && totalChars <= GLOBAL_PROMPT_MAX_CHARS);
    assert.ok(loadManagedPrompt('pm-leader').includes('输出被截断未完成'));
    assert.ok(loadManagedPrompt('pm-leader').includes('分批'));
    assert.ok(loadManagedPrompt('worker-batch-output').includes('分批'));
    assert.ok(loadManagedPrompt('worker-batch-output').includes('文件路径'));

    // Verify Host plugin apply() injects worker-batch-output into arbitrary top-level desk agent
    const env = createFakeHostEnv({ workspacePath: fakeRepo });
    const prevDshHome = process.env['DSH_HOME'];
    process.env['DSH_HOME'] = path.join(fakeDshHome, 'case-6-apply');
    try {
      hostMod.apply(env.ctx);
      const deskSess = env.ensureSession('desk-any-provider');
      env.pressureBySession.set('desk-any-provider', { pressureTokens: 81_000, contextWindow: 100_000 });
      const deskAgent = env.agents.get('desk-any-provider');
      env.ctx.emit('agent/created', { agent: deskAgent });

      const secMap = env.registeredSections.get('desk-any-provider');
      const batchSec = secMap?.get('pixel-pm-worker-batch-output');
      assert.ok(batchSec, 'Top-level desk agent must receive pixel-pm-worker-batch-output system prompt section');
      assert.equal(batchSec.complete, false, 'Worker section must be non-overwriting (complete: false)');
      const rendered = typeof batchSec.text === 'function' ? batchSec.text() : batchSec.text;
      assert.ok(rendered.includes('分批增量落盘'));
      assert.ok(rendered.includes('81%'), 'High context pressure (>=75%) must append real tokenMeter ratio notice');
    } finally {
      if (prevDshHome === undefined) delete process.env['DSH_HOME'];
      else process.env['DSH_HOME'] = prevDshHome;
    }
  }
  console.log('[PASS] 6. Cross-provider worker batch-output injection, high-context notice & prompt budget verified');

  // -------------------------------------------------------------------------
  // 7. Backward compatibility with legacy snapshots, preferences & meta.json
  // -------------------------------------------------------------------------
  {
    const legacyTask = assertValidContract(
      OfficeTaskSchema,
      {
        id: 'legacy-1',
        pmId: 'pm-legacy',
        status: 'done',
        subagents: 0,
        title: '旧版任务',
        progress: '已完成',
        logs: []
      },
      'LegacyOfficeTask'
    );
    assert.equal(legacyTask.truncation, undefined);

    const legacyLeader = assertValidContract(
      PmLeaderSchema,
      {
        id: 'pm-legacy',
        name: 'LegacyProj',
        short: 'LegacyProj',
        accent: '#5b8def',
        quickQa: null
      },
      'LegacyPmLeader'
    );
    assert.equal(legacyLeader.pmTruncation, undefined);

    const legacyPrefsDir = path.join(fakeDshHome, 'case-7-legacy');
    const storeDir = path.join(legacyPrefsDir, 'plugins', 'pixel-pm');
    fs.mkdirSync(storeDir, { recursive: true });
    fs.writeFileSync(
      path.join(storeDir, 'preferences.json'),
      JSON.stringify({
        isolation: 'worktree',
        mergePolicy: 'confirm',
        contextPolicy: 'auto',
        archivePolicy: 'rounds',
        reportStyle: 'urgent',
        pmRollover: 'day_and_ctx',
        pmToolPolicy: 'full_access',
        taskModel: { mode: 'follow_pm' }
      }),
      'utf8'
    );
    const legacyStore = new PmStore(legacyPrefsDir);
    const loadedPrefs = legacyStore.getGlobalPreferences();
    assertValidContract(PmPreferencesSchema, loadedPrefs, 'MigratedGlobalPrefs');
    assert.equal(loadedPrefs.maxAutoContinuations, 2);

    const legacySnap = assertValidContract(
      StudioSnapshotSchema,
      {
        revision: 1,
        dshVersion: '0.4.0-rc.2',
        globalPreferences: loadedPrefs,
        leaders: [legacyLeader],
        tasks: [legacyTask],
        unboundArchives: []
      },
      'LegacyStudioSnapshot'
    );
    assert.equal(legacySnap.tasks.length, 1);

    assertValidContract(
      PmMetaSchema,
      {
        archiveId: 'legacy--12345678',
        workspaceId: 'ws-legacy',
        workspaceName: 'LegacyProj',
        lastPath: fakeRepo,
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
      },
      'LegacyPmMeta'
    );
  }
  console.log('[PASS] 7. Backward compatibility for legacy snapshots, preferences & meta.json verified');

  // -------------------------------------------------------------------------
  // 8. End-to-end apply(ctx) PM auto-feedback payload on truncation exhaustion
  // -------------------------------------------------------------------------
  {
    const env = createFakeHostEnv({ workspacePath: fakeRepo });
    const dshHome = path.join(fakeDshHome, 'case-8-e2e-apply');
    const prevDshHome = process.env['DSH_HOME'];
    process.env['DSH_HOME'] = dshHome;
    try {
      const store = new PmStore(dshHome);
      store.saveGlobalPreferences({ ...store.getGlobalPreferences(), maxAutoContinuations: 0 });
      const bundle = store.ensureProjectArchive({
        workspaceId: env.workspaceId,
        name: env.workspaceName,
        path: fakeRepo
      });
      const pmSid = 'pm-e2e-trunc';
      env.ensureSession(pmSid, { origin: 'side' });
      store.setPmSessionId(bundle.meta.archiveId, pmSid, 'deepseek / deepseek-chat');

      const deskSid = 'desk-e2e-trunc';
      const deskSess = env.ensureSession(deskSid);
      env.pressureBySession.set(deskSid, { pressureTokens: 86_000, contextWindow: 100_000 });
      store.trackDispatchedSession(bundle.meta.archiveId, deskSid, 'desk', '复杂架构图生成');

      hostMod.apply(env.ctx);

      env.ctx.emit('api-session/status', deskSid, true);
      deskSess.pushEvent('turn/start', { turn: 1 });
      deskSess.pushEvent('assistant/message', {
        turn: 1,
        step: 1,
        usage: { outputTokens: 8192 },
        message: { content: [{ type: 'text', text: '已输出前半段架构图代码...' }] }
      });
      deskSess.pushEvent('turn/end', { turn: 1, reason: { kind: 'max-tokens' } });
      env.ctx.emit('api-session/status', deskSid, false);

      await sleep(80);
      assert.equal(env.followupCalls.length, 1, 'PM must receive truncated auto-feedback notice');
      const pmMsg = env.followupCalls[0].message;
      const pmText = pmMsg.content[0].text;
      assert.equal(pmMsg.source.kind, 'pixel-pm-worker-settled');
      assert.ok(pmText.includes('[系统自动回传·输出被截断未完成]'));
      assert.ok(pmText.includes('严禁向用户报完成'));
      assert.ok(pmText.includes('86%'));
      assert.ok(!pmText.includes('工位任务已完成'));
    } finally {
      if (prevDshHome === undefined) delete process.env['DSH_HOME'];
      else process.env['DSH_HOME'] = prevDshHome;
    }
  }
  console.log('[PASS] 8. End-to-end apply(ctx) PM truncated auto-feedback payload verified');

  console.log('\n[ALL PASS] Output truncation governance & batch-output test suite passed.');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
