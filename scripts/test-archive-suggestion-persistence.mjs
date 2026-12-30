import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PmMetaSchema,
  WorkspaceSessionLifecycleSchema,
  assertValidContract
} from '../dist/index.js';
import { PmStore } from '../dist/storage/pm-store.js';
import { WorkspaceArchiveGovernor } from '../dist/host/workspace-archive-governor.js';
import { LegacySessionMigrator } from '../dist/host/legacy-migration.js';
import { RuntimeHub } from '../dist/host/runtime-hub.js';
import { WorktreeOrchestrator } from '../dist/host/worktree-orchestrator.js';
import { ContextGovernor } from '../dist/host/context-governor.js';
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
    // ignore Windows file lock cleanup issues
  }
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Archive Suggestion Test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function createHostHarness(dshHome, options = {}) {
  const archivedSet = options.archivedSet ?? new Set();
  const archiveCalls = options.archiveCalls ?? [];
  const listeners = new Map();
  let failSessions = options.failSessions ?? new Map();

  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') {
        return {
          archiveSession: async (sid) => {
            archiveCalls.push(sid);
            if (failSessions.has(sid)) {
              throw new Error(failSessions.get(sid));
            }
            archivedSet.add(sid);
          },
          unarchiveSession: async (sid) => {
            archivedSet.delete(sid);
          }
        };
      }
      return undefined;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    }
  };

  const store = new PmStore(dshHome);
  const arcGov = new WorkspaceArchiveGovernor(ctx, store);
  const migrator = new LegacySessionMigrator(ctx, store, arcGov);
  return {
    ctx,
    store,
    arcGov,
    migrator,
    archivedSet,
    archiveCalls,
    listeners,
    setFailSession(sid, msg) {
      if (msg) failSessions.set(sid, msg);
      else failSessions.delete(sid);
    }
  };
}

