import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM Tool Policy Test Failed: ${msg}`);
  }
}

async function createHarness({ legacyGlobalPrefs = null, legacyProjectPrefs = null } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-tool-policy-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;

  if (legacyGlobalPrefs) {
    const pluginRoot = path.join(tmpRoot, 'plugins', 'pixel-pm');
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, 'global-preferences.json'),
      JSON.stringify(legacyGlobalPrefs, null, 2),
      'utf8'
    );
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
      sessionIds: []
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

  const liveSessions = new Map();
  const liveAgents = new Map();
  const registeredPromptSections = new Map();
  const registeredToolRestrictions = new Map();
  const registeredToolGuards = new Map();
  const listeners = new Map();
  let prefixHandler = null;
  let studioTool = null;
  let seq = 1;

  function makeAgentCtx(sessionId) {
    return {
      get: (name) => {
        if (name === 'systemPrompt') {
          return {
            section: (sec) => {
              registeredPromptSections.set(sessionId, sec);
              return () => {
                if (registeredPromptSections.get(sessionId) === sec) {
                  registeredPromptSections.delete(sessionId);
                }
              };
            }
          };
        }
        if (name === 'tools') {
          return {
            restrict: (filter) => {
              registeredToolRestrictions.set(sessionId, filter);
              return () => {
                if (registeredToolRestrictions.get(sessionId) === filter) {
                  registeredToolRestrictions.delete(sessionId);
                }
              };
            },
            guard: (fn) => {
              registeredToolGuards.set(sessionId, fn);
              return () => {
                if (registeredToolGuards.get(sessionId) === fn) {
                  registeredToolGuards.delete(sessionId);
                }
              };
            }
          };
        }
        return services[name];
      },
      effect: (fn) => {
        const dispose = fn();
        return () => {
          if (typeof dispose === 'function') dispose();
        };
      }
    };
  }

  function simulateToolCall(sessionId, toolName) {
    const restriction = registeredToolRestrictions.get(sessionId);
    if (restriction) {
      if (Array.isArray(restriction.allow) && !restriction.allow.includes(toolName)) {
        return { allowed: false, reason: `restricted by allowlist: ${JSON.stringify(restriction.allow)}` };
      }
      if (Array.isArray(restriction.deny) && restriction.deny.includes(toolName)) {
        return { allowed: false, reason: `restricted by denylist: ${toolName}` };
      }
    }
    const guard = registeredToolGuards.get(sessionId);
    if (typeof guard === 'function') {
      const denied = guard({ name: toolName });
      if (typeof denied === 'string' && denied.length > 0) {
        return { allowed: false, reason: denied };
      }
    }
    return { allowed: true };
  }

  function registerLiveSession(sessionId, cwd, origin) {
    const sess = {
      id: sessionId,
      title: '',
      running: false,
      blank: false,
      cwd,
      origin,
      updatedAt: Date.now()
    };
    liveSessions.set(sessionId, sess);
    const agentCtx = makeAgentCtx(sessionId);
    const agent = {
      id: sessionId,
      session: sess,
      ctx: agentCtx,
      followup: () => undefined
    };
    liveAgents.set(sessionId, agent);
    return agent;
  }

  const services = {
    workspaceRegistry: {
      environments: { mainDirectory: (id) => envPaths[id] },
      list: () => workspaces,
      get: (id) => workspaces.find((w) => w.id === id),
      resolveBySession: (sid) => workspaces.find((w) => w.sessionIds.includes(sid)),
      archiveSession: async () => undefined,
      unarchiveSession: async () => undefined
    },
    sessions: {
      list: () => [...liveSessions.values()],
      get: (id) => liveSessions.get(id),
      flush: async () => undefined
    },
    sessionController: {
      list: async () => ({ items: [...liveSessions.values()].map((s) => ({ sessionId: s.id })) }),
      create: async (opts) => {
        const sid = `sess-desk-${seq++}`;
        const ws = workspaces.find((w) => w.id === opts.workspaceId);
        const cwd = ws ? envPaths[ws.defaultEnvironmentId] : opts.cwd;
        if (ws) ws.sessionIds.push(sid);
        registerLiveSession(sid, cwd, 'workspace');
        return { sessionId: sid };
      },
      rename: async ({ sessionId, title }) => {
        const s = liveSessions.get(sessionId);
        if (s) s.title = title;
      },
      prompt: async () => undefined
    },
    agents: {
      get: (id) => liveAgents.get(id),
      create: async (opts) => {
        const sid = `sess-pm-${seq++}`;
        const agent = registerLiveSession(sid, opts?.meta?.cwd, opts?.meta?.origin);
        if (typeof opts?.setup === 'function') {
          opts.setup(agent.ctx, agent);
        }
        return {
          agent,
          dispose: async () => {
            liveSessions.delete(sid);
            liveAgents.delete(sid);
          }
        };
      },
      resume: async (opts) => {
        const sid = opts.resumeSessionId;
        const existing = liveAgents.get(sid) ?? registerLiveSession(sid, wsDirA, 'side');
        if (typeof opts?.setup === 'function') {
          opts.setup(existing.ctx, existing);
        }
        return {
          agent: existing,
          dispose: async () => undefined
        };
      }
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' })
    },
    webServer: {
      register: (route) => {
        prefixHandler = route.handler;
        return () => {
          prefixHandler = null;
        };
      }
    },
    tools: {
      register: (def) => {
        if (def.name === 'pixel_pm_studio') studioTool = def;
        return () => undefined;
      }
    }
  };

  const hostCtx = {
    get: (name) => services[name],
    on: (event, fn) => {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return () => set.delete(fn);
    },
    effect: (fn) => {
      const dispose = fn();
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    }
  };

  const emitEvent = (event, ...args) => {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of set) fn(...args);
  };

  const hostMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);
  hostMod.apply(hostCtx);

  async function callApi(method, subPath, body = null) {
    assert(prefixHandler, 'webServer handler not registered');
    const chunks = body ? [Buffer.from(JSON.stringify(body), 'utf8')] : [];
    const req = {
      method,
      url: `/api/pixel-office-pm${subPath}`,
      [Symbol.asyncIterator]: async function* () {
        for (const chunk of chunks) yield chunk;
      },
      on: () => undefined
    };
    let statusCode = 200;
    let rawBody = '';
    const res = {
      writeHead: (code) => {
        statusCode = code;
      },
      write: (chunk) => {
        rawBody += String(chunk);
      },
      end: (chunk) => {
        if (chunk) rawBody += String(chunk);
      }
    };
    await prefixHandler(req, res);
    return { statusCode, json: rawBody ? JSON.parse(rawBody) : null };
  }

  // Trigger initial snapshot so archive dirs exist if we need to inject legacy project overrides
  const initialSnap = (await callApi('GET', '/snapshot')).json;
  if (legacyProjectPrefs) {
    const leaderA = initialSnap.leaders.find((l) => l.workspaceId === 'ws-a');
    assert(leaderA?.archiveId, 'AlphaApp archiveId missing');
    const prefPath = path.join(tmpRoot, 'plugins', 'pixel-pm', 'projects', leaderA.archiveId, 'preferences.json');
    fs.writeFileSync(prefPath, JSON.stringify(legacyProjectPrefs, null, 2), 'utf8');
  }

  return {
    tmpRoot,
    callApi,
    emitEvent,
    getStudioTool: () => studioTool,
    registeredPromptSections,
    registeredToolRestrictions,
    registeredToolGuards,
    simulateToolCall,
    cleanup: () => {
      if (prevDshHome === undefined) delete process.env['DSH_HOME'];
      else process.env['DSH_HOME'] = prevDshHome;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  };
}

// Suite 1: Pure policy module invariants
const pkg = await import(pathToFileURL(path.join(ROOT, 'dist', 'index.js')).href);
assert(pkg.DEFAULT_PM_TOOL_POLICY === 'full_access', 'DEFAULT_PM_TOOL_POLICY must be full_access');
assert(pkg.DEFAULT_GLOBAL_PREFERENCES.pmToolPolicy === 'full_access', 'Global default pmToolPolicy must be full_access');

const resolvedDefault = pkg.resolvePmAgentToolPolicy();
assert(
  resolvedDefault.mode === 'full_access' && resolvedDefault.restrict === null && resolvedDefault.guard === null,
  `Default PM tool policy must apply ZERO restrict/guard, got ${JSON.stringify(resolvedDefault)}`
);

const resolvedOptIn = pkg.resolvePmAgentToolPolicy('dispatcher_only');
assert(
  resolvedOptIn.mode === 'dispatcher_only' &&
    Array.isArray(resolvedOptIn.restrict?.allow) &&
    resolvedOptIn.restrict.allow.length === 1 &&
    resolvedOptIn.restrict.allow[0] === 'pixel_pm_studio' &&
    typeof resolvedOptIn.guard === 'function',
  'Explicit dispatcher_only opt-in must restrict to pixel_pm_studio with transparent guard'
);
assert(
  resolvedOptIn.guard({ name: 'pixel_pm_studio' }) === undefined,
  'dispatcher_only guard must allow pixel_pm_studio'
);
const optInMsg = resolvedOptIn.guard({ name: 'cua_run_code' });
assert(
  typeof optInMsg === 'string' && optInMsg.includes('PM 工具权限') && optInMsg.includes('完全权限'),
  `dispatcher_only guard must transparently point to user preference toggle, got: ${optInMsg}`
);

const resolvedQa = pkg.resolveQuickQaToolPolicy();
assert(
  resolvedQa.mode === 'read_only' &&
    resolvedQa.guard === null &&
    resolvedQa.restrict.deny?.includes('write') &&
    resolvedQa.restrict.deny?.includes('edit') &&
    resolvedQa.restrict.deny?.includes('pwsh') &&
    !resolvedQa.restrict.deny?.includes('read'),
  `Quick QA policy must preserve authorized read-only boundary without blocking read tools: ${JSON.stringify(resolvedQa)}`
);

// Suite 2: Legacy preferences without pmToolPolicy migrate smoothly to full_access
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
      snap.globalPreferences.pmToolPolicy === 'full_access',
      `Legacy global prefs must migrate pmToolPolicy to full_access, got ${JSON.stringify(snap.globalPreferences)}`
    );
    const leaderA = snap.leaders.find((l) => l.workspaceId === 'ws-a');
    assert(
      leaderA.prefOverrides.isolation === 'shared' && leaderA.prefOverrides.pmToolPolicy === undefined,
      `Legacy project overrides must stay intact without injecting pmToolPolicy override: ${JSON.stringify(leaderA.prefOverrides)}`
    );
  } finally {
    h.cleanup();
  }
}

// Suite 3-7: Full Host lifecycle — default full access, explicit opt-in & live revocation,
// global propagation, Quick Q&A read-only + promote lift, ordinary coding desks, and auto-resume adoption
{
  const h = await createHarness();
  try {
    const snap = (await h.callApi('GET', '/snapshot')).json;
    const pmA = snap.leaders.find((l) => l.workspaceId === 'ws-a');
    const pmB = snap.leaders.find((l) => l.workspaceId === 'ws-b');
    assert(pmA && pmB, 'Expected AlphaApp and BetaApp leaders');

    // Suite 3: Default PM session has ZERO restrict & ZERO guard; all DSH tools are callable
    const ensuredA = (await h.callApi('POST', '/pm/ensure-session', { pmId: pmA.id })).json;
    const ensuredB = (await h.callApi('POST', '/pm/ensure-session', { pmId: pmB.id })).json;
    assert(ensuredA.ok && ensuredA.sessionId, 'Failed to ensure PM A session');
    assert(ensuredB.ok && ensuredB.sessionId, 'Failed to ensure PM B session');

    assert(
      !h.registeredToolRestrictions.has(ensuredA.sessionId),
      'Default PM session MUST have ZERO plugin-layer tools.restrict'
    );

    const fullAccessTools = [
      'cua_run_code',
      'pwsh',
      'read',
      'write',
      'edit',
      'apply_patch',
      'grep',
      'glob',
      'pixel_pm_studio',
      'session_archive',
      'session_control'
    ];
    for (const toolName of fullAccessTools) {
      const check = h.simulateToolCall(ensuredA.sessionId, toolName);
      assert(check.allowed, `Default PM must be allowed to call ${toolName}, got: ${JSON.stringify(check)}`);
    }

    const secA = h.registeredPromptSections.get(ensuredA.sessionId);
    assert(secA && secA.name === 'pixel-pm-leader' && secA.complete === true, 'PM prompt section must still be attached');
    const promptTextDefault = secA.text();
    assert(
      promptTextDefault.includes('完全权限') && !promptTextDefault.includes('绝不亲自执行代码读写'),
      `PM prompt must reflect default full access without unauthorized blanket ban: ${promptTextDefault.slice(0, 300)}`
    );

    // Suite 4: Explicit user opt-in to dispatcher_only immediately rebinds live PM A, then switching back / reset lifts it live
    const optInRes = await h.callApi('POST', '/prefs/set', {
      pmId: pmA.id,
      overrides: { pmToolPolicy: 'dispatcher_only' }
    });
    assert(optInRes.statusCode === 200 && optInRes.json.ok, 'Failed to opt into dispatcher_only');
    assert(
      h.simulateToolCall(ensuredA.sessionId, 'pixel_pm_studio').allowed === true,
      'Opt-in dispatcher_only must still allow pixel_pm_studio'
    );
    for (const restrictedTool of ['cua_run_code', 'pwsh', 'read', 'write']) {
      const res = h.simulateToolCall(ensuredA.sessionId, restrictedTool);
      assert(!res.allowed, `Opt-in dispatcher_only should block ${restrictedTool}`);
    }
    const guardReason = h.registeredToolGuards.get(ensuredA.sessionId)?.({ name: 'cua_run_code' });
    assert(
      typeof guardReason === 'string' && guardReason.includes('PM 工具权限') && guardReason.includes('完全权限'),
      `Opt-in denial must transparently cite user setting, got: ${guardReason}`
    );
    // PM B (not overridden) must remain completely unrestricted!
    assert(
      !h.registeredToolRestrictions.has(ensuredB.sessionId) &&
        h.simulateToolCall(ensuredB.sessionId, 'cua_run_code').allowed &&
        h.simulateToolCall(ensuredB.sessionId, 'pwsh').allowed,
      'Per-project opt-in on AlphaApp MUST NOT restrict BetaApp PM'
    );

    // Switch PM A back to full_access -> live agent immediately regains all tools!
    const backRes = await h.callApi('POST', '/prefs/set', {
      pmId: pmA.id,
      overrides: { pmToolPolicy: 'full_access' }
    });
    assert(backRes.statusCode === 200 && backRes.json.ok, 'Failed to switch back to full_access');
    assert(
      !h.registeredToolRestrictions.has(ensuredA.sessionId),
      'Switching pmToolPolicy back to full_access must immediately remove restrict from live PM agent'
    );
    assert(
      h.simulateToolCall(ensuredA.sessionId, 'cua_run_code').allowed &&
        h.simulateToolCall(ensuredA.sessionId, 'pwsh').allowed &&
        h.simulateToolCall(ensuredA.sessionId, 'write').allowed,
      'Live PM A must immediately be able to call cua_run_code/pwsh/write after switching back'
    );

    // Opt in again, then reset project overrides -> must lift immediately
    await h.callApi('POST', '/prefs/set', { pmId: pmA.id, overrides: { pmToolPolicy: 'dispatcher_only' } });
    assert(!h.simulateToolCall(ensuredA.sessionId, 'cua_run_code').allowed, 'Expected denial after re-opt-in');
    await h.callApi('POST', '/prefs/reset', { pmId: pmA.id });
    assert(
      !h.registeredToolRestrictions.has(ensuredA.sessionId) &&
        h.simulateToolCall(ensuredA.sessionId, 'cua_run_code').allowed &&
        h.simulateToolCall(ensuredA.sessionId, 'pwsh').allowed,
      'POST /prefs/reset must immediately lift opt-in restrict & policy guard back to global default full_access'
    );

    // Suite 5: Global promotion propagates to all live PMs and global revert lifts across all live PMs
    await h.callApi('POST', '/prefs/global', { preferences: { pmToolPolicy: 'dispatcher_only' } });
    assert(
      !h.simulateToolCall(ensuredA.sessionId, 'cua_run_code').allowed &&
        !h.simulateToolCall(ensuredB.sessionId, 'cua_run_code').allowed,
      'Global dispatcher_only must apply to all live PM agents'
    );
    await h.callApi('POST', '/prefs/global', { preferences: { pmToolPolicy: 'full_access' } });
    assert(
      !h.registeredToolRestrictions.has(ensuredA.sessionId) &&
        !h.registeredToolRestrictions.has(ensuredB.sessionId) &&
        h.simulateToolCall(ensuredA.sessionId, 'cua_run_code').allowed &&
        h.simulateToolCall(ensuredB.sessionId, 'cua_run_code').allowed,
      'Reverting global pmToolPolicy to full_access must immediately lift restrictions from all live PM agents'
    );

    // Suite 6: Quick Q&A keeps authorized ADR-0003 read-only boundary, and promote lifts it immediately
    const studioTool = h.getStudioTool();
    assert(studioTool, 'pixel_pm_studio tool must be registered');
    const qaRes = await studioTool.execute({
      action: 'start_quick_qa',
      pmId: pmA.id,
      title: '只读查架构',
      text: '查一下 src/host 的模块划分'
    });
    assert(qaRes.ok && qaRes.sessionId, `start_quick_qa failed: ${JSON.stringify(qaRes)}`);
    assert(
      h.simulateToolCall(qaRes.sessionId, 'read').allowed &&
        h.simulateToolCall(qaRes.sessionId, 'grep').allowed &&
        h.simulateToolCall(qaRes.sessionId, 'glob').allowed,
      'Quick Q&A must allow read/grep/glob tools'
    );
    assert(
      !h.simulateToolCall(qaRes.sessionId, 'write').allowed &&
        !h.simulateToolCall(qaRes.sessionId, 'edit').allowed &&
        !h.simulateToolCall(qaRes.sessionId, 'pwsh').allowed,
      'Quick Q&A must preserve authorized read-only write-tool denial'
    );
    assert(!h.registeredToolGuards.has(qaRes.sessionId), 'Quick Q&A must not register an unauthorized monotonic guard');

    // Promote Quick Q&A to formal coding desk -> MUST lift read-only restriction immediately!
    const promoteRes = await h.callApi('POST', '/quick-qa/promote', { pmId: pmA.id });
    assert(promoteRes.statusCode === 200 && promoteRes.json.ok, `promoteQuickQa failed: ${JSON.stringify(promoteRes)}`);
    assert(
      !h.registeredToolRestrictions.has(qaRes.sessionId) &&
        h.simulateToolCall(qaRes.sessionId, 'write').allowed &&
        h.simulateToolCall(qaRes.sessionId, 'pwsh').allowed &&
        h.simulateToolCall(qaRes.sessionId, 'cua_run_code').allowed,
      'Promoting Quick Q&A to coding desk must immediately lift read-only tool restriction'
    );

    // Suite 7: Ordinary coding desk sessions remain 100% untouched; PM auto-resume adoption preserves default full access
    const deskRes = await studioTool.execute({
      action: 'dispatch_desk',
      pmId: pmB.id,
      title: '普通开发工位',
      text: '实现普通业务功能'
    });
    assert(deskRes.ok && deskRes.sessionId, `dispatch_desk failed: ${JSON.stringify(deskRes)}`);
    assert(
      !h.registeredPromptSections.has(deskRes.sessionId) &&
        !h.registeredToolRestrictions.has(deskRes.sessionId) &&
        !h.registeredToolGuards.has(deskRes.sessionId),
      'Ordinary workspace coding desk MUST NOT receive any PM/QA prompt or tool restrictions'
    );

    h.emitEvent('agent/disposed', { agent: { id: ensuredA.sessionId } });
    assert(!h.registeredPromptSections.has(ensuredA.sessionId), 'Prompt should detach on agent/disposed');
    const adopted = (await h.callApi('POST', '/pm/ensure-session', { pmId: pmA.id })).json;
    assert(adopted.sessionId === ensuredA.sessionId && adopted.created === false, 'Expected in-place PM adoption');
    assert(
      h.registeredPromptSections.has(ensuredA.sessionId) &&
        !h.registeredToolRestrictions.has(ensuredA.sessionId) &&
        h.simulateToolCall(ensuredA.sessionId, 'cua_run_code').allowed &&
        h.simulateToolCall(ensuredA.sessionId, 'pwsh').allowed,
      'Re-adopted PM session must keep default full access without injecting tool restrictions'
    );
  } finally {
    h.cleanup();
  }
}

console.log('[PASS] PM tool policy tests passed (default full_access, legacy migration, opt-in dispatcher_only + live revocation, global propagation, Quick Q&A read-only + promote lift, ordinary desk isolation, auto-resume adoption).');
