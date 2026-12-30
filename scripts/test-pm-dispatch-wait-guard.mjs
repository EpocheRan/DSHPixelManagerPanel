import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM Dispatch Wait Guard Test Failed: ${msg}`);
  }
}

async function createHostHarness({ workspaces = [{ id: 'ws-1', title: 'AlphaRepo' }], failPrompt = false } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-wait-guard-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;

  const listeners = new Map();
  const emitEvent = (event, ...args) => {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      fn(...args);
    }
  };

  const wsEntities = new Map();
  const envDirs = new Map();
  for (const w of workspaces) {
    const dir = path.join(tmpRoot, w.id);
    fs.mkdirSync(dir, { recursive: true });
    envDirs.set(`env-${w.id}`, dir);
    wsEntities.set(w.id, {
      id: w.id,
      defaultEnvironmentId: `env-${w.id}`,
      title: w.title,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: []
    });
  }

  const liveSessions = new Map();
  const sessionEvents = new Map();
  const liveAgents = new Map();
  const agentToolGuards = new Map();
  const agentPromptSections = new Map();
  const agentPreStepListeners = new Map();
  const agentFollowups = new Map();
  const createdWorkerIds = [];
  const promptCalls = [];
  let registeredTool = null;
  let httpHandler = null;
  let nextWorkerIdx = 1;
  let failNextPrompt = failPrompt;

  const makeAgentCtx = (agentId) => ({
    get: (serviceName) => {
      if (serviceName === 'tools') {
        return {
          restrict: () => () => undefined,
          guard: (fn) => {
            agentToolGuards.set(agentId, fn);
            return () => {
              if (agentToolGuards.get(agentId) === fn) agentToolGuards.delete(agentId);
            };
          }
        };
      }
      if (serviceName === 'systemPrompt') {
        return {
          section: (sec) => {
            agentPromptSections.set(agentId, sec);
            return () => {
              if (agentPromptSections.get(agentId) === sec) agentPromptSections.delete(agentId);
            };
          }
        };
      }
      return services.get(serviceName);
    },
    on: (event, fn) => {
      if (event === 'agent/pre-step') {
        agentPreStepListeners.set(agentId, fn);
        return () => {
          if (agentPreStepListeners.get(agentId) === fn) agentPreStepListeners.delete(agentId);
        };
      }
      return () => undefined;
    },
    effect: (fn) => {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => undefined;
    }
  });

  const registerPmAgent = (pmSessionId, wsDir) => {
    const sess = {
      id: pmSessionId,
      header: { id: pmSessionId, cwd: wsDir, origin: 'side' },
      readEvents: async () => sessionEvents.get(pmSessionId) ?? [],
      snapshotEvents: () => sessionEvents.get(pmSessionId) ?? []
    };
    liveSessions.set(pmSessionId, sess);
    const agent = {
      id: pmSessionId,
      session: sess,
      status: 'idle',
      ctx: makeAgentCtx(pmSessionId),
      followup: (msg) => {
        const list = agentFollowups.get(pmSessionId) ?? [];
        list.push(msg);
        agentFollowups.set(pmSessionId, list);
      }
    };
    liveAgents.set(pmSessionId, agent);
    emitEvent('agent/created', { agent });
    return { sess, agent };
  };

  const services = new Map();
  services.set('workspaceRegistry', {
    environments: { mainDirectory: (envId) => envDirs.get(envId) ?? tmpRoot },
    list: () => [...wsEntities.values()],
    get: (id) => wsEntities.get(id),
    resolveBySession: (sid) => [...wsEntities.values()].find((w) => w.sessionIds.includes(sid)),
    archiveSession: async () => undefined,
    unarchiveSession: async () => undefined
  });

  services.set('sessions', {
    get: (id) => liveSessions.get(id),
    list: () => [...liveSessions.values()],
    flush: async () => true
  });

  services.set('agents', {
    get: (id) => liveAgents.get(id),
    list: () => [...liveAgents.values()],
    create: async ({ sessionId, meta } = {}) => {
      const id = sessionId ?? `agent-${nextWorkerIdx++}`;
      const { agent } = registerPmAgent(id, meta?.cwd ?? tmpRoot);
      return { agent, dispose: async () => undefined };
    }
  });

  services.set('sessionController', {
    list: async () => ({ items: [] }),
    create: async ({ workspaceId, cwd } = {}) => {
      const sid = `worker-${nextWorkerIdx++}`;
      createdWorkerIds.push(sid);
      const ws = workspaceId ? wsEntities.get(workspaceId) : [...wsEntities.values()][0];
      if (ws) ws.sessionIds.push(sid);
      const sess = {
        id: sid,
        header: { id: sid, cwd: cwd ?? envDirs.get(ws?.defaultEnvironmentId ?? '') ?? tmpRoot },
        readEvents: async () => sessionEvents.get(sid) ?? [],
        snapshotEvents: () => sessionEvents.get(sid) ?? []
      };
      liveSessions.set(sid, sess);
      sessionEvents.set(sid, []);
      return { sessionId: sid };
    },
    rename: async () => ({ ok: true }),
    prompt: async (req) => {
      if (failNextPrompt) {
        throw new Error('simulated prompt delivery error');
      }
      promptCalls.push(req);
      emitEvent('api-session/status', req.sessionId, true);
      return { accepted: true };
    }
  });

  services.set('webServer', {
    register: (route) => {
      httpHandler = route.handler;
      return () => undefined;
    }
  });

  services.set('tools', {
    register: (def) => {
      registeredTool = def;
      return () => undefined;
    }
  });

  const effectDisposers = [];
  const ctx = {
    get: (name) => services.get(name),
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
      effectDisposers.push(fnDispose);
      return fnDispose;
    }
  };

  const hostMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);
  hostMod.apply(ctx);
  assert(registeredTool && registeredTool.name === 'pixel_pm_studio', 'pixel_pm_studio tool must register');
  assert(
    typeof registeredTool.isConcurrencySafe === 'function' && registeredTool.isConcurrencySafe({}) === false,
    'pixel_pm_studio MUST declare isConcurrencySafe() === false for serial batch enforcement'
  );

  const callHttp = async (method, subPath, payload) => {
    let statusCode = 200;
    let body = '';
    const chunks = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload), 'utf8')];
    const req = {
      method,
      url: `/api/pixel-office-pm${subPath}`,
      on: () => undefined,
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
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
    await httpHandler(req, res);
    return { status: statusCode, json: body ? JSON.parse(body) : null };
  };

  const snapInit = await callHttp('GET', '/snapshot');
  const storeMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'storage', 'pm-store.js')).href);
  const store = new storeMod.PmStore();

  const pmByWs = new Map();
  for (const leader of snapInit.json.leaders) {
    const pmSessionId = `pm-sess-${leader.workspaceId}`;
    store.setPmSessionId(leader.archiveId, pmSessionId);
    // Use shared isolation policy in test harness to focus strictly on wait-guard behavior (no real git repos needed)
    store.writePrefOverrides(leader.archiveId, { isolation: 'shared' });
    registerPmAgent(pmSessionId, leader.workspacePath);
    pmByWs.set(leader.workspaceId, {
      pmId: leader.id,
      archiveId: leader.archiveId,
      pmSessionId
    });
  }

  // Helper simulating DSH tools pipeline: runs agentTools.guard BEFORE tool.execute!
  const invokeAsPm = async (wsId, args, { bypassGuard = false } = {}) => {
    const pm = pmByWs.get(wsId);
    const guard = agentToolGuards.get(pm.pmSessionId);
    assert(typeof guard === 'function', `PM tools.guard must be registered for ${pm.pmSessionId}`);
    if (!bypassGuard) {
      const guardResult = guard({
        name: 'pixel_pm_studio',
        arguments: args,
        agent: { id: pm.pmSessionId }
      });
      if (guardResult !== undefined) {
        return { deniedByGuard: true, guardResult };
      }
    }
    const execResult = await registeredTool.execute(args, { agent: { id: pm.pmSessionId } });
    return { deniedByGuard: false, execResult };
  };

  const startPmTurn = (wsId, turn, trigger = 'user') => {
    const pm = pmByWs.get(wsId);
    const sess = liveSessions.get(pm.pmSessionId);
    emitEvent('session/event', sess, { type: 'turn/start', data: { turn } });
    emitEvent('agent/inbox/claimed', {
      agent: { id: pm.pmSessionId },
      turn,
      message: { source: { kind: trigger === 'auto_return' ? 'pixel-pm-worker-settled' : 'user' } }
    });
  };

  const endPmTurn = (wsId, turn) => {
    const pm = pmByWs.get(wsId);
    const sess = liveSessions.get(pm.pmSessionId);
    emitEvent('session/event', sess, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
    emitEvent('agent/status', { agent: { id: pm.pmSessionId }, status: 'idle' });
  };

  const finishWorker = async (workerSessionId, assistantText, seq = 10) => {
    sessionEvents.set(workerSessionId, [
      {
        type: 'assistant/message',
        seq,
        data: { message: { content: [{ type: 'text', text: assistantText }] } }
      }
    ]);
    emitEvent('api-session/status', workerSessionId, false);
    await new Promise((r) => setTimeout(r, 30));
  };

  return {
    pmByWs,
    store,
    tool: registeredTool,
    liveSessions,
    agentToolGuards,
    agentPromptSections,
    agentPreStepListeners,
    agentFollowups,
    createdWorkerIds,
    promptCalls,
    emitEvent,
    callHttp,
    invokeAsPm,
    startPmTurn,
    endPmTurn,
    finishWorker,
    setFailNextPrompt: (v) => {
      failNextPrompt = v;
    },
    cleanup: () => {
      for (const dispose of effectDisposers) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
      if (prevDshHome === undefined) delete process.env['DSH_HOME'];
      else process.env['DSH_HOME'] = prevDshHome;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  };
}

async function run() {
  // =========================================================================
  // Suite 1: Non-dispatch turns unaffected; same-turn post-dispatch hard seal
  //          (dispatch_desk / followup_desk / start_quick_qa) + runaway fuse
  // =========================================================================
  {
    const h = await createHostHarness({
      workspaces: [
        { id: 'ws-1', title: 'AlphaRepo' },
        { id: 'ws-2', title: 'BetaRepo' }
      ]
    });
    try {
      const pm1 = h.pmByWs.get('ws-1');
      const pm2 = h.pmByWs.get('ws-2');

      // 1a. Non-dispatch turn: default full_access PM allows non-pixel_pm_studio tools (cua_run_code/pwsh/etc.) AND pixel_pm_studio
      const guard1 = h.agentToolGuards.get(pm1.pmSessionId);
      assert(
        guard1({ name: 'cua_run_code' }) === undefined && guard1({ name: 'pwsh' }) === undefined,
        'Default full_access PM must allow non-pixel_pm_studio tools before dispatch'
      );
      assert(guard1({ name: 'pixel_pm_studio' }) === undefined, 'Bare pixel_pm_studio check before dispatch must pass');

      h.startPmTurn('ws-1', 1, 'user');
      const preSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(!preSnap.deniedByGuard && preSnap.execResult.scope === 'workspace', 'Non-dispatch snapshot must work');
      const preRead = await h.invokeAsPm('ws-1', { action: 'read_file', pmId: pm1.pmId, fileName: 'memory.md' });
      assert(!preRead.deniedByGuard && preRead.execResult.fileName === 'memory.md', 'Non-dispatch read_file must work');
      const preWrite = await h.invokeAsPm('ws-1', {
        action: 'write_file',
        pmId: pm1.pmId,
        fileName: 'memory.md',
        content: '# Baseline Memory\n'
      });
      assert(!preWrite.deniedByGuard && preWrite.execResult.ok === true, 'Non-dispatch write_file must work');
      h.endPmTurn('ws-1', 1);

      // 1b. Dispatch turn: dispatch_desk succeeds -> seals Turn 2 -> ALL subsequent tool calls denied BEFORE execution!
      h.startPmTurn('ws-1', 2, 'user');
      const d1 = await h.invokeAsPm('ws-1', {
        action: 'dispatch_desk',
        pmId: pm1.pmId,
        title: '修登录Bug',
        text: '修复登录鉴权失效问题'
      });
      assert(
        !d1.deniedByGuard &&
          d1.execResult.ok === true &&
          d1.execResult.turnSealed === true &&
          d1.execResult.awaitingReturn === true &&
          d1.execResult.awaitingSessionId === d1.execResult.sessionId &&
          Array.isArray(d1.execResult.awaitingSessions) &&
          d1.execResult.awaitingSessions.length === 1,
        `dispatch_desk must return observable awaiting fields: ${JSON.stringify(d1)}`
      );
      const w1 = d1.execResult.sessionId;
      const workerCountAfterW1 = h.createdWorkerIds.length;
      const promptCountAfterW1 = h.promptCalls.length;

      // Immediate snapshot via tools.guard -> HARD DENIED
      const pollSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(
        pollSnap.deniedByGuard &&
          pollSnap.guardResult?.info?.code === 'PM_TURN_DISPATCH_SEALED' &&
          pollSnap.guardResult.reason.includes(w1.slice(0, 8)),
        `Immediate post-dispatch snapshot must be hard-denied by guard: ${JSON.stringify(pollSnap)}`
      );

      // Immediate snapshot with scope: 'all' & missing pmId -> STILL HARD DENIED (cannot bypass!)
      const pollGlobalSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', scope: 'all' });
      assert(
        pollGlobalSnap.deniedByGuard && pollGlobalSnap.guardResult?.info?.code === 'PM_TURN_DISPATCH_SEALED',
        `Post-dispatch scope=all snapshot must be denied: ${JSON.stringify(pollGlobalSnap)}`
      );

      // Immediate read_file / write_file / second dispatch_desk -> ALL HARD DENIED (zero side effects!)
      const pollRead = await h.invokeAsPm('ws-1', { action: 'read_file', pmId: pm1.pmId, fileName: 'memory.md' });
      assert(pollRead.deniedByGuard && pollRead.guardResult?.info?.code === 'PM_TURN_DISPATCH_SEALED', 'Same-turn read_file must be denied');

      // Also verify defensive guard inside tool.execute when bypassing agentTools.guard!
      const defWrite = await h.invokeAsPm(
        'ws-1',
        { action: 'write_file', pmId: pm1.pmId, fileName: 'memory.md', content: 'SHOULD_NOT_WRITE' },
        { bypassGuard: true }
      );
      assert(
        !defWrite.deniedByGuard &&
          defWrite.execResult.ok === false &&
          defWrite.execResult.blocked === true &&
          defWrite.execResult.code === 'PM_TURN_DISPATCH_SEALED' &&
          defWrite.execResult.awaitingSessionIds.includes(w1),
        `Defensive execute guard must block write_file: ${JSON.stringify(defWrite)}`
      );
      assert(
        !h.store.readManagedFile(pm1.archiveId, 'memory.md').includes('SHOULD_NOT_WRITE'),
        'Denied write_file MUST NOT actually mutate memory.md!'
      );

      // Same-turn DUPLICATE dispatch_desk -> HARD DENIED (zero side effects!)
      const defRedispatch = await h.invokeAsPm(
        'ws-1',
        { action: 'dispatch_desk', pmId: pm1.pmId, title: '修登录Bug', text: '修复登录鉴权失效问题' },
        { bypassGuard: true }
      );
      assert(
        defRedispatch.execResult.ok === false &&
          defRedispatch.execResult.blocked === true &&
          defRedispatch.execResult.code === 'PM_DUPLICATE_AWAITING_DISPATCH',
        `Same-turn duplicate dispatch_desk must be hard-denied: ${JSON.stringify(defRedispatch)}`
      );
      assert(
        h.createdWorkerIds.length === workerCountAfterW1 && h.promptCalls.length === promptCountAfterW1,
        'Denied same-turn duplicate dispatch MUST NOT create or prompt any worker session'
      );

      // Same-turn DISTINCT parallel start_quick_qa -> ALLOWED (multi-task fan-out!)
      const parallelQa = await h.invokeAsPm('ws-1', {
        action: 'start_quick_qa',
        pmId: pm1.pmId,
        title: '并发调研',
        text: '同步排查登录日志位置'
      });
      assert(
        !parallelQa.deniedByGuard &&
          parallelQa.execResult.ok === true &&
          parallelQa.execResult.awaitingSessions.length === 2,
        `Same-turn distinct parallel start_quick_qa must be allowed: ${JSON.stringify(parallelQa)}`
      );
      // Cleanly close the extra parallel QA via HTTP /quick-qa/close -> unlocks waitGuard so subsequent suites see w1 only
      const closeRes = await h.callHttp('POST', '/quick-qa/close', {
        pmId: pm1.pmId,
        sessionId: parallelQa.execResult.sessionId
      });
      assert(closeRes.status === 200 && closeRes.json.ok === true, `Closing parallel QA failed: ${JSON.stringify(closeRes)}`);

      // Runaway-loop safety fuse via agent/pre-step (blockedCount >= 3 -> reject extra step!)
      const preStepFn = h.agentPreStepListeners.get(pm1.pmSessionId);
      assert(typeof preStepFn === 'function', 'PM agent/pre-step runaway fuse listener must be attached');
      const preStepDecision = await preStepFn({ turn: 2, step: 3, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
      assert(preStepDecision?.kind === 'reject', `Expected runaway sealed turn pre-step reject, got: ${JSON.stringify(preStepDecision)}`);

      // Cross-workspace PM (ws-2) MUST be completely unaffected!
      h.startPmTurn('ws-2', 1, 'user');
      const ws2Snap = await h.invokeAsPm('ws-2', { action: 'snapshot', pmId: pm2.pmId });
      assert(!ws2Snap.deniedByGuard && ws2Snap.execResult.workspaceName === 'BetaRepo', 'Other workspace PM must not be affected');
      h.endPmTurn('ws-2', 1);

      h.endPmTurn('ws-1', 2);

      // =========================================================================
      // Suite 2: Waiting period across turns (user asks progress -> polling denied,
      //          prompt + snapshot + guard API observable, duplicate dispatch denied,
      //          genuinely NEW user task ALLOWED -> multi-task parallel!)
      // =========================================================================
      h.startPmTurn('ws-1', 3, 'user');

      // System prompt dynamic context & HTTP snapshot & guard/status must expose awaiting session W1
      const promptText = h.agentPromptSections.get(pm1.pmSessionId).text();
      assert(promptText.includes(w1) && promptText.includes('当前等待自动回传'), 'PM system prompt must show awaiting session W1');

      const httpSnap = await h.callHttp('GET', '/snapshot');
      const leader1 = httpSnap.json.leaders.find((l) => l.id === pm1.pmId);
      assert(
        Array.isArray(leader1.awaitingDispatches) &&
          leader1.awaitingDispatches.length === 1 &&
          leader1.awaitingDispatches[0].sessionId === w1,
        `PmLeader.awaitingDispatches must expose W1: ${JSON.stringify(leader1.awaitingDispatches)}`
      );
      const guardStatus = await h.callHttp('GET', `/guard/status?pmId=${pm1.pmId}`);
      assert(
        guardStatus.status === 200 &&
          guardStatus.json.awaitingDispatches.length === 1 &&
          guardStatus.json.recentLogs.some((e) => e.event === 'tool_denied' && e.code === 'PM_TURN_DISPATCH_SEALED'),
        `Guard status endpoint must expose awaiting + logs: ${JSON.stringify(guardStatus.json)}`
      );

      // User asks "怎么还在 loading?" -> PM attempts snapshot / read_file -> DENIED with PM_AWAITING_WORKER_RETURN
      const waitSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(
        waitSnap.deniedByGuard &&
          waitSnap.guardResult?.info?.code === 'PM_AWAITING_WORKER_RETURN' &&
          waitSnap.guardResult.reason.includes(w1.slice(0, 8)),
        `Waiting-period snapshot must be denied: ${JSON.stringify(waitSnap)}`
      );
      const waitRead = await h.invokeAsPm('ws-1', { action: 'read_file', pmId: pm1.pmId, fileName: 'project.md' });
      assert(
        waitRead.deniedByGuard && waitRead.guardResult?.info?.code === 'PM_AWAITING_WORKER_RETURN',
        'Waiting-period read_file must be denied'
      );

      // Duplicate dispatch anti-fool check: identical task text while W1 still awaiting -> PM_DUPLICATE_AWAITING_DISPATCH
      const dupDispatch = await h.invokeAsPm('ws-1', {
        action: 'dispatch_desk',
        pmId: pm1.pmId,
        title: '修登录Bug',
        text: '修复登录鉴权失效问题'
      });
      assert(
        dupDispatch.deniedByGuard && dupDispatch.guardResult?.info?.code === 'PM_DUPLICATE_AWAITING_DISPATCH',
        `Duplicate awaiting dispatch must be blocked: ${JSON.stringify(dupDispatch)}`
      );

      // User sends genuinely NEW task -> ALLOWED! Spawns W2 (quick_qa) and seals Turn 3!
      const d2 = await h.invokeAsPm('ws-1', {
        action: 'start_quick_qa',
        pmId: pm1.pmId,
        title: '查缓存机制',
        text: '帮我查一下缓存失效策略是什么'
      });
      assert(
        !d2.deniedByGuard &&
          d2.execResult.ok === true &&
          d2.execResult.turnSealed === true &&
          d2.execResult.awaitingSessions.length === 2,
        `New user start_quick_qa must succeed during W1 wait and seal Turn 3: ${JSON.stringify(d2)}`
      );
      const w2 = d2.execResult.sessionId;

      // Immediately after start_quick_qa in same turn -> sealed!
      const afterQaSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(
        afterQaSnap.deniedByGuard && afterQaSnap.guardResult?.info?.code === 'PM_TURN_DISPATCH_SEALED',
        'Same-turn snapshot after start_quick_qa must be denied'
      );
      h.endPmTurn('ws-1', 3);

      // =========================================================================
      // Suite 3: Multi-task parallel precise unlock (W1 returns -> W2 STILL locked;
      //          W2 returns -> fully unlocked!) + followup_desk sealing
      // =========================================================================
      await h.finishWorker(w1, '登录鉴权 Bug 已修复并通过单测。', 10);
      const followupsAfterW1 = h.agentFollowups.get(pm1.pmSessionId) ?? [];
      assert(
        followupsAfterW1.length === 1 && followupsAfterW1[0].content[0].text.includes('登录鉴权 Bug 已修复'),
        'W1 completion must trigger auto-return followup to PM'
      );

      // Enter auto_return summary turn for W1: W2 is STILL awaiting -> snapshot MUST stay denied (only naming W2)!
      h.startPmTurn('ws-1', 4, 'auto_return');
      const midWaitSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(
        midWaitSnap.deniedByGuard &&
          midWaitSnap.guardResult?.info?.code === 'PM_AWAITING_WORKER_RETURN' &&
          midWaitSnap.guardResult.reason.includes(w2.slice(0, 8)) &&
          !midWaitSnap.guardResult.reason.includes(w1.slice(0, 8)),
        `After W1 completes, W2 must stay awaiting without premature unlock: ${JSON.stringify(midWaitSnap)}`
      );
      // Recording long-term fact via write_file during non-sealed auto_return turn remains allowed
      const midWrite = await h.invokeAsPm('ws-1', {
        action: 'write_file',
        pmId: pm1.pmId,
        fileName: 'project.md',
        content: '# Updated after W1\n'
      });
      assert(!midWrite.deniedByGuard && midWrite.execResult.ok === true, 'Non-sealed write_file during auto_return must stay allowed');
      h.endPmTurn('ws-1', 4);

      // Now W2 finishes -> BOTH unlocked -> normal snapshot/read_file fully restored!
      await h.finishWorker(w2, '缓存采用 TTL 5 分钟策略。', 11);
      h.startPmTurn('ws-1', 5, 'user');
      const unlockedSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(!unlockedSnap.deniedByGuard && unlockedSnap.execResult.scope === 'workspace', 'Snapshot must unlock once all awaited sessions return');
      const unlockedRead = await h.invokeAsPm('ws-1', { action: 'read_file', pmId: pm1.pmId, fileName: 'project.md' });
      assert(!unlockedRead.deniedByGuard && unlockedRead.execResult.content.includes('Updated after W1'), 'read_file must unlock once all awaited sessions return');

      // Test followup_desk sealing + unlock via api-session/error
      const f1 = await h.invokeAsPm('ws-1', {
        action: 'followup_desk',
        pmId: pm1.pmId,
        sessionId: w1,
        text: '顺便补一条边界回归测试'
      });
      assert(!f1.deniedByGuard && f1.execResult.ok === true && f1.execResult.turnSealed === true, 'followup_desk must succeed and seal turn');
      const afterFollowupSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(
        afterFollowupSnap.deniedByGuard && afterFollowupSnap.guardResult?.info?.code === 'PM_TURN_DISPATCH_SEALED',
        'Same-turn snapshot after followup_desk must be denied'
      );
      h.endPmTurn('ws-1', 5);

      // Worker enters error -> unlocks automatically & notifies PM!
      h.emitEvent('api-session/error', w1, 'LLM upstream timeout');
      await new Promise((r) => setTimeout(r, 30));
      h.startPmTurn('ws-1', 6, 'user');
      const afterErrSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(!afterErrSnap.deniedByGuard && afterErrSnap.execResult.scope === 'workspace', 'api-session/error must unlock awaiting state');
      h.endPmTurn('ws-1', 6);

      // =========================================================================
      // Suite 4: Dispatch failure does NOT seal turn or lock waiting;
      //          aborted worker turn/end & session removal unlock cleanly
      // =========================================================================
      h.startPmTurn('ws-1', 7, 'user');
      h.setFailNextPrompt(true);
      const failedDispatch = await h.invokeAsPm('ws-1', {
        action: 'dispatch_desk',
        pmId: pm1.pmId,
        title: '必然失败派发',
        text: '模拟发送失败'
      });
      assert(!failedDispatch.deniedByGuard && failedDispatch.execResult.ok === false, 'Simulated dispatch failure must return ok: false');
      // Turn MUST NOT be sealed and awaiting MUST stay empty!
      const afterFailSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(!afterFailSnap.deniedByGuard && afterFailSnap.execResult.scope === 'workspace', 'Failed dispatch must NOT seal turn or block snapshot');
      h.setFailNextPrompt(false);

      // Dispatch W3 then abort its turn via session/event(turn/end reason=aborted) -> unlocks!
      const d3 = await h.invokeAsPm('ws-1', {
        action: 'dispatch_desk',
        pmId: pm1.pmId,
        title: '会被中止的任务',
        text: '执行到一半被中止'
      });
      assert(!d3.deniedByGuard && d3.execResult.ok === true, 'W3 dispatch must succeed');
      const w3 = d3.execResult.sessionId;
      h.endPmTurn('ws-1', 7);

      h.emitEvent('session/event', h.liveSessions.get(w3), {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'aborted' } }
      });
      await new Promise((r) => setTimeout(r, 30));
      h.startPmTurn('ws-1', 8, 'user');
      const afterAbortSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(!afterAbortSnap.deniedByGuard && afterAbortSnap.execResult.scope === 'workspace', 'Aborted worker turn/end must unlock awaiting state');

      // Dispatch W4 then remove session -> unlocks!
      const d4 = await h.invokeAsPm('ws-1', {
        action: 'dispatch_desk',
        pmId: pm1.pmId,
        title: '会被删除的会话',
        text: '马上会被移除'
      });
      const w4 = d4.execResult.sessionId;
      h.endPmTurn('ws-1', 8);

      h.emitEvent('api-session/removed', w4);
      h.startPmTurn('ws-1', 9, 'user');
      const afterRemovedSnap = await h.invokeAsPm('ws-1', { action: 'snapshot', pmId: pm1.pmId });
      assert(!afterRemovedSnap.deniedByGuard && afterRemovedSnap.execResult.scope === 'workspace', 'api-session/removed must unlock awaiting state');
      h.endPmTurn('ws-1', 9);

      console.log('[PASS] Suites 1-4: Host integration (non-dispatch, same-turn seal, waiting poll block, multi-task parallel, cross-ws, error/abort/remove/failure unlock)');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // Suite 5: Deterministic Timeout, Stale Non-Running Cleanup & Restart Recovery
  // =========================================================================
  {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-wait-clock-'));
    const prevDshHome = process.env['DSH_HOME'];
    process.env['DSH_HOME'] = tmpRoot;
    try {
      const storeMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'storage', 'pm-store.js')).href);
      const guardMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'pm-dispatch-wait-guard.js')).href);
      const store = new storeMod.PmStore();
      const wsDir = path.join(tmpRoot, 'repo');
      fs.mkdirSync(wsDir, { recursive: true });
      const bundle = store.ensureProjectArchive({
        workspaceId: 'ws-clock',
        name: 'ClockRepo',
        path: wsDir
      });
      const archiveId = bundle.meta.archiveId;
      const pmId = 'pm-ws-clock';

      let nowMs = Date.parse('2026-12-29T10:00:00.000Z');
      const guard = new guardMod.PmDispatchWaitGuard(store, {
        now: () => nowMs,
        awaitingTimeoutMs: 10_000,
        staleNonRunningGraceMs: 3_000
      });

      // 5a. Timeout auto-unlocks even if session appears running
      store.trackDispatchedSession(archiveId, 'w-timeout', 'desk', '超时任务');
      guard.recordDispatchSuccess({
        archiveId,
        pmId,
        sessionId: 'w-timeout',
        kind: 'desk',
        action: 'dispatch_desk',
        title: '超时任务',
        sealTurn: false
      });
      assert(
        !guard.evaluateToolCall({
          archiveId,
          pmId,
          toolName: 'pixel_pm_studio',
          action: 'snapshot',
          isPmAgentCaller: true,
          isSessionLiveRunning: () => true
        }).allowed,
        'Before timeout, snapshot must be blocked'
      );

      nowMs += 10_001;
      const afterTimeout = guard.evaluateToolCall({
        archiveId,
        pmId,
        toolName: 'pixel_pm_studio',
        action: 'snapshot',
        isPmAgentCaller: true,
        isSessionLiveRunning: () => true
      });
      assert(afterTimeout.allowed === true, 'Past awaitingTimeoutMs, snapshot MUST auto-unlock');
      assert(
        store.getMetaByArchiveId(archiveId).dispatchedSessions['w-timeout'].awaitingReport === false,
        'Timeout cleanup must clear persisted awaitingReport'
      );

      // 5b. Stale non-running session unlocks after staleNonRunningGraceMs
      store.trackDispatchedSession(archiveId, 'w-stale', 'desk', '静默掉线任务');
      guard.recordDispatchSuccess({
        archiveId,
        pmId,
        sessionId: 'w-stale',
        kind: 'desk',
        action: 'dispatch_desk',
        title: '静默掉线任务',
        sealTurn: false
      });
      nowMs += 3_500;
      const afterStale = guard.evaluateToolCall({
        archiveId,
        pmId,
        toolName: 'pixel_pm_studio',
        action: 'snapshot',
        isPmAgentCaller: true,
        isSessionLiveRunning: () => false
      });
      assert(afterStale.allowed === true, 'Non-running stale worker past grace period must auto-unlock');

      // 5c. Host restart recovery: reconcileFromStore keeps live running session & clears dead session
      store.trackDispatchedSession(archiveId, 'w-live-after-restart', 'desk', '重启后仍在跑');
      store.trackDispatchedSession(archiveId, 'w-dead-after-restart', 'qa', '重启后已死');
      // Adjust dispatchedAt to match virtual clock nowMs
      const metaBeforeRestart = store.getMetaByArchiveId(archiveId);
      store.saveMeta({
        ...metaBeforeRestart,
        dispatchedSessions: {
          'w-live-after-restart': {
            ...metaBeforeRestart.dispatchedSessions['w-live-after-restart'],
            dispatchedAt: new Date(nowMs).toISOString()
          },
          'w-dead-after-restart': {
            ...metaBeforeRestart.dispatchedSessions['w-dead-after-restart'],
            dispatchedAt: new Date(nowMs).toISOString()
          }
        }
      });

      const restartedGuard = new guardMod.PmDispatchWaitGuard(store, {
        now: () => nowMs + 1000,
        awaitingTimeoutMs: 10_000,
        staleNonRunningGraceMs: 3_000
      });
      restartedGuard.reconcileFromStore((sid) => sid === 'w-live-after-restart');

      const awaitingAfterRestart = restartedGuard.listAwaiting(archiveId);
      assert(
        awaitingAfterRestart.length === 1 && awaitingAfterRestart[0].sessionId === 'w-live-after-restart',
        `Restart reconcile must keep only live running session, got: ${JSON.stringify(awaitingAfterRestart)}`
      );
      assert(
        store.getMetaByArchiveId(archiveId).dispatchedSessions['w-dead-after-restart'].awaitingReport === false,
        'Restart reconcile must clear dead session awaitingReport in meta.json'
      );
      const pollAfterRestart = restartedGuard.evaluateToolCall({
        archiveId,
        pmId,
        toolName: 'pixel_pm_studio',
        action: 'snapshot',
        isPmAgentCaller: true,
        isSessionLiveRunning: (sid) => sid === 'w-live-after-restart'
      });
      assert(
        !pollAfterRestart.allowed &&
          pollAfterRestart.code === 'PM_AWAITING_WORKER_RETURN' &&
          pollAfterRestart.awaitingSessionIds.length === 1 &&
          pollAfterRestart.awaitingSessionIds[0] === 'w-live-after-restart',
        'Hydrated live session after restart must keep blocking polling until settled'
      );

      console.log('[PASS] Suite 5: Deterministic timeout, stale non-running cleanup, and restart recovery');
    } finally {
      if (prevDshHome === undefined) delete process.env['DSH_HOME'];
      else process.env['DSH_HOME'] = prevDshHome;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  console.log('\n[PASS] All PM Dispatch Wait Guard engine tests passed.');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
