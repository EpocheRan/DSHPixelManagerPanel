import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = await import(pathToFileURL(path.join(ROOT, 'dist', 'index.js')).href);

// ============================================================================
// 1. Default Silent Branch Policy & Direct Override Policy (cc_only)
// ============================================================================
{
  assert.equal(pkg.DEFAULT_GLOBAL_PREFERENCES.mergePolicy, 'auto_green', 'Default mergePolicy must be auto_green');
  assert.equal(
    pkg.DEFAULT_GLOBAL_PREFERENCES.directOverrideNotify,
    'cc_only',
    'Default directOverrideNotify must be cc_only'
  );
  assert.equal(pkg.DEFAULT_GLOBAL_PREFERENCES.maxConcurrentDesks, 6, 'Default maxConcurrentDesks must be 6');
  console.log('[PASS] 1. Default SilentBranchPipeline (auto_green) & directOverrideNotify (cc_only) verified');
}

// ============================================================================
// 2. ResourceGovernor: Serial Merge Lock, Priority Dispatch Queue & Token Budget
// ============================================================================
{
  const gov = new pkg.ResourceGovernor();
  const order = [];
  let inFlight = 0;
  let maxObservedOverlap = 0;

  await Promise.all([
    gov.withBranchMergeLock('arch-1', async () => {
      inFlight += 1;
      maxObservedOverlap = Math.max(maxObservedOverlap, inFlight);
      order.push('merge-1-start');
      await new Promise((r) => setTimeout(r, 25));
      order.push('merge-1-end');
      inFlight -= 1;
    }),
    gov.withBranchMergeLock('arch-1', async () => {
      inFlight += 1;
      maxObservedOverlap = Math.max(maxObservedOverlap, inFlight);
      order.push('merge-2-start');
      await new Promise((r) => setTimeout(r, 10));
      order.push('merge-2-end');
      inFlight -= 1;
    }),
    gov.withBranchMergeLock('arch-1', async () => {
      inFlight += 1;
      maxObservedOverlap = Math.max(maxObservedOverlap, inFlight);
      order.push('merge-3-start');
      order.push('merge-3-end');
      inFlight -= 1;
    })
  ]);

  assert.equal(maxObservedOverlap, 1, 'Branch merge lock must serialize all concurrent merges per archive');
  assert.deepEqual(order, [
    'merge-1-start',
    'merge-1-end',
    'merge-2-start',
    'merge-2-end',
    'merge-3-start',
    'merge-3-end'
  ]);
  assert.equal(gov.getActiveMergeLockCount('arch-1'), 0, 'Merge lock count must return to 0 after completion');

  // Priority dispatch queue: p0_rescue jumps ahead of p2_background under cap=1
  const queueOrder = [];
  let releaseBlocker;
  const blocker = new Promise((r) => {
    releaseBlocker = r;
  });
  const pBlocker = gov.scheduleWithConcurrency('arch-q', 'p1_task', 1, async () => {
    queueOrder.push('blocker');
    await blocker;
  });
  await new Promise((r) => setTimeout(r, 10));
  const pBg = gov.scheduleWithConcurrency('arch-q', 'p2_background', 1, async () => {
    queueOrder.push('p2_bg');
  });
  const pRescue = gov.scheduleWithConcurrency('arch-q', 'p0_rescue', 1, async () => {
    queueOrder.push('p0_rescue');
  });
  assert.equal(gov.getQueuedDispatchCount('arch-q'), 2, 'Two dispatches should be queued under cap=1');
  releaseBlocker();
  await Promise.all([pBlocker, pBg, pRescue]);
  assert.deepEqual(queueOrder, ['blocker', 'p0_rescue', 'p2_bg'], 'p0_rescue must run before p2_background');

  // User direct override lock
  gov.markUserDirectActive('arch-1', 'sess-w1');
  assert.equal(gov.isUserDirectActive('arch-1', 'sess-w1'), true);
  assert.equal(gov.countUserDirectActive('arch-1'), 1);
  gov.clearUserDirectActive('arch-1', 'sess-w1');
  assert.equal(gov.isUserDirectActive('arch-1', 'sess-w1'), false);

  // Per-turn detail read budget (max 1 per messageId per turn)
  assert.equal(gov.tryConsumeDetailReadBudget('arch-1', 'turn-1', 'msg_1'), true);
  assert.equal(gov.tryConsumeDetailReadBudget('arch-1', 'turn-1', 'msg_1'), false);
  assert.equal(gov.tryConsumeDetailReadBudget('arch-1', 'turn-2', 'msg_1'), true);

  console.log('[PASS] 2. ResourceGovernor serial merge lock, priority queue, user-direct lock & token budget verified');
}