// =============================================================================
// PART A: Host / Store / Governor / Migration / Legacy Compatibility Suite
// =============================================================================
async function runHostPersistenceSuite() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-sug-host-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoA = path.join(tmpRoot, 'repoA');
  const repoB = path.join(tmpRoot, 'repoB');
  initRepo(repoA);
  initRepo(repoB);

  try {
    // 1. Contract backward compatibility check
    assertValidContract(
      WorkspaceSessionLifecycleSchema,
      {
        sessionId: 'session-legacy-1',
        dispatchedByPm: false,
        suggestionDismissedAt: '2026-12-30T08:00:00.000Z'
      },
      'lifecycle-with-suggestion-dismissed'
    );

    const h1 = createHostHarness(dshHome);
    const wsA = { workspaceId: 'ws-a', name: 'AgentDailyWork', path: repoA };
    const wsB = { workspaceId: 'ws-b', name: 'OtherProject', path: repoB };
    const bundleA = h1.store.ensureProjectArchive(wsA);
    const bundleB = h1.store.ensureProjectArchive(wsB);
    const aidA = bundleA.meta.archiveId;
    const aidB = bundleB.meta.archiveId;

    // Seed PM session and 14 user-opened manual sessions (mirroring production AgentDailyWork)
    const manualBatch14 = Array.from({ length: 14 }, (_, i) => ({
      sessionId: `session-7391fb${String(i).padStart(2, '0')}-305b-4d33-9acc-300ec5ef2ee9`,
      title: `会话 7391fb${String(i).padStart(2, '0')}`,
      blank: false,
      archived: false,
      pinned: false,
      running: false,
      confirm: false,
      error: false,
      completed: true,
      hasUnmergedOrDirtyWorktree: false
    }));
    const otherManualB = [
      {
        sessionId: 'session-bbbb0001-0000-4000-8000-000000000001',
        title: '会话 bbbb0001',
        blank: false,
        archived: false,
        pinned: false,
        running: false,
        confirm: false,
        error: false,
        completed: true,
        hasUnmergedOrDirtyWorktree: false
      }
    ];

    const metaA0 = h1.store.getMetaByArchiveId(aidA);
    h1.store.saveMeta({
      ...metaA0,
      pmSessionId: 'pm-sess-a-1',
      previousPmSessionIds: ['pm-sess-a-0'],
      quickQaSessionId: 'qa-running-1',
      quickQa: {
        sessionId: 'qa-running-1',
        title: '运行中调研',
        updatedAt: '2026-12-30T08:00:00.000Z',
        status: 'running',
        logs: []
      },
      quickQas: [
        {
          sessionId: 'qa-running-1',
          title: '运行中调研',
          updatedAt: '2026-12-30T08:00:00.000Z',
          status: 'running',
          logs: []
        }
      ]
    });

    const dynamicViewsA = [...manualBatch14];
    const providerA = (archivedSet) => ({
      resolveSessionArchiveId: (sid) => (sid.startsWith('session-bbbb') ? aidB : aidA),
      getSessionRuntimeView: (aid, sid) => {
        const list = aid === aidB ? otherManualB : dynamicViewsA;
        const found = list.find((v) => v.sessionId === sid);
        return found ? { ...found, archived: archivedSet.has(sid) } : null;
      },
      listWorkspaceSessions: (aid) => {
        const list = aid === aidB ? otherManualB : dynamicViewsA;
        return list.map((v) => ({ ...v, archived: archivedSet.has(v.sessionId) }));
      }
    });

    // Step 1: Legacy migration surfaces the 14 manual sessions in wsA and 1 in wsB
    const tBoot = Date.parse('2026-12-30T03:33:46.000Z');
    const migA = await h1.migrator.runMigration({
      archiveId: aidA,
      workspaceName: wsA.name,
      provider: providerA(h1.archivedSet),
      nowMs: tBoot
    });
    assert(!migA.skipped, 'wsA migration must run');
    assert(migA.receipt?.manualSuggestedIds.length === 14, 'wsA migration must suggest 14 manual sessions');
    const migB = await h1.migrator.runMigration({
      archiveId: aidB,
      workspaceName: wsB.name,
      provider: providerA(h1.archivedSet),
      nowMs: tBoot
    });
    assert(migB.receipt?.manualSuggestedIds.length === 1, 'wsB migration must suggest 1 manual session');

    // Step 2: User clicks "知道了" on wsA
    const dismissedAtIso = '2026-12-30T03:35:00.000Z';
    await h1.arcGov.dismissArchiveDigest(aidA, dismissedAtIso);
    const metaAfterDismiss = h1.store.getMetaByArchiveId(aidA);
    assert(metaAfterDismiss?.archiveDigest?.dismissedAt === dismissedAtIso, 'digest dismissedAt must persist');
    assert(
      (metaAfterDismiss?.dismissedArchiveSuggestionIds?.length ?? 0) === 14,
      `all 14 canonical sessionIds must persist in dismissedArchiveSuggestionIds, got ${metaAfterDismiss?.dismissedArchiveSuggestionIds?.length}`
    );
    // Workspace isolation: wsB must remain unaffected
    const metaB = h1.store.getMetaByArchiveId(aidB);
    assert(!metaB?.archiveDigest?.dismissedAt, 'dismissing wsA must NOT dismiss wsB');

    // Step 3: Simulate Host restart (brand-new PmStore & Governor reading disk), PM session rotation,
    //         same-round qa_done auto-archive overwriting archiveDigest, AND new work round + 30m sweep!
    const h2 = createHostHarness(dshHome, { archivedSet: h1.archivedSet });
    const reloadedA = h2.store.getMetaByArchiveId(aidA);
    assertValidContract(PmMetaSchema, reloadedA, 'reloaded-meta-after-dismiss');
    assert(reloadedA?.archiveDigest?.dismissedAt === dismissedAtIso, 'dismissedAt must survive Host restart');
    assert(reloadedA?.dismissedArchiveSuggestionIds?.length === 14, 'dismissedArchiveSuggestionIds must survive Host restart');

    // Rotate PM session
    h2.store.saveMeta({
      ...reloadedA,
      pmSessionId: 'pm-sess-a-2',
      previousPmSessionIds: ['pm-sess-a-0', 'pm-sess-a-1']
    });

    // Add a completed qa_done session that auto-archives and overwrites archiveDigest
    const qaDoneSid = 'session-qa-done-0001';
    h2.store.trackDispatchedSession(aidA, qaDoneSid, 'qa', '调研完成项');
    const tRound1 = Date.parse('2026-12-30T08:05:00.000Z');
    h2.arcGov.recordUserMessage(aidA, tRound1);
    h2.arcGov.markMissionEnded(aidA, qaDoneSid, 'qa_done', tRound1 + 60_000);
    dynamicViewsA.push({
      sessionId: qaDoneSid,
      title: '调研完成项',
      blank: false,
      archived: false,
      pinned: false,
      running: false,
      confirm: false,
      error: false,
      completed: true,
      hasUnmergedOrDirtyWorktree: false
    });

    // 35 minutes later: BOTH roundSweepDue=true AND qa_done mission-ended trigger!
    const sweep1 = await h2.arcGov.sweepArchive(aidA, providerA(h2.archivedSet), tRound1 + 35 * 60_000);
    assert(
      sweep1.suggestedSessionIds.length === 0,
      `Previously dismissed 14 manual sessions MUST NOT resurface on new work round! Got: ${JSON.stringify(sweep1.suggestedSessionIds)}`
    );
    assert(sweep1.archivedSessionIds.includes(qaDoneSid), 'qa_done session should still auto-archive normally');
    assert(!sweep1.digestCreated, 'After dismissing an auto-archive receipt, qa_done must archive silently without re-popping digest');
    const digestAfterSweep1 = h2.store.getMetaByArchiveId(aidA)?.archiveDigest;
    assert(
      Boolean(digestAfterSweep1?.dismissedAt),
      'Suppressed auto-archive sweep must keep existing digest dismissed'
    );
    assert(
      h2.store.getMetaByArchiveId(aidA)?.recentAutoArchivedItems?.some((i) => i.sessionId === qaDoneSid),
      'Silently auto-archived qa_done session must still be recorded in recentAutoArchivedItems for restore'
    );
    assert(
      h2.store.getMetaByArchiveId(aidA)?.dismissedArchiveSuggestionIds?.length === 14,
      'Silent auto-archive sweep must preserve all 14 dismissedArchiveSuggestionIds'
    );

    // Forced diagnose in LegacySessionMigrator must also respect dismissed suggestions
    const forcedDiag = h2.migrator.diagnose(aidA, providerA(h2.archivedSet), tRound1 + 40 * 60_000);
    assert(
      forcedDiag.manualSuggestedIds.length === 0,
      'LegacySessionMigrator.diagnose must never re-suggest dismissed sessions'
    );

    // Step 4: Next day / next work round with NO new candidates -> zero popup!
    const tNextDay = Date.parse('2026-12-31T01:00:00.000Z'); // Thu 09:00 local (+8)
    const rNext = h2.arcGov.recordUserMessage(aidA, tNextDay);
    assert(rNext.startedNewRound, 'next workday must start a new round');
    const sweepNextQuiet = await h2.arcGov.sweepArchive(aidA, providerA(h2.archivedSet), tNextDay + 35 * 60_000);
    assert(sweepNextQuiet.suggestedSessionIds.length === 0, 'Next workday must NOT resurrect dismissed 14 sessions');
    assert(!sweepNextQuiet.digestCreated, 'No digest should be created when all candidates were already dismissed');

    // Step 5: A genuinely NEW user-opened manual session arrives -> ONLY the new one is suggested!
    const brandNewManual = {
      sessionId: 'session-new99999-aaaa-4bbb-8ccc-111111111111',
      title: '新开的未忽略手动会话',
      blank: false,
      archived: false,
      pinned: false,
      running: false,
      confirm: false,
      error: false,
      completed: true,
      hasUnmergedOrDirtyWorktree: false
    };
    dynamicViewsA.push(brandNewManual);
    const tRound3 = Date.parse('2027-01-01T01:00:00.000Z'); // Fri 09:00 local (+8)
    const r3 = h2.arcGov.recordUserMessage(aidA, tRound3);
    assert(r3.startedNewRound, 'round 3 starts');
    const sweep3 = await h2.arcGov.sweepArchive(aidA, providerA(h2.archivedSet), tRound3 + 35 * 60_000);
    assert(
      sweep3.suggestedSessionIds.length === 1 && sweep3.suggestedSessionIds[0] === brandNewManual.sessionId,
      `Only the genuinely new manual session should be suggested, got ${JSON.stringify(sweep3.suggestedSessionIds)}`
    );

    // Step 6: Protection checks & failure handling on archiveSuggestedSession ("建议收")
    // 6a. Protected PM session
    const pmAttempt = await h2.arcGov.archiveSuggestedSession(aidA, 'pm-sess-a-2', providerA(h2.archivedSet));
    assert(!pmAttempt.ok && pmAttempt.blockedBy === 'protected_session', 'must refuse archiving active PM session');
    // 6b. Protected running Quick QA session
    const qaAttempt = await h2.arcGov.archiveSuggestedSession(aidA, 'qa-running-1', providerA(h2.archivedSet));
    assert(!qaAttempt.ok && qaAttempt.blockedBy === 'protected_session', 'must refuse archiving running Quick QA');
    // 6c. Safety debts (running, pinned, unmerged_worktree, error, confirm)
    for (const [debtName, patch] of [
      ['running', { running: true, completed: false }],
      ['confirm', { confirm: true, completed: false }],
      ['error', { error: true, completed: false }],
      ['unmerged_worktree', { hasUnmergedOrDirtyWorktree: true }],
      ['pinned', { pinned: true }]
    ]) {
      const sid = `session-debt-${debtName}`;
      dynamicViewsA.push({
        sessionId: sid,
        title: `受保护-${debtName}`,
        blank: false,
        archived: false,
        pinned: false,
        running: false,
        confirm: false,
        error: false,
        completed: true,
        hasUnmergedOrDirtyWorktree: false,
        ...patch
      });
      const res = await h2.arcGov.archiveSuggestedSession(aidA, sid, providerA(h2.archivedSet));
      assert(!res.ok, `must refuse archiving session with debt=${debtName}`);
      assert(Array.isArray(res.blockedBy) && res.blockedBy.includes(debtName), `blockedBy must include ${debtName}`);
      assert(!h2.archivedSet.has(sid), `session with debt=${debtName} must never be archived`);
    }

    // 6d. Transient backend failure -> explicit error, item stays in digest & retryable, then retry succeeds!
    h2.setFailSession(brandNewManual.sessionId, '磁盘只读：归档写入失败');
    const failRes = await h2.arcGov.archiveSuggestedSession(aidA, brandNewManual.sessionId, providerA(h2.archivedSet));
    assert(!failRes.ok && failRes.reason?.includes('磁盘只读'), `must expose real failure reason, got ${failRes.reason}`);
    assert(!h2.archivedSet.has(brandNewManual.sessionId), 'failed archive must not mark archived');
    assert(
      h2.store.getMetaByArchiveId(aidA)?.archiveDigest?.suggestedSessionIds.includes(brandNewManual.sessionId),
      'failed suggestion must remain in digest for retry'
    );

    // Clear injected failure and retry -> real archive succeeds, removed in-place, auto-dismisses empty digest!
    h2.setFailSession(brandNewManual.sessionId, null);
    const okRes = await h2.arcGov.archiveSuggestedSession(aidA, brandNewManual.sessionId, providerA(h2.archivedSet));
    assert(okRes.ok && okRes.remainingSuggestedCount === 0, 'retry must succeed with 0 remaining');
    assert(h2.archivedSet.has(brandNewManual.sessionId), 'wsReg.archiveSession must be invoked');
    const metaAfterAccept = h2.store.getMetaByArchiveId(aidA);
    assert(
      (metaAfterAccept?.archiveDigest?.suggestedItems?.length ?? 0) === 0,
      'accepted suggestion must be removed from suggestedItems'
    );
    assert(
      (metaAfterAccept?.archiveDigest?.archivedItems?.length ?? 0) === 0,
      'accepted manual suggestion must NOT pollute archivedItems with fake auto-archived banner'
    );
    assert(
      Boolean(metaAfterAccept?.archiveDigest?.dismissedAt),
      'empty digest after handling last suggestion must auto-dismiss so no zombie banner remains'
    );

    // Step 7: External native sidebar archive hook prunes stale suggestion from wsB digest
    const detachB = h2.arcGov.registerNativeHooks(providerA(h2.archivedSet));
    for (const fn of h2.listeners.get('workspace/session-archived') ?? []) {
      fn({ sessionId: otherManualB[0].sessionId });
    }
    detachB();
    const metaBAfterNative = h2.store.getMetaByArchiveId(aidB);
    assert(
      (metaBAfterNative?.archiveDigest?.suggestedItems?.length ?? 0) === 0 &&
        Boolean(metaBAfterNative?.archiveDigest?.dismissedAt),
      'native workspace/session-archived must prune suggested item and auto-dismiss empty digest'
    );

    // Step 8: Legacy meta.json backward compatibility (old meta WITHOUT dismissedArchiveSuggestionIds,
    //         where archiveDigest.dismissedAt is already set — exact shape of Downloads/DSHProductManager!)
    const repoLegacy = path.join(tmpRoot, 'repoLegacy');
    initRepo(repoLegacy);
    const wsLeg = { workspaceId: 'ws-leg', name: 'LegacyCompat', path: repoLegacy };
    const aidLeg = h2.store.ensureProjectArchive(wsLeg).meta.archiveId;
    const legMeta0 = h2.store.getMetaByArchiveId(aidLeg);
    h2.store.saveMeta({
      ...legMeta0,
      legacyMigrationCompletedAt: '2026-12-30T03:33:46.000Z',
      archiveDigest: {
        roundId: 'round-legacy-1',
        archivedSessionIds: [],
        suggestedSessionIds: ['session-old-compat-1', 'session-old-compat-2'],
        debtSessionIds: [],
        archivedItems: [],
        suggestedItems: [
          { sessionId: 'session-old-compat-1', title: '旧兼容会话1', reason: '你手开的旧会话 · 建议收', kind: 'manual' },
          { sessionId: 'session-old-compat-2', title: '旧兼容会话2', reason: '你手开的旧会话 · 建议收', kind: 'manual' }
        ],
        debtItems: [],
        createdAt: '2026-12-30T06:00:00.000Z',
        dismissedAt: '2026-12-30T06:10:00.000Z'
      }
    });
    const legViews = [
      { sessionId: 'session-old-compat-1', title: '旧兼容会话1', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'session-old-compat-2', title: '旧兼容会话2', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
    ];
    const legProvider = {
      resolveSessionArchiveId: () => aidLeg,
      getSessionRuntimeView: (_aid, sid) => legViews.find((v) => v.sessionId === sid) ?? null,
      listWorkspaceSessions: () => legViews
    };
    const tLeg = Date.parse('2026-12-31T01:00:00.000Z');
    h2.arcGov.recordUserMessage(aidLeg, tLeg);
    const legSweep = await h2.arcGov.sweepArchive(aidLeg, legProvider, tLeg + 35 * 60_000);
    assert(
      legSweep.suggestedSessionIds.length === 0,
      'Legacy meta.json with archiveDigest.dismissedAt must NOT resurrect already-dismissed suggestions'
    );
    // Overwriting archiveDigest via setArchiveDigest must preserve the legacy dismissed IDs into dismissedArchiveSuggestionIds
    h2.store.setArchiveDigest(aidLeg, {
      roundId: 'round-legacy-2',
      archivedSessionIds: ['session-other-auto'],
      suggestedSessionIds: [],
      debtSessionIds: [],
      archivedItems: [{ sessionId: 'session-other-auto', title: '自动归档', reason: '调研已完结', kind: 'qa' }],
      suggestedItems: [],
      debtItems: [],
      createdAt: '2026-12-31T02:00:00.000Z',
      dismissedAt: null
    });
    const legMetaAfterOverwrite = h2.store.getMetaByArchiveId(aidLeg);
    assert(
      legMetaAfterOverwrite?.dismissedArchiveSuggestionIds?.includes('session-old-compat-1') &&
        legMetaAfterOverwrite?.dismissedArchiveSuggestionIds?.includes('session-old-compat-2'),
      'setArchiveDigest must preserve prior dismissed legacy suggestions into dismissedArchiveSuggestionIds'
    );

    console.log('[PASS] Host & Store persistence suite: durable dismissal, multi-round/restart/rotation isolation, safe archive debts, failure retry, native hook prune & legacy compat.');
  } finally {
    safeRmDir(tmpRoot);
  }
}

