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

console.log('\n[PASS] All PM Core Architecture Redesign tests passed.');
