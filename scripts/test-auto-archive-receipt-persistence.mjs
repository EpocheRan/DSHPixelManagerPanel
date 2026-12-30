import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PmMetaSchema,
  PmPreferencesSchema,
  assertValidContract
} from '../dist/index.js';
import { PmStore } from '../dist/storage/pm-store.js';
import { WorkspaceArchiveGovernor } from '../dist/host/workspace-archive-governor.js';
import { STUDIO_CSS } from '../dist/client/styles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
];

function findBrowser() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function safeRmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore Windows file lock cleanup
  }
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Auto Archive Receipt Test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function createHostHarness(dshHome, options = {}) {
  const archivedSet = options.archivedSet ?? new Set();
  const archiveCalls = options.archiveCalls ?? [];
  const unarchiveCalls = options.unarchiveCalls ?? [];
  const listeners = new Map();

  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') {
        return {
          archiveSession: async (sid) => {
            archiveCalls.push(sid);
            archivedSet.add(sid);
          },
          unarchiveSession: async (sid) => {
            unarchiveCalls.push(sid);
            archivedSet.delete(sid);
          }
        };
      }
      return undefined;
    },
    on(event, fn) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return () => set.delete(fn);
    }
  };

  const store = new PmStore(dshHome);
  const arcGov = new WorkspaceArchiveGovernor(ctx, store);

  return {
    store,
    arcGov,
    archivedSet,
    archiveCalls,
    unarchiveCalls,
    listeners
  };
}

