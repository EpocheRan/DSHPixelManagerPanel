import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM Rotation Agent Model Options Test Failed: ${msg}`);
  }
}

async function waitFor(check, { timeout = 5000, interval = 30, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await check();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeout}ms${lastErr ? `: ${lastErr.message}` : ''}`);
}

const {
  resolvePmOrQaAgentOptions,
  ensureLiveAgentModelSelection
} = await import(pathToFileURL(path.join(ROOT, 'dist/host/model-catalog.js')).href);
const { apply } = await import(pathToFileURL(path.join(ROOT, 'dist/host/index.js')).href);
const { PmStore } = await import(pathToFileURL(path.join(ROOT, 'dist/storage/pm-store.js')).href);

// =============================================================================
// 1. Unit Tests: resolvePmOrQaAgentOptions & ensureLiveAgentModelSelection
// =============================================================================
{
  let dynamicDefault = { provider: 'antigravity', model: 'agy-default' };
  const fakeProviders = [
    { id: 'antigravity', name: 'Antigravity (ACP Bridge)' },
    { id: 'deepseek-official', name: 'DeepSeek Official' },
    { id: 'kimi-coding', name: 'Kimi Coding' }
  ];
  const fakeModels = {
    antigravity: [{ id: 'agy-default', name: 'AGY' }],
    'deepseek-official': [
      { id: 'deepseek-reasoner', name: 'DeepSeek R1' },
      { id: 'deepseek-chat', name: 'DeepSeek Chat' }
    ],
    'kimi-coding': [{ id: 'k2.5', name: 'Kimi K2.5' }]
  };

  const makeMockCtx = ({ liveAgent, projectionSelection, withLlm = true, withDefaults = true } = {}) => ({
    get(name) {
      if (name === 'agentDefaultModel' && withDefaults) {
        return { currentSelection: () => dynamicDefault };
      }
      if (name === 'agents') {
        return { get: (id) => (liveAgent && liveAgent.id === id ? liveAgent : undefined) };
      }
      if (name === 'sessions') {
        return { get: (id) => (id === 'pm-1' ? { id: 'pm-1', header: { id: 'pm-1' } } : undefined) };
      }
      if (name === 'sessionProjections') {
        return {
          getProjections: () => ({ values: { modelSelection: projectionSelection ?? null } })
        };
      }
      if (name === 'llm' && withLlm) {
        return {
          listProviders: () => fakeProviders,
          listModels: async (p) => fakeModels[p] ?? [],
          isModelInCatalog: async (p, m) => (fakeModels[p] ?? []).some((x) => x.id === m)
        };
      }
      return undefined;
    }
  });

  // 1a. inheritFromMeta preserves explicit live PM model + reasoningEffort even when global default is external bridge
  const resInherit = await resolvePmOrQaAgentOptions(
    makeMockCtx({
      liveAgent: {
        id: 'pm-1',
        model: { current: () => ({ provider: 'kimi-coding', model: 'k2.5', reasoningEffort: 'high' }) }
      }
    }),
    { kind: 'pm', meta: { pmSessionId: 'pm-1', pmModelLabel: 'deepseek-official / deepseek-chat' }, inheritFromMeta: true }
  );
  assert(
    resInherit.agentOptions?.provider === 'kimi-coding' &&
      resInherit.agentOptions?.model === 'k2.5' &&
      resInherit.agentOptions?.reasoningEffort === 'high',
    `expected inherited kimi-coding/k2.5 high, got ${JSON.stringify(resInherit)}`
  );

  // 1b. Without recorded PM model, PM skips external bridge default and picks fast direct LLM
  const resFast = await resolvePmOrQaAgentOptions(makeMockCtx(), {
    kind: 'pm',
    meta: null,
    inheritFromMeta: false
  });
  assert(
    resFast.agentOptions?.provider === 'deepseek-official' && resFast.agentOptions?.model === 'deepseek-chat',
    `expected fast direct LLM deepseek-official/deepseek-chat, got ${JSON.stringify(resFast)}`
  );

  // 1c. When no static model is available, agentOptions exposes dynamic getters reading agentDefaultModel
  dynamicDefault = { provider: '', model: '' };
  const resGetters = await resolvePmOrQaAgentOptions(makeMockCtx({ withLlm: false }), {
    kind: 'qa',
    meta: null
  });
  assert(resGetters.agentOptions && !resGetters.resolvedModel, 'expected dynamic getter agentOptions fallback');
  dynamicDefault = { provider: 'openai', model: 'gpt-5.4', reasoningEffort: 'medium' };
  assert(
    resGetters.agentOptions.provider === 'openai' &&
      resGetters.agentOptions.model === 'gpt-5.4' &&
      resGetters.agentOptions.reasoningEffort === 'medium',
    'dynamic getter agentOptions must track updated agentDefaultModel'
  );

  // 1d. ensureLiveAgentModelSelection heals missing model without overwriting existing model
  let selectedCalls = [];
  const brokenAgent = {
    model: {
      current: () => undefined,
      select: (sel) => selectedCalls.push(sel)
    }
  };
  const healed = ensureLiveAgentModelSelection(brokenAgent, { provider: 'deepseek-official', model: 'deepseek-chat' });
  assert(healed === true && selectedCalls.length === 1 && selectedCalls[0].model === 'deepseek-chat', 'must heal missing model');

  const healthyAgent = {
    model: {
      current: () => ({ provider: 'kimi-coding', model: 'k2.5' }),
      select: (sel) => selectedCalls.push(sel)
    }
  };
  const skipped = ensureLiveAgentModelSelection(healthyAgent, { provider: 'deepseek-official', model: 'deepseek-chat' });
  assert(skipped === false && selectedCalls.length === 1, 'must never overwrite existing model');

  console.log('[PASS] Unit tests: resolvePmOrQaAgentOptions & ensureLiveAgentModelSelection');
}

