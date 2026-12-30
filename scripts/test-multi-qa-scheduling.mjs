import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Multi-QA & Scheduling Test Failed: ${msg}`);
  }
}

const distEntry = pathToFileURL(path.resolve(process.cwd(), 'dist/index.js')).href;
const mod = await import(distEntry);
const {
  computeBentoPodLayouts,
  PmStore,
  PmDispatchWaitGuard,
  WorkspaceArchiveGovernor,
  PmEngine,
  ContextGovernor,
  WorktreeOrchestrator,
  SESSION_GOVERNANCE_DEFAULTS
} = mod;

// ============================================================================
// 1. Elastic Bento Layout Geometry for 0, 1, 3, 6, 8, 12 QAs
// ============================================================================
{
  const mkQas = (n) =>
    Array.from({ length: n }, (_, i) => ({
      sessionId: `qa-${i + 1}`,
      title: `调研 ${i + 1}`,
      updatedAt: '2026-12-30T10:00:00.000Z',
      status: 'running',
      logs: []
    }));
  const mkTasks = (pmId, n) =>
    Array.from({ length: n }, (_, i) => ({
      id: `${pmId}-t-${i}`,
      pmId,
      status: 'running',
      subagents: 0,
      title: `任务 ${i + 1}`,
      progress: '执行中',
      logs: []
    }));
  const baseCfg = {
    podW: 132,
    podH: 58,
    gapX: 8,
    gapY: 8,
    padTop: 38,
    gridStartX: 10,
    gridCols: 3
  };

  // 1a. 0 and 1 QA preserve legacy geometry 100%
  const r01 = computeBentoPodLayouts(
    [
      { id: 'pm-0', name: 'A', short: 'A', accent: '#5b8def', quickQa: null },
      { id: 'pm-1', name: 'B', short: 'B', accent: '#a78bfa', quickQa: mkQas(1)[0], quickQas: mkQas(1) }
    ],
    [],
    baseCfg
  );
  const l0 = r01.layouts.find((x) => x.leaderId === 'pm-0');
  const l1 = r01.layouts.find((x) => x.leaderId === 'pm-1');
  assert(l0.colSpan === 1 && l0.desksPerRow === 3 && l0.dividerX === l0.x + 47 && l0.deskStartX === l0.x + 52, '0 QA geometry mismatch');
  assert(l1.colSpan === 1 && l1.desksPerRow === 3 && l1.dividerX === l1.x + 47 && l1.deskStartX === l1.x + 52, '1 QA geometry mismatch');

  // 1b. 3 QAs + 2 desks stays single-col, shifts divider & deskStartX right, zero overlap
  const r3 = computeBentoPodLayouts(
    [{ id: 'pm-3', name: 'C', short: 'C', accent: '#34d399', quickQa: mkQas(3)[2], quickQas: mkQas(3) }],
    mkTasks('pm-3', 2),
    baseCfg
  );
  const l3 = r3.layouts[0];
  assert(l3.colSpan === 1, `3 QAs + 2 desks should fit in colSpan=1, got ${l3.colSpan}`);
  assert(l3.dividerX === l3.x + 69 && l3.deskStartX === l3.x + 74, `3 QAs divider/deskStart mismatch: ${JSON.stringify(l3)}`);
  assert(l3.desksPerRow === 2 && l3.rowSpan === 1, `3 QAs + 2 desks expected desksPerRow=2, rowSpan=1: ${JSON.stringify(l3)}`);
  // Rightmost QA (index 2) occupies x+30+22..x+30+22+8 = x+60, well left of divider x+69
  assert(l3.x + 30 + 2 * 11 + 8 < l3.dividerX, '3rd QA overlaps divider');

  // 1c. 3 QAs + 3 desks auto-expands to colSpan=2
  const r3x3 = computeBentoPodLayouts(
    [{ id: 'pm-3b', name: 'C2', short: 'C2', accent: '#34d399', quickQa: mkQas(3)[2], quickQas: mkQas(3) }],
    mkTasks('pm-3b', 3),
    baseCfg
  );
  assert(r3x3.layouts[0].colSpan === 2 && r3x3.layouts[0].desksPerRow === 7, `3 QAs + 3 desks should expand to colSpan=2, desksPerRow=7: ${JSON.stringify(r3x3.layouts[0])}`);

  // 1d. 8 QAs + 1 desk auto-expands to colSpan=2 and wraps to 2 QA rows (max 7/row)
  const r8 = computeBentoPodLayouts(
    [{ id: 'pm-8', name: 'D', short: 'D', accent: '#fbbf24', quickQa: mkQas(8)[7], quickQas: mkQas(8) }],
    mkTasks('pm-8', 1),
    baseCfg
  );
  const l8 = r8.layouts[0];
  assert(l8.colSpan === 2 && l8.maxQaPerRow === 7 && l8.qaRows === 2 && l8.rowSpan === 2, `8 QAs layout mismatch: ${JSON.stringify(l8)}`);
  assert(l8.x + 30 + 6 * 11 + 8 < l8.dividerX && l8.deskStartX + l8.desksPerRow * 27 <= l8.x + l8.w, '8 QAs geometry overflow');

  // 1e. Narrow viewport (gridCols=1) with 6 QAs wraps at 5/row inside POD_W=132
  const rNarrow = computeBentoPodLayouts(
    [{ id: 'pm-n', name: 'N', short: 'N', accent: '#f87171', quickQa: mkQas(6)[5], quickQas: mkQas(6) }],
    mkTasks('pm-n', 1),
    { ...baseCfg, gridCols: 1 }
  );
  const ln = rNarrow.layouts[0];
  assert(ln.colSpan === 1 && ln.maxQaPerRow === 5 && ln.qaRows === 2 && ln.rowSpan === 2 && ln.desksPerRow === 1, `Narrow 6-QA layout mismatch: ${JSON.stringify(ln)}`);
  console.log('[PASS] 1. Elastic Bento layout geometry (0/1/3/6/8 QAs, auto colSpan=2, row wrap, zero overlap)');
}

// ============================================================================
// 2. Multi-QA Store + Unified v4 WorkspaceArchiveGovernor Archival
// ============================================================================
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-multi-qa-test-'));
try {
  const dshHome = path.join(tmpRoot, 'dsh-home');
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = new PmStore(dshHome);
  const ws = { workspaceId: 'ws-multi', name: 'MultiProj', path: repoDir };
  const bundle = store.ensureProjectArchive(ws);
  const archiveId = bundle.meta.archiveId;

  // Dispatch 3 concurrent QAs
  for (let i = 1; i <= 3; i++) {
    const sid = `sess-qa-${i}`;
    store.upsertQuickQa(archiveId, sid, {
      sessionId: sid,
      title: `调研 ${i}`,
      updatedAt: `2026-12-30T10:0${i}:00.000Z`,
      status: 'running',
      logs: [{ role: 'user', text: `问题 ${i}` }]
    });
    store.trackDispatchedSession(archiveId, sid, 'qa', `调研 ${i}`);
  }
  let meta = store.getMetaByArchiveId(archiveId);
  assert(meta.quickQas?.length === 3, `Expected 3 standing quickQas, got ${meta.quickQas?.length}`);
  assert(meta.quickQaSessionId === 'sess-qa-3', `Legacy quickQaSessionId should mirror latest, got ${meta.quickQaSessionId}`);
  assert(store.isSessionDispatchedByPm(meta, 'sess-qa-1'), 'QA-1 must be recognized as PM-dispatched');
  assert(meta.sessionLifecycles?.['sess-qa-1']?.role === 'qa', 'QA-1 lifecycle role must be qa');
  assert(!meta.deskSeatOrder || !('sess-qa-1' in meta.deskSeatOrder), 'QA must NEVER receive a deskSeatOrder');

  // Promote QA-2 -> QA-1 and QA-3 remain standing!
  store.promoteQuickQaToDesk(archiveId, 'sess-qa-2', { title: '改造任务 2' });
  meta = store.getMetaByArchiveId(archiveId);
  assert(
    meta.quickQas?.map((q) => q.sessionId).join(',') === 'sess-qa-1,sess-qa-3',
    `Promoting QA-2 must preserve QA-1 and QA-3, got ${JSON.stringify(meta.quickQas)}`
  );
  assert(meta.sessionLifecycles?.['sess-qa-2']?.role === 'desk', 'Promoted QA-2 lifecycle role must switch to desk');

  // Close QA-1 -> clears awaitingReport, marks missionEnded='qa_done', leaves QA-3 standing
  const removed = store.removeQuickQa(archiveId, 'sess-qa-1');
  assert(removed.removedSessionId === 'sess-qa-1', 'removeQuickQa must return removed sessionId');
  meta = store.getMetaByArchiveId(archiveId);
  assert(meta.quickQas?.map((q) => q.sessionId).join(',') === 'sess-qa-3', 'Only QA-3 should remain standing');
  assert(meta.dispatchedSessions?.['sess-qa-1']?.awaitingReport === false, 'Closing QA-1 must clear awaitingReport');
  assert(meta.sessionLifecycles?.['sess-qa-1']?.missionEnded === 'qa_done', 'Closing QA-1 must mark missionEnded=qa_done');

  // WorkspaceArchiveGovernor archives QA-1 after 30m grace, does NOT misclassify as manual!
  const archivedCalls = [];
  const fakeWsReg = {
    archiveSession: async (sid) => {
      archivedCalls.push(sid);
    },
    unarchiveSession: async (sid) => {
      const idx = archivedCalls.indexOf(sid);
      if (idx >= 0) archivedCalls.splice(idx, 1);
    },
    get: () => ({ id: ws.workspaceId, sessionIds: ['sess-qa-1', 'sess-qa-2', 'sess-qa-3'] })
  };
  const fakeCtx = {
    get: (name) => (name === 'workspaceRegistry' ? fakeWsReg : undefined),
    on: () => () => undefined
  };
  const archiveGov = new WorkspaceArchiveGovernor(fakeCtx, store);
  const tClose = Date.parse(meta.sessionLifecycles['sess-qa-1'].lastTouchedAt);
  const sweepRes = await archiveGov.sweepArchive(
    archiveId,
    {
      resolveSessionArchiveId: () => archiveId,
      getSessionRuntimeView: () => null,
      listWorkspaceSessions: () => [
        {
          sessionId: 'sess-qa-1',
          title: '[调研] 调研 1',
          blank: false,
          archived: false,
          pinned: false,
          running: false,
          confirm: false,
          error: false,
          completed: true,
          hasUnmergedOrDirtyWorktree: false
        },
        {
          sessionId: 'sess-qa-3',
          title: '[调研] 调研 3',
          blank: false,
          archived: false,
          pinned: false,
          running: true,
          confirm: false,
          error: false,
          completed: false,
          hasUnmergedOrDirtyWorktree: false
        }
      ]
    },
    tClose + SESSION_GOVERNANCE_DEFAULTS.roundSweepGraceMs + 1000
  );
  assert(sweepRes.archivedSessionIds.includes('sess-qa-1'), `Expected QA-1 archived by WorkspaceArchiveGovernor, got ${JSON.stringify(sweepRes)}`);
  assert(!sweepRes.suggestedSessionIds.includes('sess-qa-1'), 'QA-1 must NOT be misclassified as manual suggestion');
  assert(!sweepRes.archivedSessionIds.includes('sess-qa-3'), 'Running QA-3 must NOT be archived');
  const digest = store.getMetaByArchiveId(archiveId)?.archiveDigest;
  assert(digest?.archivedItems?.some((i) => i.sessionId === 'sess-qa-1' && i.kind === 'qa'), `ArchiveDigest must record QA-1 with kind='qa': ${JSON.stringify(digest)}`);
  console.log('[PASS] 2. Multi-QA store isolation + unified v4 WorkspaceArchiveGovernor archival (qa_done)');

  // ==========================================================================
  // 3. Same-turn parallel distinct dispatch in PmDispatchWaitGuard
  // ==========================================================================
  const guard = new PmDispatchWaitGuard(store);
  guard.onPmTurnStart(archiveId, 'pm-sess-1', { turnId: 1, trigger: 'user' });
  guard.recordDispatchSuccess({
    archiveId,
    pmId: 'pm-ws-multi',
    pmSessionId: 'pm-sess-1',
    sessionId: 'qa-turn-1',
    kind: 'qa',
    action: 'start_quick_qa',
    title: '问题 A',
    args: { action: 'start_quick_qa', pmId: 'pm-ws-multi', text: '查模块 A' },
    sealTurn: true
  });
  // Distinct QA in SAME turn -> ALLOWED!
  const dDistinct = guard.evaluateToolCall({
    archiveId,
    pmId: 'pm-ws-multi',
    pmSessionId: 'pm-sess-1',
    toolName: 'pixel_pm_studio',
    action: 'start_quick_qa',
    args: { action: 'start_quick_qa', pmId: 'pm-ws-multi', text: '查模块 B' },
    isPmAgentCaller: true
  });
  assert(dDistinct.allowed === true, `Distinct same-turn start_quick_qa must be allowed, got ${JSON.stringify(dDistinct)}`);
  // Duplicate QA in SAME turn -> DENIED!
  const dDup = guard.evaluateToolCall({
    archiveId,
    pmId: 'pm-ws-multi',
    pmSessionId: 'pm-sess-1',
    toolName: 'pixel_pm_studio',
    action: 'start_quick_qa',
    args: { action: 'start_quick_qa', pmId: 'pm-ws-multi', text: '查模块 A' },
    isPmAgentCaller: true
  });
  assert(dDup.allowed === false && dDup.code === 'PM_DUPLICATE_AWAITING_DISPATCH', `Duplicate same-turn dispatch must be denied, got ${JSON.stringify(dDup)}`);
  // Snapshot polling in SAME turn -> DENIED!
  const dPoll = guard.evaluateToolCall({
    archiveId,
    pmId: 'pm-ws-multi',
    pmSessionId: 'pm-sess-1',
    toolName: 'pixel_pm_studio',
    action: 'snapshot',
    args: { action: 'snapshot', pmId: 'pm-ws-multi' },
    isPmAgentCaller: true
  });
  assert(dPoll.allowed === false && dPoll.code === 'PM_TURN_DISPATCH_SEALED', `Same-turn snapshot must be denied, got ${JSON.stringify(dPoll)}`);
  console.log('[PASS] 3. PmDispatchWaitGuard same-turn distinct parallel dispatch + duplicate/poll blocking');

  // ==========================================================================
  // 4. followupCodingSession handoffChildSessionId redirect + auto-unarchive
  // ==========================================================================
  const promptedSessions = [];
  const unarchivedSessions = [];
  const fakeEngineCtx = {
    get: (name) => {
      if (name === 'sessionController') {
        return {
          prompt: async (req) => {
            promptedSessions.push(req.sessionId);
          }
        };
      }
      if (name === 'workspaceRegistry') {
        return {
          get: () => ({ id: ws.workspaceId, sessionIds: [] }),
          unarchiveSession: async (sid) => {
            unarchivedSessions.push(sid);
          }
        };
      }
      if (name === 'sessions') {
        return { get: () => undefined };
      }
      return undefined;
    }
  };
  store.trackDispatchedSession(archiveId, 'desk-old', 'desk', '旧工位');
  store.trackDispatchedSession(archiveId, 'desk-new', 'desk', '旧工位（续）');
  store.upsertSessionLifecycle(archiveId, 'desk-old', {
    missionEnded: 'handed_off',
    handoffChildSessionId: 'desk-new'
  });
  store.upsertSessionLifecycle(archiveId, 'desk-new', {
    archivedAt: '2026-12-30T09:00:00.000Z',
    archivedBy: 'rounds'
  });
  const wtOrch = new WorktreeOrchestrator(fakeEngineCtx, store);
  const ctxGov = new ContextGovernor(fakeEngineCtx, store);
  const engine = new PmEngine(fakeEngineCtx, store, wtOrch, ctxGov);
  const followed = await engine.followupCodingSession(ws, archiveId, 'desk-old', '继续补单测', []);
  assert(followed.ok === true, `followupCodingSession failed: ${JSON.stringify(followed)}`);
  assert(followed.sessionId === 'desk-new', `Expected redirect to desk-new, got ${followed.sessionId}`);
  assert(followed.requestedSessionId === 'desk-old', 'Expected requestedSessionId=desk-old');
  assert(followed.handoffRedirected === true, 'Expected handoffRedirected=true');
  assert(followed.unarchived === true, 'Expected unarchived=true');
  assert(unarchivedSessions.includes('desk-new'), 'Expected workspaceRegistry.unarchiveSession("desk-new") to be called');
  assert(promptedSessions.length === 1 && promptedSessions[0] === 'desk-new', `Expected prompt delivered to desk-new, got ${JSON.stringify(promptedSessions)}`);
  assert(store.getMetaByArchiveId(archiveId)?.sessionLifecycles?.['desk-new']?.archivedAt === null, 'desk-new archivedAt must be cleared');
  console.log('[PASS] 4. followupCodingSession handoffChildSessionId redirect + auto-unarchive');

  console.log('\n[ALL PASS] Multi-QA, elastic Bento, parallel same-turn guard & followup redirect/unarchive verified!');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
