import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Task Model Preference Test Failed: ${msg}`);
  }
}

async function createHarness({
  legacyGlobalPrefs = null,
  legacyProjectPrefs = null,
  initialGlobalDefaultModel = null,
  extraCatalog = []
} = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-model-pref-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;

  if (legacyGlobalPrefs) {
    const pluginRoot = path.join(tmpRoot, 'plugins', 'pixel-pm');
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.writeFileSync(path.join(pluginRoot, 'global-preferences.json'), JSON.stringify(legacyGlobalPrefs, null, 2), 'utf8');
  }

  const wsDirA = path.join(tmpRoot, 'repos', 'ws-a');
  const wsDirB = path.join(tmpRoot, 'repos', 'ws-b');
  fs.mkdirSync(wsDirA, { recursive: true });
  fs.mkdirSync(wsDirB, { recursive: true });

  const envPaths = { 'env-a': wsDirA, 'env-b': wsDirB };
  const workspaces = [
    {
      id: 'ws-a',
      defaultEnvironmentId: 'env-a',
      title: 'AlphaApp',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: ['desk-existing-1']
    },
    {
      id: 'ws-b',
      defaultEnvironmentId: 'env-b',
      title: 'BetaApp',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: []
    }
  ];

  // Mutable live catalog so tests can simulate models appearing/retiring dynamically
  let catalog = [
    {
      provider: 'deepseek-official',
      providerName: 'DeepSeek',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          reasoning: {
            efforts: [
              { id: 'low', name: '低' },
              { id: 'medium', name: '中' },
              { id: 'high', name: '高' }
            ],
            defaultEffort: 'medium'
          }
        },
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat'
          // Intentionally NO reasoning efforts
        }
      ]
    },
    {
      provider: 'openai',
      providerName: 'OpenAI',
      models: [
        {
          id: 'gpt-5.4',
          name: 'GPT-5.4',
          reasoning: {
            efforts: [
              { id: 'low' },
              { id: 'medium' },
              { id: 'high' }
            ],
            defaultEffort: 'medium'
          }
        }
      ]
    },
    {
      provider: 'anthropic',
      providerName: 'Anthropic',
      models: [
        {
          id: 'claude-sonnet',
          name: 'Claude Sonnet',
          reasoning: {
            efforts: [
              { id: 'low' },
              { id: 'high' }
            ],
            defaultEffort: 'high'
          }
        }
      ]
    },
    ...extraCatalog
  ];

  const liveSessions = new Map([
    [
      'desk-existing-1',
      {
        id: 'desk-existing-1',
        title: '已有工位',
        running: false,
        blank: false,
        cwd: wsDirA,
        updatedAt: Date.now()
      }
    ]
  ]);

  const sessionModels = new Map([
    ['desk-existing-1', { provider: 'deepseek-official', model: 'deepseek-chat' }]
  ]);
  // Faithfully mirrors DSH's modelSelection projection: only populated by `agent.model.select` / `model/selection` events,
  // NOT by `agentOptions` alone.
  const recordedProjections = new Map([
    ['desk-existing-1', { next: { provider: 'deepseek-official', model: 'deepseek-chat' }, lastUsed: null }]
  ]);
  const modelSelectCalls = [];
  const defaultModelSelections = [];
  let globalDefaultModel = initialGlobalDefaultModel ?? {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'medium'
  };
  const promptCalls = [];
  const listeners = new Map();
  let nextSeq = 1;
  let registeredTool = null;
  let prefixHandler = null;

  const emitHostEvent = (eventName, ...args) => {
    const set = listeners.get(eventName);
    if (!set) return;
    for (const fn of [...set]) {
      fn(...args);
    }
  };

  const makeAgent = (id) => ({
    id,
    model: {
      current: () => sessionModels.get(id),
      select: (sel) => {
        const copy = { ...sel };
        modelSelectCalls.push({ sessionId: id, selection: copy });
        sessionModels.set(id, copy);
        recordedProjections.set(id, { next: copy, lastUsed: recordedProjections.get(id)?.lastUsed ?? null });
        const sessObj = liveSessions.get(id);
        if (sessObj) {
          emitHostEvent(
            'session/event',
            { id: sessObj.id, header: { id: sessObj.id, cwd: sessObj.cwd, origin: sessObj.origin } },
            { type: 'model/selection', seq: nextSeq++, time: Date.now(), data: copy }
          );
        }
      }
    },
    followup: () => undefined
  });

  const services = {
    profile: { root: tmpRoot, runtimeVersion: '0.4.0-rc.1' },
    agentDefaultModel: {
      currentSelection: () => globalDefaultModel,
      saveSelection: async (sel) => {
        defaultModelSelections.push(sel);
        globalDefaultModel = sel;
      }
    },
    llm: {
      listProviders: () => catalog.map((p) => ({ id: p.provider, name: p.providerName })),
      listModels: async (provider) => {
        const p = catalog.find((x) => x.provider === provider);
        return p ? p.models.map((m) => ({ id: m.id, name: m.name })) : [];
      },
      isModelInCatalog: async (provider, model) => {
        const p = catalog.find((x) => x.provider === provider);
        return Boolean(p && p.models.some((m) => m.id === model));
      },
      resolveModelInfo: async (provider, model) => {
        const p = catalog.find((x) => x.provider === provider);
        const m = p?.models.find((x) => x.id === model);
        if (!m) throw new Error(`Unknown model ${provider}/${model}`);
        return {
          provider,
          id: m.id,
          name: m.name,
          ...(m.reasoning ? { reasoning: m.reasoning } : {})
        };
      },
      resolveCallConfig: async (sel) => {
        const p = catalog.find((x) => x.provider === sel.provider);
        const m = p?.models.find((x) => x.id === sel.model);
        if (!m) throw new Error(`Unavailable model ${sel.provider}/${sel.model}`);
        if (sel.reasoningEffort) {
          const efforts = m.reasoning?.efforts ?? [];
          if (!efforts.some((e) => e.id === sel.reasoningEffort)) {
            throw new Error(`Unsupported effort ${sel.reasoningEffort}`);
          }
        }
        return sel;
      }
    },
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
      archiveSession: async () => undefined,
      unarchiveSession: async () => undefined
    },
    sessions: {
      get: (id) => {
        const s = liveSessions.get(id);
        return s ? { id: s.id, header: { id: s.id, cwd: s.cwd, origin: s.origin }, readEvents: async () => [] } : undefined;
      },
      list: () => [...liveSessions.values()].map((s) => ({ id: s.id, header: { id: s.id, cwd: s.cwd, origin: s.origin } }))
    },
    sessionProjections: {
      getProjections: (session, keys) => {
        if (!session?.id || (Array.isArray(keys) && !keys.includes('modelSelection'))) {
          return { values: {} };
        }
        const entry = recordedProjections.get(session.id) ?? { next: null, lastUsed: null };
        return { values: { modelSelection: entry } };
      }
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
        const dir = cwd ?? (ws ? envPaths[ws.defaultEnvironmentId] : wsDirA);
        if (ws) ws.sessionIds.push(id);
        liveSessions.set(id, { id, title: '新任务', running: false, blank: true, cwd: dir, updatedAt: Date.now() });
        // Default initial selection mirrors DSH global default
        sessionModels.set(id, { ...globalDefaultModel });
        return { sessionId: id };
      },
      prompt: async (req) => {
        promptCalls.push(req);
        return { accepted: true };
      },
      rename: async () => ({ ok: true }),
      resolveAgent: async (sid) => (liveSessions.has(sid) ? { agent: makeAgent(sid) } : { error: `Unknown ${sid}` })
    },
    sessionQuery: {
      readTitleSnapshots: async () => []
    },
    agents: {
      list: () => [...liveSessions.values()].map((s) => makeAgent(s.id)),
      get: (id) => (liveSessions.has(id) ? makeAgent(id) : undefined),
      create: async (opts = {}) => {
        const id = `pm-hidden-${nextSeq++}`;
        liveSessions.set(id, {
          id,
          title: '',
          running: false,
          blank: true,
          cwd: opts.meta?.cwd ?? wsDirA,
          origin: opts.meta?.origin,
          updatedAt: Date.now()
        });
        if (opts.agentOptions?.provider && opts.agentOptions?.model) {
          sessionModels.set(id, {
            provider: opts.agentOptions.provider,
            model: opts.agentOptions.model,
            ...(opts.agentOptions.reasoningEffort ? { reasoningEffort: opts.agentOptions.reasoningEffort } : {})
          });
        } else {
          sessionModels.set(id, { ...globalDefaultModel });
        }
        return { agent: makeAgent(id), dispose: async () => undefined };
      }
    },
    worktrees: {
      sessionState: () => ({ editable: true, created: null, request: null }),
      create: async (agent, options = {}) => ({
        path: path.join(tmpRoot, 'wt', agent.id),
        branch: options.name || `pm/wt-${agent.id}`,
        baseCommit: 'abc',
        repositoryRoot: wsDirA
      })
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
  await new Promise((r) => setTimeout(r, 50));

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

  if (legacyProjectPrefs) {
    const snap = await callApi('GET', '/snapshot');
    const archiveId = snap.json.leaders[0].archiveId;
    const prefPath = path.join(tmpRoot, 'plugins', 'pixel-pm', 'projects', archiveId, 'preferences.json');
    fs.writeFileSync(prefPath, JSON.stringify(legacyProjectPrefs, null, 2), 'utf8');
    // Simulate cold restart so RuntimeHub reloads legacy preferences.json from disk!
    for (const d of effectDisposers.splice(0)) {
      try {
        d();
      } catch {
        // ignore
      }
    }
    hostModule.apply(hostCtx);
    await new Promise((r) => setTimeout(r, 50));
  }

  return {
    tmpRoot,
    tool: registeredTool,
    callApi,
    liveSessions,
    sessionModels,
    recordedProjections,
    modelSelectCalls,
    defaultModelSelections,
    promptCalls,
    emitHostEvent,
    selectViaComposer: (sessionId, sel) => {
      makeAgent(sessionId).model.select(sel);
    },
    openSse: async (delta = true) => {
      assert(prefixHandler, 'HTTP prefix handler not registered');
      const frames = [];
      let closeListener = null;
      const req = {
        method: 'GET',
        url: `/api/pixel-office-pm/events${delta ? '?delta=1' : ''}`,
        on: (ev, fn) => {
          if (ev === 'close') closeListener = fn;
        },
        off: () => undefined
      };
      const res = {
        writeHead: () => undefined,
        write: (chunk) => {
          frames.push(String(chunk));
        },
        end: () => undefined,
        on: () => undefined,
        off: () => undefined
      };
      await prefixHandler(req, res);
      return {
        frames,
        close: () => closeListener?.()
      };
    },
    setCatalog: (next) => {
      catalog = next;
    },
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
        // ignore
      }
    }
  };
}

async function run() {
  // =========================================================================
  // Suite 1: Legacy preference files (missing taskModel) migrate cleanly to follow_pm
  // =========================================================================
  {
    const h = await createHarness({
      legacyGlobalPrefs: {
        isolation: 'worktree',
        mergePolicy: 'confirm',
        contextPolicy: 'auto',
        archivePolicy: 'on_read',
        reportStyle: 'urgent',
        pmRollover: 'day_and_ctx'
      },
      legacyProjectPrefs: {
        isolation: 'shared'
      }
    });

    try {
      const snap = (await h.callApi('GET', '/snapshot')).json;
      assert(
        snap.globalPreferences.taskModel?.mode === 'follow_pm',
        `Legacy global prefs must migrate taskModel to follow_pm, got: ${JSON.stringify(snap.globalPreferences)}`
      );
      assert(
        snap.leaders[0].prefOverrides.isolation === 'shared' && snap.leaders[0].prefOverrides.taskModel === undefined,
        `Legacy project overrides must remain intact without corrupted taskModel: ${JSON.stringify(snap.leaders[0].prefOverrides)}`
      );
      const modelsRes = (await h.callApi('GET', '/models')).json;
      assert(
        modelsRes.ok &&
          modelsRes.models.length === 4 &&
          modelsRes.models.find((m) => m.model === 'deepseek-flash')?.reasoningEfforts.length === 3 &&
          modelsRes.models.find((m) => m.model === 'deepseek-chat')?.reasoningEfforts.length === 0,
        `GET /models must return live DSH catalog with real reasoning efforts: ${JSON.stringify(modelsRes)}`
      );
      console.log('[PASS] Suite 1: Legacy config migration & live DSH model catalog');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // Suite 2-6: Dynamic follow_pm, custom model+effort, 2-tier inheritance,
  //            followup/QA isolation, and stale model/effort safe fallback
  // =========================================================================
  {
    const h = await createHarness();
    try {
      const initSnap = (await h.callApi('GET', '/snapshot')).json;
      const pmA = initSnap.leaders.find((l) => l.name === 'AlphaApp');
      const pmB = initSnap.leaders.find((l) => l.name === 'BetaApp');
      assert(pmA && pmB, 'Expected AlphaApp and BetaApp leaders');

      // Ensure PM A session exists and check its initial live model
      const ensuredA = (await h.callApi('POST', '/pm/ensure-session', { pmId: pmA.id })).json;
      const pmASessionId = ensuredA.sessionId;
      h.sessionModels.set(pmASessionId, {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        reasoningEffort: 'medium'
      });

      // Verify /snapshot exposes live pmModelSelection for client preselection when toggling 「同 PM 模型 -> 否」
      const snapWithPmModel = (await h.callApi('GET', '/snapshot')).json;
      const pmAWithModel = snapWithPmModel.leaders.find((l) => l.id === pmA.id);
      assert(
        pmAWithModel?.pmModelSelection?.provider === 'deepseek-official' &&
          pmAWithModel?.pmModelSelection?.model === 'deepseek-flash' &&
          pmAWithModel?.pmModelSelection?.reasoningEffort === 'medium',
        `Snapshot must expose live pmModelSelection for TaskModelPicker preselection, got: ${JSON.stringify(pmAWithModel?.pmModelSelection)}`
      );

      // Suite 2a: Default follow_pm uses PM's current live model
      const d1 = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: pmA.id,
        title: 'Task Follow PM 1',
        text: 'Implement feature 1'
      });
      assert(
        d1.ok === true &&
          d1.modelSource === 'follow_pm' &&
          d1.appliedModel?.provider === 'deepseek-official' &&
          d1.appliedModel?.model === 'deepseek-flash' &&
          d1.appliedModel?.reasoningEffort === 'medium' &&
          h.sessionModels.get(d1.sessionId)?.model === 'deepseek-flash' &&
          h.sessionModels.get(d1.sessionId)?.reasoningEffort === 'medium',
        `Suite 2a (follow_pm initial) failed: ${JSON.stringify(d1)}`
      );

      // Suite 2b: Switch PM's live model dynamically -> next follow_pm dispatch MUST pick up the new PM model!
      h.sessionModels.set(pmASessionId, {
        provider: 'openai',
        model: 'gpt-5.4',
        reasoningEffort: 'high'
      });
      const d2 = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: pmA.id,
        title: 'Task Follow PM 2',
        text: 'Implement feature 2'
      });
      assert(
        d2.ok === true &&
          d2.modelSource === 'follow_pm' &&
          d2.appliedModel?.provider === 'openai' &&
          d2.appliedModel?.model === 'gpt-5.4' &&
          d2.appliedModel?.reasoningEffort === 'high' &&
          h.sessionModels.get(d2.sessionId)?.provider === 'openai' &&
          h.sessionModels.get(d2.sessionId)?.model === 'gpt-5.4' &&
          h.sessionModels.get(d2.sessionId)?.reasoningEffort === 'high',
        `Suite 2b (dynamic follow_pm after PM switch) failed: ${JSON.stringify(d2)}`
      );

      // Suite 3: Custom model + reasoning effort (and PM model + global DSH default remain untouched!)
      const setCustom = await h.callApi('POST', '/prefs/set', {
        pmId: pmA.id,
        overrides: {
          taskModel: {
            mode: 'custom',
            provider: 'anthropic',
            model: 'claude-sonnet',
            reasoningEffort: 'high'
          }
        }
      });
      assert(setCustom.statusCode === 200, 'Failed to set custom taskModel override');
      assert(
        setCustom.json.snapshot.leaders.find((l) => l.id === pmA.id).prefOverrides.taskModel.model === 'claude-sonnet',
        'Custom taskModel override should persist in snapshot'
      );

      const d3 = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: pmA.id,
        title: 'Task Custom Claude',
        text: 'Implement feature 3'
      });
      assert(
        d3.ok === true &&
          d3.modelSource === 'custom' &&
          !d3.modelWarning &&
          d3.appliedModel?.provider === 'anthropic' &&
          d3.appliedModel?.model === 'claude-sonnet' &&
          d3.appliedModel?.reasoningEffort === 'high' &&
          h.sessionModels.get(d3.sessionId)?.provider === 'anthropic' &&
          h.sessionModels.get(d3.sessionId)?.model === 'claude-sonnet' &&
          h.sessionModels.get(d3.sessionId)?.reasoningEffort === 'high',
        `Suite 3 (custom model + effort) failed: ${JSON.stringify(d3)}`
      );
      assert(
        h.sessionModels.get(pmASessionId)?.model === 'gpt-5.4' && h.defaultModelSelections.length === 0,
        'Setting/dispatching custom taskModel MUST NOT mutate PM session model or DSH global default model'
      );

      // Suite 4: Two-tier inheritance (/prefs/global & structural equality override pruning)
      const saveGlobal = await h.callApi('POST', '/prefs/global', { pmId: pmA.id });
      assert(
        saveGlobal.statusCode === 200 &&
          saveGlobal.json.globalPreferences.taskModel.model === 'claude-sonnet' &&
          Object.keys(saveGlobal.json.snapshot.leaders.find((l) => l.id === pmA.id).prefOverrides).length === 0,
        `POST /prefs/global should promote project prefs to global and clear overrides: ${JSON.stringify(saveGlobal.json)}`
      );
      // Workspace B inherits the promoted global custom taskModel!
      const dB = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: pmB.id,
        title: 'Beta Inherited Task',
        text: 'Work in BetaApp'
      });
      assert(
        dB.ok === true && dB.modelSource === 'custom' && dB.appliedModel?.model === 'claude-sonnet',
        `BetaApp must inherit global custom taskModel: ${JSON.stringify(dB)}`
      );
      // Setting AlphaApp explicitly to the exact same object as global must prune its override cleanly (structural equality!)
      const sameAsGlobal = await h.callApi('POST', '/prefs/set', {
        pmId: pmA.id,
        overrides: {
          taskModel: { mode: 'custom', provider: 'anthropic', model: 'claude-sonnet', reasoningEffort: 'high' }
        }
      });
      assert(
        Object.keys(sameAsGlobal.json.snapshot.leaders.find((l) => l.id === pmA.id).prefOverrides).length === 0,
        'Setting taskModel equal to global default must prune project override via structural equality'
      );

      // Suite 5: followup_desk, start_quick_qa, and first-class promoteQuickQaToDesk MUST NOT overwrite models!
      const selectCallsBeforeFollowup = h.modelSelectCalls.length;
      const f1 = await h.tool.execute({
        action: 'followup_desk',
        pmId: pmA.id,
        sessionId: 'desk-existing-1',
        text: 'Follow up on existing desk'
      });
      assert(
        f1.ok === true &&
          h.sessionModels.get('desk-existing-1')?.model === 'deepseek-chat' &&
          h.modelSelectCalls.slice(selectCallsBeforeFollowup).filter((c) => c.sessionId === 'desk-existing-1').length === 0,
        `Suite 5a (followup_desk) MUST NOT mutate existing session model! got model=${JSON.stringify(h.sessionModels.get('desk-existing-1'))}`
      );

      const qaRes = await h.tool.execute({
        action: 'start_quick_qa',
        pmId: pmA.id,
        title: '只读核查',
        text: '查一下模块列表'
      });
      assert(
        qaRes.ok === true && h.sessionModels.get(qaRes.sessionId)?.model !== 'claude-sonnet',
        `Suite 5b (start_quick_qa) MUST NOT inherit custom coding taskModel! got: ${JSON.stringify(h.sessionModels.get(qaRes.sessionId))}`
      );

      const selectCallsBeforePromote = h.modelSelectCalls.length;
      const promoteRes = await h.callApi('POST', '/quick-qa/promote', { pmId: pmA.id });
      assert(
        promoteRes.statusCode === 200 &&
          h.modelSelectCalls.slice(selectCallsBeforePromote).filter((c) => c.sessionId === qaRes.sessionId).length === 0,
        'Suite 5c (first-class promoteQuickQaToDesk reusing QA session) MUST NOT overwrite session model'
      );

      // Suite 6a: Stale/unavailable custom model -> safe fallback to PM's current live model + explicit warning
      await h.callApi('POST', '/prefs/set', {
        pmId: pmA.id,
        overrides: {
          taskModel: { mode: 'custom', provider: 'retired-vendor', model: 'retired-v1', reasoningEffort: 'high' }
        }
      });
      const dStaleModel = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: pmA.id,
        title: 'Task With Stale Model',
        text: 'Should safely fall back to PM model'
      });
      assert(
        dStaleModel.ok === true &&
          dStaleModel.modelSource === 'fallback_pm' &&
          typeof dStaleModel.modelWarning === 'string' &&
          dStaleModel.modelWarning.includes('retired-v1') &&
          dStaleModel.appliedModel?.provider === 'openai' &&
          dStaleModel.appliedModel?.model === 'gpt-5.4' &&
          h.sessionModels.get(dStaleModel.sessionId)?.model === 'gpt-5.4',
        `Suite 6a (stale model fallback) failed: ${JSON.stringify(dStaleModel)}`
      );

      // Suite 6b: Valid model + unsupported/stale reasoning effort -> safe fallback to PM model + explicit warning
      await h.callApi('POST', '/prefs/set', {
        pmId: pmA.id,
        overrides: {
          taskModel: { mode: 'custom', provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'max' }
        }
      });
      const dStaleEffort = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: pmA.id,
        title: 'Task With Stale Effort',
        text: 'Should safely fall back when effort is unsupported'
      });
      assert(
        dStaleEffort.ok === true &&
          dStaleEffort.modelSource === 'fallback_pm' &&
          typeof dStaleEffort.modelWarning === 'string' &&
          dStaleEffort.modelWarning.includes('max') &&
          dStaleEffort.appliedModel?.model === 'gpt-5.4' &&
          h.sessionModels.get(dStaleEffort.sessionId)?.model === 'gpt-5.4',
        `Suite 6b (stale reasoning effort fallback) failed: ${JSON.stringify(dStaleEffort)}`
      );

      // Suite 6c: Valid model without reasoning effort -> succeeds cleanly without effort
      await h.callApi('POST', '/prefs/set', {
        pmId: pmA.id,
        overrides: {
          taskModel: { mode: 'custom', provider: 'deepseek-official', model: 'deepseek-chat' }
        }
      });
      const dNoEffort = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: pmA.id,
        title: 'Task No Effort Model',
        text: 'Use deepseek-chat cleanly'
      });
      assert(
        dNoEffort.ok === true &&
          dNoEffort.modelSource === 'custom' &&
          !dNoEffort.modelWarning &&
          dNoEffort.appliedModel?.model === 'deepseek-chat' &&
          dNoEffort.appliedModel?.reasoningEffort === undefined &&
          h.sessionModels.get(dNoEffort.sessionId)?.model === 'deepseek-chat',
        `Suite 6c (model without reasoning effort) failed: ${JSON.stringify(dNoEffort)}`
      );

      console.log('[PASS] Suites 2-6: follow_pm dynamic, custom model+effort, 2-tier inheritance, followup/QA boundaries, stale fallback');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // Suites 7-9: PM blank-session durable model recording, bottom-composer live
  //             model/reasoningEffort switch sync (SSE + snapshot + meta + dispatch),
  //             and legacy blank session self-healing without clobbering user choice
  // =========================================================================
  {
    const h = await createHarness({
      initialGlobalDefaultModel: {
        provider: 'antigravity',
        model: 'gemini-neon',
        reasoningEffort: 'high'
      },
      extraCatalog: [
        {
          provider: 'antigravity',
          providerName: 'Antigravity',
          models: [
            {
              id: 'gemini-neon',
              name: 'Gemini Neon',
              reasoning: {
                efforts: [
                  { id: 'low', name: 'Low' },
                  { id: 'medium', name: 'Medium' },
                  { id: 'high', name: 'High' }
                ],
                defaultEffort: 'high'
              }
            }
          ]
        }
      ]
    });

    try {
      const initSnap = (await h.callApi('GET', '/snapshot')).json;
      const pmA = initSnap.leaders.find((l) => l.name === 'AlphaApp');
      assert(pmA, 'Expected AlphaApp leader');

      // Suite 7: New PM session created when global default is bridge (antigravity) falls back to deepseek-flash
      // AND MUST record durable `model/selection` so native bottom composer matches Host & TaskModelPicker.
      const ensured = (await h.callApi('POST', '/pm/ensure-session', { pmId: pmA.id })).json;
      const pmSid = ensured.sessionId;
      const projAfterCreate = h.recordedProjections.get(pmSid);
      assert(
        projAfterCreate?.next?.provider === 'deepseek-official' &&
          projAfterCreate?.next?.model === 'deepseek-flash',
        `Suite 7: New PM session MUST record durable model/selection matching agentOptions, got projection=${JSON.stringify(projAfterCreate)}`
      );
      const snapAfterCreate = (await h.callApi('GET', '/snapshot')).json;
      const leaderAfterCreate = snapAfterCreate.leaders.find((l) => l.id === pmA.id);
      assert(
        leaderAfterCreate?.pmModelSelection?.provider === 'deepseek-official' &&
          leaderAfterCreate?.pmModelSelection?.model === 'deepseek-flash',
        `Suite 7: Snapshot pmModelSelection must match initial recorded PM model, got ${JSON.stringify(leaderAfterCreate?.pmModelSelection)}`
      );

      // Suite 8a: User switches PM model in native bottom composer to Antigravity / Gemini Neon High.
      // runtime-hub MUST catch `session/event` (`model/selection`) on origin='side' PM session,
      // persist pmModelLabel + pmModelSelection, dirty snapshot, and push SSE delta!
      const sse = await h.openSse(true);
      const framesBeforeSwitch = sse.frames.length;

      h.selectViaComposer(pmSid, {
        provider: 'antigravity',
        model: 'gemini-neon',
        reasoningEffort: 'high'
      });

      // Immediate GET /snapshot (before even waiting for SSE timer) must NOT return stale cached deepseek-flash
      const snapAfterSwitch = (await h.callApi('GET', '/snapshot')).json;
      const leaderAfterSwitch = snapAfterSwitch.leaders.find((l) => l.id === pmA.id);
      assert(
        leaderAfterSwitch?.pmModelSelection?.provider === 'antigravity' &&
          leaderAfterSwitch?.pmModelSelection?.model === 'gemini-neon' &&
          leaderAfterSwitch?.pmModelSelection?.reasoningEffort === 'high' &&
          leaderAfterSwitch?.pmModelLabel === 'antigravity / gemini-neon',
        `Suite 8a: Snapshot must immediately reflect composer model switch, got ${JSON.stringify({
          sel: leaderAfterSwitch?.pmModelSelection,
          label: leaderAfterSwitch?.pmModelLabel
        })}`
      );

      // Wait for debounced SSE broadcast (120ms) and verify SSE pushed the update
      await new Promise((r) => setTimeout(r, 200));
      const newSsePayload = sse.frames.slice(framesBeforeSwitch).join('');
      assert(
        newSsePayload.includes('gemini-neon') && newSsePayload.includes('antigravity'),
        `Suite 8a: SSE broadcast must push updated pmModelSelection to TaskModelPicker, got frames=${newSsePayload.slice(0, 400)}`
      );

      // Verify meta.json persisted both pmModelLabel and pmModelSelection (including reasoningEffort)
      const metaPath = path.join(h.tmpRoot, 'plugins', 'pixel-pm', 'projects', pmA.archiveId, 'meta.json');
      const persistedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      assert(
        persistedMeta.pmModelLabel === 'antigravity / gemini-neon' &&
          persistedMeta.pmModelSelection?.provider === 'antigravity' &&
          persistedMeta.pmModelSelection?.model === 'gemini-neon' &&
          persistedMeta.pmModelSelection?.reasoningEffort === 'high',
        `Suite 8a: meta.json must persist live pmModelSelection with reasoningEffort, got ${JSON.stringify({
          label: persistedMeta.pmModelLabel,
          sel: persistedMeta.pmModelSelection
        })}`
      );

      // Verify follow_pm dispatch uses the EXACT same switched model + reasoningEffort!
      const dSwitched = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: pmA.id,
        title: 'Task After Composer Switch',
        text: 'Implement feature with Gemini Neon High'
      });
      assert(
        dSwitched.ok === true &&
          dSwitched.modelSource === 'follow_pm' &&
          dSwitched.appliedModel?.provider === 'antigravity' &&
          dSwitched.appliedModel?.model === 'gemini-neon' &&
          dSwitched.appliedModel?.reasoningEffort === 'high' &&
          h.sessionModels.get(dSwitched.sessionId)?.provider === 'antigravity' &&
          h.sessionModels.get(dSwitched.sessionId)?.model === 'gemini-neon' &&
          h.sessionModels.get(dSwitched.sessionId)?.reasoningEffort === 'high',
        `Suite 8a: follow_pm dispatch must use live switched PM model, got ${JSON.stringify(dSwitched)}`
      );

      // Suite 8b: ReasoningEffort-only switch (same provider/model, high -> medium) MUST ALSO sync snapshot, SSE & dispatch!
      const framesBeforeEffortSwitch = sse.frames.length;
      h.selectViaComposer(pmSid, {
        provider: 'antigravity',
        model: 'gemini-neon',
        reasoningEffort: 'medium'
      });
      const snapAfterEffort = (await h.callApi('GET', '/snapshot')).json;
      const leaderAfterEffort = snapAfterEffort.leaders.find((l) => l.id === pmA.id);
      assert(
        leaderAfterEffort?.pmModelSelection?.provider === 'antigravity' &&
          leaderAfterEffort?.pmModelSelection?.model === 'gemini-neon' &&
          leaderAfterEffort?.pmModelSelection?.reasoningEffort === 'medium',
        `Suite 8b: ReasoningEffort-only switch must update snapshot pmModelSelection, got ${JSON.stringify(leaderAfterEffort?.pmModelSelection)}`
      );
      await new Promise((r) => setTimeout(r, 200));
      assert(
        sse.frames.slice(framesBeforeEffortSwitch).join('').includes('"medium"'),
        'Suite 8b: ReasoningEffort-only switch must broadcast via SSE'
      );
      const dMedium = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: pmA.id,
        title: 'Task After Effort Switch',
        text: 'Implement feature with Gemini Neon Medium'
      });
      assert(
        dMedium.ok === true &&
          dMedium.appliedModel?.reasoningEffort === 'medium' &&
          h.sessionModels.get(dMedium.sessionId)?.reasoningEffort === 'medium',
        `Suite 8b: follow_pm dispatch must reflect reasoningEffort-only switch, got ${JSON.stringify(dMedium)}`
      );
      sse.close();

      // Suite 9: Legacy blank PM session (agentOptions present, projection empty) self-heals on ensure-session
      // without clobbering sessions that already have a recorded user selection.
      h.recordedProjections.set(pmSid, { next: null, lastUsed: null });
      const selectCountBeforeHeal = h.modelSelectCalls.length;
      const reEnsureBlank = (await h.callApi('POST', '/pm/ensure-session', { pmId: pmA.id })).json;
      assert(
        reEnsureBlank.ok &&
          h.modelSelectCalls.length > selectCountBeforeHeal &&
          h.recordedProjections.get(pmSid)?.next?.provider === 'antigravity' &&
          h.recordedProjections.get(pmSid)?.next?.model === 'gemini-neon' &&
          h.recordedProjections.get(pmSid)?.next?.reasoningEffort === 'medium',
        `Suite 9a: Blank session with empty projection must materialize live agent model into model/selection, got proj=${JSON.stringify(h.recordedProjections.get(pmSid))}`
      );
      const selectCountAfterHeal = h.modelSelectCalls.length;
      const reEnsureRecorded = (await h.callApi('POST', '/pm/ensure-session', { pmId: pmA.id })).json;
      assert(
        reEnsureRecorded.ok &&
          h.modelSelectCalls.length === selectCountAfterHeal &&
          h.recordedProjections.get(pmSid)?.next?.model === 'gemini-neon',
        'Suite 9b: Re-ensuring session with recorded projection must NOT emit redundant select or overwrite user choice'
      );

      console.log('[PASS] Suites 7-9: blank PM durable model recording, live composer switch (SSE+snapshot+meta+dispatch), effort-only sync & legacy blank self-heal');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // Suite 10: TaskModelPicker renders human-readable PM modelName & effort label
  //           for both project `follow_pm` and `inheritGlobal(follow_pm)`
  // =========================================================================
  {
    const { createTaskModelPicker } = await import(
      pathToFileURL(path.join(ROOT, 'dist', 'client', 'components', 'TaskModelPicker.js')).href
    );
    const stubReact = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState: (init) => [typeof init === 'function' ? init() : init, () => undefined],
      useMemo: (fn) => fn(),
      useEffect: () => undefined,
      useRef: (init) => ({ current: init })
    };
    const collectText = (node) => {
      if (node === null || node === undefined || typeof node === 'boolean') return '';
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(collectText).join('');
      if (typeof node === 'object') return collectText(node.children);
      return '';
    };
    const TaskModelPicker = createTaskModelPicker(stubReact);
    const availableModels = [
      {
        provider: 'antigravity',
        providerName: 'Antigravity',
        model: 'gemini-neon',
        modelName: 'Gemini Neon',
        reasoningEfforts: [
          { id: 'medium', label: 'Medium' },
          { id: 'high', label: 'High' }
        ],
        defaultReasoningEffort: 'high'
      }
    ];
    const followTree = TaskModelPicker({
      pmId: 'pm-ws-a',
      scope: 'project',
      inheritGlobal: false,
      globalValue: { mode: 'follow_pm' },
      value: { mode: 'follow_pm' },
      availableModels,
      pmModelSelection: { provider: 'antigravity', model: 'gemini-neon', reasoningEffort: 'high' },
      onChange: () => undefined
    });
    const followText = collectText(followTree);
    assert(
      followText.includes('新任务固定跟随本项目 PM：Gemini Neon · High'),
      `Suite 10a: TaskModelPicker follow_pm note must show matched modelName & effort label, got: ${followText}`
    );

    const globalFollowTree = TaskModelPicker({
      pmId: 'pm-ws-a',
      scope: 'project',
      inheritGlobal: true,
      globalValue: { mode: 'follow_pm' },
      value: { mode: 'follow_pm' },
      availableModels,
      pmModelSelection: { provider: 'antigravity', model: 'gemini-neon', reasoningEffort: 'medium' },
      onChange: () => undefined
    });
    const globalFollowText = collectText(globalFollowTree);
    assert(
      globalFollowText.includes('当前沿用全局设置：跟随 PM（Gemini Neon · Medium）'),
      `Suite 10b: TaskModelPicker inheritGlobal(follow_pm) note must show live PM model, got: ${globalFollowText}`
    );
    console.log('[PASS] Suite 10: TaskModelPicker renders live PM modelName & effort label cleanly');
  }

  console.log('[OK] All 10 new-task-model-preference test suites passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