// =============================================================================
// 2. Host Integration Tests: Rotation, Resume, Adopt, Promotion, Auto-Feedback
// =============================================================================
async function createHostHarness({ preSeedRotation = false, preSeedUnrecordedPm = false } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-model-opts-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;

  const wsDir = path.join(tmpRoot, 'repo-main');
  fs.mkdirSync(wsDir, { recursive: true });
  const envId = 'env-1';
  const workspaces = [
    {
      id: 'ws-1',
      defaultEnvironmentId: envId,
      title: 'TestWorkspace',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: []
    }
  ];

  let nextSeq = 1;
  let routeHandler = null;
  const listeners = new Map();
  const liveAgents = new Map();
  const sessions = new Map();
  const createCalls = [];
  const resumeCalls = [];
  const followupCalls = [];
  const globalDefault = { provider: 'antigravity', model: 'agy-default' };

  const emitEvent = (name, ...args) => {
    for (const fn of [...(listeners.get(name) ?? [])]) {
      fn(...args);
    }
  };

  // Mimic DSH's exact AgentModel semantics from @deepseek-ai/dsh-agent/src/model-selection.ts:
  // current() checks recordedSelection() first, then falls back to AgentOptions (provider & model).
  // preStep / followup throws `has no provider/model` if current() returns undefined!
  const makeAgentRecord = (sid, agentOptions, initialRecordedSelection = null) => {
    let recordedSelection = initialRecordedSelection;
    const sessionEvents = [];
    const sessionObj = {
      id: sid,
      header: { id: sid, cwd: wsDir, origin: 'side' },
      readEvents: async () => sessionEvents,
      snapshotEvents: () => sessionEvents,
      append: (type, data) => {
        sessionEvents.push({ type, seq: sessionEvents.length + 1, data });
      }
    };
    if (!sessions.has(sid)) {
      sessions.set(sid, {
        id: sid,
        cwd: wsDir,
        origin: 'side',
        events: sessionEvents,
        recordedSelection: initialRecordedSelection
      });
    } else {
      sessions.get(sid).events = sessionEvents;
    }

    const agentCtx = {
      get: (name) => {
        if (name === 'systemPrompt') return { section: () => () => undefined };
        if (name === 'tools') return { restrict: () => () => undefined };
        return undefined;
      },
      effect: (fn) => {
        const cleanup = fn();
        return () => {
          if (typeof cleanup === 'function') cleanup();
        };
      }
    };

    const agent = {
      id: sid,
      ctx: agentCtx,
      session: sessionObj,
      options: agentOptions,
      status: 'idle',
      model: {
        current: () => {
          if (recordedSelection?.provider && recordedSelection?.model) {
            return { ...recordedSelection };
          }
          const p = agentOptions?.provider;
          const m = agentOptions?.model;
          const e = agentOptions?.reasoningEffort;
          return p && m ? { provider: p, model: m, ...(e ? { reasoningEffort: e } : {}) } : undefined;
        },
        select: (sel) => {
          recordedSelection = { ...sel };
          const s = sessions.get(sid);
          if (s) s.recordedSelection = { ...sel };
          sessionObj.append('model/selection', { ...sel });
        }
      },
      followup: (msg) => {
        const sel = agent.model.current();
        if (!sel) {
          throw new Error(
            `agent "${sid}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`
          );
        }
        followupCalls.push({ sessionId: sid, model: sel, msg });
      }
    };
    const rec = { agent, ctx: agentCtx };
    liveAgents.set(sid, rec);
    return rec;
  };

  if (preSeedRotation) {
    const store = new PmStore(tmpRoot);
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-1', name: 'TestWorkspace', path: wsDir });
    const oldPmId = 'pm-old-segment';
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60_000).toISOString();
    store.setPmSessionId(bundle.meta.archiveId, oldPmId, 'kimi-coding / k2.5');
    store.updateWorkRound(bundle.meta.archiveId, {
      roundId: 'round-test-1',
      roundStartedAt: sixHoursAgo,
      lastUserMessageAt: sixHoursAgo
    });
    const rec = makeAgentRecord(
      oldPmId,
      { provider: 'kimi-coding', model: 'k2.5', reasoningEffort: 'high' },
      { provider: 'kimi-coding', model: 'k2.5', reasoningEffort: 'high' }
    );
    for (let i = 1; i <= 4; i++) {
      rec.agent.session.append('user/message', { source: { kind: 'user' }, content: `msg ${i}` });
      rec.agent.session.append('assistant/message', { content: `reply ${i}` });
    }
    sessions.get(oldPmId).events = rec.agent.session.snapshotEvents();
  }

  if (preSeedUnrecordedPm) {
    const store = new PmStore(tmpRoot);
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-1', name: 'TestWorkspace', path: wsDir });
    const brokenId = 'd488aa99-d3ce-42a8-8bd2-4d2e6fef4d6f';
    store.setPmSessionId(bundle.meta.archiveId, brokenId, 'kimi-coding / k2.5');
    sessions.set(brokenId, {
      id: brokenId,
      cwd: wsDir,
      origin: 'side',
      events: [],
      recordedSelection: null
    });
  }

  const hostCtx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    effect(fn) {
      const cleanup = fn();
      return () => {
        if (typeof cleanup === 'function') cleanup();
      };
    },
    get(name) {
      return services[name];
    }
  };

  const services = {
    agentDefaultModel: {
      currentSelection: () => globalDefault
    },
    llm: {
      listProviders: () => [
        { id: 'antigravity', name: 'Antigravity (ACP Bridge)' },
        { id: 'deepseek-official', name: 'DeepSeek Official' },
        { id: 'kimi-coding', name: 'Kimi Coding' }
      ],
      listModels: async (p) => {
        if (p === 'deepseek-official') return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }];
        if (p === 'kimi-coding') return [{ id: 'k2.5', name: 'Kimi K2.5' }];
        return [{ id: 'agy-default', name: 'AGY' }];
      },
      isModelInCatalog: async (p, m) =>
        (p === 'deepseek-official' && m === 'deepseek-chat') ||
        (p === 'kimi-coding' && m === 'k2.5') ||
        (p === 'antigravity' && m === 'agy-default')
    },
    workspaceRegistry: {
      environments: { mainDirectory: () => wsDir },
      list: () => workspaces,
      get: (id) => workspaces.find((w) => w.id === id),
      resolveBySession: (sid) => workspaces.find((w) => w.sessionIds.includes(sid)),
      archiveSession: async () => undefined,
      unarchiveSession: async () => undefined
    },
    webServer: {
      register: (route) => {
        routeHandler = route.handler;
        return () => {
          routeHandler = null;
        };
      }
    },
    sessions: {
      get: (id) => {
        const s = sessions.get(id);
        if (!s) return undefined;
        return {
          id: s.id,
          header: { id: s.id, cwd: s.cwd, origin: s.origin },
          readEvents: async () => s.events,
          snapshotEvents: () => s.events
        };
      },
      list: () => [...sessions.values()].map((s) => ({ id: s.id, header: { id: s.id, cwd: s.cwd, origin: s.origin } })),
      flush: async () => undefined
    },
    sessionController: {
      list: async () => ({
        items: [...sessions.values()].map((s) => ({ sessionId: s.id, id: s.id, cwd: s.cwd }))
      }),
      resolveAgent: async (sid) => {
        const rec = liveAgents.get(sid);
        return rec ? { agent: rec.agent } : { error: { code: 'NOT_LIVE' } };
      },
      create: async () => {
        const sid = `session-desk-${nextSeq++}`;
        const rec = makeAgentRecord(sid, globalDefault, null);
        return { sessionId: rec.agent.id };
      },
      prompt: async () => ({ accepted: true }),
      rename: async () => ({ ok: true })
    },
    sessionQuery: {
      readTitleSnapshots: async (ids) =>
        ids
          .filter((id) => sessions.has(id))
          .map((id) => {
            const s = sessions.get(id);
            return { sessionId: id, header: { id, ...(s?.origin ? { origin: s.origin } : {}) } };
          })
    },
    agents: {
      list: () => [...liveAgents.values()].map((r) => r.agent),
      get: (id) => liveAgents.get(id)?.agent,
      create: async (options = {}) => {
        const sid = options.sessionId ?? `pm-rot-${nextSeq++}`;
        const rec = makeAgentRecord(sid, options.agentOptions, null);
        createCalls.push({ sessionId: sid, agentOptions: options.agentOptions });
        options.setup?.(rec.ctx, rec.agent);
        emitEvent('agent/created', { agent: rec.agent });
        return {
          agent: rec.agent,
          dispose: async () => {
            liveAgents.delete(sid);
            emitEvent('agent/disposed', { agent: rec.agent });
          }
        };
      },
      resume: async (options) => {
        const sid = options.resumeSessionId;
        const stored = sessions.get(sid);
        assert(stored, `cannot resume unknown session ${sid}`);
        const rec = makeAgentRecord(sid, options.agentOptions, stored.recordedSelection ?? null);
        resumeCalls.push({ sessionId: sid, agentOptions: options.agentOptions });
        options.setup?.(rec.ctx, rec.agent);
        emitEvent('agent/created', { agent: rec.agent });
        return {
          agent: rec.agent,
          dispose: async () => {
            liveAgents.delete(sid);
            emitEvent('agent/disposed', { agent: rec.agent });
          }
        };
      }
    }
  };

  const cleanupPlugin = apply(hostCtx);

  const postJson = async (subPath, body) => {
    const req = {
      method: 'POST',
      url: subPath,
      headers: { host: '127.0.0.1' },
      [Symbol.asyncIterator]: async function* () {
        yield Buffer.from(JSON.stringify(body), 'utf8');
      }
    };
    let status = 200;
    let payload = '';
    const res = {
      statusCode: 200,
      setHeader: () => undefined,
      writeHead: (code) => {
        status = code;
      },
      end: (chunk) => {
        if (chunk) payload += String(chunk);
      }
    };
    await routeHandler(req, res);
    return { status, body: JSON.parse(payload || '{}') };
  };

  return {
    tmpRoot,
    workspaces,
    liveAgents,
    sessions,
    createCalls,
    resumeCalls,
    followupCalls,
    makeAgentRecord,
    emitEvent,
    postJson,
    cleanup: () => {
      cleanupPlugin?.();
      if (prevDshHome === undefined) {
        delete process.env['DSH_HOME'];
      } else {
        process.env['DSH_HOME'] = prevDshHome;
      }
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // best-effort cleanup
      }
    }
  };
}

