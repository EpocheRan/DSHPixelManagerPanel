import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_GLOBAL_PREFERENCES,
  PmStore,
  WorktreeOrchestrator,
  WorkspaceArchiveGovernor,
  isAcknowledgedDeskStillSeated
} from '../dist/index.js';

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`[FAIL] ${msg}`);
  }
}

function safeRmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error on Windows
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
}

// =============================================================================
// 1. Continuous PM chat (no 5h gap) & rest-day per-session auto-archive + protections
// =============================================================================
async function testContinuousChatPerSessionAutoArchive() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'decoupled-arc-1-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoDir = path.join(tmpRoot, 'repo');
  initRepo(repoDir);

  try {
    const store = new PmStore(dshHome);
    const ws = { workspaceId: 'ws-cont', name: 'ContinuousChat', path: repoDir };
    const bundle = store.ensureProjectArchive(ws);
    const archiveId = bundle.meta.archiveId;

    const archivedSet = new Set();
    const ctx = {
      get: (name) => {
        if (name === 'workspaceRegistry') {
          return {
            archiveSession: async (sid) => {
              archivedSet.add(sid);
            },
            unarchiveSession: async (sid) => {
              archivedSet.delete(sid);
            }
          };
        }
        return undefined;
      },
      on: () => () => undefined
    };

    const arcGov = new WorkspaceArchiveGovernor(ctx, store);

    // Sunday continuous PM chat (rest day under Mon-Fri schedule, never 5h gap)
    const sun10 = Date.parse('2026-12-27T02:00:00.000Z'); // 10:00+08:00 Sunday
    arcGov.recordUserMessage(archiveId, sun10);

    // Seed PM-dispatched completed desks (design report with no merge, historical merged card without missionEnded, fresh desk)
    // plus debts and a user-opened manual session.
    const meta0 = store.getMetaByArchiveId(archiveId);
    store.saveMeta({
      ...meta0,
      pmSessionId: 'pm-main-hidden',
      readyWorktrees: [
        {
          branch: 'pm/legacy-merged-fallback',
          worktreePath: path.join(repoDir, '.agents', 'worktrees', 'pm', 'legacy-merged-fallback'),
          baseBranch: 'main',
          titles: ['历史已合并卡片兜底'],
          changedFiles: 2,
          conflicts: 0,
          testsPassed: true,
          sourceSessionId: 'pm-merged-card-only',
          status: 'merged',
          updatedAt: new Date(sun10).toISOString()
        }
      ]
    });

    for (const sid of [
      'pm-design-done',
      'pm-merged-card-only',
      'pm-fresh-done',
      'pm-unmerged-debt',
      'pm-error-debt',
      'pm-unack-debt',
      'pm-pinned-debt'
    ]) {
      store.trackDispatchedSession(archiveId, sid, 'desk', `任务 ${sid}`);
    }
    for (const sid of ['pm-design-done', 'pm-merged-card-only', 'pm-unmerged-debt', 'pm-error-debt', 'pm-pinned-debt']) {
      arcGov.recordSessionAcknowledged(archiveId, sid, sun10 + 5 * 60_000);
    }
    // User keeps chatting with PM continuously every 20m for 2 hours (no 5h gap!)
    for (let m = 20; m <= 120; m += 20) {
      const r = arcGov.recordUserMessage(archiveId, sun10 + m * 60_000);
      assert(!r.startedNewRound, `continuous chat at +${m}m must stay in same round`);
    }
    // pm-fresh-done was acknowledged only 10 minutes before sweep
    arcGov.recordSessionAcknowledged(archiveId, 'pm-fresh-done', sun10 + 110 * 60_000);

    const views = [
      { sessionId: 'pm-main-hidden', title: 'PM 主会话', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-design-done', title: '纯设计方案工位', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-merged-card-only', title: '历史已合并卡片兜底', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-fresh-done', title: '刚完结10分钟工位', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-unmerged-debt', title: '未合并工位', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: true },
      { sessionId: 'pm-error-debt', title: '报错工位', blank: false, archived: false, pinned: false, running: false, confirm: false, error: true, completed: false, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-unack-debt', title: '未收悉工位', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-pinned-debt', title: '置顶工位', blank: false, archived: false, pinned: true, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'manual-user-chat', title: '用户手开方案讨论', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
    ];
    const provider = {
      resolveSessionArchiveId: () => archiveId,
      getSessionRuntimeView: (_aid, sid) => {
        const v = views.find((x) => x.sessionId === sid);
        return v ? { ...v, archived: archivedSet.has(sid) } : null;
      },
      listWorkspaceSessions: () => views.map((v) => ({ ...v, archived: archivedSet.has(v.sessionId) }))
    };

    const sweep = await arcGov.sweepArchive(archiveId, provider, sun10 + 120 * 60_000);
    assert(
      sweep.archivedSessionIds.includes('pm-design-done'),
      'Non-merged completed & acknowledged PM desk must auto-archive after 30m even during continuous Sunday PM chat'
    );
    assert(
      sweep.archivedSessionIds.includes('pm-merged-card-only'),
      'Historical readyWorktrees.status=merged session without missionEnded must auto-archive via fallback'
    );
    assert(
      !archivedSet.has('pm-fresh-done'),
      'Recently finished PM desk (<30m idle) must NOT archive yet'
    );
    for (const protectedId of ['pm-main-hidden', 'pm-unmerged-debt', 'pm-error-debt', 'pm-unack-debt', 'pm-pinned-debt', 'manual-user-chat']) {
      assert(!archivedSet.has(protectedId), `Protected/manual/debt session ${protectedId} must NEVER auto-archive`);
    }

    // Verify digest labels distinguish readyWorktrees.status=merged fallback vs normal completion
    const recent = store.getMetaByArchiveId(archiveId)?.recentAutoArchivedItems ?? [];
    const mergedItem = recent.find((i) => i.sessionId === 'pm-merged-card-only');
    const designItem = recent.find((i) => i.sessionId === 'pm-design-done');
    assert(mergedItem && mergedItem.reason === '使命结束' && mergedItem.title.includes('已合并'), `Expected merged fallback label, got ${JSON.stringify(mergedItem)}`);
    assert(designItem && designItem.reason === '完结超期', `Expected completed-idle label, got ${JSON.stringify(designItem)}`);

    // Verify custom roundSweepGraceMinutes=15 archives pm-fresh-done at +15m (sun10 + 126m)
    store.saveGlobalPreferences({ ...DEFAULT_GLOBAL_PREFERENCES, roundSweepGraceMinutes: 15 });
    const sweepCustom = await arcGov.sweepArchive(archiveId, provider, sun10 + 126 * 60_000);
    assert(
      sweepCustom.archivedSessionIds.includes('pm-fresh-done'),
      'Custom roundSweepGraceMinutes=15 must archive pm-fresh-done after 16m idle'
    );

    console.log('[PASS] 1. Continuous PM chat & rest-day per-session auto-archive + merged card fallback + strict protections');
  } finally {
    safeRmDir(tmpRoot);
  }
}