// =============================================================================
// PART B: Real Headless Browser E2E Suite (real PmWorkbench + real PmStore/Governor HTTP API)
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
    const setState = (val) => {
      const prev = state.hooks[idx];
      const next = typeof val === 'function' ? val(prev) : val;
      if (Object.is(prev, next)) return;
      state.hooks[idx] = next;
      scheduleRender();
    };
    return [state.hooks[idx], setState];
  }

  function useRef(initial) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    if (!(idx in state.hooks)) state.hooks[idx] = { current: initial };
    return state.hooks[idx];
  }

  function useMemo(fn, deps) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    const prev = state.hooks[idx];
    if (prev && !depsChanged(prev.deps, deps)) return prev.value;
    const value = fn();
    state.hooks[idx] = { value, deps };
    return value;
  }

  function useCallback(fn, deps) {
    return useMemo(() => fn, deps);
  }

  function useEffect(fn, deps) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    const prev = state.hooks[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      state.pendingEffects.push({ idx, fn, deps, prevCleanup: prev ? prev.cleanup : null });
    }
  }

  function createElement(type, props, ...children) {
    const flat = [];
    const push = (item) => {
      if (item === null || item === undefined || item === false || item === true) return;
      if (Array.isArray(item)) {
        for (const sub of item) push(sub);
      } else {
        flat.push(item);
      }
    };
    push(children);
    return { type, props: props || {}, children: flat };
  }

  function applyProps(el, props) {
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'key' || k === 'children' || v === undefined || v === null) continue;
      if (k === 'ref') {
        if (typeof v === 'function') v(el);
        else if (v && typeof v === 'object') v.current = el;
      } else if (k === 'className') {
        el.setAttribute('class', String(v));
      } else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sv === undefined || sv === null) continue;
          el.style[sk] = typeof sv === 'number' && !/^(opacity|zIndex|fontWeight|flex|flexGrow|flexShrink|order|lineHeight)$/.test(sk) ? sv + 'px' : String(sv);
        }
      } else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'disabled' || k === 'checked' || k === 'readOnly' || k === 'open') {
        if (v) el.setAttribute(k.toLowerCase(), '');
        el[k] = Boolean(v);
      } else if (k === 'value') {
        el.value = String(v);
      } else {
        el.setAttribute(k, String(v));
      }
    }
  }

  const SVG_TAGS = new Set(['svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g', 'defs', 'linearGradient', 'stop', 'clipPath']);

  function buildDom(vnode, pathKey, activeKeys, effectsQueue, inSvg) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null;
    if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
    if (vnode.type === Fragment) {
      const frag = document.createDocumentFragment();
      vnode.children.forEach((child, i) => {
        const node = buildDom(child, pathKey + '.f' + i, activeKeys, effectsQueue, inSvg);
        if (node) frag.appendChild(node);
      });
      return frag;
    }
    if (typeof vnode.type === 'function') {
      const compKey = pathKey + ':' + (vnode.props?.key ?? vnode.type.name ?? 'anon');
      activeKeys.add(compKey);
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
      let rendered;
      try {
        rendered = vnode.type({ ...(vnode.props || {}), children: vnode.children });
      } finally {
        currentComp = prevComp;
        hookIdx = prevIdx;
      }
      if (state.pendingEffects.length > 0) {
        effectsQueue.push({ state, pending: state.pendingEffects.slice() });
      }
      return buildDom(rendered, compKey, activeKeys, effectsQueue, inSvg);
    }
    const isSvg = inSvg || vnode.type === 'svg' || SVG_TAGS.has(vnode.type);
    const el = isSvg
      ? document.createElementNS('http://www.w3.org/2000/svg', vnode.type)
      : document.createElement(vnode.type);
    applyProps(el, vnode.props);
    vnode.children.forEach((child, i) => {
      const childKey = child && typeof child === 'object' && child.props && child.props.key != null ? String(child.props.key) : String(i);
      const node = buildDom(child, pathKey + '/' + childKey, activeKeys, effectsQueue, isSvg);
      if (node) el.appendChild(node);
    });
    return el;
  }

  function renderRoot(root) {
    const activeKeys = new Set();
    const effectsQueue = [];
    const dom = buildDom(root.renderFn(), root.id, activeKeys, effectsQueue, false);
    for (const [k, st] of [...compStates.entries()]) {
      if (k.startsWith(root.id + ':') && !activeKeys.has(k)) {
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

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-sug-e2e-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoA = path.join(tmpRoot, 'repoA');
  const repoB = path.join(tmpRoot, 'repoB');
  initRepo(repoA);
  initRepo(repoB);

  const archivedSet = new Set();
  const archiveCalls = [];
  const failSessions = new Map();
  let harness = createHostHarness(dshHome, { archivedSet, archiveCalls, failSessions });

  const wsA = { workspaceId: 'ws-a', name: 'AgentDailyWork', path: repoA };
  const wsB = { workspaceId: 'ws-b', name: 'BetaWorkspace', path: repoB };
  const aidA = harness.store.ensureProjectArchive(wsA).meta.archiveId;
  const aidB = harness.store.ensureProjectArchive(wsB).meta.archiveId;

  const metaA0 = harness.store.getMetaByArchiveId(aidA);
  harness.store.saveMeta({ ...metaA0, pmSessionId: 'pm-a-1' });
  const metaB0 = harness.store.getMetaByArchiveId(aidB);
  harness.store.saveMeta({ ...metaB0, pmSessionId: 'pm-b-1' });

  const viewsA = [
    { sessionId: 'session-7391fb04-0001', title: '会话 7391fb04', blank: false, archived: false, pinned: false, running: true, confirm: false, error: false, completed: false, hasUnmergedOrDirtyWorktree: false },
    { sessionId: 'session-ca96908b-0002', title: '会话 ca96908b', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
    { sessionId: 'session-570b00ab-0003', title: '会话 570b00ab', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
    { sessionId: 'session-484e575a-0004', title: '会话 484e575a', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
    { sessionId: 'session-e1cd2519-0005', title: '会话 e1cd2519', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
  ];
  const viewsB = [
    { sessionId: 'session-beta0001-0001', title: '会话 beta0001', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
  ];

  // Seed initial digest for wsA (5 suggested items including 1 that became running after suggestion was created)
  // and wsB (1 suggested item)
  const seedDigest = (aid, items) => {
    harness.store.setArchiveDigest(aid, {
      roundId: 'round-initial-1',
      archivedSessionIds: [],
      suggestedSessionIds: items.map((v) => v.sessionId),
      debtSessionIds: [],
      archivedItems: [],
      suggestedItems: items.map((v) => ({
        sessionId: v.sessionId,
        title: v.title,
        reason: '你手开的旧会话 · 建议收',
        kind: 'manual'
      })),
      debtItems: [],
      backupId: 'pre-archive-legacy-check',
      createdAt: '2026-12-30T08:35:47.000Z',
      dismissedAt: null
    });
  };
  seedDigest(aidA, viewsA);
  seedDigest(aidB, viewsB);

  // Inject transient failure on session-ca96908b-0002
  failSessions.set('session-ca96908b-0002', '底层归档接口超时');

  const makeProvider = () => ({
    resolveSessionArchiveId: (sid) => (sid.includes('beta') ? aidB : aidA),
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

  let revision = 1;
  let hostInstanceId = 'host-inst-1';
  const buildSnapshot = () => {
    const mA = harness.store.getMetaByArchiveId(aidA);
    const mB = harness.store.getMetaByArchiveId(aidB);
    const makeLeader = (id, ws, m) => ({
      id,
      workspaceId: ws.workspaceId,
      workspacePath: ws.path,
      archiveId: m.archiveId,
      name: ws.name,
      short: ws.name.slice(0, 10),
      accent: '#5b8def',
      shirt: '#3a66c4',
      hair: '#2a2232',
      skin: '#f3c6a5',
      quickQa: null,
      quickQas: [],
      timeline: [
        {
          id: 'seg-1',
          dateLabel: '12/30',
          title: '当前段',
          createdAt: '2026-12-30T08:00:00.000Z',
          messages: []
        }
      ],
      projectFile: '# Project',
      memoryFile: '# Memory',
      pendingNotes: [],
      repoSources: [],
      prefOverrides: {},
      readyWorktrees: [],
      suggestedRecovery: null,
      pmSessionId: m.pmSessionId ?? null,
      pmModelLabel: 'Gemini Neon',
      quickQaSessionId: null,
      archiveDigest: m.archiveDigest ?? null
    });
    return {
      revision: revision++,
      hostInstanceId,
      serverTimeMs: Date.now(),
      globalPreferences: harness.store.getGlobalPreferences(),
      availableModels: [],
      unboundArchives: [],
      leaders: [makeLeader('pm-a', wsA, mA), makeLeader('pm-b', wsB, mB)],
      tasks: []
    };
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/api/pixel-office-pm/snapshot') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(buildSnapshot()));
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/api/pixel-office-pm/archive/apply-suggested') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const aid = body.pmId === 'pm-b' ? aidB : aidA;
      const result = await harness.arcGov.archiveSuggestedSession(aid, body.sessionId, makeProvider());
      res.writeHead(result.ok ? 200 : 409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: result.ok,
          remainingSuggestedCount: result.remainingSuggestedCount,
          ...(result.ok
            ? { message: '已将所选会话软归档，随时可在归档区恢复。' }
            : { error: result.reason, message: result.reason }),
          snapshot: buildSnapshot()
        })
      );
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/api/pixel-office-pm/archive/apply-all-suggested') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const aid = body.pmId === 'pm-b' ? aidB : aidA;
      const result = await harness.arcGov.archiveAllSuggestedSessions(aid, makeProvider());
      res.writeHead(result.ok ? 200 : 409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: result.ok,
          totalCount: result.totalCount,
          archivedCount: result.archivedCount,
          alreadyArchivedCount: result.alreadyArchivedCount,
          blockedCount: result.blockedCount,
          failedCount: result.failedCount,
          remainingSuggestedCount: result.remainingSuggestedCount,
          ...(result.ok
            ? { message: `已将全部 ${result.archivedCount} 个旧会话软归档，随时可在归档区恢复。` }
            : { error: result.reason, message: result.reason }),
          snapshot: buildSnapshot()
        })
      );
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/api/pixel-office-pm/archive/dismiss-digest') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const aid = body.pmId === 'pm-b' ? aidB : aidA;
      await harness.arcGov.dismissArchiveDigest(aid);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, snapshot: buildSnapshot() }));
      return;
    }

    if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
      const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Archive Suggestion E2E</title>
<style>
  :root {
    --dsw-font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --dsw-alias-bg-base: #13131a;
    --dsw-alias-bg-layer-1: #1c1d27;
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.12);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.18);
    --dsw-alias-label-primary: #ececf4;
    --dsw-alias-label-secondary: #9a9aa8;
    --dsw-alias-state-business-primary: #638eff;
    --dsw-alias-state-error-primary: #f87171;
  }
  body:not([data-ds-dark-theme]) {
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #f5f6fa;
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.12);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.18);
    --dsw-alias-label-primary: #18181b;
    --dsw-alias-label-secondary: #52525b;
    --dsw-alias-state-business-primary: #3b6ef5;
    --dsw-alias-state-error-primary: #dc2626;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-sans); }
  #wb-host { width: 760px; height: 520px; display: flex; flex-direction: column; overflow: hidden; background: var(--dsw-alias-bg-base); }