// Scenario 2a: PM offwork rotation passes agentOptions, inherits model + reasoningEffort, and persists model/selection
{
  const h = await createHostHarness({ preSeedRotation: true });
  try {
    await waitFor(() => h.createCalls.length >= 1, {
      timeout: 5000,
      label: 'warmup governance sweep to trigger PM rotation'
    });
    const call = h.createCalls[0];
    assert(
      call.agentOptions?.provider === 'kimi-coding' &&
        call.agentOptions?.model === 'k2.5' &&
        call.agentOptions?.reasoningEffort === 'high',
      `createHiddenPmSessionForRotation must pass inherited agentOptions, got ${JSON.stringify(call)}`
    );
    const rotatedAgent = h.liveAgents.get(call.sessionId)?.agent;
    assert(rotatedAgent, 'rotated PM agent must be live');
    const cur = rotatedAgent.model.current();
    assert(
      cur?.provider === 'kimi-coding' && cur?.model === 'k2.5' && cur?.reasoningEffort === 'high',
      `rotated PM agent model.current() must be valid, got ${JSON.stringify(cur)}`
    );
    const recordedEvents = h.sessions.get(call.sessionId)?.events ?? [];
    assert(
      recordedEvents.some((e) => e.type === 'model/selection' && e.data?.model === 'k2.5'),
      'rotated PM session must persist model/selection event'
    );
    // Calling followup on the rotated PM agent must NOT throw "has no provider/model"
    rotatedAgent.followup({ id: 'test-1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } });
    assert(h.followupCalls.length === 1, 'rotated PM followup must succeed');
    console.log('[PASS] Scenario 2a: PM rotation creates new segment with inherited agentOptions & persisted model/selection');
  } finally {
    h.cleanup();
  }
}

// Scenario 2b: Resuming an unrecorded persisted rotated PM session supplies agentOptions and heals it
{
  const h = await createHostHarness({ preSeedUnrecordedPm: true });
  try {
    const res = await h.postJson('/pm/ensure-session', { pmId: 'pm-ws-1', forceRecreate: false });
    assert(res.status === 200 && res.body.ok, `ensure-session failed: ${JSON.stringify(res)}`);
    assert(h.resumeCalls.length === 1, `expected 1 agents.resume call, got ${h.resumeCalls.length}`);
    const resumeCall = h.resumeCalls[0];
    assert(
      resumeCall.sessionId === 'd488aa99-d3ce-42a8-8bd2-4d2e6fef4d6f' &&
        resumeCall.agentOptions?.provider === 'kimi-coding' &&
        resumeCall.agentOptions?.model === 'k2.5',
      `agents.resume must supply fallback agentOptions from pmModelLabel, got ${JSON.stringify(resumeCall)}`
    );
    const resumedAgent = h.liveAgents.get(resumeCall.sessionId)?.agent;
    const cur = resumedAgent?.model.current();
    assert(cur?.provider === 'kimi-coding' && cur?.model === 'k2.5', `resumed agent must have valid model, got ${JSON.stringify(cur)}`);
    console.log('[PASS] Scenario 2b: agents.resume supplies agentOptions and heals unrecorded persisted PM session');
  } finally {
    h.cleanup();
  }
}

// Scenario 2c: Adopting an already-live model-less PM agent heals it in place, and auto-feedback resume passes agentOptions
{
  const h = await createHostHarness({ preSeedUnrecordedPm: true });
  try {
    const brokenId = 'd488aa99-d3ce-42a8-8bd2-4d2e6fef4d6f';
    // Simulate a live agent created without agentOptions and without model/selection (from before fix)
    h.makeAgentRecord(brokenId, undefined, null);
    const brokenAgent = h.liveAgents.get(brokenId).agent;
    assert(brokenAgent.model.current() === undefined, 'precondition: broken live agent starts with undefined model');

    const res = await h.postJson('/pm/ensure-session', { pmId: 'pm-ws-1', forceRecreate: false });
    assert(res.status === 200 && res.body.ok, 'ensure-session must succeed on broken live agent');
    const healedModel = brokenAgent.model.current();
    assert(
      healedModel?.provider === 'kimi-coding' && healedModel?.model === 'k2.5',
      `broken live PM agent must be self-healed on adoption, got ${JSON.stringify(healedModel)}`
    );

    // Also verify Quick Q&A promotion resume supplies agentOptions when QA session is non-live and unrecorded
    const store = new PmStore(h.tmpRoot);
    const archiveId = store.findMetaByWorkspaceId('ws-1').archiveId;
    const qaSid = 'qa-unrecorded-1';
    store.upsertQuickQa(archiveId, qaSid, {
      sessionId: qaSid,
      title: '调研任务',
      updatedAt: new Date().toISOString(),
      status: 'running',
      logs: [{ role: 'user', text: 'check', timestamp: new Date().toISOString() }]
    });
    store.trackDispatchedSession(archiveId, qaSid, 'qa', '调研任务');
    h.workspaces[0].sessionIds.push(qaSid);
    h.sessions.set(qaSid, { id: qaSid, cwd: path.join(h.tmpRoot, 'repo-main'), origin: undefined, events: [], recordedSelection: null });

    const promoRes = await h.postJson('/quick-qa/promote', { pmId: 'pm-ws-1', sessionId: qaSid });
    assert(promoRes.status === 200 && promoRes.body.ok, `quick-qa/promote failed: ${JSON.stringify(promoRes)}`);
    const qaResume = h.resumeCalls.find((c) => c.sessionId === qaSid);
    assert(
      qaResume && qaResume.agentOptions?.provider && qaResume.agentOptions?.model,
      `ensureQaSessionLiveForPromotion agents.resume must pass agentOptions, got ${JSON.stringify(qaResume)}`
    );

    // Also verify deliverPmAutoFeedbackNotice heals/resumes PM and delivers followup without throwing
    // First remove live PM agent so deliverPmAutoFeedbackNotice exercises agents.resume / ensureHiddenNativeSession
    h.liveAgents.delete(brokenId);
    const deskSid = 'desk-worker-1';
    store.trackDispatchedSession(archiveId, deskSid, 'desk', '修复构建');
    h.workspaces[0].sessionIds.push(deskSid);
    const assistantEvents = [{ type: 'assistant/message', seq: 1, data: { message: { content: '已完成修复' } } }];
    const deskSessionObj = {
      id: deskSid,
      header: { id: deskSid, cwd: path.join(h.tmpRoot, 'repo-main') },
      readEvents: async () => assistantEvents,
      snapshotEvents: () => assistantEvents
    };
    h.sessions.set(deskSid, {
      id: deskSid,
      cwd: path.join(h.tmpRoot, 'repo-main'),
      origin: undefined,
      events: assistantEvents,
      recordedSelection: null
    });
    h.emitEvent('api-session/status', deskSid, true);
    h.emitEvent('session/event', deskSessionObj, {
      type: 'turn/end',
      seq: 2,
      time: Date.now(),
      data: { turn: 1, reason: { kind: 'completed' } }
    });
    h.emitEvent('api-session/status', deskSid, false);
    await waitFor(
      () => h.followupCalls.some((c) => c.sessionId === brokenId),
      { timeout: 5000, label: 'deliverPmAutoFeedbackNotice followup to resumed PM' }
    );
    const autoFb = h.followupCalls.find((c) => c.sessionId === brokenId);
    assert(
      autoFb?.model?.provider === 'kimi-coding' && autoFb?.model?.model === 'k2.5',
      `deliverPmAutoFeedbackNotice must resolve valid PM model, got ${JSON.stringify(autoFb)}`
    );

    console.log('[PASS] Scenario 2c: broken live PM self-heals on adopt & QA promotion agents.resume passes agentOptions');
  } finally {
    h.cleanup();
  }
}

console.log('[PASS] All PM rotation & resume agentOptions regression tests passed.');