// =============================================================================
// 2. External Git CLI merges -> reconcileCommittedWorktrees, WorktreeGC & settlement hook
// =============================================================================
async function testExternalMergeMissionTracking() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'decoupled-arc-2-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoDir = path.join(tmpRoot, 'repo');
  initRepo(repoDir);

  try {
    const store = new PmStore(dshHome);
    const ws = { workspaceId: 'ws-ext', name: 'ExtMerge', path: repoDir };
    const bundle = store.ensureProjectArchive(ws);
    const archiveId = bundle.meta.archiveId;

    const sessionsMap = new Map();
    const sessionWorktreeStates = new Map();
    const ctx = {
      get: (name) => {
        if (name === 'sessions') return { get: (id) => sessionsMap.get(id), list: () => [...sessionsMap.values()] };
        if (name === 'agents') return { get: () => undefined, list: () => [] };
        if (name === 'worktrees') return { sessionState: (s) => sessionWorktreeStates.get(s.id) };
        if (name === 'workingDirectory') return { get: () => repoDir };
        return undefined;
      },
      on: () => () => undefined
    };

    const wtOrch = new WorktreeOrchestrator(ctx, store);
    const arcGov = new WorkspaceArchiveGovernor(ctx, store);
    wtOrch.setExternalMergeHandler((aid, sid) => {
      const m = store.getMetaByArchiveId(aid);
      if (!m || !store.isSessionDispatchedByPm(m, sid)) return;
      if (m.sessionLifecycles?.[sid]?.missionEnded === 'merged') return;
      arcGov.markMissionEnded(aid, sid, 'merged');
    });

    const createAndExternallyMergeBranch = (branch, file, sessionId, removeWorktreeAfterMerge) => {
      const wtDir = path.join(repoDir, '.agents', 'worktrees', 'pm', branch.replace(/^pm\//, ''));
      fs.mkdirSync(path.dirname(wtDir), { recursive: true });
      git(repoDir, ['worktree', 'add', '-b', branch, wtDir, 'main']);
      fs.writeFileSync(path.join(wtDir, file), `change in ${branch}\n`, 'utf8');
      git(wtDir, ['add', '.']);
      git(wtDir, ['commit', '-m', `feat: ${branch}`]);
      const headCommit = git(wtDir, ['rev-parse', 'HEAD']);
      const baseCommit = git(repoDir, ['rev-parse', 'main']);

      store.trackDispatchedSession(archiveId, sessionId, 'desk', `任务 ${branch}`);
      store.upsertReadyWorktree(archiveId, {
        branch,
        worktreePath: wtDir,
        baseBranch: 'main',
        titles: [`任务 ${branch}`],
        changedFiles: 1,
        conflicts: 0,
        headCommit,
        baseCommit,
        testsPassed: true,
        sourceSessionId: sessionId,
        status: 'pending',
        updatedAt: new Date().toISOString()
      });

      // External CLI merge (outside plugin mergeApprovedBranch)
      git(repoDir, ['merge', '--no-ff', branch, '-m', `merge: ${branch} (external CLI merge)`]);
      if (removeWorktreeAfterMerge) {
        git(repoDir, ['worktree', 'remove', '--force', wtDir]);
        git(repoDir, ['branch', '-d', branch]);
      }
      return { wtDir, headCommit, baseCommit };
    };

    // Case 2a: reconcileCommittedPmWorktreesAsync syncs externally merged pending card -> marks missionEnded='merged'
    createAndExternallyMergeBranch('pm/ext-reconcile', 'a.txt', 'desk-ext-reconcile', false);
    await wtOrch.reconcileCommittedPmWorktreesAsync(archiveId, ws.name, repoDir, { force: true });
    assert(
      store.getMetaByArchiveId(archiveId)?.sessionLifecycles?.['desk-ext-reconcile']?.missionEnded === 'merged',
      '2a: reconcileCommittedPmWorktreesAsync must mark externally merged session as missionEnded=merged'
    );

    // Case 2b: WorktreeGC syncs externally merged pending card -> marks missionEnded='merged'
    createAndExternallyMergeBranch('pm/ext-gc', 'b.txt', 'desk-ext-gc', false);
    await wtOrch.runWorktreeGcAsync(archiveId, ws.name, repoDir, { force: true });
    assert(
      store.getMetaByArchiveId(archiveId)?.sessionLifecycles?.['desk-ext-gc']?.missionEnded === 'merged',
      '2b: runWorktreeGcAsync must mark externally merged session as missionEnded=merged'
    );

    // Case 2c: Worker self-merges & removes worktree+branch before settlement (no readyWorktree card)
    const wtDirC = path.join(repoDir, '.agents', 'worktrees', 'pm', 'ext-self-merge');
    fs.mkdirSync(path.dirname(wtDirC), { recursive: true });
    git(repoDir, ['worktree', 'add', '-b', 'pm/ext-self-merge', wtDirC, 'main']);
    fs.writeFileSync(path.join(wtDirC, 'c.txt'), 'self merge\n', 'utf8');
    git(wtDirC, ['add', '.']);
    git(wtDirC, ['commit', '-m', 'feat: self merge']);
    git(repoDir, ['merge', '--no-ff', 'pm/ext-self-merge', '-m', 'merge: pm/ext-self-merge (worker self-merged)']);
    git(repoDir, ['worktree', 'remove', '--force', wtDirC]);
    git(repoDir, ['branch', '-d', 'pm/ext-self-merge']);

    store.trackDispatchedSession(archiveId, 'desk-self-merge', 'desk', '自合并工位');
    const mockSessionC = { id: 'desk-self-merge', header: { id: 'desk-self-merge', cwd: repoDir, origin: 'user' } };
    sessionsMap.set('desk-self-merge', mockSessionC);
    sessionWorktreeStates.set('desk-self-merge', {
      created: { path: wtDirC, branch: 'pm/ext-self-merge', repositoryRoot: repoDir }
    });
    const detectedBranch = await wtOrch.detectSettledExternalMergeAsync(mockSessionC, repoDir, archiveId);
    assert(detectedBranch === 'pm/ext-self-merge', `2c: expected pm/ext-self-merge, got ${detectedBranch}`);
    assert(
      store.getMetaByArchiveId(archiveId)?.sessionLifecycles?.['desk-self-merge']?.missionEnded === 'merged',
      '2c: detectSettledExternalMergeAsync must mark self-merged worker as missionEnded=merged'
    );

    console.log('[PASS] 2. External CLI merges via reconcileCommittedWorktrees, WorktreeGC & settlement detection all mark missionEnded=merged');
  } finally {
    safeRmDir(tmpRoot);
  }
}

// =============================================================================
// 3. deskIdleOffMinutes=0 immediate canvas exit & decoupling from archive + Settings UI groups
// =============================================================================
async function testDeskExitZeroAndSettingsSeparation() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'decoupled-arc-3-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoDir = path.join(tmpRoot, 'repo');
  initRepo(repoDir);

  try {
    const store = new PmStore(dshHome);
    const saved = store.saveGlobalPreferences({
      ...DEFAULT_GLOBAL_PREFERENCES,
      deskIdleOffMinutes: 0,
      roundSweepGraceMinutes: 15
    });
    assert(saved.deskIdleOffMinutes === 0, 'deskIdleOffMinutes=0 must persist cleanly');
    const reloaded = new PmStore(dshHome).getGlobalPreferences();
    assert(reloaded.deskIdleOffMinutes === 0, 'deskIdleOffMinutes=0 must survive store reload');

    const nowMs = Date.now();
    const lc = {
      dispatchedByPm: true,
      acknowledgedAt: new Date(nowMs - 1000).toISOString(),
      lastTouchedAt: new Date(nowMs - 1000).toISOString(),
      archivedAt: null,
      archivedBy: null
    };
    assert(!isAcknowledgedDeskStillSeated(lc, nowMs, 0), 'deskIdleOffMinutes=0 must immediately leave canvas');
    assert(isAcknowledgedDeskStillSeated(lc, nowMs, 20 * 60_000), 'deskIdleOffMinutes=20 must stay seated at 1s');
    assert(
      !isAcknowledgedDeskStillSeated({ ...lc, archivedAt: new Date(nowMs).toISOString() }, nowMs, 60 * 60_000),
      'Archived session must leave canvas immediately even if deskIdleOffMinutes is 60'
    );

    // Settings UI structural separation check
    const settingsSrc = fs.readFileSync(
      path.resolve('src/client/components/PixelSettingsSection.ts'),
      'utf8'
    );
    assert(settingsSrc.includes("data-pref-group': 'desk'") || settingsSrc.includes("'data-pref-group': 'desk'"), 'Settings must have dedicated desk exit group');
    assert(settingsSrc.includes("'data-pref-group': 'archive'"), 'Settings must have dedicated archive group');
    assert(settingsSrc.includes("'data-pref-group': 'pm'"), 'Settings must have dedicated pm group');
    assert(settingsSrc.includes("'data-pref-group': 'schedule'"), 'Schedule must be its own clean section');
    assert(settingsSrc.includes("h('span', { className: 'pm-settings-sec-title' }, '虚拟工作室')"), 'Settings must title desk exit section cleanly as 虚拟工作室');
    assert(settingsSrc.includes("h('span', { className: 'pm-settings-sec-title' }, '旧会话自动归档')"), 'Settings must title archive section cleanly as 旧会话自动归档');
    assert(settingsSrc.includes("h('span', { className: 'pm-settings-sec-title' }, '上班作息')"), 'Settings must title schedule section cleanly as 上班作息');
    assert(settingsSrc.includes("{ value: 0, label: '立即撤下' }"), 'Settings must offer 立即撤下 (0m) for desk exit');
    assert(settingsSrc.includes("label: '完结后多久自动归档'"), 'Settings must offer per-session post-completion auto-archive timing');
    assert(settingsSrc.includes("label: '离岗多久算收工换段'"), 'workRoundGapHours must be labeled for PM offwork rollover');

    console.log('[PASS] 3. deskIdleOffMinutes=0 immediate exit, archive-canvas decoupling & 3-part settings separation verified');
  } finally {
    safeRmDir(tmpRoot);
  }
}

await testContinuousChatPerSessionAutoArchive();
await testExternalMergeMissionTracking();
await testDeskExitZeroAndSettingsSeparation();
console.log('\n[ALL PASS] Decoupled desk exit, per-session auto-archive & external merge tracking suite verified!');
