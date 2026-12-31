import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Quick Q&A viewing/restore test failed: ${msg}`);
  }
}

const distRoot = path.resolve(process.cwd(), 'dist');
const {
  PmStore,
  WorktreeOrchestrator,
  ContextGovernor,
  RuntimeHub,
  WorkspaceArchiveGovernor,
  SESSION_GOVERNANCE_DEFAULTS,
  isAcknowledgedDeskStillSeated
} = await import(pathToFileURL(path.join(distRoot, 'index.js')).href);

const QA_IDLE_MS = 10 * 60 * 1000;
const DESK_IDLE_OFF_MS = 20 * 60 * 1000;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-qa-viewing-test-'));
let detach = null;

try {
  const dshHome = path.join(tmpRoot, 'dsh-home');
  const wsPath = path.join(tmpRoot, 'repo');
  fs.mkdirSync(wsPath, { recursive: true });
  const store = new PmStore(dshHome);
  const ws = { workspaceId: 'ws-qa-view', name: 'ViewRepo', path: wsPath };
  const archiveId = store.ensureProjectArchive(ws).meta.archiveId;

  const now = Date.now();
  const oldIso = new Date(now - 60 * 60 * 1000).toISOString();

  const seedQa = (sid, title) => {
    store.upsertQuickQa(archiveId, sid, { sessionId: sid, title, updatedAt: oldIso, status: 'done', logs: [] });
    store.trackDispatchedSession(archiveId, sid, 'qa', title);
  };
  const cardsOf = (sid) =>
    store.getStandingQuickQas(store.getMetaByArchiveId(archiveId)).filter((q) => q.sessionId === sid);
  const lifecycleOf = (sid) => store.getMetaByArchiveId(archiveId).sessionLifecycles?.[sid];

  const handlers = new Map();
  const wsEntity = {
    id: ws.workspaceId,
    defaultEnvironmentId: 'env-qa-view',
    title: ws.name,
    sessionIds: []
  };
  const ctx = {
    get: (name) => {
      if (name !== 'workspaceRegistry') return undefined;
      return {
        list: () => [wsEntity],
        get: (id) => (id === ws.workspaceId ? wsEntity : undefined),
        resolveBySession: (sid) => (wsEntity.sessionIds.includes(sid) ? wsEntity : undefined),
        environments: { mainDirectory: () => wsPath },
        archiveSession: async () => {},
        unarchiveSession: async () => {}
      };
    },
    on: (event, fn) => {
      handlers.set(event, fn);
      return () => handlers.delete(event);
    }
  };
  const hub = new RuntimeHub(ctx, store, new WorktreeOrchestrator(ctx, store), new ContextGovernor(ctx, store));
  detach = hub.attachHostEvents();
  // Let startup hydration/reconciliation settle before seeding any session state.
  await new Promise((resolve) => setTimeout(resolve, 80));

  // ==========================================================================
  // 1. 空闲到期仍正常撤卡；正在阅读（打开/滚动/聚焦）期间不撤卡
  // ==========================================================================
  seedQa('qa-idle', '空闲到期调研');
  assert(hub.sweepIdleQuickQa(now, false) === true, 'idle card must be dismissed once the idle window elapsed');
  assert(cardsOf('qa-idle').length === 0, 'idle card must be gone from the store');

  seedQa('qa-viewing', '阅读中调研');
  assert(hub.reportSessionViewing('qa-viewing', now) === true, 'viewing a Quick Q&A session must be accepted');
  assert(hub.sweepIdleQuickQa(now + 60_000, false) === false, 'a session being read must never be dismissed');
  assert(cardsOf('qa-viewing').length === 1, 'viewed card must stay standing');
  // Reading stopped and no conversation happened: the normal idle rule applies again.
  assert(hub.sweepIdleQuickQa(now + QA_IDLE_MS + 120_000, false) === true, 'stale viewing must expire back to idle dismissal');
  assert(cardsOf('qa-viewing').length === 0, 'card must be dismissed after viewing stopped and idle elapsed');

  store.trackDispatchedSession(archiveId, 'desk-1', 'desk', '普通工位');
  assert(hub.reportSessionViewing('desk-1', now) === true, 'viewing a dispatched desk must be accepted');
  assert(
    lifecycleOf('desk-1')?.lastTouchedAt === new Date(now).toISOString(),
    `viewing a desk must record a real session touch, got ${lifecycleOf('desk-1')?.lastTouchedAt}`
  );
  console.log('[PASS] 1. Viewing keeps a Quick Q&A card alive; idle expiry still dismisses; desks record a touch');

  // ==========================================================================
  // 2. 阅读期间不触发 30 分钟归档（调研走查看时钟，工位走真实 touch）
  // ==========================================================================
  const archivedCalls = [];
  const govCtx = {
    get: (name) =>
      name === 'workspaceRegistry'
        ? {
            archiveSession: async (sid) => {
              archivedCalls.push(sid);
            },
            unarchiveSession: async () => {},
            get: () => ({ id: ws.workspaceId, sessionIds: [] })
          }
        : undefined,
    on: () => () => undefined
  };
  const governor = new WorkspaceArchiveGovernor(govCtx, store);
  const graceMs = SESSION_GOVERNANCE_DEFAULTS.roundSweepGraceMs;

  const seedMissionEnded = (sid, kind, missionEnded) => {
    store.trackDispatchedSession(archiveId, sid, kind, `${kind}-${sid}`);
    store.upsertSessionLifecycle(archiveId, sid, {
      acknowledgedAt: oldIso,
      lastTouchedAt: oldIso,
      missionEnded
    });
  };
  const view = (sid) => ({
    sessionId: sid,
    title: sid,
    blank: false,
    archived: false,
    pinned: false,
    running: false,
    confirm: false,
    error: false,
    completed: true,
    hasUnmergedOrDirtyWorktree: false
  });
  const sweepAt = (ids, viewedAtMs) =>
    governor.sweepArchive(
      archiveId,
      {
        resolveSessionArchiveId: () => archiveId,
        getSessionRuntimeView: () => null,
        listWorkspaceSessions: () => ids.map(view),
        getSessionLastViewedAtMs: () => viewedAtMs
      },
      Date.parse(oldIso) + graceMs + 1000
    );

  seedMissionEnded('qa-arch-1', 'qa', 'qa_done');
  seedMissionEnded('desk-arch-1', 'desk', 'merged');
  const noViewing = await sweepAt(['qa-arch-1', 'desk-arch-1'], 0);
  assert(noViewing.archivedSessionIds.includes('qa-arch-1'), 'an unviewed finished Q&A must still be archived');
  assert(noViewing.archivedSessionIds.includes('desk-arch-1'), 'an unviewed merged desk must still be archived');

  seedMissionEnded('qa-arch-2', 'qa', 'qa_done');
  seedMissionEnded('desk-arch-2', 'desk', 'merged');
  const viewing = await sweepAt(['qa-arch-2', 'desk-arch-2'], Date.parse(oldIso) + graceMs - 30_000);
  assert(!viewing.archivedSessionIds.includes('qa-arch-2'), 'a Q&A being read must never be archived');
  assert(
    viewing.archivedSessionIds.includes('desk-arch-2'),
    'the governor-level viewing signal must stay Quick Q&A only (desks are protected by a recorded touch)'
  );

  // 正在阅读的工位：一次真实 touch 同时延长归档倒计时与画布落座
  seedMissionEnded('desk-view-1', 'desk', 'merged');
  assert(hub.reportSessionViewing('desk-view-1', now) === true, 'viewing a merged desk must be accepted');
  const deskViewSweep = await sweepAt(['desk-view-1'], 0);
  assert(!deskViewSweep.archivedSessionIds.includes('desk-view-1'), 'a desk being read must never be archived');
  assert(
    isAcknowledgedDeskStillSeated(lifecycleOf('desk-view-1'), now + 60_000, DESK_IDLE_OFF_MS) === true,
    'a desk being read must stay seated on the canvas'
  );

  seedMissionEnded('desk-noview-1', 'desk', 'merged');
  assert(
    isAcknowledgedDeskStillSeated(lifecycleOf('desk-noview-1'), now + 60_000, DESK_IDLE_OFF_MS) === false,
    'an unviewed desk must keep its original 20-minute exit cadence'
  );
  const deskNoViewSweep = await sweepAt(['desk-noview-1'], 0);
  assert(deskNoViewSweep.archivedSessionIds.includes('desk-noview-1'), 'an unviewed desk must still be archived');
  console.log('[PASS] 2. Reading blocks archival for Quick Q&A and for desks; unviewed cadence unchanged');

  // ==========================================================================
  // 3. 撤卡后仍有用户对话活动 → 卡片自动恢复且幂等
  // ==========================================================================
  const emitUserMessage = (sid, seq) => {
    const handler = handlers.get('session/event');
    assert(typeof handler === 'function', 'session/event handler must be registered');
    handler(
      { id: sid, header: { origin: 'user' } },
      {
        type: 'user/message',
        seq,
        time: Date.now(),
        data: {
          source: { kind: 'user' },
          message: { content: [{ type: 'text', text: `继续追问 ${seq}` }] }
        }
      }
    );
  };

  seedQa('qa-restore', '恢复调研');
  store.removeQuickQa(archiveId, 'qa-restore');
  assert(cardsOf('qa-restore').length === 0, 'auto dismissal must remove the card first');

  emitUserMessage('qa-restore', 11);
  assert(cardsOf('qa-restore').length === 1, 'user conversation must restore the dismissed card');
  emitUserMessage('qa-restore', 12);
  const restoredMeta = store.getMetaByArchiveId(archiveId);
  assert(cardsOf('qa-restore').length === 1, 'restore must be idempotent (never a second card)');
  assert(
    (restoredMeta.quickQas ?? []).filter((q) => q.sessionId === 'qa-restore').length === 1,
    'restored card must be persisted exactly once'
  );
  assert(
    store.restoreQuickQaCard(archiveId, 'qa-restore', { title: '重复恢复' }).restored === false,
    'store-level restore must refuse to duplicate an existing card'
  );

  // 用户显式「结束问答」关闭的卡片永不自恢复
  seedQa('qa-closed', '手动关闭调研');
  store.removeQuickQa(archiveId, 'qa-closed', { closedByUser: true });
  emitUserMessage('qa-closed', 21);
  assert(cardsOf('qa-closed').length === 0, 'an explicitly user-closed card must never auto-restore');

  // 已归档会话不自恢复
  seedQa('qa-archived', '已归档调研');
  store.removeQuickQa(archiveId, 'qa-archived');
  store.upsertSessionLifecycle(archiveId, 'qa-archived', {
    archivedAt: new Date().toISOString(),
    archivedBy: 'mission'
  });
  emitUserMessage('qa-archived', 31);
  assert(cardsOf('qa-archived').length === 0, 'an archived session must never auto-restore a card');

  // 已转正为工位的会话不自恢复
  seedQa('qa-promoted', '转正调研');
  store.promoteQuickQaToDesk(archiveId, 'qa-promoted', { title: '转正任务' });
  emitUserMessage('qa-promoted', 41);
  assert(cardsOf('qa-promoted').length === 0, 'a promoted desk must never get a Quick Q&A card back');

  // 查看上报的边界：PM 自身会话、手开会话、已归档会话一律忽略
  store.setPmSessionId(archiveId, 'pm-sess-1');
  assert(hub.reportSessionViewing('pm-sess-1', now) === false, 'the PM conversation must never be reported');
  assert(hub.reportSessionViewing('manual-sess-1', now) === false, 'manual sessions must never be reported');
  seedMissionEnded('desk-archived-view', 'desk', 'merged');
  store.upsertSessionLifecycle(archiveId, 'desk-archived-view', {
    archivedAt: new Date().toISOString(),
    archivedBy: 'mission'
  });
  assert(hub.reportSessionViewing('desk-archived-view', now) === false, 'archived sessions must never be reported');
  console.log('[PASS] 3. Dismissed cards come back on user conversation (idempotent); closed/archived/promoted/PM/manual untouched');

  detach();
  detach = null;
  console.log('\n[ALL PASS] Viewing protection (Quick Q&A + desks) & card restore verified!');
} finally {
  if (detach) detach();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