</style>
<style id="studio-css">${STUDIO_CSS}</style>
</head>
<body data-ds-dark-theme="true">
<div id="wb-host"></div>
<script>
${MINI_REACT_SOURCE}
window.__errors = [];
window.addEventListener('error', (e) => window.__errors.push(String(e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => window.__errors.push(String(e.reason)));
</script>
<script type="module">
import { createPmWorkbench } from '/dist/client/components/PmWorkbench.js';
import * as api from '/dist/client/api.js';

const React = MiniReact;
const h = React.createElement;
const PmWorkbench = createPmWorkbench(React, {
  get: (key) => key === 'sessions'
    ? { list: { getSnapshot: () => ({ byId: { 'pm-a-1': { id: 'pm-a-1' }, 'pm-a-2': { id: 'pm-a-2' }, 'pm-b-1': { id: 'pm-b-1' } } }) }, retain: (id) => ({ sessionId: id, ready: Promise.resolve(), release() {} }) }
    : undefined
});

let snapshot = await api.fetchStudioSnapshot();
let activePmId = 'pm-a';
let statusMsg = null;

function App() {
  const leader = snapshot.leaders.find((l) => l.id === activePmId) || snapshot.leaders[0];
  return h(PmWorkbench, {
    leader,
    tasks: [],
    activeTarget: { type: 'leader', pmId: leader.id },
    globalPreferences: snapshot.globalPreferences,
    availableModels: [],
    unboundArchives: [],
    busy: false,
    statusMessage: statusMsg,
    verifiedPmSessionId: leader.pmSessionId,
    SessionProvider: (p) => h('div', { className: 'mock-provider', style: { flex: 1, minHeight: 0 } }, p.children),
    renderSlot: () => h('div', { className: 'mock-chat', style: { padding: '12px' } }, 'PM Chat Stream'),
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
    onArchiveSuggestedSession: async (pmId, sessionId) => {
      try {
        const res = await api.archiveSuggestedSession(pmId, sessionId);
        if (res.snapshot) snapshot = res.snapshot;
        statusMsg = res.message || null;
        mounted.rerender();
        return { ok: true };
      } catch (err) {
        if (err && err.snapshot) snapshot = err.snapshot;
        statusMsg = err instanceof Error ? err.message : String(err);
        mounted.rerender();
        return { ok: false, error: statusMsg };
      }
    },
    onArchiveAllSuggestedSessions: async (pmId) => {
      try {
        const res = await api.archiveAllSuggestedSessions(pmId);
        if (res.snapshot) snapshot = res.snapshot;
        statusMsg = res.message || null;
        mounted.rerender();
        return { ok: true };
      } catch (err) {
        if (err && err.snapshot) snapshot = err.snapshot;
        statusMsg = err instanceof Error ? err.message : String(err);
        mounted.rerender();
        return { ok: false, error: statusMsg };
      }
    },
    onDismissArchiveDigest: async (pmId) => {
      try {
        const res = await api.dismissArchiveDigest(pmId);
        if (res.snapshot) snapshot = res.snapshot;
        statusMsg = null;
        mounted.rerender();
        return { ok: true };
      } catch (err) {
        statusMsg = err instanceof Error ? err.message : String(err);
        mounted.rerender();
        return { ok: false, error: statusMsg };
      }
    }
  });
}

const mounted = MiniReact.mount(document.getElementById('wb-host'), () => h(App), 'e2e');

window.__e2e = {
  async refreshFromHost() {
    snapshot = await api.fetchStudioSnapshot();
    mounted.rerender();
  },
  switchPm(pmId) {
    activePmId = pmId;
    mounted.rerender();
  },
  setTheme(dark) {
    if (dark) document.body.setAttribute('data-ds-dark-theme', 'true');
    else document.body.removeAttribute('data-ds-dark-theme');
  }
};
window.__ready = true;
</script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    const rel = reqUrl.pathname.replace(/^\/+/, '');
    const abs = path.resolve(ROOT, rel);
    if (!abs.startsWith(ROOT) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ct = abs.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'text/plain; charset=utf-8';
    res.writeHead(200, { 'Content-Type': ct });
    res.end(fs.readFileSync(abs));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const cdpPort = 19322 + Math.floor(Math.random() * 500);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-sug-chrome-'));

  const chrome = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=900,640',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let cdp = null;
  try {
    const wsUrl = await waitForCdpEndpoint(cdpPort);
    cdp = await createCdpClient(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const evalExpr = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      });
      if (res.exceptionDetails) {
        throw new Error(`Browser eval failed: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value;
    };
    const waitReady = async () => {
      for (let i = 0; i < 100; i += 1) {
        if (await evalExpr('Boolean(window.__ready)')) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('Browser harness did not become ready');
    };
    const tick = () => new Promise((r) => setTimeout(r, 120));

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
    await waitReady();
    await tick();

    // 1. Verify initial 5-item card renders cleanly in dark & light themes without overflow
    const initState = await evalExpr(`(() => {
      const card = document.querySelector('[data-pm-archive-digest="true"]');
      const title = card?.querySelector('.pm-studio-digest-title')?.textContent?.trim() || '';
      const rows = [...document.querySelectorAll('[data-pm-digest-suggest-item]')].map((el) => el.getAttribute('data-pm-digest-suggest-item'));
      const rowBtnLabels = [...document.querySelectorAll('[data-pm-digest-apply-suggested]')].map((el) => el.textContent?.trim() || '');
      const footerBtnLabels = [...(card?.querySelectorAll('.pm-studio-digest-actions button') || [])].map((el) => el.textContent?.trim() || '');
      const headBtnCount = card?.querySelectorAll('.pm-studio-digest-head button').length || 0;
      const cardText = card?.textContent || '';
      const more = document.querySelector('[data-pm-digest-more="true"]')?.textContent?.trim() || '';
      const overflowDark = card ? card.scrollWidth > card.clientWidth + 1 : true;
      window.__e2e.setTheme(false);
      const lightBg = card ? getComputedStyle(card).backgroundColor : '';
      const overflowLight = card ? card.scrollWidth > card.clientWidth + 1 : true;
      window.__e2e.setTheme(true);
      return { hasCard: Boolean(card), title, rows, rowBtnLabels, footerBtnLabels, headBtnCount, cardText, more, overflowDark, overflowLight, lightBg };
    })()`);
    assert(initState.hasCard, 'Initial archive suggestion card must render');
    assert(initState.title === '有 5 个旧会话建议归档', `Expected 5-count title, got: ${initState.title}`);
    assert(initState.rows.length === 4, `Expected 4 visible rows, got ${initState.rows.length}`);
    assert(
      initState.rowBtnLabels.every((label) => label === '归档'),
      `Row button labels must all be 归档, got: ${JSON.stringify(initState.rowBtnLabels)}`
    );
    assert(
      JSON.stringify(initState.footerBtnLabels) === JSON.stringify(['全部归档', '关闭']),
      `Footer buttons must be [全部归档, 关闭] at bottom-right, got: ${JSON.stringify(initState.footerBtnLabels)}`
    );
    assert(initState.headBtnCount === 0, `Header must have no buttons after moving 关闭 to bottom-right, got: ${initState.headBtnCount}`);
    assert(!initState.cardText.includes('建议收'), `Card must not contain legacy label 建议收: ${initState.cardText}`);
    assert(!initState.cardText.includes('一键回滚本次存量迁移'), 'Card must NOT render legacy migration rollback button');
    assert(initState.more.includes('其余 1 个旧会话'), `Expected overflow hint, got: ${initState.more}`);
    assert(!initState.overflowDark && !initState.overflowLight, 'Digest card must not overflow in dark or light theme');

    // 2. Click "建议收" on protected running session (session-7391fb04-0001) -> visible error, item stays, count stays 5!
    await evalExpr(`document.querySelector('[data-pm-digest-apply-suggested="session-7391fb04-0001"]').click()`);
    await tick();
    const afterProtected = await evalExpr(`({
      title: document.querySelector('.pm-studio-digest-title')?.textContent?.trim() || '',
      err: document.querySelector('[data-pm-archive-digest-error="true"]')?.textContent?.trim() || '',
      stillPresent: Boolean(document.querySelector('[data-pm-digest-suggest-item="session-7391fb04-0001"]'))
    })`);
    assert(afterProtected.title === '有 5 个旧会话建议归档', `Protected failure must not decrement count: ${afterProtected.title}`);
    assert(afterProtected.err.includes('任务仍在运行中'), `Protected failure must show debt reason: ${afterProtected.err}`);
    assert(afterProtected.stillPresent, 'Protected item must remain in list');
    assert(!archivedSet.has('session-7391fb04-0001'), 'Running session must NOT be archived');

    // 3. Click "建议收" on transiently failing session (session-ca96908b-0002) -> visible error, retryable!
    await evalExpr(`document.querySelector('[data-pm-digest-apply-suggested="session-ca96908b-0002"]').click()`);
    await tick();
    const afterFail = await evalExpr(`({
      title: document.querySelector('.pm-studio-digest-title')?.textContent?.trim() || '',
      err: document.querySelector('[data-pm-archive-digest-error="true"]')?.textContent?.trim() || '',
      stillPresent: Boolean(document.querySelector('[data-pm-digest-suggest-item="session-ca96908b-0002"]')),
      btnDisabled: Boolean(document.querySelector('[data-pm-digest-apply-suggested="session-ca96908b-0002"]')?.disabled)
    })`);
    assert(afterFail.title === '有 5 个旧会话建议归档', 'Backend failure must not fake-remove item');
    assert(afterFail.err.includes('底层归档接口超时'), `Backend failure must show real reason: ${afterFail.err}`);
    assert(afterFail.stillPresent && !afterFail.btnDisabled, 'Failed item must stay visible and retryable');

    // Clear injected failure and retry -> succeeds, removed in-place, count updates 5 -> 4, 5th item slides in!
    failSessions.delete('session-ca96908b-0002');
    await evalExpr(`document.querySelector('[data-pm-digest-apply-suggested="session-ca96908b-0002"]').click()`);
    await tick();
    const afterRetryOk = await evalExpr(`({
      title: document.querySelector('.pm-studio-digest-title')?.textContent?.trim() || '',
      err: document.querySelector('[data-pm-archive-digest-error="true"]')?.textContent?.trim() || '',
      removed: !document.querySelector('[data-pm-digest-suggest-item="session-ca96908b-0002"]'),
      fifthSlidIn: Boolean(document.querySelector('[data-pm-digest-suggest-item="session-e1cd2519-0005"]'))
    })`);
    assert(afterRetryOk.title === '有 4 个旧会话建议归档', `Count must update 5 -> 4, got: ${afterRetryOk.title}`);
    assert(!afterRetryOk.err, 'Inline error must clear after successful retry');
    assert(afterRetryOk.removed && afterRetryOk.fifthSlidIn, 'Item removed and 5th item slid into view');
    assert(archivedSet.has('session-ca96908b-0002'), 'Session must be truly archived');

    // 4. Click "建议收" on 570b00ab -> count updates 4 -> 3
    await evalExpr(`document.querySelector('[data-pm-digest-apply-suggested="session-570b00ab-0003"]').click()`);
    await tick();
    const afterSecondOk = await evalExpr(`document.querySelector('.pm-studio-digest-title')?.textContent?.trim() || ''`);
    assert(afterSecondOk === '有 3 个旧会话建议归档', `Count must update 4 -> 3, got: ${afterSecondOk}`);

    // 5. Click "知道了" -> card disappears immediately from DOM!
    await evalExpr(`document.querySelector('[data-pm-digest-dismiss="true"]').click()`);
    await tick();
    const afterDismiss = await evalExpr(`Boolean(document.querySelector('[data-pm-archive-digest="true"]'))`);
    assert(!afterDismiss, 'Card must disappear immediately after clicking 知道了');

    // 5a. Reload page -> still gone!
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitReady();
    await tick();
    assert(!(await evalExpr(`Boolean(document.querySelector('[data-pm-archive-digest="true"]'))`)), 'Card must NOT reappear after page reload');

    // 5b. Switch workspace wsA -> wsB -> wsA (wsB shows its own card; wsA stays dismissed!)
    await evalExpr(`window.__e2e.switchPm('pm-b')`);
    await tick();
    const wsBTitle = await evalExpr(`document.querySelector('.pm-studio-digest-title')?.textContent?.trim() || ''`);
    assert(wsBTitle === '有 1 个旧会话建议归档', `wsB must still display its own un-dismissed card, got: ${wsBTitle}`);
    await evalExpr(`window.__e2e.switchPm('pm-a')`);
    await tick();
    assert(!(await evalExpr(`Boolean(document.querySelector('[data-pm-archive-digest="true"]'))`)), 'wsA must remain dismissed after workspace switch');

    // 5c. Host restart + PM session rotation + new work round sweep (+6h + 35m) -> still gone!
    hostInstanceId = 'host-inst-2';
    harness = createHostHarness(dshHome, { archivedSet, archiveCalls, failSessions });
    const mRest = harness.store.getMetaByArchiveId(aidA);
    harness.store.saveMeta({
      ...mRest,
      pmSessionId: 'pm-a-2',
      previousPmSessionIds: ['pm-a-1']
    });
    const tNextRound = Date.parse('2026-12-31T01:00:00.000Z');
    harness.arcGov.recordUserMessage(aidA, tNextRound);
    // Make previously running item idle now so only dismissal protects it from re-popping!
    viewsA[0].running = false;
    viewsA[0].completed = true;
    await harness.arcGov.sweepArchive(aidA, makeProvider(), tNextRound + 35 * 60_000);
    await evalExpr(`window.__e2e.refreshFromHost()`);
    await tick();
    assert(
      !(await evalExpr(`Boolean(document.querySelector('[data-pm-archive-digest="true"]'))`)),
      'Card must NOT resurrect after Host restart, PM rotation, and next work round sweep!'
    );

    // 6. A genuinely NEW non-dismissed old manual session arrives -> ONLY that 1 candidate appears ->
    //    click "建议收" -> succeeds -> count hits 0 -> card auto-disappears completely (zero zombie banner)!
    viewsA.push({
      sessionId: 'session-fresh777-0006',
      title: '会话 fresh777',
      blank: false,
      archived: false,
      pinned: false,
      running: false,
      confirm: false,
      error: false,
      completed: true,
      hasUnmergedOrDirtyWorktree: false
    });
    const tFutureRound = Date.parse('2027-01-01T01:00:00.000Z');
    harness.arcGov.recordUserMessage(aidA, tFutureRound);
    await harness.arcGov.sweepArchive(aidA, makeProvider(), tFutureRound + 35 * 60_000);
    await evalExpr(`window.__e2e.refreshFromHost()`);
    await tick();
    const newCandidateState = await evalExpr(`({
      title: document.querySelector('.pm-studio-digest-title')?.textContent?.trim() || '',
      rows: [...document.querySelectorAll('[data-pm-digest-suggest-item]')].map((el) => el.getAttribute('data-pm-digest-suggest-item'))
    })`);
    assert(newCandidateState.title === '有 1 个旧会话建议归档', `Expected only 1 new candidate, got: ${newCandidateState.title}`);
    assert(
      newCandidateState.rows.length === 1 && newCandidateState.rows[0] === 'session-fresh777-0006',
      `Only fresh candidate must be shown, got: ${JSON.stringify(newCandidateState.rows)}`
    );

    await evalExpr(`document.querySelector('[data-pm-digest-apply-suggested="session-fresh777-0006"]').click()`);
    await tick();
    const afterLastHandled = await evalExpr(`({
      hasCard: Boolean(document.querySelector('[data-pm-archive-digest="true"]')),
      errors: window.__errors
    })`);
    assert(!afterLastHandled.hasCard, 'Card must auto-disappear with zero zombie banner after handling the last suggestion');
    assert(afterLastHandled.errors.length === 0, `Unexpected browser runtime errors: ${JSON.stringify(afterLastHandled.errors)}`);

    // 7. Batch "全部归档": 6 new items (5 normal across visible+hidden rows + 1 running protected)
    //    First click archives all 5 normal items (including hidden ones!) and leaves the 1 running item with visible error.
    //    Once that running item completes, clicking "全部归档" again archives it and auto-dismisses the card.
    const batchViews = [
      { sessionId: 'session-batch-0001', title: '批量旧会话 1', running: false, completed: true },
      { sessionId: 'session-batch-0002', title: '批量运行中 2', running: false, completed: true },
      { sessionId: 'session-batch-0003', title: '批量旧会话 3', running: false, completed: true },
      { sessionId: 'session-batch-0004', title: '批量旧会话 4', running: false, completed: true },
      { sessionId: 'session-batch-0005', title: '批量旧会话 5', running: false, completed: true },
      { sessionId: 'session-batch-0006', title: '批量旧会话 6', running: false, completed: true }
    ].map((item) => ({
      ...item,
      blank: false,
      archived: false,
      pinned: false,
      confirm: false,
      error: false,
      hasUnmergedOrDirtyWorktree: false
    }));
    viewsA.push(...batchViews);
    // 2027-01-04 is Monday (scheduled workday)
    const tBatchRound = Date.parse('2027-01-04T01:00:00.000Z');
    harness.arcGov.recordUserMessage(aidA, tBatchRound);
    await harness.arcGov.sweepArchive(aidA, makeProvider(), tBatchRound + 35 * 60_000);
    // Simulate session-batch-0002 becoming running before user clicks "全部归档"
    batchViews[1].running = true;
    batchViews[1].completed = false;
    await evalExpr(`window.__e2e.refreshFromHost()`);
    await tick();
    const beforeBatchAll = await evalExpr(`({
      title: document.querySelector('.pm-studio-digest-title')?.textContent?.trim() || '',
      hasApplyAll: Boolean(document.querySelector('[data-pm-digest-apply-all-suggested="true"]'))
    })`);
    assert(beforeBatchAll.title === '有 6 个旧会话建议归档', `Expected 6-item batch title, got: ${beforeBatchAll.title}`);
    assert(beforeBatchAll.hasApplyAll, '全部归档 button must be rendered');

    await evalExpr(`document.querySelector('[data-pm-digest-apply-all-suggested="true"]').click()`);
    await tick();
    const afterPartialAll = await evalExpr(`({
      title: document.querySelector('.pm-studio-digest-title')?.textContent?.trim() || '',
      rows: [...document.querySelectorAll('[data-pm-digest-suggest-item]')].map((el) => el.getAttribute('data-pm-digest-suggest-item')),
      err: document.querySelector('[data-pm-archive-digest-error="true"]')?.textContent?.trim() || ''
    })`);
    assert(afterPartialAll.title === '有 1 个旧会话建议归档', `Expected 1 remaining after batch archive, got: ${afterPartialAll.title}`);
    assert(
      afterPartialAll.rows.length === 1 && afterPartialAll.rows[0] === 'session-batch-0002',
      `Only protected running item must remain, got: ${JSON.stringify(afterPartialAll.rows)}`
    );
    assert(afterPartialAll.err.includes('任务仍在运行中'), `Partial batch error must mention running debt: ${afterPartialAll.err}`);
    assert(
      ['session-batch-0001', 'session-batch-0003', 'session-batch-0004', 'session-batch-0005', 'session-batch-0006'].every((sid) =>
        archivedSet.has(sid)
      ),
      'All 5 non-protected items (including hidden rows) must be archived'
    );
    assert(!archivedSet.has('session-batch-0002'), 'Protected running item must NOT be archived');

    batchViews[1].running = false;
    batchViews[1].completed = true;
    await evalExpr(`document.querySelector('[data-pm-digest-apply-all-suggested="true"]').click()`);
    await tick();
    const afterFinalAll = await evalExpr(`({
      hasCard: Boolean(document.querySelector('[data-pm-archive-digest="true"]')),
      errors: window.__errors
    })`);
    assert(!afterFinalAll.hasCard, 'Card must auto-disappear after archiving final item via 全部归档');
    assert(archivedSet.has('session-batch-0002'), 'Completed item must now be archived');
    assert(afterFinalAll.errors.length === 0, `Unexpected browser runtime errors: ${JSON.stringify(afterFinalAll.errors)}`);

    console.log('[PASS] Real headless browser E2E suite: appear -> labels/layout -> protected/fail error -> retry -> count decrement -> dismiss -> reload/restart/switch/rotation anti-resurrection -> new candidate -> batch archive-all -> empty auto-close & dual-theme layout.');
  } finally {
    if (cdp) cdp.close();
    try { chrome.kill(); } catch {}
    server.close();
    safeRmDir(userDataDir);
    safeRmDir(tmpRoot);
  }
}

// =============================================================================
// PART A2: Stale Archived Digest Live Snapshot Filter + Sweep Self-Healing Suite
// =============================================================================
async function runStaleArchivedDigestReconciliationSuite() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-stale-reconcile-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoKanghong = path.join(tmpRoot, 'Kanghong');
  const repoBmw = path.join(tmpRoot, 'BMW-Insurance');
  const repoExternal = path.join(tmpRoot, 'ExternalSync');
  initRepo(repoKanghong);
  initRepo(repoBmw);
  initRepo(repoExternal);

  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;

  let detachHub = null;
  try {
    const store = new PmStore(dshHome);

    const wsKanghong = { workspaceId: 'ws-kanghong', name: 'Kanghong', path: repoKanghong };
    const wsBmw = { workspaceId: 'ws-bmw', name: 'BMW Insurance', path: repoBmw };
    const wsExternal = { workspaceId: 'ws-external', name: 'ExternalSync', path: repoExternal };

    const bKanghong = store.ensureProjectArchive(wsKanghong);
    const bBmw = store.ensureProjectArchive(wsBmw);
    const bExternal = store.ensureProjectArchive(wsExternal);

    const aidKanghong = bKanghong.meta.archiveId;
    const aidBmw = bBmw.meta.archiveId;
    const aidExternal = bExternal.meta.archiveId;

    const khSid = 'session-efcfa63a-d62c-4933-8307-1cff18f673c6';
    const bmwSids = [
      'session-bmw-archived-lc-1',
      'session-bmw-archived-lc-2',
      'session-bmw-archived-ext-3',
      'session-bmw-active-4',
      'session-bmw-active-5',
      'session-bmw-active-6',
      'session-bmw-active-7'
    ];
    const extArchivedSid = 'session-ext-archived-no-lc';
    const extDismissedSid = 'session-ext-dismissed';
    const extDeletedSid = 'session-ext-deleted-in-dsh';
    const extDebtArchivedSid = 'session-ext-debt-archived-no-lc';
    const extDebtLiveSid = 'session-ext-debt-live';

    // Seed Kanghong: 1/1 suggested session already archived (both lifecycle.archivedAt and DSH archived set)
    store.saveMeta({
      ...store.getMetaByArchiveId(aidKanghong),
      pmSessionId: 'pm-kanghong',
      archiveDigest: {
        roundId: 'migration-1798601626866',
        archivedSessionIds: [],
        suggestedSessionIds: [khSid],
        debtSessionIds: [],
        archivedItems: [],
        suggestedItems: [
          { sessionId: khSid, title: '会话 efcfa63a', reason: '你手开的旧会话 · 建议归档', kind: 'manual' }
        ],
        debtItems: [],
        createdAt: '2026-12-30T03:33:46.866Z',
        dismissedAt: null
      },
      sessionLifecycles: {
        [khSid]: {
          sessionId: khSid,
          dispatchedByPm: false,
          archivedAt: '2026-12-30T05:15:58.107Z',
          archivedBy: 'user'
        }
      }
    });

    // Seed BMW-Insurance: 3/7 archived (2 with archivedAt + 1 ONLY in DSH workspace.json without archivedAt), 4 live
    store.saveMeta({
      ...store.getMetaByArchiveId(aidBmw),
      pmSessionId: 'pm-bmw',
      archiveDigest: {
        roundId: 'migration-1798601626851',
        archivedSessionIds: [],
        suggestedSessionIds: [...bmwSids],
        debtSessionIds: [],
        archivedItems: [],
        suggestedItems: bmwSids.map((sid) => ({
          sessionId: sid,
          title: `会话 ${sid.slice(-8)}`,
          reason: '你手开的旧会话 · 建议归档',
          kind: 'manual'
        })),
        debtItems: [],
        createdAt: '2026-12-30T03:33:46.851Z',
        dismissedAt: null
      },
      sessionLifecycles: {
        [bmwSids[0]]: {
          sessionId: bmwSids[0],
          dispatchedByPm: false,
          archivedAt: '2026-12-30T05:15:56.120Z',
          archivedBy: 'user'
        },
        [bmwSids[1]]: {
          sessionId: bmwSids[1],
          dispatchedByPm: false,
          archivedAt: '2026-12-30T05:15:56.865Z',
          archivedBy: 'user'
        }
      }
    });

    // Seed ExternalSync: external archive without archivedAt, dismissed suggestion, deleted session, archived debt, live debt
    store.saveMeta({
      ...store.getMetaByArchiveId(aidExternal),
      pmSessionId: 'pm-external',
      dismissedArchiveSuggestionIds: [extDismissedSid],
      archiveDigest: {
        roundId: 'round-ext-1',
        archivedSessionIds: [],
        suggestedSessionIds: [extArchivedSid, extDismissedSid, extDeletedSid],
        debtSessionIds: [extDebtArchivedSid, extDebtLiveSid],
        archivedItems: [],
        suggestedItems: [
          { sessionId: extArchivedSid, title: '外部归档会话', reason: '你手开的旧会话 · 建议归档', kind: 'manual' },
          { sessionId: extDismissedSid, title: '已忽略会话', reason: '你手开的旧会话 · 建议归档', kind: 'manual' },
          { sessionId: extDeletedSid, title: 'DSH 已删除会话', reason: '你手开的旧会话 · 建议归档', kind: 'manual' }
        ],
        debtItems: [
          { sessionId: extDebtArchivedSid, title: '已归档欠账会话', reason: '未合并分支', kind: 'desk' },
          { sessionId: extDebtLiveSid, title: '仍在欠账会话', reason: '未合并分支', kind: 'desk' }
        ],
        createdAt: '2026-12-30T04:00:00.000Z',
        dismissedAt: null
      }
    });

    const dshArchivedSet = new Set([
      khSid,
      bmwSids[0],
      bmwSids[1],
      bmwSids[2], // External DSH archive with NO sessionLifecycles.archivedAt!
      extArchivedSid,
      extDebtArchivedSid
    ]);
    const archiveCalls = [];
    const envMap = new Map([
      ['env-kh', repoKanghong],
      ['env-bmw', repoBmw],
      ['env-ext', repoExternal]
    ]);
    const workspacesById = new Map([
      [
        wsKanghong.workspaceId,
        {
          id: wsKanghong.workspaceId,
          defaultEnvironmentId: 'env-kh',
          title: wsKanghong.name,
          createdAt: '2026-12-29T00:00:00.000Z',
          updatedAt: '2026-12-30T00:00:00.000Z',
          sessionIds: ['pm-kanghong', khSid]
        }
      ],
      [
        wsBmw.workspaceId,
        {
          id: wsBmw.workspaceId,
          defaultEnvironmentId: 'env-bmw',
          title: wsBmw.name,
          createdAt: '2026-12-29T00:00:00.000Z',
          updatedAt: '2026-12-30T00:00:00.000Z',
          sessionIds: ['pm-bmw', ...bmwSids]
        }
      ],
      [
        wsExternal.workspaceId,
        {
          id: wsExternal.workspaceId,
          defaultEnvironmentId: 'env-ext',
          title: wsExternal.name,
          createdAt: '2026-12-29T00:00:00.000Z',
          updatedAt: '2026-12-30T00:00:00.000Z',
          // Note: extDeletedSid is intentionally absent from DSH workspace sessionIds
          sessionIds: ['pm-external', extArchivedSid, extDismissedSid, extDebtArchivedSid, extDebtLiveSid]
        }
      ]
    ]);

    const listeners = new Map();
    const emitEvent = (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args);
      }
    };
    const allSessionIds = () =>
      [...workspacesById.values()].flatMap((w) => w.sessionIds);

    let pushWorkspaceFollowFrame = null;
    const ctx = {
      get(name) {
        if (name === 'workspaceRegistry') {
          return {
            environments: { mainDirectory: (envId) => envMap.get(envId) ?? '' },
            list: () => [...workspacesById.values()],
            get: (id) => workspacesById.get(id),
            resolveBySession: (sid) =>
              [...workspacesById.values()].find((w) => w.sessionIds.includes(sid)),
            archiveSession: async (sid) => {
              archiveCalls.push(sid);
              dshArchivedSet.add(sid);
            },
            unarchiveSession: async (sid) => {
              dshArchivedSet.delete(sid);
            }
          };
        }
        if (name === 'workspaceController') {
          return {
            follow(signal) {
              const queue = [
                {
                  type: 'baseline',
                  value: {
                    archivedSessionIds: [...dshArchivedSet],
                    pinnedSessionIds: []
                  }
                }
              ];
              let waiter = null;
              pushWorkspaceFollowFrame = (frame) => {
                if (waiter) {
                  const w = waiter;
                  waiter = null;
                  w(frame);
                } else {
                  queue.push(frame);
                }
              };
              return {
                [Symbol.asyncIterator]() {
                  return {
                    next() {
                      if (signal?.aborted) return Promise.resolve({ done: true, value: undefined });
                      if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() });
                      return new Promise((resolve) => {
                        const onAbort = () => resolve({ done: true, value: undefined });
                        signal?.addEventListener('abort', onAbort, { once: true });
                        waiter = (frame) => {
                          signal?.removeEventListener('abort', onAbort);
                          resolve({ done: false, value: frame });
                        };
                      });
                    }
                  };
                }
              };
            }
          };
        }
        if (name === 'sessionController') {
          return {
            // Mirrors real DSH v0.4.0-rc.2 SessionSummary: NO `archived` field on list items!
            // Authoritative archivedSessionIds come from workspaceController.follow(signal).
            list: async () => ({
              items: allSessionIds().map((sid) => ({
                sessionId: sid,
                running: false,
                blank: false
              }))
            })
          };
        }
        return undefined;
      },
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(fn);
        return () => listeners.get(event)?.delete(fn);
      }
    };

    const wtOrch = new WorktreeOrchestrator(ctx, store);
    const ctxGov = new ContextGovernor(ctx, store);
    const arcGov = new WorkspaceArchiveGovernor(ctx, store, ctxGov);
    const hub = new RuntimeHub(ctx, store, wtOrch, ctxGov, undefined, arcGov);
    detachHub = hub.attachHostEvents();
    await hub.waitForLiveHydration();

    // 1. Live snapshot filtering BEFORE any sweepArchive runs
    const snap1 = hub.getSnapshot();
    const khLeader1 = snap1.leaders.find((l) => l.workspaceId === wsKanghong.workspaceId);
    const bmwLeader1 = snap1.leaders.find((l) => l.workspaceId === wsBmw.workspaceId);
    const extLeader1 = snap1.leaders.find((l) => l.workspaceId === wsExternal.workspaceId);

    assert(khLeader1?.archiveDigest?.suggestedItems?.length === 0, 'Kanghong snapshot must filter out all archived suggestedItems');
    assert(khLeader1?.archiveDigest?.suggestedSessionIds?.length === 0, 'Kanghong snapshot must filter out all archived suggestedSessionIds');
    assert(Boolean(khLeader1?.archiveDigest?.dismissedAt), 'Kanghong snapshot with 0 visible items must output collapsed dismissedAt (no ghost card)');
    assert(
      store.getMetaByArchiveId(aidKanghong)?.archiveDigest?.dismissedAt === null,
      'Snapshot projection must not mutate disk before sweepArchive runs'
    );

    assert(
      bmwLeader1?.archiveDigest?.suggestedItems?.length === 4 &&
        bmwLeader1.archiveDigest.suggestedItems.every((i) => bmwSids.slice(3).includes(i.sessionId)) &&
        !bmwLeader1.archiveDigest.dismissedAt,
      `BMW snapshot must retain ONLY the 4 unarchived items (filtering both archivedAt & DSH-only archived), got: ${JSON.stringify(bmwLeader1?.archiveDigest)}`
    );

    assert(
      extLeader1?.archiveDigest?.suggestedItems?.length === 0 &&
        extLeader1.archiveDigest.suggestedSessionIds.length === 0 &&
        extLeader1.archiveDigest.debtItems?.length === 1 &&
        extLeader1.archiveDigest.debtItems[0].sessionId === extDebtLiveSid &&
        !extLeader1.archiveDigest.dismissedAt,
      `ExternalSync snapshot must filter external archived, dismissed, deleted, and archived debt while retaining live debt, got: ${JSON.stringify(extLeader1?.archiveDigest)}`
    );

    // 2. Empty-sweep background/startup self-healing via sweepArchive
    let notifyCount = 0;
    const baseProvider = hub.createWorkspaceStateProvider();
    const trackedProvider = {
      ...baseProvider,
      onDigestOrArchiveChanged: () => {
        notifyCount += 1;
        baseProvider.onDigestOrArchiveChanged?.();
      }
    };
    const sweepNow = Date.parse('2026-12-30T12:00:00.000Z');

    // 2a. Kanghong (0 new items): must self-heal disk meta.json, collapse dismissedAt, notify once, and stay idempotent
    const khSweep1 = await arcGov.sweepArchive(aidKanghong, trackedProvider, sweepNow);
    assert(
      khSweep1.archivedSessionIds.length === 0 && khSweep1.suggestedSessionIds.length === 0,
      'Kanghong sweep should produce zero new sweep candidates'
    );
    const khMetaAfter = store.getMetaByArchiveId(aidKanghong);
    assertValidContract(PmMetaSchema, khMetaAfter, 'kanghong-meta-after-self-heal');
    assert(
      khMetaAfter?.archiveDigest?.suggestedSessionIds.length === 0 &&
        (khMetaAfter.archiveDigest.suggestedItems?.length ?? 0) === 0 &&
        Boolean(khMetaAfter.archiveDigest.dismissedAt),
      'Kanghong sweepArchive must self-heal disk digest to empty + dismissedAt'
    );
    assert(notifyCount === 1, `Kanghong self-heal must notify listener once, got ${notifyCount}`);
    assert(
      store.getGlobalPreferences().autoArchiveDigestNotice !== 'hide',
      'Auto-collapsing empty stale digest must NOT flip global autoArchiveDigestNotice to hide'
    );
    assert(
      !(khMetaAfter.dismissedArchiveSuggestionIds ?? []).includes(khSid),
      'Auto-pruning archived session must NOT falsely mark it as user-dismissed'
    );

    // Second sweep on Kanghong must be a clean no-op
    await arcGov.sweepArchive(aidKanghong, trackedProvider, sweepNow + 60_000);
    assert(notifyCount === 1, 'Second Kanghong sweep must not re-notify after already collapsed');

    // 2b. BMW-Insurance (0 new items): prunes the 3 archived items (incl. DSH-only archived without archivedAt), keeps 4 active
    await arcGov.sweepArchive(aidBmw, trackedProvider, sweepNow);
    const bmwMetaAfter = store.getMetaByArchiveId(aidBmw);
    assertValidContract(PmMetaSchema, bmwMetaAfter, 'bmw-meta-after-self-heal');
    assert(
      bmwMetaAfter?.archiveDigest?.suggestedSessionIds.length === 4 &&
        bmwMetaAfter.archiveDigest.suggestedItems?.length === 4 &&
        bmwMetaAfter.archiveDigest.suggestedItems.every((i) => bmwSids.slice(3).includes(i.sessionId)) &&
        bmwMetaAfter.archiveDigest.dismissedAt === null,
      `BMW sweepArchive must prune 3 archived and keep 4 active items, got: ${JSON.stringify(bmwMetaAfter?.archiveDigest)}`
    );
    assert(
      Boolean(bmwMetaAfter?.sessionLifecycles?.[bmwSids[2]]?.archivedAt),
      'Externally archived session pruned by sweepArchive must also backfill sessionLifecycles.archivedAt'
    );
    assert(notifyCount === 2, `BMW partial self-heal must notify listener, got ${notifyCount}`);
    await arcGov.sweepArchive(aidBmw, trackedProvider, sweepNow + 60_000);
    assert(notifyCount === 2, 'Second BMW sweep with no further changes must not re-notify');

    // 2c. ExternalSync (0 new items): prunes DSH-only archived, dismissed, deleted, archived debt; keeps live debt
    await arcGov.sweepArchive(aidExternal, trackedProvider, sweepNow);
    const extMetaAfter1 = store.getMetaByArchiveId(aidExternal);
    assert(
      extMetaAfter1?.archiveDigest?.suggestedSessionIds.length === 0 &&
        (extMetaAfter1.archiveDigest.suggestedItems?.length ?? 0) === 0 &&
        extMetaAfter1.archiveDigest.debtSessionIds.length === 1 &&
        extMetaAfter1.archiveDigest.debtSessionIds[0] === extDebtLiveSid &&
        extMetaAfter1.archiveDigest.dismissedAt === null,
      `ExternalSync first sweep must retain only live debt, got: ${JSON.stringify(extMetaAfter1?.archiveDigest)}`
    );
    assert(notifyCount === 3, `ExternalSync partial self-heal must notify listener, got ${notifyCount}`);

    // Now archive the last remaining live debt externally via DSH workspaceController.follow('archived') (no archivedAt in lifecycle!)
    dshArchivedSet.add(extDebtLiveSid);
    pushWorkspaceFollowFrame?.({ type: 'archived', archivedSessionIds: [...dshArchivedSet] });
    await new Promise((r) => setTimeout(r, 20));
    const snapExtCollapsed = hub.getSnapshot();
    const extLeaderCollapsed = snapExtCollapsed.leaders.find((l) => l.workspaceId === wsExternal.workspaceId);
    assert(
      (extLeaderCollapsed?.archiveDigest?.debtItems?.length ?? 0) === 0 &&
        Boolean(extLeaderCollapsed?.archiveDigest?.dismissedAt),
      'External archive of last live debt must immediately collapse snapshot digest'
    );
    await arcGov.sweepArchive(aidExternal, trackedProvider, sweepNow + 120_000);
    const extMetaAfter2 = store.getMetaByArchiveId(aidExternal);
    assert(
      extMetaAfter2?.archiveDigest?.debtSessionIds.length === 0 &&
        (extMetaAfter2.archiveDigest.debtItems?.length ?? 0) === 0 &&
        Boolean(extMetaAfter2.archiveDigest.dismissedAt),
      'Sweep after last live debt archived must persist collapsed dismissedAt'
    );
    assert(notifyCount === 4, `ExternalSync final collapse must notify listener, got ${notifyCount}`);

    // 3. Idempotent manual "归档" and "全部归档" on stale already-archived & deleted items
    const staleSingleArchived = bmwSids[2]; // archived only in DSH, no lifecycle archivedAt
    const staleDeleted = 'session-bmw-deleted-ghost';
    const liveToArchive = bmwSids[3];
    store.setArchiveDigest(aidBmw, {
      roundId: 'round-manual-stale-check',
      archivedSessionIds: [],
      suggestedSessionIds: [staleSingleArchived, staleDeleted, liveToArchive],
      debtSessionIds: [],
      archivedItems: [],
      suggestedItems: [
        { sessionId: staleSingleArchived, title: '已归档残留', reason: '你手开的旧会话 · 建议归档', kind: 'manual' },
        { sessionId: staleDeleted, title: '已删除残留', reason: '你手开的旧会话 · 建议归档', kind: 'manual' },
        { sessionId: liveToArchive, title: '真未归档', reason: '你手开的旧会话 · 建议归档', kind: 'manual' }
      ],
      debtItems: [],
      createdAt: '2026-12-30T12:10:00.000Z',
      dismissedAt: null
    });

    const singleStaleRes = await arcGov.archiveSuggestedSession(aidBmw, staleSingleArchived, trackedProvider, sweepNow + 180_000);
    assert(
      singleStaleRes.ok && singleStaleRes.alreadyArchived === true && singleStaleRes.remainingSuggestedCount === 2,
      `Manual archive on DSH-archived stale item must prune idempotently, got: ${JSON.stringify(singleStaleRes)}`
    );
    assert(!archiveCalls.includes(staleSingleArchived), 'Already-archived stale item must NOT re-call archiveSession');

    // Second click on same already-pruned item must stay idempotent without error
    const singleStaleRetry = await arcGov.archiveSuggestedSession(aidBmw, staleSingleArchived, trackedProvider, sweepNow + 181_000);
    assert(
      singleStaleRetry.ok && singleStaleRetry.alreadyArchived === true && singleStaleRetry.remainingSuggestedCount === 2,
      'Repeated click on already-archived item must stay idempotent'
    );

    // Bulk "全部归档" on [staleDeleted (missing in DSH), liveToArchive (real active)]
    const bulkRes = await arcGov.archiveAllSuggestedSessions(aidBmw, trackedProvider, sweepNow + 182_000);
    assert(
      bulkRes.ok &&
        bulkRes.archivedCount === 1 &&
        bulkRes.alreadyArchivedCount === 1 &&
        bulkRes.blockedCount === 0 &&
        bulkRes.failedCount === 0 &&
        bulkRes.remainingSuggestedCount === 0,
      `Bulk archive-all with deleted stale item + live item must succeed cleanly, got: ${JSON.stringify(bulkRes)}`
    );
    assert(!archiveCalls.includes(staleDeleted), 'Deleted stale item must NOT invoke archiveSession');
    assert(archiveCalls.includes(liveToArchive), 'Genuine live item MUST invoke archiveSession');
    assert(
      Boolean(store.getMetaByArchiveId(aidBmw)?.archiveDigest?.dismissedAt),
      'Digest must auto-collapse after bulk archive-all clears all remaining items'
    );

    // 4. Read-only `storages/workspace.json` fallback when `workspaceController` is unavailable
    const fbDshHome = path.join(tmpRoot, 'dsh-fallback');
    const fbRepo = path.join(tmpRoot, 'FallbackRepo');
    initRepo(fbRepo);
    const fbStore = new PmStore(fbDshHome);
    const fbWs = { workspaceId: 'ws-fallback', name: 'FallbackProj', path: fbRepo };
    const fbBundle = fbStore.ensureProjectArchive(fbWs);
    const fbAid = fbBundle.meta.archiveId;
    const fbArchivedOnlyInJson = 'session-fb-archived-json-only';
    const fbActive = 'session-fb-still-active';
    fbStore.saveMeta({
      ...fbStore.getMetaByArchiveId(fbAid),
      pmSessionId: 'pm-fb',
      archiveDigest: {
        roundId: 'round-fb-1',
        archivedSessionIds: [],
        suggestedSessionIds: [fbArchivedOnlyInJson, fbActive],
        debtSessionIds: [],
        archivedItems: [],
        suggestedItems: [
          { sessionId: fbArchivedOnlyInJson, title: '冷归档会话', reason: '你手开的旧会话 · 建议归档', kind: 'manual' },
          { sessionId: fbActive, title: '未归档会话', reason: '你手开的旧会话 · 建议归档', kind: 'manual' }
        ],
        debtItems: [],
        createdAt: '2026-12-30T03:00:00.000Z',
        dismissedAt: null
      }
    });
    fs.mkdirSync(path.join(fbDshHome, 'storages'), { recursive: true });
    fs.writeFileSync(
      path.join(fbDshHome, 'storages', 'workspace.json'),
      JSON.stringify({ global: { archivedSessionIds: [fbArchivedOnlyInJson] } }),
      'utf8'
    );
    const fbWsEntity = {
      id: fbWs.workspaceId,
      defaultEnvironmentId: 'env-fb',
      title: fbWs.name,
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
      sessionIds: ['pm-fb', fbArchivedOnlyInJson, fbActive]
    };
    const fbCtx = {
      get(name) {
        if (name === 'workspaceRegistry') {
          return {
            environments: { mainDirectory: () => fbRepo },
            list: () => [fbWsEntity],
            get: (id) => (id === fbWs.workspaceId ? fbWsEntity : undefined),
            resolveBySession: (sid) => (fbWsEntity.sessionIds.includes(sid) ? fbWsEntity : undefined),
            archiveSession: async () => {},
            unarchiveSession: async () => {}
          };
        }
        // Intentionally NO workspaceController and NO archived field on sessionController.list()!
        if (name === 'sessionController') {
          return {
            list: async () => ({
              items: fbWsEntity.sessionIds.map((sid) => ({ sessionId: sid, running: false, blank: false }))
            })
          };
        }
        return undefined;
      },
      on() {
        return () => {};
      }
    };
    const fbWtOrch = new WorktreeOrchestrator(fbCtx, fbStore);
    const fbCtxGov = new ContextGovernor(fbCtx, fbStore);
    const fbArcGov = new WorkspaceArchiveGovernor(fbCtx, fbStore, fbCtxGov);
    const fbHub = new RuntimeHub(fbCtx, fbStore, fbWtOrch, fbCtxGov, undefined, fbArcGov);
    const detachFbHub = fbHub.attachHostEvents();
    try {
      await fbHub.waitForLiveHydration();
      const fbSnap = fbHub.getSnapshot();
      const fbLeader = fbSnap.leaders.find((l) => l.workspaceId === fbWs.workspaceId);
      assert(
        fbLeader?.archiveDigest?.suggestedItems?.length === 1 &&
          fbLeader.archiveDigest.suggestedItems[0].sessionId === fbActive &&
          !fbLeader.archiveDigest.dismissedAt,
        `workspace.json fallback must filter cold archived session even without workspaceController, got: ${JSON.stringify(fbLeader?.archiveDigest)}`
      );
      await fbArcGov.sweepArchive(fbAid, fbHub.createWorkspaceStateProvider(), sweepNow + 200_000);
      const fbMetaAfter = fbStore.getMetaByArchiveId(fbAid);
      assert(
        fbMetaAfter?.archiveDigest?.suggestedSessionIds.length === 1 &&
          fbMetaAfter.archiveDigest.suggestedSessionIds[0] === fbActive &&
          Boolean(fbMetaAfter.sessionLifecycles?.[fbArchivedOnlyInJson]?.archivedAt),
        'workspace.json fallback sweepArchive must prune cold archived item and backfill archivedAt'
      );
    } finally {
      detachFbHub();
    }

    console.log('[PASS] Part A2: Stale archived digest live snapshot filtering + empty-sweep self-healing + DSH-only archive & idempotent manual/bulk cleanup + workspace.json fallback passed.');
  } finally {
    if (detachHub) detachHub();
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    safeRmDir(tmpRoot);
  }
}

await runHostPersistenceSuite();
await runStaleArchivedDigestReconciliationSuite();
await runBrowserE2E();
console.log('\n[ALL PASS] Archive suggestion persistence & safe-archiving regression suite verified!');