// ============================================================================
// 3. MessageEngine: 4s Coalescing, cc_only Direct Chat, 3-State ACK & Whitelist
// ============================================================================
{
  const gov = new pkg.ResourceGovernor();
  const wakeBatches = [];
  const persistedRevs = [];
  let failNextWake = false;

  const engine = new pkg.MessageEngine({
    resourceGovernor: gov,
    coalesceWindowMs: 40,
    persistConsumedRev: (archiveId, rev) => persistedRevs.push({ archiveId, rev }),
    onWakePm: async (batch) => {
      if (failNextWake) {
        failNextWake = false;
        return false;
      }
      wakeBatches.push(batch);
      return true;
    }
  });

  // 3A. 3 PM-dispatched workers settle within coalesce window -> 1 single compact batch wakeup
  const m1 = engine.ingest({
    archiveId: 'arch-1',
    workspaceId: 'ws-1',
    topic: 'worker_done',
    origin: 'pm_dispatched',
    sessionId: 'sess-a',
    title: '实现登录接口',
    summary: '已完成 JWT 登录接口并补齐单测',
    detailText: 'A'.repeat(1500),
    deliverableNames: ['auth.ts']
  });
  const m2 = engine.ingest({
    archiveId: 'arch-1',
    workspaceId: 'ws-1',
    topic: 'worker_done',
    origin: 'pm_dispatched',
    sessionId: 'sess-b',
    title: '修复导航样式',
    summary: '已修复移动端顶栏换行溢出',
    detailText: 'B'.repeat(1200)
  });
  const m3 = engine.ingest({
    archiveId: 'arch-1',
    workspaceId: 'ws-1',
    topic: 'qa_done',
    origin: 'pm_dispatched',
    sessionId: 'sess-c',
    title: '调研缓存方案',
    summary: '建议优先使用进程内 LRU 缓存'
  });

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(wakeBatches.length, 1, '3 workers finishing within coalesce window must produce 1 batched wakeup');
  assert.equal(wakeBatches[0].envelopes.length, 3);
  assert(
    wakeBatches[0].messageText.length <= pkg.TOKEN_BUDGET_DEFAULTS.maxCoalescedBatchChars,
    `Coalesced wakeup must stay <= ${pkg.TOKEN_BUDGET_DEFAULTS.maxCoalescedBatchChars} chars`
  );
  assert(
    !wakeBatches[0].messageText.includes('[系统自动回传'),
    'New message engine short card must not emit legacy [系统自动回传] noise'
  );

  // 3B. Three-state ACK rollback on PM turn failure, then consume on PM turn success
  engine.onPmTurnSettled('arch-1', false);
  const afterRollback = engine.listEnvelopes('arch-1', 10);
  assert(
    afterRollback.every((e) => e.ackState === 'pending' && e.retryCount === 1),
    'Turn error must roll delivered envelopes back to pending with retryCount=1'
  );
  await engine.flushPendingWakeups('arch-1');
  assert.equal(wakeBatches.length, 2, 'Retry flush should re-deliver pending batch');
  const consumed = engine.onPmTurnSettled('arch-1', true);
  assert.equal(consumed, 3, 'Successful PM turn must consume all 3 delivered envelopes');
  assert.equal(persistedRevs[persistedRevs.length - 1].rev, m3.rev, 'lastConsumedMessageRev must persist');
  assert.equal(engine.buildUnconsumedDigest('arch-1'), '', 'Unconsumed digest must drop to 0 chars after consume');

  // 3C. User direct override (`cc_only`) -> NO wakeup, but appears in unconsumed digest for zero PM amnesia!
  const directMsg = engine.ingest({
    archiveId: 'arch-1',
    workspaceId: 'ws-1',
    topic: 'direct_override_done',
    origin: 'user_direct',
    directOverrideNotify: 'cc_only',
    sessionId: 'sess-a',
    title: '把按钮颜色调深',
    summary: '已按老板直聊指令调深主按钮配色并自动合并'
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(directMsg.deliveryMode, 'cc_only');
  assert.equal(wakeBatches.length, 2, 'cc_only user direct edit MUST NOT trigger redundant PM wakeup');
  const digestAfterDirect = engine.buildUnconsumedDigest('arch-1');
  assert(
    digestAfterDirect.includes('老板直聊抄送') && digestAfterDirect.includes(directMsg.id),
    'Unconsumed digest must surface cc_only direct edit so PM has zero amnesia on next turn'
  );

  // Urgent error on user_direct STILL wakes PM immediately (0ms bypass)
  engine.ingest({
    archiveId: 'arch-1',
    workspaceId: 'ws-1',
    topic: 'worker_error',
    origin: 'user_direct',
    directOverrideNotify: 'cc_only',
    sessionId: 'sess-a',
    title: '构建报错',
    summary: 'TypeScript 编译失败需要处理',
    errorMsg: 'TS2322'
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wakeBatches.length, 3, 'Urgent error on user_direct must still wake PM immediately');

  // 3D. Detail pull with 600-char hard cap + single-read-per-turn budget
  const detail1 = engine.readMessageDetail('arch-1', m1.id, 'pm-turn-1');
  assert.equal(detail1.ok, true);
  assert(
    detail1.detailText.length <= pkg.TOKEN_BUDGET_DEFAULTS.maxDetailPullChars,
    'Detail pull must enforce 600-char hard cap'
  );
  const detail2 = engine.readMessageDetail('arch-1', m1.id, 'pm-turn-1');
  assert.equal(detail2.ok, false);
  assert.equal(detail2.code, 'BUDGET_EXCEEDED', 'Second read of same msgId in same turn must be blocked');
  assert.equal(engine.hasSettledMessage('arch-1', m1.id), true);
  assert.equal(engine.hasSettledMessage('arch-1', 'msg_unknown'), false);

  // 3E. Rotation cursor inheritance via hydrateConsumedRev
  const engineAfterRestart = new pkg.MessageEngine({ resourceGovernor: gov });
  engineAfterRestart.hydrateConsumedRev('arch-1', m3.rev, 'ws-1');
  const nextEnv = engineAfterRestart.ingest({
    archiveId: 'arch-1',
    workspaceId: 'ws-1',
    topic: 'worker_done',
    origin: 'pm_dispatched',
    title: '新段任务',
    summary: '切段后的新消息'
  });
  assert(nextEnv.rev > m3.rev, 'Hydrated cursor must keep rev strictly monotonic across rotation/restart');

  engine.dispose();
  engineAfterRestart.dispose();
  console.log('[PASS] 3. MessageEngine coalescing, cc_only direct chat, 3-state ACK, detail cap & cursor inheritance verified');
}

// ============================================================================
// 4. PmDispatchWaitGuard Precision Whitelist for read_message_detail
// ============================================================================
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-core-arch-guard-'));
  try {
    const store = new pkg.PmStore(path.join(tmp, 'dsh-home'));
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-g', name: 'GuardDemo', path: repo });
    const archiveId = bundle.meta.archiveId;
    const waitGuard = new pkg.PmDispatchWaitGuard(store);

    // Worker B is still running (awaiting return)
    waitGuard.recordDispatchSuccess({
      archiveId,
      pmId: 'pm-ws-g',
      sessionId: 'sess-worker-b',
      kind: 'desk',
      action: 'dispatch_desk',
      title: '正在跑的工位 B',
      sealTurn: false
    });

    // Polling snapshot must still be blocked
    const snapDecision = waitGuard.evaluateToolCall({
      archiveId,
      toolName: 'pixel_pm_studio',
      action: 'snapshot',
      isPmAgentCaller: true,
      isSessionLiveRunning: () => true
    });
    assert.equal(snapDecision.allowed, false);
    assert.equal(snapDecision.code, 'PM_AWAITING_WORKER_RETURN');

    // Settled messageId MUST be allowed while worker B is running (no deadlock!)
    const allowedDetail = waitGuard.evaluateToolCall({
      archiveId,
      toolName: 'pixel_pm_studio',
      action: 'read_message_detail',
      args: { messageId: 'msg_settled_1' },
      isPmAgentCaller: true,
      isSessionLiveRunning: () => true,
      isSettledMessageId: (_arch, id) => id === 'msg_settled_1'
    });
    assert.equal(allowedDetail.allowed, true, 'Settled msgId must bypass wait-guard without deadlock');

    // Unsettled/unknown messageId MUST be blocked
    const deniedDetail = waitGuard.evaluateToolCall({
      archiveId,
      toolName: 'pixel_pm_studio',
      action: 'read_message_detail',
      args: { messageId: 'sess-worker-b' },
      isPmAgentCaller: true,
      isSessionLiveRunning: () => true,
      isSettledMessageId: (_arch, id) => id === 'msg_settled_1'
    });
    assert.equal(deniedDetail.allowed, false);
    assert.equal(deniedDetail.code, 'PM_AWAITING_WORKER_RETURN');
    console.log('[PASS] 4. PmDispatchWaitGuard settled-msgId precision whitelist verified');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ============================================================================
// 5. ContractRegistry Rev-Based Incremental Sync (0 Repeated Dumping on Unchanged Turns)
// ============================================================================
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-core-arch-contract-'));
  try {
    const store = new pkg.PmStore(path.join(tmp, 'dsh-home'));
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-c', name: 'ContractDemo', path: repo });
    const archiveId = bundle.meta.archiveId;
    store.writeManagedFile(archiveId, 'project.md', '# Project Conventions\n' + '规则说明。'.repeat(120));
    store.writeManagedFile(archiveId, 'memory.md', '# Long Term Memory\n' + '历史经验。'.repeat(80));

    const gov = new pkg.ResourceGovernor();
    const registry = new pkg.ContractRegistry(store, gov);

    // Turn 1: initial baseline injected
    const turn1 = registry.buildIncrementalPromptBlock(archiveId, 'pm:sess-1');
    assert.equal(turn1.changed, true);
    assert(turn1.text.includes('project.md') && turn1.text.includes('memory.md'));

    // Turn 2: unchanged -> compact 1-line pointer (0 repeated chars!)
    const turn2 = registry.buildIncrementalPromptBlock(archiveId, 'pm:sess-1');
    assert.equal(turn2.changed, false);
    assert(turn2.text.includes(`contractRev=v${turn1.rev}`));
    assert(turn2.text.length < 100, `Unchanged contract block must stay tiny, got ${turn2.text.length}`);
    assert(gov.getTokenSavedChars(archiveId) > 500, 'Token savings must be recorded on skipped contract dump');

    // Turn 3: update whiteboard -> bumps rev and pushes ONLY whiteboard diff (not full project.md/memory.md)
    await registry.updateWhiteboard(archiveId, '当前阶段：完成底层消息引擎与资源管家重构');
    const turn3 = registry.buildIncrementalPromptBlock(archiveId, 'pm:sess-1');
    assert.equal(turn3.changed, true);
    assert.equal(turn3.rev, turn1.rev + 1);
    assert(turn3.text.includes('活白板已更新'), 'Diff must include updated whiteboard');
    assert(!turn3.text.includes('project.md 已更新'), 'Unchanged project.md must NOT be re-dumped');

    // Worker compact pack stays bounded <= 500 chars
    await registry.setTaskAcceptance(archiveId, '消息引擎', '单测全绿且不写脏人类队列');
    const workerPack = registry.buildWorkerContractPack(archiveId, '消息引擎');
    assert(workerPack.includes('验收口径：单测全绿且不写脏人类队列'));
    assert(workerPack.length <= pkg.TOKEN_BUDGET_DEFAULTS.maxWorkerContractPackChars);

    console.log('[PASS] 5. ContractRegistry rev-based incremental sync & compact worker pack verified');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ============================================================================
// 6. Static Source Guardrails: Zero PM Queue Fallback & Zero characterData: true
// ============================================================================
{
  const runtimeHubSrc = fs.readFileSync(path.join(ROOT, 'src', 'host', 'runtime-hub.ts'), 'utf8');
  const pmStart = runtimeHubSrc.indexOf("if (delivery.kind === 'pm')");
  const pmEnd = runtimeHubSrc.indexOf('}', pmStart);
  const pmContBlock = runtimeHubSrc.slice(pmStart, pmEnd + 1);
  assert(
    pmStart > 0 && !pmContBlock.includes('sendViaControllerQueue'),
    'runtime-hub.ts PM continuation path must NEVER fall back to sendViaControllerQueue'
  );

  const hostConvSrc = fs.readFileSync(
    path.join(ROOT, 'src', 'client', 'components', 'NativeConversationHost.ts'),
    'utf8'
  );
  assert(
    hostConvSrc.includes('characterData: false') && !hostConvSrc.includes('characterData: isPm'),
    'NativeConversationHost must disable characterData observation'
  );

  const minimapSrc = fs.readFileSync(
    path.join(ROOT, 'src', 'client', 'components', 'PmTimelineMinimap.ts'),
    'utf8'
  );
  assert(
    !minimapSrc.includes('characterData: true'),
    'PmTimelineMinimap fallback observer must disable characterData observation'
  );

  console.log('[PASS] 6. Static guardrails (no PM queue fallback, no characterData: true) verified');
}

// ============================================================================
// 7. Non-Blocking Priority Dispatch Queue (#9) & Coding Desk Contract Pack (#12)
// ============================================================================
{
  const gov = new pkg.ResourceGovernor();
  const q1 = gov.enqueuePendingDispatch('arch-nb', 'p2_background', { title: '低优巡检' });
  const q2 = gov.enqueuePendingDispatch('arch-nb', 'p1_task', { title: '常规任务' });
  const q3 = gov.enqueuePendingDispatch('arch-nb', 'p0_rescue', { title: '高优急救' });
  assert.equal(q1.position, 1);
  assert.equal(q2.position, 1);
  assert.equal(q3.position, 1);
  assert.equal(gov.getPendingDispatchCount('arch-nb'), 3);
  assert.equal(gov.getQueuedDispatchCount('arch-nb'), 3);

  const first = gov.dequeueNextPendingDispatch('arch-nb');
  const second = gov.dequeueNextPendingDispatch('arch-nb');
  const third = gov.dequeueNextPendingDispatch('arch-nb');
  assert.equal(first.payload.title, '高优急救', 'p0_rescue must dequeue first');
  assert.equal(second.payload.title, '常规任务', 'p1_task must dequeue second');
  assert.equal(third.payload.title, '低优巡检', 'p2_background must dequeue last');
  assert.equal(gov.getPendingDispatchCount('arch-nb'), 0);

  // Full Host E2E: cap=1 -> 2nd dispatch returns queued=true immediately without blocking,
  // 1st desk receives compact contract pack + acceptance criteria, and settling 1st desk auto-drains 2nd!
  const hostMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-core-arch-e2e-'));
  const prevDshHome = process.env['DSH_HOME'];
  try {
    process.env['DSH_HOME'] = path.join(tmp, 'dsh-home');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });

    const listeners = new Map();
    const sessionsById = new Map();
    const agentsById = new Map();
    const workerSectionsById = new Map();
    let registeredTool = null;
    let routeHandler = null;
    let createdCounter = 0;

    const emit = (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args);
      }
    };

    const makeMockSession = (sid, cwd) => {
      const events = [];
      const sess = {
        id: sid,
        get seq() {
          return events.length;
        },
        header: { id: sid, cwd, origin: 'user', title: sid },
        readEvents: async () => [...events],
        snapshotEvents: () => [...events],
        pushEvent: (type, data) => {
          const ev = { seq: events.length + 1, type, time: Date.now(), data };
          events.push(ev);
          emit('session/event', sess, ev);
        }
      };
      sessionsById.set(sid, sess);
      return sess;
    };

    const makeAgentCtx = (sid) => ({
      effect: (fn) => {
        const dispose = fn();
        return typeof dispose === 'function' ? dispose : () => {};
      },
      get: (name) => {
        if (name === 'systemPrompt') {
          return {
            section: (cfg) => {
              workerSectionsById.set(sid, cfg);
              return () => {};
            }
          };
        }
        return undefined;
      }
    });

    const ctx = {
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(fn);
        return () => listeners.get(event)?.delete(fn);
      },
      effect: (fn) => {
        const dispose = fn();
        return typeof dispose === 'function' ? dispose : () => {};
      },
      get: (name) => {
        if (name === 'webServer') {
          return {
            register: (cfg) => {
              routeHandler = typeof cfg === 'function' ? cfg : cfg.handler;
              return () => {};
            }
          };
        }
        if (name === 'workspaceRegistry') {
          const wsEntity = {
            id: 'ws-q',
            defaultEnvironmentId: 'env-q',
            title: 'QueueDemo',
            path: repo,
            get sessionIds() {
              return [...sessionsById.keys()];
            }
          };
          return {
            environments: { mainDirectory: () => repo },
            list: () => [wsEntity],
            get: (id) => (id === wsEntity.id ? wsEntity : undefined),
            resolveBySession: (sid) => (sessionsById.has(sid) ? wsEntity : undefined)
          };
        }
        if (name === 'sessions') {
          return {
            get: (sid) => sessionsById.get(sid),
            list: () => [...sessionsById.values()],
            flush: async () => {}
          };
        }
        if (name === 'agents') {
          return {
            get: (sid) => agentsById.get(sid),
            list: () => [...agentsById.values()]
          };
        }
        if (name === 'tools') {
          return {
            register: (def) => {
              registeredTool = def;
              return () => {};
            }
          };
        }
        if (name === 'sessionController') {
          return {
            create: async ({ cwd }) => {
              const sid = `desk-q-${++createdCounter}`;
              const sess = makeMockSession(sid, cwd || repo);
              const agent = { id: sid, status: 'running', session: sess, ctx: makeAgentCtx(sid) };
              agentsById.set(sid, agent);
              emit('agent/created', { agent });
              emit('api-session/status', sid, true);
              return { sessionId: sid };
            },
            prompt: async ({ sessionId, content }) => {
              const sess = sessionsById.get(sessionId);
              if (sess) {
                sess.pushEvent('user/message', { message: { content } });
              }
              emit('api-session/status', sessionId, true);
            },
            resolveAgent: async (sid) => ({ agent: agentsById.get(sid) }),
            rename: async () => {}
          };
        }
        return undefined;
      }
    };

    hostMod.apply(ctx);
    assert(registeredTool && routeHandler, 'Host must register pixel_pm_studio tool and web routes');

    const callApi = async (method, subPath, body) => {
      let status = 0;
      let raw = '';
      const req = {
        method,
        url: `/api/pixel-office-pm${subPath}`,
        async *[Symbol.asyncIterator]() {
          if (body !== undefined) {
            yield Buffer.from(JSON.stringify(body), 'utf8');
          }
        }
      };
      const res = {
        writeHead: (s) => {
          status = s;
        },
        end: (chunk) => {
          raw += chunk ? String(chunk) : '';
        }
      };
      await routeHandler(req, res);
      return { status, json: raw ? JSON.parse(raw) : null };
    };

    const snap0 = (await callApi('GET', '/snapshot')).json;
    const pmId = snap0.leaders[0].id;
    // Set project concurrency cap = 1 and populate whiteboard
    await callApi('POST', '/prefs/set', {
      pmId,
      overrides: { isolation: 'shared', maxConcurrentDesks: 1 }
    });
    await callApi('POST', '/contracts/whiteboard', {
      pmId,
      content: '白板目标：统一接入资源并发队列与契约包'
    });

    // Dispatch #1 -> starts immediately & receives compact contract pack + acceptance criteria (#12)
    const d1 = await registeredTool.execute({
      action: 'dispatch_desk',
      pmId,
      title: '实现支付回调',
      text: '编写支付回调处理器',
      acceptance: '必须验签并幂等落库'
    });
    assert.equal(d1.ok, true);
    assert.equal(d1.queued, undefined, 'First desk under cap=1 must start immediately');
    assert(d1.sessionId, 'First desk must receive a real sessionId');

    const worker1Section = workerSectionsById.get(d1.sessionId);
    assert(worker1Section, 'Coding desk must have pixel-pm-worker-batch-output section attached');
    const worker1Prompt = worker1Section.text();
    assert(
      worker1Prompt.includes('[项目契约 v') &&
        worker1Prompt.includes('白板目标：统一接入资源并发队列与契约包') &&
        worker1Prompt.includes('验收口径：必须验签并幂等落库'),
      `Coding desk systemPrompt must automatically include compact contract pack & acceptance: ${worker1Prompt}`
    );

    // Dispatch #2 (p2_background) and #3 (p0_rescue) while #1 is running -> non-blocking queued=true!
    const d2 = await registeredTool.execute({
      action: 'dispatch_desk',
      pmId,
      title: '低优日志整理',
      text: '清理旧日志',
      priority: 'p2_background'
    });
    const d3 = await registeredTool.execute({
      action: 'dispatch_desk',
      pmId,
      title: '紧急修复线上崩溃',
      text: '修复空指针崩溃',
      priority: 'p0_rescue'
    });
    assert.equal(d2.ok, true);
    assert.equal(d2.queued, true, '2nd desk above cap=1 must enqueue non-blockingly');
    assert.equal(d3.ok, true);
    assert.equal(d3.queued, true, '3rd desk above cap=1 must enqueue non-blockingly');
    assert.equal(d3.queuePosition, 1, 'p0_rescue must jump ahead of p2_background to position 1');

    const resBeforeDrain = (await callApi('GET', `/resources?pmId=${encodeURIComponent(pmId)}`)).json;
    assert.equal(resBeforeDrain.resources.queuedDispatches, 2);
    assert.equal(resBeforeDrain.queuedItems[0].title, '紧急修复线上崩溃');

    // #10 Cold-Hot Snapshot Separation: /leader-cold endpoint returns full projectFile & memoryFile
    await callApi('POST', '/file/save', {
      pmId,
      fileName: 'project.md',
      content: '# 核心约定\n- 严禁绕过契约校验\n'
    });
    const coldRes = await callApi('GET', `/leader-cold?pmId=${encodeURIComponent(pmId)}`);
    assert.equal(coldRes.status, 200, 'GET /leader-cold must return 200');
    assert.equal(coldRes.json.pmId, pmId);
    assert(
      typeof coldRes.json.projectFile === 'string' && coldRes.json.projectFile.includes('核心约定'),
      'GET /leader-cold must hydrate full projectFile'
    );
    assert(Array.isArray(coldRes.json.recentAutoArchivedItems), 'GET /leader-cold must return recentAutoArchivedItems');

    // #15 Snapshot exposes queued tasks so TaskDrawer renders "排队中" rows immediately
    const snapQueued = (await callApi('GET', '/snapshot')).json;
    const queuedSnapTasks = snapQueued.tasks.filter((t) => t.status === 'queued');
    assert.equal(queuedSnapTasks.length, 2, 'Snapshot must project 2 queued tasks while cap=1');
    assert.equal(queuedSnapTasks[0].title, '紧急修复线上崩溃', 'Queued task #1 must be p0_rescue');
    assert.equal(queuedSnapTasks[0].queuePosition, 1);

    // Finish desk #1 -> auto-drains highest-priority queued task (#3 p0_rescue) immediately!
    const sess1 = sessionsById.get(d1.sessionId);
    sess1.pushEvent('assistant/message', {
      turn: 1,
      step: 1,
      message: { content: [{ type: 'text', text: '支付回调已完成并验签。' }] }
    });
    sess1.pushEvent('turn/end', { turn: 1 });
    agentsById.get(d1.sessionId).status = 'idle';
    emit('api-session/status', d1.sessionId, false);

    // Wait briefly for pending settle + auto-drain
    const deadline = Date.now() + 3000;
    let drainedRes = null;
    while (Date.now() < deadline) {
      drainedRes = (await callApi('GET', `/resources?pmId=${encodeURIComponent(pmId)}`)).json;
      if (drainedRes.resources.queuedDispatches === 1 && createdCounter >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(
      drainedRes.resources.queuedDispatches,
      1,
      `Settling desk #1 must auto-drain 1 queued desk, remaining=${drainedRes.resources.queuedDispatches}`
    );
    assert.equal(
      drainedRes.queuedItems[0].title,
      '低优日志整理',
      'p0_rescue must have been drained first, leaving p2_background in queue'
    );
  } finally {
    if (prevDshHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevDshHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('[PASS] 7. Non-blocking priority dispatch queue (#9) & coding desk contract pack (#12) E2E verified');
}

// ============================================================================
// 8. Final 4 Items: TaskFacade (#15), Mode-Aware Banners (#13),
//    6B Structured Milestone Rail (#6), Cold-Hot SSE Strip (#10)
// ============================================================================
{
  // 8a. TaskFacade handoff chain collapse (A -> B -> C collapses to 1 row pointing to C)
  const lifecycles = {
    'sess-a': {
      sessionId: 'sess-a',
      kind: 'desk',
      archiveId: 'arch-1',
      status: 'handoff',
      handoffChildSessionId: 'sess-b',
      createdAt: '2026-12-31T01:00:00Z'
    },
    'sess-b': {
      sessionId: 'sess-b',
      kind: 'desk',
      archiveId: 'arch-1',
      status: 'handoff',
      handoffChildSessionId: 'sess-c',
      createdAt: '2026-12-31T01:10:00Z'
    },
    'sess-c': {
      sessionId: 'sess-c',
      kind: 'desk',
      archiveId: 'arch-1',
      status: 'active',
      createdAt: '2026-12-31T01:20:00Z'
    }
  };
  assert.deepEqual(pkg.resolveLatestHandoffSessionId('sess-a', lifecycles), { sessionId: 'sess-c', hops: 2 });
  assert.deepEqual(pkg.resolveLatestHandoffSessionId('sess-b', lifecycles), { sessionId: 'sess-c', hops: 1 });
  assert.deepEqual(pkg.resolveLatestHandoffSessionId('sess-c', lifecycles), { sessionId: 'sess-c', hops: 0 });

  const collapsed = pkg.collapseHandoffTaskChains(
    [
      {
        id: 'sess-a',
        pmId: 'pm-ws1',
        title: '重写支付引擎',
        status: 'done',
        progress: '已交接给下一棒',
        sessionId: 'sess-a',
        seatOrder: 100
      },
      {
        id: 'sess-b',
        pmId: 'pm-ws1',
        title: '重写支付引擎 (续)',
        status: 'done',
        progress: '再次交接',
        sessionId: 'sess-b',
        seatOrder: 200
      },
      {
        id: 'sess-c',
        pmId: 'pm-ws1',
        title: '重写支付引擎 (最新)',
        status: 'running',
        progress: '正在跑回归测试',
        sessionId: 'sess-c',
        seatOrder: 300
      }
    ],
    new Map([['pm-ws1', lifecycles]])
  );
  assert.equal(collapsed.length, 1, '3-hop handoff chain must collapse into 1 high-level task row');
  assert.equal(collapsed[0].sessionId, 'sess-c', 'Clicking 查看 must always target newest worker sess-c');
  assert.equal(collapsed[0].seatOrder, 100, 'Collapsed row must preserve earliest seatOrder');
  assert.equal(collapsed[0].handoffChainCount, 2, 'A -> B -> C represents 2 handoff hops');

  // 8b. Queued task projection + client synthesizeDeskTasks pass-through
  const queued = pkg.projectQueuedTasks('pm-ws1', [
    {
      queueId: 'q-1',
      archiveId: 'arch-1',
      priority: 'p0_rescue',
      enqueuedAt: '2026-12-31T02:00:00Z',
      payload: { title: '排队急救任务' }
    }
  ]);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].status, 'queued');
  assert.equal(queued[0].queuePosition, 1);
  assert.equal(queued[0].queuePriority, 'p0_rescue');

  const synthMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'client', 'task-synthesis.js')).href);
  const synthesized = synthMod.synthesizeDeskTasks({
    leaders: [
      {
        id: 'pm-ws1',
        name: 'Demo',
        workspaceId: 'ws1',
        workspacePath: '/tmp/demo',
        archiveId: 'arch-1',
        accent: '#5b8def',
        shirt: '#3a66c4',
        hair: '#2a2232',
        skin: '#f3c6a5',
        sessionLifecycles: lifecycles
      }
    ],
    hostTasks: [...collapsed, ...queued],
    workspaces: {
      phase: 'ready',
      items: [{ workspaceId: 'ws1', sessionIds: ['sess-a', 'sess-c'] }],
      archivedSessionIds: []
    },
    sessions: {
      byId: {
        'sess-a': { displayTitle: '旧工位A', running: false, blank: false },
        'sess-c': { displayTitle: '新工位C', running: true, blank: false }
      }
    },
    statuses: null,
    locallyReadIds: [],
    activeTarget: null
  });
  assert.equal(
    synthesized.some((t) => t.id === 'sess-a'),
    false,
    'Client synthesizeDeskTasks must collapse handed-off ancestor sess-a'
  );
  assert.equal(
    synthesized.some((t) => t.id === 'sess-c' && t.status === 'running'),
    true,
    'Client synthesizeDeskTasks must keep latest handoff target sess-c'
  );
  assert.equal(
    synthesized.some((t) => t.status === 'queued' && t.queuePosition === 1),
    true,
    'Client synthesizeDeskTasks must preserve queued tasks for TaskDrawer'
  );

  // 8c. Cold-Hot SSE strip (#10) strips projectFile / memoryFile / recentAutoArchivedItems / chat
  const stripped = pkg.stripColdLeaderFields({
    schemaVersion: 1,
    generatedAt: '2026-12-31T02:00:00Z',
    leaders: [
      {
        id: 'pm-ws1',
        name: 'Demo',
        workspaceId: 'ws1',
        workspacePath: '/tmp/demo',
        archiveId: 'arch-1',
        accent: '#5b8def',
        shirt: '#3a66c4',
        hair: '#2a2232',
        skin: '#f3c6a5',
        contractRev: 3,
        projectFile: '# Huge project.md '.repeat(200),
        memoryFile: '# Huge memory.md '.repeat(200),
        recentAutoArchivedItems: [
          {
            sessionId: 'old-1',
            kind: 'desk',
            title: 'Old',
            archivedAt: '2026-12-30T00:00:00Z',
            reason: 'auto'
          }
        ]
      }
    ],
    tasks: [],
    unboundArchives: []
  });
  assert.equal(stripped.leaders[0].contractRev, 3, 'Hot snapshot must preserve contractRev');
  assert.equal(stripped.leaders[0].projectFile, undefined, 'Hot snapshot must strip projectFile');
  assert.equal(stripped.leaders[0].memoryFile, undefined, 'Hot snapshot must strip memoryFile');
  assert.equal(
    stripped.leaders[0].recentAutoArchivedItems,
    undefined,
    'Hot snapshot must strip recentAutoArchivedItems'
  );

  // 8d. Static checks for #13 mode-aware banners & #6B structured milestone rail
  const wbSrc = fs.readFileSync(path.join(ROOT, 'src', 'client', 'components', 'PmWorkbench.ts'), 'utf8');
  assert(
    wbSrc.includes('chatBannerPendingMerges') && wbSrc.includes("effectiveMergePolicy === 'auto_green'"),
    'PmWorkbench must apply mode-aware merge banner gating (auto_green vs confirm)'
  );
  assert(
    wbSrc.includes('fetchLeaderColdData') && wbSrc.includes('milestones: leader.recentMessageEnvelopes'),
    'PmWorkbench must lazy-hydrate cold data and pass structured milestones to NativeSessionPane'
  );
  const mmSrc = fs.readFileSync(path.join(ROOT, 'src', 'client', 'components', 'PmTimelineMinimap.ts'), 'utf8');
  assert(
    !mmSrc.includes('extractRowReplyPreview') &&
      !mmSrc.includes('normalizeDisplaySubtext') &&
      !mmSrc.includes('extractCleanElementText') &&
      mmSrc.includes('data-pm-minimap-tone') &&
      mmSrc.includes('data-pm-minimap-source'),
    'PmTimelineMinimap must remove assistant DOM scraping and expose structured milestone tones'
  );

  // 8e. Settings cleanup: retired reportStyle/contextPolicy removed, auto-handoff always on,
  //     maxConcurrentDesks & directOverrideNotify exposed in PixelSettingsSection, legacy JSON ignored
  const settingsSrc = fs.readFileSync(
    path.join(ROOT, 'src', 'client', 'components', 'PixelSettingsSection.ts'),
    'utf8'
  );
  assert(
    !settingsSrc.includes("key: 'reportStyle'") && !settingsSrc.includes("key: 'contextPolicy'"),
    'PixelSettingsSection must remove reportStyle and contextPolicy controls'
  );
  assert(
    settingsSrc.includes("key: 'maxConcurrentDesks'") && settingsSrc.includes("key: 'directOverrideNotify'"),
    'PixelSettingsSection must expose maxConcurrentDesks and directOverrideNotify controls'
  );
  const pmEngineSrc = fs.readFileSync(path.join(ROOT, 'src', 'host', 'pm-engine.ts'), 'utf8');
  assert(
    !pmEngineSrc.includes('contextPolicy'),
    'pm-engine.ts must always enable automatic worker handoff without contextPolicy notify bypass'
  );
  const tmpPrefs = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-core-arch-prefs-'));
  try {
    const storeDir = path.join(tmpPrefs, 'dsh-home');
    const store = new pkg.PmStore(storeDir);
    fs.mkdirSync(path.join(storeDir, 'plugins', 'pixel-pm'), { recursive: true });
    fs.writeFileSync(
      path.join(storeDir, 'plugins', 'pixel-pm', 'global-preferences.json'),
      JSON.stringify({
        isolation: 'worktree',
        mergePolicy: 'auto_green',
        contextPolicy: 'notify',
        reportStyle: 'milestone',
        maxConcurrentDesks: 999,
        directOverrideNotify: 'brief_summary'
      }),
      'utf8'
    );
    const loaded = store.getGlobalPreferences();
    assert.equal('contextPolicy' in loaded, false, 'Legacy contextPolicy must be stripped on load');
    assert.equal('reportStyle' in loaded, false, 'Legacy reportStyle must be stripped on load');
    assert.equal(loaded.maxConcurrentDesks, 999, 'maxConcurrentDesks must allow arbitrary positive integers like 999');
    assert.equal(loaded.directOverrideNotify, 'brief_summary');
  } finally {
    fs.rmSync(tmpPrefs, { recursive: true, force: true });
  }

  console.log('[PASS] 8. TaskFacade (#15), Mode-Aware Banners (#13), 6B Milestone Rail (#6), Cold-Hot Strip (#10) & Settings Cleanup verified');
}

console.log('\n[PASS] All PM Core Architecture Redesign tests passed.');