// =============================================================================
// PART A: Host / Store / Governor Persistence, Safety, Legacy Compat & Re-enable
// =============================================================================
async function runHostPersistenceSuite() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-arc-receipt-host-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoA = path.join(tmpRoot, 'repoA');
  const repoB = path.join(tmpRoot, 'repoB');
  initRepo(repoA);
  initRepo(repoB);

  try {
    const h1 = createHostHarness(dshHome);
    const wsA = { workspaceId: 'ws-a', name: 'DSHPixelManagerPanel', path: repoA };
    const wsB = { workspaceId: 'ws-b', name: 'OtherProject', path: repoB };
    const aidA = h1.store.ensureProjectArchive(wsA).meta.archiveId;
    const aidB = h1.store.ensureProjectArchive(wsB).meta.archiveId;

    // 1. Fresh state: default autoArchiveDigestNotice === 'show'
    const initPrefs = h1.store.getGlobalPreferences();
    assertValidContract(PmPreferencesSchema, initPrefs, 'initial-global-prefs');
    assert(initPrefs.autoArchiveDigestNotice === 'show', 'Fresh state must default autoArchiveDigestNotice to show');
    assert(!h1.store.isAutoArchiveDigestSuppressed(aidA), 'Fresh workspace must not suppress auto-archive receipt');

    // Seed PM & protected/debt sessions + 2 mission-ended sessions (exact screenshot pattern: merged desk + qa_done QA)
    h1.store.saveMeta({
      ...h1.store.getMetaByArchiveId(aidA),
      pmSessionId: 'pm-a-1',
      quickQaSessionId: 'qa-running-a',
      quickQas: [
        {
          sessionId: 'qa-running-a',
          title: '运行中调研',
          updatedAt: '2026-12-30T08:00:00.000Z',
          status: 'running',
          logs: []
        }
      ]
    });
    h1.store.saveMeta({
      ...h1.store.getMetaByArchiveId(aidB),
      pmSessionId: 'pm-b-1'
    });

    const tRound1 = Date.parse('2026-12-30T03:37:56.000Z');
    h1.arcGov.recordUserMessage(aidA, tRound1);
    h1.arcGov.recordUserMessage(aidB, tRound1);

    const sidMerged1 = 'session-d299e184-merged-1';
    const sidQa1 = 'session-260c8924-qa-1';
    const sidDebtWt = 'session-debt-wt-1';
    const sidDebtRunning = 'session-debt-run-1';
    const sidDebtPinned = 'session-debt-pin-1';

    h1.store.trackDispatchedSession(aidA, sidMerged1, 'desk', '定位并修复旧会话归档横幅反复弹出');
    h1.store.trackDispatchedSession(aidA, sidQa1, 'qa', '分析下，为啥有些会话可以自动commit');
    h1.store.trackDispatchedSession(aidA, sidDebtWt, 'desk', '未合并分支工位');
    h1.store.trackDispatchedSession(aidA, sidDebtRunning, 'desk', '运行中工位');
    h1.store.trackDispatchedSession(aidA, sidDebtPinned, 'desk', '置顶工位');

    h1.arcGov.markMissionEnded(aidA, sidMerged1, 'merged', tRound1 + 60_000);
    h1.arcGov.markMissionEnded(aidA, sidQa1, 'qa_done', tRound1 + 60_000);
    h1.arcGov.markMissionEnded(aidA, sidDebtWt, 'merged', tRound1 + 60_000);
    h1.arcGov.markMissionEnded(aidA, sidDebtRunning, 'merged', tRound1 + 60_000);
    h1.arcGov.markMissionEnded(aidA, sidDebtPinned, 'merged', tRound1 + 60_000);

    const viewsA = [
      { sessionId: 'pm-a-1', title: 'PM 主会话', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'qa-running-a', title: '运行中调研', blank: false, archived: false, pinned: false, running: true, confirm: false, error: false, completed: false, hasUnmergedOrDirtyWorktree: false },
      { sessionId: sidMerged1, title: '定位并修复旧会话归档横幅反复弹出', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: sidQa1, title: '分析下，为啥有些会话可以自动commit', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: sidDebtWt, title: '未合并分支工位', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: true },
      { sessionId: sidDebtRunning, title: '运行中工位', blank: false, archived: false, pinned: false, running: true, confirm: false, error: false, completed: false, hasUnmergedOrDirtyWorktree: false },
      { sessionId: sidDebtPinned, title: '置顶工位', blank: false, archived: false, pinned: true, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
    ];
    const viewsB = [];

    const makeProvider = (archivedSet) => ({
      resolveSessionArchiveId: (sid) => (viewsB.some((v) => v.sessionId === sid) ? aidB : aidA),
      getSessionRuntimeView: (aid, sid) => {
        const list = aid === aidB ? viewsB : viewsA;
        const found = list.find((v) => v.sessionId === sid);
        return found ? { ...found, archived: archivedSet.has(sid) } : null;
      },
      listWorkspaceSessions: (aid) => {
        const list = aid === aidB ? viewsB : viewsA;
        return list.map((v) => ({ ...v, archived: archivedSet.has(v.sessionId) }));
      }
    });

    // 2. First sweep (no dismissal yet): shows receipt with 2 archived items, spares protected/debt sessions
    const sweep1 = await h1.arcGov.sweepArchive(aidA, makeProvider(h1.archivedSet), tRound1 + 35 * 60_000);
    assert(sweep1.digestCreated, 'First auto-archive sweep must create visible receipt digest');
    assert(sweep1.archivedSessionIds.includes(sidMerged1) && sweep1.archivedSessionIds.includes(sidQa1), 'Both mission-ended sessions must auto-archive');
    for (const protectedId of ['pm-a-1', 'qa-running-a', sidDebtWt, sidDebtRunning, sidDebtPinned]) {
      assert(!h1.archivedSet.has(protectedId), `Protected/debt session ${protectedId} must NEVER be auto-archived`);
    }
    const metaAfterSweep1 = h1.store.getMetaByArchiveId(aidA);
    assertValidContract(PmMetaSchema, metaAfterSweep1, 'meta-after-sweep1');
    assert(metaAfterSweep1?.archiveDigest?.archivedItems?.length === 2, 'First receipt must show 2 archivedItems');
    assert(!metaAfterSweep1?.archiveDigest?.dismissedAt, 'First receipt must be visible (dismissedAt=null)');
    assert(metaAfterSweep1?.recentAutoArchivedItems?.length === 2, 'recentAutoArchivedItems must record both items');

    // 3. Restore button works on visible receipt and removes item from both digest & recentAutoArchivedItems
    const restored1 = await h1.arcGov.restoreArchivedSession(aidA, sidMerged1, tRound1 + 36 * 60_000);
    assert(restored1.ok && h1.unarchiveCalls.includes(sidMerged1), 'restoreArchivedSession must call unarchiveSession');
    assert(!h1.archivedSet.has(sidMerged1), 'Restored session must no longer be archived');
    const metaAfterRestore1 = h1.store.getMetaByArchiveId(aidA);
    assert(metaAfterRestore1?.archiveDigest?.archivedItems?.length === 1, 'Restoring 1 of 2 items must leave 1 item in digest');
    assert(metaAfterRestore1?.recentAutoArchivedItems?.length === 1, 'Restoring item must also remove it from recentAutoArchivedItems');

    // 4. User clicks "知道了" on the remaining auto-archive receipt
    const dismissIso = '2026-12-30T04:15:00.000Z';
    await h1.arcGov.dismissArchiveDigest(aidA, dismissIso);
    const metaAfterDismiss = h1.store.getMetaByArchiveId(aidA);
    assert(metaAfterDismiss?.archiveDigest?.dismissedAt === dismissIso, 'archiveDigest.dismissedAt must be persisted');
    assert(metaAfterDismiss?.autoArchiveDigestDismissedAt === dismissIso, 'autoArchiveDigestDismissedAt must be persisted in meta.json');
    assert(
      h1.store.getGlobalPreferences().autoArchiveDigestNotice === 'hide',
      'Clicking 知道了 on an auto-archive receipt must persist global autoArchiveDigestNotice=hide'
    );
    assert(h1.store.isAutoArchiveDigestSuppressed(aidA), 'wsA must suppress future auto-archive receipts');
    assert(h1.store.isAutoArchiveDigestSuppressed(aidB), 'wsB must also respect global autoArchiveDigestNotice=hide');

    // 5. Host restart (new PmStore & Governor from disk) + PM rotation + new batches (same round & new round & wsB)
    const h2 = createHostHarness(dshHome, { archivedSet: h1.archivedSet });
    assert(h2.store.getGlobalPreferences().autoArchiveDigestNotice === 'hide', 'autoArchiveDigestNotice=hide must survive Host restart');
    assert(h2.store.isAutoArchiveDigestSuppressed(aidA), 'Suppressed state must survive Host restart');

    // Rotate PM session
    const metaRestart = h2.store.getMetaByArchiveId(aidA);
    h2.store.saveMeta({
      ...metaRestart,
      pmSessionId: 'pm-a-2',
      previousPmSessionIds: ['pm-a-1']
    });

    // New batch in SAME round: merged desk + qa_done QA
    const sidMerged2 = 'session-batch2-merged';
    const sidQa2 = 'session-batch2-qa';
    h2.store.trackDispatchedSession(aidA, sidMerged2, 'desk', '第二批已合并任务');
    h2.store.trackDispatchedSession(aidA, sidQa2, 'qa', '第二批调研任务');
    h2.arcGov.markMissionEnded(aidA, sidMerged2, 'merged', tRound1 + 60 * 60_000);
    h2.arcGov.markMissionEnded(aidA, sidQa2, 'qa_done', tRound1 + 60 * 60_000);
    viewsA.push(
      { sessionId: sidMerged2, title: '第二批已合并任务', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: sidQa2, title: '第二批调研任务', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
    );

    const sweepBatch2 = await h2.arcGov.sweepArchive(aidA, makeProvider(h2.archivedSet), tRound1 + 95 * 60_000);
    assert(
      sweepBatch2.archivedSessionIds.includes(sidMerged2) && sweepBatch2.archivedSessionIds.includes(sidQa2),
      'Background auto-archival MUST keep working silently after dismissal'
    );
    assert(!sweepBatch2.digestCreated, 'Dismissed auto-archive receipt MUST NOT re-pop for new same-round batch');
    const metaAfterBatch2 = h2.store.getMetaByArchiveId(aidA);
    assert(metaAfterBatch2?.archiveDigest?.dismissedAt === dismissIso, 'Previous dismissed digest must remain dismissed');
    assert(
      metaAfterBatch2?.recentAutoArchivedItems?.some((i) => i.sessionId === sidMerged2) &&
        metaAfterBatch2?.recentAutoArchivedItems?.some((i) => i.sessionId === sidQa2),
      'Silently auto-archived sessions MUST be recorded in recentAutoArchivedItems for restore'
    );

    // New batch in OTHER workspace (wsB) -> also silent!
    const sidB1 = 'session-wsb-qa-1';
    h2.store.trackDispatchedSession(aidB, sidB1, 'qa', 'B 工作区调研');
    h2.arcGov.markMissionEnded(aidB, sidB1, 'qa_done', tRound1 + 60 * 60_000);
    viewsB.push({
      sessionId: sidB1,
      title: 'B 工作区调研',
      blank: false,
      archived: false,
      pinned: false,
      running: false,
      confirm: false,
      error: false,
      completed: true,
      hasUnmergedOrDirtyWorktree: false
    });
    const sweepB = await h2.arcGov.sweepArchive(aidB, makeProvider(h2.archivedSet), tRound1 + 95 * 60_000);
    assert(sweepB.archivedSessionIds.includes(sidB1), 'wsB auto-archive must still run silently');
    assert(!sweepB.digestCreated, 'wsB must NOT pop auto-archive receipt once globally dismissed');

    // New WORK ROUND (+1 day) with BOTH an auto-archived desk AND a brand-new manual suggestion:
    // Auto-archive stays silent, while ONLY the new manual suggestion appears!
    const sidRound2Desk = 'session-round2-desk';
    const sidNewManual = 'session-round2-manual';
    h2.store.trackDispatchedSession(aidA, sidRound2Desk, 'desk', '上一轮旧工位');
    h2.arcGov.recordSessionAcknowledged(aidA, sidRound2Desk, tRound1 + 100 * 60_000);
    viewsA.push(
      { sessionId: sidRound2Desk, title: '上一轮旧工位', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: sidNewManual, title: '新开的手动会话', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
    );
    const tNextDay = Date.parse('2026-12-31T01:00:00.000Z'); // Thu 09:00 +8
    const r2 = h2.arcGov.recordUserMessage(aidA, tNextDay);
    assert(r2.startedNewRound, 'Next workday must start new round');
    // Remove debt items from roundSweepDue noise for this assertion by checking archivedItems vs suggestedItems
    const sweepNextDay = await h2.arcGov.sweepArchive(aidA, makeProvider(h2.archivedSet), tNextDay + 35 * 60_000);
    assert(sweepNextDay.archivedSessionIds.includes(sidRound2Desk), 'New round must still auto-archive untouched PM desk');
    assert(sweepNextDay.suggestedSessionIds.includes(sidNewManual), 'New manual session must still be suggested');
    const digestNextDay = h2.store.getMetaByArchiveId(aidA)?.archiveDigest;
    assert(
      (digestNextDay?.archivedItems?.length ?? 0) === 0,
      `Suppressed auto-archive receipt must NOT inject archivedItems into suggestion digest, got ${JSON.stringify(digestNextDay?.archivedItems)}`
    );
    assert(
      digestNextDay?.suggestedItems?.some((i) => i.sessionId === sidNewManual),
      'Suggestion items must still render cleanly while auto-archive receipt is hidden'
    );

    // Restoring from silent history (recentAutoArchivedItems) via restoreArchivedSession AND native hook
    await h2.arcGov.restoreArchivedSession(aidA, sidMerged2, tNextDay + 36 * 60_000);
    assert(!h2.archivedSet.has(sidMerged2), 'Restoring silently archived session must unarchive it');
    assert(
      !h2.store.getMetaByArchiveId(aidA)?.recentAutoArchivedItems?.some((i) => i.sessionId === sidMerged2),
      'Restored session must be removed from recentAutoArchivedItems'
    );
    const detachHooks = h2.arcGov.registerNativeHooks(makeProvider(h2.archivedSet));
    for (const fn of h2.listeners.get('workspace/session-unarchiving') ?? []) {
      await fn({ sessionId: sidQa2 });
    }
    detachHooks();
    assert(
      !h2.store.getMetaByArchiveId(aidA)?.recentAutoArchivedItems?.some((i) => i.sessionId === sidQa2),
      'Native workspace/session-unarchiving must also prune recentAutoArchivedItems'
    );

    // 6. Re-enable autoArchiveDigestNotice = 'show' in Settings -> future batch displays receipt again!
    h2.store.saveGlobalPreferences({
      ...h2.store.getGlobalPreferences(),
      autoArchiveDigestNotice: 'show'
    });
    assert(h2.store.getGlobalPreferences().autoArchiveDigestNotice === 'show', 'Re-enabled setting must persist as show');
    assert(!h2.store.isAutoArchiveDigestSuppressed(aidA), 'Re-enabling must clear autoArchiveDigestDismissedAt');

    const sidReenabledQa = 'session-reenabled-qa';
    h2.store.trackDispatchedSession(aidA, sidReenabledQa, 'qa', '重开提示后的调研');
    h2.arcGov.markMissionEnded(aidA, sidReenabledQa, 'qa_done', tNextDay + 40 * 60_000);
    viewsA.push({
      sessionId: sidReenabledQa,
      title: '重开提示后的调研',
      blank: false,
      archived: false,
      pinned: false,
      running: false,
      confirm: false,
      error: false,
      completed: true,
      hasUnmergedOrDirtyWorktree: false
    });
    // Dismiss the manual-only digest first so we verify clean re-enabled auto-archive card
    await h2.arcGov.dismissArchiveDigest(aidA, '2026-12-31T01:41:00.000Z');
    // Note: dismissing a manual-only digest MUST NOT re-hide autoArchiveDigestNotice!
    assert(
      h2.store.getGlobalPreferences().autoArchiveDigestNotice === 'show',
      'Dismissing a suggestion-ONLY digest must NOT hide autoArchiveDigestNotice'
    );
    const sweepAfterReenable = await h2.arcGov.sweepArchive(aidA, makeProvider(h2.archivedSet), tNextDay + 75 * 60_000);
    assert(sweepAfterReenable.digestCreated, 'After re-enabling notice, next auto-archive batch must show receipt again');
    assert(
      h2.store.getMetaByArchiveId(aidA)?.archiveDigest?.archivedItems?.some((i) => i.sessionId === sidReenabledQa),
      'Re-enabled receipt must list newly auto-archived session'
    );

    // 7. Legacy upgrade compatibility: disk has legacy global-preferences.json (no autoArchiveDigestNotice)
    //    AND legacy meta.json with archiveDigest.dismissedAt + archivedItems (exact production disk state!)
    const legacyHome = path.join(tmpRoot, 'dsh-legacy');
    const legacyRepo = path.join(tmpRoot, 'repo-legacy');
    initRepo(legacyRepo);
    const hLegBoot = createHostHarness(legacyHome);
    const wsLeg = { workspaceId: 'ws-leg', name: 'DSHPixelManagerPanel', path: legacyRepo };
    const aidLeg = hLegBoot.store.ensureProjectArchive(wsLeg).meta.archiveId;
    // Write legacy global-preferences.json WITHOUT autoArchiveDigestNotice
    fs.writeFileSync(
      path.join(legacyHome, 'plugins', 'pixel-pm', 'global-preferences.json'),
      JSON.stringify({
        isolation: 'worktree',
        mergePolicy: 'auto_green',
        contextPolicy: 'auto',
        archivePolicy: 'rounds',
        reportStyle: 'urgent',
        pmRollover: 'day_and_ctx',
        pmToolPolicy: 'full_access',
        taskModel: { mode: 'follow_pm' }
      }, null, 2),
      'utf8'
    );
    // Write legacy meta.json with dismissed auto-archive digest (exact shape of user's real meta.json!)
    hLegBoot.store.saveMeta({
      ...hLegBoot.store.getMetaByArchiveId(aidLeg),
      archiveDigest: {
        roundId: 'round-1798601876673',
        archivedSessionIds: ['session-old-1', 'session-old-2'],
        suggestedSessionIds: [],
        debtSessionIds: [],
        archivedItems: [
          { sessionId: 'session-old-1', title: '定位并修复旧会话归档横幅反复弹出（已合并）', reason: '使命结束', kind: 'desk' },
          { sessionId: 'session-old-2', title: '用户问：「分析下，为啥有些会话（马仔）可以自动commi（调研已完结）', reason: '调研已完结', kind: 'qa' }
        ],
        suggestedItems: [],
        debtItems: [],
        createdAt: '2026-12-30T09:46:47.820Z',
        dismissedAt: '2026-12-30T10:03:59.463Z'
      }
    });
    // Boot fresh store simulating plugin upgrade / hot reload
    const hLegUpgraded = createHostHarness(legacyHome);
    assert(
      hLegUpgraded.store.getGlobalPreferences().autoArchiveDigestNotice === 'hide',
      'Legacy upgrade with prior dismissed auto-archive digest must auto-resolve autoArchiveDigestNotice=hide'
    );
    assert(
      hLegUpgraded.store.isAutoArchiveDigestSuppressed(aidLeg),
      'Legacy upgraded workspace must immediately suppress future auto-archive popups without needing another click'
    );

    console.log('[PASS] PART A: Host/Store/Governor persistence, silent background archival, protection, restore, re-enable & legacy upgrade compatibility.');
  } finally {
    safeRmDir(tmpRoot);
  }
}

// =============================================================================
// PART B: Real Headless Browser E2E Suite (PmWorkbench + PixelSettingsSection + Real HTTP API)
// =============================================================================
const MINI_REACT_SOURCE = `
const MiniReact = (() => {
  const Fragment = Symbol('Fragment');
  let roots = [];
  let currentComp = null;
  let hookIdx = 0;
  let compStates = new Map();
  let renderQueued = false;

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      for (const root of roots) {
        if (root.mounted) renderRoot(root);
      }
    });
  }

  function depsChanged(prev, next) {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  function useState(initial) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    if (!(idx in state.hooks)) {
      state.hooks[idx] = typeof initial === 'function' ? initial() : initial;
    }
    const setState = (updater) => {
      const st = compStates.get(key);
      if (!st) return;
      const prev = st.hooks[idx];
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (!Object.is(prev, next)) {
        st.hooks[idx] = next;
        scheduleRender();
      }
    };
    return [state.hooks[idx], setState];
  }

  function useRef(initial) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    if (!(idx in state.hooks)) {
      state.hooks[idx] = { current: initial };
    }
    return state.hooks[idx];
  }

  function useMemo(factory, deps) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    const existing = state.hooks[idx];
    if (!existing || depsChanged(existing.deps, deps)) {
      const value = factory();
      state.hooks[idx] = { value, deps };
      return value;
    }
    return existing.value;
  }

  function useCallback(fn, deps) {
    return useMemo(() => fn, deps);
  }

  function useEffect(fn, deps) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    const existing = state.hooks[idx];
    if (!existing || depsChanged(existing.deps, deps)) {
      state.pendingEffects.push({ idx, fn, deps, prevCleanup: existing?.cleanup });
      state.hooks[idx] = { deps, cleanup: existing?.cleanup };
    }
  }

  function createElement(type, props, ...children) {
    const flat = [];
    const push = (c) => {
      if (Array.isArray(c)) c.forEach(push);
      else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
    };
    children.forEach(push);
    return { type, props: props || {}, children: flat };
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SVG_TAGS = new Set(['svg', 'path', 'rect', 'circle', 'line', 'polyline', 'polygon', 'g', 'defs', 'linearGradient', 'stop', 'ellipse', 'text']);

  function buildDom(vnode, pathKey, usedKeys, effectsQueue, inSvg = false) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null;
    if (typeof vnode === 'string' || typeof vnode === 'number') {
      return document.createTextNode(String(vnode));
    }
    if (vnode.type === Fragment) {
      const frag = document.createDocumentFragment();
      vnode.children.forEach((c, i) => {
        const node = buildDom(c, pathKey + '.f' + i, usedKeys, effectsQueue, inSvg);
        if (node) frag.appendChild(node);
      });
      return frag;
    }
    if (typeof vnode.type === 'function') {
      const compKey = pathKey + ':' + (vnode.type.name || 'C') + ':' + (vnode.props?.key ?? '');
      usedKeys.add(compKey);
      let state = compStates.get(compKey);
      if (!state) {
        state = { hooks: [], pendingEffects: [] };
        compStates.set(compKey, state);
      }
      state.pendingEffects = [];
      const prevComp = currentComp;
      const prevIdx = hookIdx;
      currentComp = compKey;
      hookIdx = 0;
      const out = vnode.type({ ...vnode.props, children: vnode.children });
      currentComp = prevComp;
      hookIdx = prevIdx;
      if (state.pendingEffects.length > 0) {
        effectsQueue.push({ state, pending: state.pendingEffects.slice() });
      }
      return buildDom(out, compKey, usedKeys, effectsQueue, inSvg);
    }
    const isSvg = inSvg || vnode.type === 'svg' || SVG_TAGS.has(vnode.type);
    const el = isSvg ? document.createElementNS(SVG_NS, vnode.type) : document.createElement(vnode.type);
    const props = vnode.props || {};
    for (const [k, v] of Object.entries(props)) {
      if (k === 'key' || k === 'children' || v === undefined || v === null) continue;
      if (k === 'ref') {
        if (typeof v === 'function') v(el);
        else if (typeof v === 'object') v.current = el;
      } else if (k === 'className') {
        if (isSvg) el.setAttribute('class', String(v));
        else el.className = String(v);
      } else if (k === 'style' && typeof v === 'object') {
        Object.assign(el.style, v);
      } else if (k.startsWith('on') && typeof v === 'function') {
        const evName = k.slice(2).toLowerCase();
        el.addEventListener(evName, v);
      } else if (k === 'disabled' || k === 'checked' || k === 'readOnly' || k === 'selected') {
        el[k] = Boolean(v);
      } else if (k === 'value') {
        el.value = String(v);
      } else {
        el.setAttribute(k, String(v));
      }
    }
    vnode.children.forEach((c, i) => {
      const childKey = c && typeof c === 'object' && c.props && c.props.key != null ? String(c.props.key) : String(i);
      const node = buildDom(c, pathKey + '.' + childKey, usedKeys, effectsQueue, isSvg);
      if (node) el.appendChild(node);
    });
    return el;
  }

  function renderRoot(root) {
    const usedKeys = new Set();
    const effectsQueue = [];
    const dom = buildDom(root.renderFn(), root.id, usedKeys, effectsQueue, false);
    for (const [k, st] of [...compStates.entries()]) {
      if (k.startsWith(root.id + ':') && !usedKeys.has(k)) {
        for (const h of st.hooks) {
          if (h && typeof h.cleanup === 'function') {
            try { h.cleanup(); } catch {}
          }
        }
        compStates.delete(k);
      }
    }
    root.container.innerHTML = '';
    if (dom) root.container.appendChild(dom);
    for (const { state, pending } of effectsQueue) {
      for (const eff of pending) {
        if (typeof eff.prevCleanup === 'function') {
          try { eff.prevCleanup(); } catch {}
        }
        const cleanup = eff.fn();
        state.hooks[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
      }
    }
  }

  function mount(container, renderFn, id = 'root') {
    const root = { id, container, renderFn, mounted: true };
    roots = roots.filter((r) => r.id !== id);
    roots.push(root);
    renderRoot(root);
    return {
      rerender() {
        if (root.mounted) renderRoot(root);
      },
      unmount() {
        root.mounted = false;
        for (const [k, st] of [...compStates.entries()]) {
          if (k.startsWith(id + ':')) {
            for (const h of st.hooks) {
              if (h && typeof h.cleanup === 'function') {
                try { h.cleanup(); } catch {}
              }
            }
            compStates.delete(k);
          }
        }
        container.innerHTML = '';
      }
    };
  }

  return { Fragment, createElement, useState, useRef, useMemo, useCallback, useEffect, mount };
})();
`;

async function waitForCdpEndpoint(port) {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`CDP endpoint did not come up on port ${port}`);
}

async function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let seq = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  return {
    send(method, params = {}) {
      const id = seq++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    close() {
      try { ws.close(); } catch {}
    }
  };
}

async function runBrowserE2E() {
  const browserBin = findBrowser();
  assert(browserBin, 'Real headless Chromium/Edge browser is required for E2E regression');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-arc-receipt-e2e-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoA = path.join(tmpRoot, 'repoA');
  const repoB = path.join(tmpRoot, 'repoB');
  initRepo(repoA);
  initRepo(repoB);

  const archivedSet = new Set();
  const archiveCalls = [];
  const unarchiveCalls = [];
  let harness = createHostHarness(dshHome, { archivedSet, archiveCalls, unarchiveCalls });

  const wsA = { workspaceId: 'ws-a', name: 'DSHPixelManagerPanel', path: repoA };
  const wsB = { workspaceId: 'ws-b', name: 'AgentDailyWork', path: repoB };
  const aidA = harness.store.ensureProjectArchive(wsA).meta.archiveId;
  const aidB = harness.store.ensureProjectArchive(wsB).meta.archiveId;

  harness.store.saveMeta({ ...harness.store.getMetaByArchiveId(aidA), pmSessionId: 'pm-a-1' });
  harness.store.saveMeta({ ...harness.store.getMetaByArchiveId(aidB), pmSessionId: 'pm-b-1' });

  const t0 = Date.parse('2026-12-30T03:37:56.000Z');
  harness.arcGov.recordUserMessage(aidA, t0);
  harness.arcGov.recordUserMessage(aidB, t0);

  const sidA1 = 'session-d299e184-merged';
  const sidA2 = 'session-260c8924-qa';
  const sidB1 = 'session-wsb-old-1';

  harness.store.trackDispatchedSession(aidA, sidA1, 'desk', '定位并修复旧会话归档横幅反复弹出');
  harness.store.trackDispatchedSession(aidA, sidA2, 'qa', '用户问：为啥有些会话可以自动commit');
  harness.store.trackDispatchedSession(aidB, sidB1, 'qa', 'B 工作区旧调研');
  harness.arcGov.markMissionEnded(aidA, sidA1, 'merged', t0 + 60_000);
  harness.arcGov.markMissionEnded(aidA, sidA2, 'qa_done', t0 + 60_000);
  harness.arcGov.markMissionEnded(aidB, sidB1, 'qa_done', t0 + 60_000);

  const viewsA = [
    { sessionId: sidA1, title: '定位并修复旧会话归档横幅反复弹出', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
    { sessionId: sidA2, title: '用户问：为啥有些会话可以自动commit', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
  ];
  const viewsB = [
    { sessionId: sidB1, title: 'B 工作区旧调研', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
  ];

  const makeProvider = () => ({
    resolveSessionArchiveId: (sid) => (viewsB.some((v) => v.sessionId === sid) ? aidB : aidA),
    getSessionRuntimeView: (aid, sid) => {
      const list = aid === aidB ? viewsB : viewsA;
      const found = list.find((v) => v.sessionId === sid);
      return found ? { ...found, archived: archivedSet.has(sid) } : null;
    },
    listWorkspaceSessions: (aid) => {
      const list = aid === aidB ? viewsB : viewsA;
      return list.map((v) => ({ ...v, archived: archivedSet.has(v.sessionId) }));
    }
  });

  // Trigger initial auto-archive receipts in BOTH wsA and wsB (before user ever dismissed!)
  await harness.arcGov.sweepArchive(aidA, makeProvider(), t0 + 35 * 60_000);
  await harness.arcGov.sweepArchive(aidB, makeProvider(), t0 + 35 * 60_000);

  let revision = 1;
  const buildLeader = (pmId, ws, aid) => {
    const meta = harness.store.getMetaByArchiveId(aid);
    return {
      id: pmId,
      workspaceId: ws.workspaceId,
      workspacePath: ws.path,
      archiveId: aid,
      name: ws.name,
      short: ws.name.slice(0, 10),
      accent: '#5b8def',
      quickQa: null,
      chat: [],
      timeline: [],
      projectFile: '# Project',
      memoryFile: '# Memory',
      pendingNotes: [],
      repoSources: [],
      prefOverrides: harness.store.readPrefOverrides(aid),
      readyWorktrees: [],
      readCompletedSessionIds: [],
      suggestedRecovery: null,
      pmSessionId: meta?.pmSessionId ?? null,
      pmSessionHistory: [],
      archiveDigest: meta?.archiveDigest ?? null,
      autoArchiveDigestDismissedAt: meta?.autoArchiveDigestDismissedAt ?? null,
      recentAutoArchivedItems: meta?.recentAutoArchivedItems ?? [],
      workRound: meta?.workRound ?? null
    };
  };

  const buildSnapshot = () => ({
    revision: revision++,
    hostInstanceId: 'e2e-auto-receipt',
    dshVersion: '0.4.0',
    globalPreferences: harness.store.getGlobalPreferences(),
    availableModels: [],
    leaders: [
      buildLeader('pm-a', wsA, aidA),
      buildLeader('pm-b', wsB, aidB)
    ],
    tasks: [],
    unboundArchives: []
  });

  let batchCounter = 2;
  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch {
          resolve({});
        }
      });
    });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = url.pathname;
    try {
      if (p === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>${STUDIO_CSS}</style>
  <style>
    body { margin: 0; background: #0f1018; color: #e6e7f2; font-family: system-ui, sans-serif; }
    #app { width: 960px; height: 760px; display: flex; flex-direction: column; }
    .e2e-bar { display: flex; gap: 6px; padding: 6px 10px; background: #181a24; border-bottom: 1px solid #2b2e3d; }
    .e2e-stage { flex: 1; min-height: 0; display: flex; }
  </style>
</head>
<body>
  <div id="app"></div>
  <script>${MINI_REACT_SOURCE}</script>
  <script type="module">
    import { createPmWorkbench } from '/dist/client/components/PmWorkbench.js';
    import { createPixelSettingsSection } from '/dist/client/components/PixelSettingsSection.js';
    import * as api from '/dist/client/api.js';

    const React = MiniReact;
    const h = React.createElement;
    const ctx = { get: () => undefined, on: () => () => {} };
    const PmWorkbench = createPmWorkbench(React, ctx);
    const PixelSettingsSection = createPixelSettingsSection(React);

    function HarnessApp() {
      const [snap, setSnap] = React.useState(null);
      const [activePmId, setActivePmId] = React.useState('pm-a');
      const [viewMode, setViewMode] = React.useState('workbench');

      const loadSnapshot = React.useCallback(async () => {
        const next = await api.fetchStudioSnapshot();
        setSnap(next);
      }, []);

      React.useEffect(() => {
        void loadSnapshot();
      }, [loadSnapshot]);

      const leader = snap?.leaders?.find((l) => l.id === activePmId) ?? snap?.leaders?.[0] ?? null;

      return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%' } },
        h('div', { className: 'e2e-bar' },
          h('button', { type: 'button', 'data-e2e-ws': 'pm-a', onClick: () => { setViewMode('workbench'); setActivePmId('pm-a'); } }, 'WS A'),
          h('button', { type: 'button', 'data-e2e-ws': 'pm-b', onClick: () => { setViewMode('workbench'); setActivePmId('pm-b'); } }, 'WS B'),
          h('button', { type: 'button', 'data-e2e-view': 'settings', onClick: () => setViewMode('settings') }, 'Settings'),
          h('button', { type: 'button', 'data-e2e-refresh': 'true', onClick: () => void loadSnapshot() }, 'Refresh')
        ),
        h('div', { className: 'e2e-stage' },
          viewMode === 'settings'
            ? h(PixelSettingsSection, null)
            : h(PmWorkbench, {
                leader,
                tasks: [],
                activeTarget: leader ? { type: 'pm', pmId: leader.id } : null,
                globalPreferences: snap?.globalPreferences,
                busy: false,
                statusMessage: null,
                onSelectTarget: () => {},
                onOpenNativeSession: () => {},
                onRecoverPmSession: () => {},
                onRecoverQaSession: () => {},
                onCloseQuickQa: () => {},
                onPromoteQuickQa: () => {},
                onSaveManagedFile: () => {},
                onClearMemory: () => {},
                onAddPendingNote: () => {},
                onChangePendingTarget: () => {},
                onCommitPendingNote: () => {},
                onDismissPendingNote: () => {},
                onAddRepoSource: () => {},
                onRemoveRepoSource: () => {},
                onRebindArchive: () => {},
                onMergeBranch: () => {},
                onKeepBranch: () => {},
                onResolveConflictBranch: () => {},
                onMarkTaskRead: () => {},
                onRetryTask: () => {},
                onRestoreArchivedSession: async (pmId, sessionId) => {
                  const res = await api.restoreArchivedSession(pmId, sessionId);
                  if (res?.snapshot) setSnap(res.snapshot);
                  return res;
                },
                onDismissArchiveDigest: async (pmId) => {
                  const res = await api.dismissArchiveDigest(pmId);
                  if (res?.snapshot) setSnap(res.snapshot);
                  return res;
                },
                onSetAutoArchiveDigestNotice: async (notice) => {
                  const res = await api.updateGlobalPmPreferences({ autoArchiveDigestNotice: notice }, false);
                  if (res?.snapshot) setSnap(res.snapshot);
                  return res;
                }
              })
        )
      );
    }

    MiniReact.mount(document.getElementById('app'), () => h(HarnessApp, null), 'e2e');
  </script>
</body>
</html>`);
        return;
      }

      if (p.startsWith('/dist/')) {
        const target = path.join(ROOT, p.slice(1));
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end(fs.readFileSync(target, 'utf8'));
          return;
        }
      }

      if (req.method === 'GET' && p === '/api/pixel-office-pm/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(buildSnapshot()));
        return;
      }

      if (req.method === 'GET' && p === '/api/pixel-office-pm/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, models: [], snapshot: buildSnapshot() }));
        return;
      }

      if (req.method === 'GET' && p === '/api/pixel-office-pm/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': ok\n\n');
        return;
      }

      if (req.method === 'POST' && p === '/api/pixel-office-pm/archive/dismiss-digest') {
        const body = await readBody(req);
        const aid = body.pmId === 'pm-b' ? aidB : aidA;
        await harness.arcGov.dismissArchiveDigest(aid);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, snapshot: buildSnapshot() }));
        return;
      }

      if (req.method === 'POST' && p === '/api/pixel-office-pm/archive/restore') {
        const body = await readBody(req);
        const aid = body.pmId === 'pm-b' ? aidB : aidA;
        const restored = await harness.arcGov.restoreArchivedSession(aid, String(body.sessionId || ''));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, handoffSuggested: restored.handoffSuggested, snapshot: buildSnapshot() }));
        return;
      }

      if (req.method === 'POST' && p === '/api/pixel-office-pm/prefs/global') {
        const body = await readBody(req);
        const cur = harness.store.getGlobalPreferences();
        const next = harness.store.saveGlobalPreferences({
          ...cur,
          ...(body.preferences || {})
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, globalPreferences: next, snapshot: buildSnapshot() }));
        return;
      }

      if (req.method === 'POST' && p === '/api/e2e/restart-and-sweep') {
        // Simulate Host restart + PM rotation + new auto-archive batch!
        harness = createHostHarness(dshHome, { archivedSet, archiveCalls, unarchiveCalls });
        const curMeta = harness.store.getMetaByArchiveId(aidA);
        harness.store.saveMeta({
          ...curMeta,
          pmSessionId: `pm-a-rot-${batchCounter}`,
          previousPmSessionIds: [...(curMeta.previousPmSessionIds ?? []), curMeta.pmSessionId].filter(Boolean)
        });
        const sidNew = `session-batch-${batchCounter}-qa`;
        batchCounter += 1;
        harness.store.trackDispatchedSession(aidA, sidNew, 'qa', `第 ${batchCounter} 批自动归档调研`);
        const tNow = t0 + batchCounter * 60 * 60_000;
        harness.arcGov.markMissionEnded(aidA, sidNew, 'qa_done', tNow);
        viewsA.push({
          sessionId: sidNew,
          title: `第 ${batchCounter} 批自动归档调研`,
          blank: false,
          archived: false,
          pinned: false,
          running: false,
          confirm: false,
          error: false,
          completed: true,
          hasUnmergedOrDirtyWorktree: false
        });
        const sweepRes = await harness.arcGov.sweepArchive(aidA, makeProvider(), tNow + 35 * 60_000);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sidNew, sweepRes, snapshot: buildSnapshot() }));
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const cdpPort = 9400 + Math.floor(Math.random() * 400);
  const userDataDir = path.join(tmpRoot, 'chrome-profile');
  fs.mkdirSync(userDataDir, { recursive: true });

  const chrome = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1024,800',
      `${baseUrl}/`
    ],
    { stdio: 'ignore' }
  );

  let cdp = null;
  try {
    const wsUrl = await waitForCdpEndpoint(cdpPort);
    cdp = await createCdpClient(wsUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const evalJs = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      });
      if (res.exceptionDetails) {
        throw new Error(`Browser eval error: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value;
    };

    const waitFor = async (predicateExpr, desc, timeoutMs = 8000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const val = await evalJs(predicateExpr);
        if (val) return val;
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`Timed out waiting for: ${desc}`);
    };

    // 1. Initial load: auto-archive receipt card appears with 2 items
    await waitFor(`Boolean(document.querySelector('[data-pm-archive-digest="true"]'))`, 'initial auto-archive receipt card');
    const initCard = await evalJs(`(() => {
      const card = document.querySelector('[data-pm-archive-digest="true"]');
      return {
        title: card?.querySelector('.pm-studio-digest-title')?.textContent || '',
        archivedCount: card?.getAttribute('data-pm-digest-archived-count'),
        items: card?.querySelectorAll('[data-pm-digest-archived-item]').length || 0
      };
    })()`);
    assert(initCard.title.includes('已自动收纳 2 个旧会话进归档'), `Expected 2-item headline, got ${initCard.title}`);
    assert(initCard.items === 2, `Expected 2 archived items in DOM, got ${initCard.items}`);

    // 2. Click "恢复" on item 1 inside the receipt card -> genuinely restores & count updates 2 -> 1
    await evalJs(`document.querySelector('[data-pm-digest-restore-archived="${sidA1}"]')?.click()`);
    await waitFor(
      `document.querySelector('[data-pm-archive-digest="true"]')?.getAttribute('data-pm-digest-archived-count') === '1'`,
      'count decrement 2 -> 1 after restore'
    );
    assert(unarchiveCalls.includes(sidA1), 'Clicking 恢复 on receipt card must call real unarchiveSession');

    // 3. Click "知道了" -> card immediately disappears from DOM
    await evalJs(`document.querySelector('[data-pm-digest-dismiss="true"]')?.click()`);
    await waitFor(`!document.querySelector('[data-pm-archive-digest="true"]')`, 'card removed from DOM after 知道了');

    // 4. Reload page + switch to WS B (which had pre-existing un-dismissed auto-archive digest!) -> ZERO popup!
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitFor(`Boolean(document.querySelector('[data-e2e-ws="pm-b"]'))`, 'app mounted after reload');
    await new Promise((r) => setTimeout(r, 250));
    assert(
      !(await evalJs(`Boolean(document.querySelector('[data-pm-archive-digest="true"]'))`)),
      'Auto-archive receipt MUST stay hidden after page reload'
    );

    await evalJs(`document.querySelector('[data-e2e-ws="pm-b"]')?.click()`);
    await new Promise((r) => setTimeout(r, 200));
    assert(
      !(await evalJs(`Boolean(document.querySelector('[data-pm-archive-digest="true"]'))`)),
      'Switching to WS B with pre-existing auto-archive digest MUST NOT pop up once dismissed'
    );

    // 5. Switch back to WS A, simulate Host restart + PM rotation + new auto-archive batch -> STILL ZERO popup!
    await evalJs(`document.querySelector('[data-e2e-ws="pm-a"]')?.click()`);
    const restartRes = await evalJs(`fetch('/api/e2e/restart-and-sweep', { method: 'POST' }).then((r) => r.json())`);
    assert(restartRes.sweepRes.archivedSessionIds.includes(restartRes.sidNew), 'Background auto-archival must still archive new batch after restart');
    assert(!restartRes.sweepRes.digestCreated, 'Backend must NOT create visible digest for new batch while hidden');
    await evalJs(`document.querySelector('[data-e2e-refresh="true"]')?.click()`);
    await new Promise((r) => setTimeout(r, 250));
    assert(
      !(await evalJs(`Boolean(document.querySelector('[data-pm-archive-digest="true"]'))`)),
      'Auto-archive receipt MUST NOT reappear after Host restart + PM rotation + new auto-archive batch'
    );

    // 6. Switch to "项目状态" tab -> expand "最近自动归档" -> restore silently archived item -> click "重新开启提示"
    await evalJs(`Array.from(document.querySelectorAll('.pm-studio-tab')).find((b) => b.textContent === '项目状态')?.click()`);
    await waitFor(`Boolean(document.querySelector('[data-pm-auto-archive-history="true"]'))`, '最近自动归档 section in 项目状态');
    await evalJs(`document.querySelector('[data-pm-auto-archive-history="true"] .pm-studio-sec-hd')?.click()`);
    await waitFor(
      `Boolean(document.querySelector('[data-pm-history-restore-archived="${restartRes.sidNew}"]'))`,
      'silently auto-archived item listed with 恢复 button in 项目状态'
    );

    // Restore the silently archived item from 项目状态
    await evalJs(`document.querySelector('[data-pm-history-restore-archived="${restartRes.sidNew}"]')?.click()`);
    await waitFor(
      `!document.querySelector('[data-pm-history-archived-item="${restartRes.sidNew}"]')`,
      'restored session removed from 最近自动归档'
    );
    assert(unarchiveCalls.includes(restartRes.sidNew), 'Restoring from 项目状态 must invoke unarchiveSession');

    // Click "重新开启提示" in 项目状态 -> persists autoArchiveDigestNotice = 'show'
    await evalJs(`document.querySelector('[data-pm-auto-archive-enable-notice="true"]')?.click()`);
    await waitFor(`!document.querySelector('[data-pm-auto-archive-restore-row="true"]')`, 'restore notice row disappears once re-enabled');
    assert(
      harness.store.getGlobalPreferences().autoArchiveDigestNotice === 'show',
      'Clicking 重新开启提示 must persist autoArchiveDigestNotice=show'
    );

    // 7. Trigger another new batch -> switch back to 对话 -> receipt reappears!
    const batchAfterEnable = await evalJs(`fetch('/api/e2e/restart-and-sweep', { method: 'POST' }).then((r) => r.json())`);
    assert(batchAfterEnable.sweepRes.digestCreated, 'Re-enabled notice must produce new receipt digest on next batch');
    await evalJs(`document.querySelector('[data-e2e-refresh="true"]')?.click()`);
    await evalJs(`Array.from(document.querySelectorAll('.pm-studio-tab')).find((b) => b.textContent === '对话')?.click()`);
    await waitFor(`Boolean(document.querySelector('[data-pm-archive-digest="true"]'))`, 'receipt card reappears after explicit re-enable');

    // 8. Open PixelSettingsSection -> verify toggle & switch to "隐藏" -> reload -> hidden again!
    await evalJs(`document.querySelector('[data-e2e-view="settings"]')?.click()`);
    await waitFor(`Boolean(document.querySelector('[data-pref-option="autoArchiveDigestNotice:hide"]'))`, 'Settings toggle for 自动收纳回执提示');
    await evalJs(`document.querySelector('[data-pref-option="autoArchiveDigestNotice:hide"]')?.click()`);
    await waitFor(
      `document.querySelector('[data-pref-option="autoArchiveDigestNotice:hide"]')?.getAttribute('aria-pressed') === 'true'`,
      'Settings toggle switched to 隐藏'
    );
    assert(
      harness.store.getGlobalPreferences().autoArchiveDigestNotice === 'hide',
      'Settings toggle 隐藏 must persist autoArchiveDigestNotice=hide'
    );
    await evalJs(`document.querySelector('[data-e2e-ws="pm-a"]')?.click()`);
    await evalJs(`document.querySelector('[data-e2e-refresh="true"]')?.click()`);
    await waitFor(
      `!document.querySelector('[data-pm-archive-digest="true"]')`,
      'auto-archive receipt card hides after Settings toggle'
    );
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitFor(`Boolean(document.querySelector('[data-e2e-ws="pm-a"]'))`, 'reloaded after Settings hide');
    await new Promise((r) => setTimeout(r, 200));
    assert(
      !(await evalJs(`Boolean(document.querySelector('[data-pm-archive-digest="true"]'))`)),
      'Hiding via Settings must persist across reload'
    );

    console.log('[PASS] PART B: Real headless browser E2E verified (first display -> restore -> dismiss -> reload/switch/restart/rotation/new-batch silent -> history restore -> re-enable -> Settings toggle).');
  } finally {
    cdp?.close();
    try { chrome.kill(); } catch {}
    server.close();
    safeRmDir(tmpRoot);
  }
}

await runHostPersistenceSuite();
await runBrowserE2E();
console.log('\n[ALL PASS] Auto-archive receipt persistence, silent archival, history restore & Settings toggle regression suite verified!');
