import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) throw new Error(`Merge Card Git Truth Test Failed: ${msg}`);
}

function git(cwd, args, allowFail = false) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  } catch (err) {
    if (allowFail) return '';
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${err.stderr || err.message}`);
  }
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitignore'), '.agents/\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base line\n', 'utf8');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'truth@example.com']);
  git(dir, ['config', 'user.name', 'Git Truth']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: initial base']);
}

function addWorktreeCommit(repoDir, branch, fileName, content, commitMsg) {
  const slug = branch.replace(/^pm\//, '');
  const wtPath = path.join(repoDir, '.agents', 'worktrees', 'pm', slug);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  git(repoDir, ['worktree', 'add', '-b', branch, wtPath, 'main']);
  fs.writeFileSync(path.join(wtPath, fileName), content, 'utf8');
  git(wtPath, ['add', fileName]);
  git(wtPath, ['commit', '-m', commitMsg]);
  return {
    wtPath,
    headCommit: git(wtPath, ['rev-parse', 'HEAD']),
    baseCommit: git(repoDir, ['merge-base', 'main', branch])
  };
}

async function waitFor(check, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const [{ PmStore }, { WorktreeOrchestrator }, { ContextGovernor }, { RuntimeHub }, hostMod] = await Promise.all([
  import(pathToFileURL(path.join(ROOT, 'dist/storage/pm-store.js')).href),
  import(pathToFileURL(path.join(ROOT, 'dist/host/worktree-orchestrator.js')).href),
  import(pathToFileURL(path.join(ROOT, 'dist/host/context-governor.js')).href),
  import(pathToFileURL(path.join(ROOT, 'dist/host/runtime-hub.js')).href),
  import(pathToFileURL(path.join(ROOT, 'dist/host/index.js')).href)
]);

function makeStore(dshHome) {
  return new PmStore(dshHome);
}

function makeFakeCtx(activeAgents = []) {
  return {
    get(service) {
      if (service === 'agents') return { list: () => activeAgents };
      if (service === 'workingDirectory') return { get: (session) => session._cwd };
      return undefined;
    },
    on: () => () => undefined
  };
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-merge-truth-'));
  try {
    // =========================================================================
    // 1. Normal merge -> repeat click (idempotent re-entry) -> refresh & restart never resurrects
    // =========================================================================
    {
      const caseDir = path.join(tmpRoot, 'case1-normal-reentry-restart');
      const dshHome = path.join(caseDir, 'dsh');
      const repoDir = path.join(caseDir, 'repo');
      initRepo(repoDir);
      const { wtPath, headCommit, baseCommit } = addWorktreeCommit(
        repoDir,
        'pm/feat-normal',
        'feat.ts',
        'export const ok = true;\n',
        'feat: normal merge'
      );

      const store = makeStore(dshHome);
      const archiveId = store.ensureProjectArchive({ workspaceId: 'ws-1', name: 'TruthRepo', path: repoDir }).meta.archiveId;
      const orchestrator = new WorktreeOrchestrator(makeFakeCtx(), store);
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/feat-normal',
        worktreePath: wtPath,
        baseBranch: 'main',
        titles: ['feat: normal merge'],
        changedFiles: 1,
        conflicts: 0,
        headCommit,
        baseCommit,
        testsPassed: true,
        status: 'pending',
        updatedAt: new Date().toISOString()
      });

      const res1 = await orchestrator.mergeApprovedBranch(archiveId, 'TruthRepo', repoDir, 'pm/feat-normal');
      assert(res1.ok === true && res1.card?.status === 'merged', `Normal merge failed: ${JSON.stringify(res1)}`);
      const mainAfterMerge = git(repoDir, ['rev-parse', 'main']);
      assert(fs.existsSync(path.join(repoDir, 'feat.ts')), 'Merged file must exist on main');

      await waitFor(
        () => !fs.existsSync(wtPath) && !git(repoDir, ['rev-parse', '--verify', 'refs/heads/pm/feat-normal'], true),
        8000,
        'worktree & branch cleanup'
      );

      // Sequential re-click on already-merged branch MUST be idempotent ok:true with 0 new commits
      const res2 = await orchestrator.mergeApprovedBranch(archiveId, 'TruthRepo', repoDir, 'pm/feat-normal');
      assert(res2.ok === true && res2.alreadyMerged === true, `Repeat click must be idempotent: ${JSON.stringify(res2)}`);
      assert(/无需重复合并/.test(res2.message), `Repeat click message must inform user: ${res2.message}`);
      assert(git(repoDir, ['rev-parse', 'main']) === mainAfterMerge, 'Repeat click must not create commits');

      // Reconcile + simulated full restart (fresh PmStore + WorktreeOrchestrator) must NEVER resurrect card
      await orchestrator.reconcileCommittedPmWorktreesAsync(archiveId, 'TruthRepo', repoDir, { force: true });
      const restartedStore = makeStore(dshHome);
      const restartedOrch = new WorktreeOrchestrator(makeFakeCtx(), restartedStore);
      await restartedOrch.reconcileCommittedPmWorktreesAsync(archiveId, 'TruthRepo', repoDir, { force: true });
      const cardAfterRestart = restartedStore
        .getMetaByArchiveId(archiveId)
        ?.readyWorktrees.find((w) => w.branch === 'pm/feat-normal');
      assert(cardAfterRestart?.status === 'merged', `Merged card resurrected after restart: ${JSON.stringify(cardAfterRestart)}`);
      console.log('[PASS] 1. Normal merge + idempotent repeat click + worktree/branch cleanup + restart non-resurrection');
    }

    // =========================================================================
    // 2. Concurrent double-click + parallel multi-branch serialization
    // =========================================================================
    {
      const caseDir = path.join(tmpRoot, 'case2-doubleclick-parallel');
      const dshHome = path.join(caseDir, 'dsh');
      const repoDir = path.join(caseDir, 'repo');
      initRepo(repoDir);
      const b1 = addWorktreeCommit(repoDir, 'pm/feat-a', 'a.txt', 'A\n', 'feat: a');
      const b2 = addWorktreeCommit(repoDir, 'pm/feat-b', 'b.txt', 'B\n', 'feat: b');

      const store = makeStore(dshHome);
      const archiveId = store.ensureProjectArchive({ workspaceId: 'ws-2', name: 'DoubleClickRepo', path: repoDir }).meta.archiveId;
      const orchestrator = new WorktreeOrchestrator(makeFakeCtx(), store);
      for (const [branch, info] of [
        ['pm/feat-a', b1],
        ['pm/feat-b', b2]
      ]) {
        store.upsertReadyWorktree(archiveId, {
          branch,
          worktreePath: info.wtPath,
          baseBranch: 'main',
          titles: [branch],
          changedFiles: 1,
          conflicts: 0,
          headCommit: info.headCommit,
          baseCommit: info.baseCommit,
          testsPassed: true,
          status: 'pending',
          updatedAt: new Date().toISOString()
        });
      }

      const [dc1, dc2, other] = await Promise.all([
        orchestrator.mergeApprovedBranch(archiveId, 'DoubleClickRepo', repoDir, 'pm/feat-a'),
        orchestrator.mergeApprovedBranch(archiveId, 'DoubleClickRepo', repoDir, 'pm/feat-a'),
        orchestrator.mergeApprovedBranch(archiveId, 'DoubleClickRepo', repoDir, 'pm/feat-b')
      ]);
      const aResults = [dc1, dc2];
      assert(aResults.filter((r) => r.ok).length === 1, `Double-click must allow only 1 merge: ${JSON.stringify(aResults)}`);
      assert(
        aResults.some((r) => !r.ok && /已有合并在执行/.test(r.message)),
        `Double-click duplicate must report in-flight: ${JSON.stringify(aResults)}`
      );
      assert(other.ok === true && other.card?.status === 'merged', `Queued second branch must merge cleanly: ${JSON.stringify(other)}`);
      assert(fs.existsSync(path.join(repoDir, 'a.txt')) && fs.existsSync(path.join(repoDir, 'b.txt')), 'Both files must land on main');
      console.log('[PASS] 2. Concurrent double-click deduped & distinct branches serialized cleanly');
    }

    // =========================================================================
    // 3. Patch-equivalent (squash/cherry-pick) + Fast-Forward + Deleted-after-merge external merges
    // =========================================================================
    {
      const caseDir = path.join(tmpRoot, 'case3-squash-ff-deleted-merged');
      const dshHome = path.join(caseDir, 'dsh');
      const repoDir = path.join(caseDir, 'repo');
      initRepo(repoDir);

      // 3a. Squash-merged branch (aheadCommits > 0, patch-equivalent to main!)
      const sq = addWorktreeCommit(repoDir, 'pm/feat-squash', 'sq.txt', 'squashed content\n', 'feat: squash me');
      git(repoDir, ['merge', '--squash', 'pm/feat-squash']);
      git(repoDir, ['commit', '-m', 'feat: squashed externally']);

      // 3b. Fast-forward merged branch (branchHead === main before next commit, proven by reflog/headCommit)
      const ff = addWorktreeCommit(repoDir, 'pm/feat-ff', 'ff.txt', 'ff content\n', 'feat: fast forward');
      git(repoDir, ['merge', '--ff-only', 'pm/feat-ff']);

      // 3c. Externally merged AND branch + worktree already deleted (proven via headCommit)
      const delMerged = addWorktreeCommit(repoDir, 'pm/feat-del-merged', 'dm.txt', 'dm\n', 'feat: deleted after merge');
      git(repoDir, ['merge', '--ff-only', 'pm/feat-del-merged']);
      git(repoDir, ['worktree', 'remove', delMerged.wtPath]);
      git(repoDir, ['branch', '-d', 'pm/feat-del-merged']);

      const mainHeadBefore = git(repoDir, ['rev-parse', 'main']);
      const store = makeStore(dshHome);
      const archiveId = store.ensureProjectArchive({ workspaceId: 'ws-3', name: 'ExtMergeRepo', path: repoDir }).meta.archiveId;
      const orchestrator = new WorktreeOrchestrator(makeFakeCtx(), store);

      for (const [branch, info, title] of [
        ['pm/feat-squash', sq, 'feat: squash me'],
        ['pm/feat-ff', ff, 'feat: fast forward'],
        ['pm/feat-del-merged', delMerged, 'feat: deleted after merge']
      ]) {
        store.upsertReadyWorktree(archiveId, {
          branch,
          worktreePath: info.wtPath,
          baseBranch: 'main',
          titles: [title],
          changedFiles: 1,
          conflicts: 0,
          headCommit: info.headCommit,
          baseCommit: info.baseCommit,
          testsPassed: true,
          status: 'pending',
          updatedAt: new Date().toISOString()
        });
      }

      const sqRes = await orchestrator.mergeApprovedBranch(archiveId, 'ExtMergeRepo', repoDir, 'pm/feat-squash');
      assert(sqRes.ok === true && sqRes.alreadyMerged === true && sqRes.card?.status === 'merged', `Squash merge sync failed: ${JSON.stringify(sqRes)}`);

      const ffRes = await orchestrator.mergeApprovedBranch(archiveId, 'ExtMergeRepo', repoDir, 'pm/feat-ff');
      assert(ffRes.ok === true && ffRes.alreadyMerged === true && ffRes.card?.status === 'merged', `FF merge sync failed: ${JSON.stringify(ffRes)}`);

      const dmRes = await orchestrator.mergeApprovedBranch(archiveId, 'ExtMergeRepo', repoDir, 'pm/feat-del-merged');
      assert(dmRes.ok === true && dmRes.alreadyMerged === true && dmRes.card?.status === 'merged', `Deleted-after-merge sync failed: ${JSON.stringify(dmRes)}`);

      assert(git(repoDir, ['rev-parse', 'main']) === mainHeadBefore, 'No empty/fake commits allowed on main');
      await waitFor(
        () =>
          !fs.existsSync(sq.wtPath) &&
          !git(repoDir, ['rev-parse', '--verify', 'refs/heads/pm/feat-squash'], true) &&
          !fs.existsSync(ff.wtPath) &&
          !git(repoDir, ['rev-parse', '--verify', 'refs/heads/pm/feat-ff'], true),
        8000,
        'squash & ff worktree/branch cleanup'
      );
      console.log('[PASS] 3. Squash (patch-equivalent), fast-forward, and deleted-after-merge branches idempotently synced & cleaned');
    }

    // =========================================================================
    // 4. Branch missing (unmerged), zero-diff (at tip AND behind advanced main!), and dirty worktree protection
    // =========================================================================
    {
      const caseDir = path.join(tmpRoot, 'case4-missing-zerodiff-dirty');
      const dshHome = path.join(caseDir, 'dsh');
      const repoDir = path.join(caseDir, 'repo');
      initRepo(repoDir);

      // 4a. Empty branch created BEFORE main advances (strict ancestor, NEVER merged — must NOT fake-merge!)
      const behindEmptyWt = path.join(repoDir, '.agents', 'worktrees', 'pm', 'empty-behind');
      fs.mkdirSync(path.dirname(behindEmptyWt), { recursive: true });
      git(repoDir, ['worktree', 'add', '-b', 'pm/empty-behind', behindEmptyWt, 'main']);
      fs.writeFileSync(path.join(repoDir, 'main-advance.txt'), 'main moved on\n', 'utf8');
      git(repoDir, ['add', 'main-advance.txt']);
      git(repoDir, ['commit', '-m', 'chore: main moved ahead']);

      // 4b. Empty branch at main tip with clean worktree
      const tipEmptyWt = path.join(repoDir, '.agents', 'worktrees', 'pm', 'empty-tip');
      git(repoDir, ['worktree', 'add', '-b', 'pm/empty-tip', tipEmptyWt, 'main']);

      // 4c. Empty branch WITH dirty uncommitted edits -> must report dirty & protect worktree!
      const dirtyEmptyWt = path.join(repoDir, '.agents', 'worktrees', 'pm', 'empty-dirty');
      git(repoDir, ['worktree', 'add', '-b', 'pm/empty-dirty', dirtyEmptyWt, 'main']);
      fs.writeFileSync(path.join(dirtyEmptyWt, 'wip.txt'), 'unsaved work\n', 'utf8');

      // 4d. Branch deleted externally WITHOUT merging
      const goneWt = path.join(repoDir, '.agents', 'worktrees', 'pm', 'branch-gone');
      git(repoDir, ['worktree', 'add', '-b', 'pm/branch-gone', goneWt, 'main']);
      fs.writeFileSync(path.join(goneWt, 'lost.txt'), 'never merged\n', 'utf8');
      git(goneWt, ['add', 'lost.txt']);
      git(goneWt, ['commit', '-m', 'wip: discarded']);
      const goneHead = git(goneWt, ['rev-parse', 'HEAD']);
      const goneBase = git(repoDir, ['merge-base', 'main', 'pm/branch-gone']);
      git(repoDir, ['worktree', 'remove', goneWt]);
      git(repoDir, ['branch', '-D', 'pm/branch-gone']);

      const mainHeadBefore = git(repoDir, ['rev-parse', 'main']);
      const store = makeStore(dshHome);
      const archiveId = store.ensureProjectArchive({ workspaceId: 'ws-4', name: 'EdgeRepo', path: repoDir }).meta.archiveId;
      const orchestrator = new WorktreeOrchestrator(makeFakeCtx(), store);

      for (const [branch, worktreePath, extra] of [
        ['pm/empty-behind', behindEmptyWt, {}],
        ['pm/empty-tip', tipEmptyWt, {}],
        ['pm/empty-dirty', dirtyEmptyWt, {}],
        ['pm/branch-gone', goneWt, { headCommit: goneHead, baseCommit: goneBase }]
      ]) {
        store.upsertReadyWorktree(archiveId, {
          branch,
          worktreePath,
          baseBranch: 'main',
          titles: [branch],
          changedFiles: 5, // stale misleading count!
          conflicts: 0,
          ...extra,
          testsPassed: true,
          status: 'pending',
          updatedAt: new Date().toISOString()
        });
      }

      // 4a: Behind-main empty branch must NOT be falsely marked merged!
      const behindRes = await orchestrator.mergeApprovedBranch(archiveId, 'EdgeRepo', repoDir, 'pm/empty-behind');
      assert(behindRes.ok === false && behindRes.cardRemoved === true, `Behind empty branch must reject & prune: ${JSON.stringify(behindRes)}`);
      assert(!/请先提交工位改动/.test(behindRes.message), `Must not mislead with commit prompt: ${behindRes.message}`);
      assert(!store.getMetaByArchiveId(archiveId).readyWorktrees.some((c) => c.branch === 'pm/empty-behind'), 'Behind empty card must be removed, never merged');

      // 4b: Tip empty branch
      const tipRes = await orchestrator.mergeApprovedBranch(archiveId, 'EdgeRepo', repoDir, 'pm/empty-tip');
      assert(tipRes.ok === false && tipRes.cardRemoved === true, `Tip empty branch must reject & prune: ${JSON.stringify(tipRes)}`);
      assert(!/请先提交工位改动/.test(tipRes.message), `Must not mislead with commit prompt: ${tipRes.message}`);
      assert(!store.getMetaByArchiveId(archiveId).readyWorktrees.some((c) => c.branch === 'pm/empty-tip'), 'Tip empty card must be removed');

      // 4c: Dirty empty branch -> accurately reports uncommitted changes & preserves file
      const dirtyRes = await orchestrator.mergeApprovedBranch(archiveId, 'EdgeRepo', repoDir, 'pm/empty-dirty');
      assert(dirtyRes.ok === false && /未提交修改/.test(dirtyRes.message), `Dirty branch must report uncommitted edits: ${JSON.stringify(dirtyRes)}`);
      assert(fs.existsSync(path.join(dirtyEmptyWt, 'wip.txt')), 'Dirty worktree file must be protected');

      // 4d: Missing unmerged branch -> rejects, prunes stale card, never marks merged, accurate message
      const goneRes = await orchestrator.mergeApprovedBranch(archiveId, 'EdgeRepo', repoDir, 'pm/branch-gone');
      assert(goneRes.ok === false && goneRes.cardRemoved === true, `Missing branch must reject & prune: ${JSON.stringify(goneRes)}`);
      assert(/已不存在/.test(goneRes.message) && !/请先提交工位改动/.test(goneRes.message), `Missing branch message inaccurate: ${goneRes.message}`);
      assert(!store.getMetaByArchiveId(archiveId).readyWorktrees.some((c) => c.branch === 'pm/branch-gone'), 'Missing branch card must be removed, never merged');

      assert(git(repoDir, ['rev-parse', 'main']) === mainHeadBefore, 'Main must remain untouched');
      console.log('[PASS] 4. Missing branch, zero-diff (tip & behind-main), and dirty worktree handled accurately without fake merge');
    }

    // =========================================================================
    // 5. Reconcile & GC audit ALL stale pending cards (even when .agents/worktrees/pm/ is gone)
    //    AND protect other running / dirty / unmerged / kept desks
    // =========================================================================
    {
      const caseDir = path.join(tmpRoot, 'case5-reconcile-gc-isolation');
      const dshHome = path.join(caseDir, 'dsh');
      const repoDir = path.join(caseDir, 'repo');
      initRepo(repoDir);

      // (a) Externally merged branch with lingering worktree
      const mergedExt = addWorktreeCommit(repoDir, 'pm/ext-merged', 'ext.txt', 'ext\n', 'feat: ext merged');
      git(repoDir, ['merge', '--no-ff', 'pm/ext-merged', '-m', "Merge branch 'pm/ext-merged'"]);

      // (b) Active running desk in another worktree
      const activeDesk = addWorktreeCommit(repoDir, 'pm/active-desk', 'active.txt', 'active\n', 'feat: active');
      // (c) Dirty unmerged desk
      const dirtyDesk = addWorktreeCommit(repoDir, 'pm/dirty-desk', 'dirty.txt', 'dirty\n', 'feat: dirty');
      fs.writeFileSync(path.join(dirtyDesk.wtPath, 'unsaved.txt'), 'wip\n', 'utf8');
      // (d) Clean unmerged desk
      const unmergedDesk = addWorktreeCommit(repoDir, 'pm/unmerged-desk', 'unmerged.txt', 'unmerged\n', 'feat: unmerged');
      // (e) Kept desk
      const keptDesk = addWorktreeCommit(repoDir, 'pm/kept-desk', 'kept.txt', 'kept\n', 'feat: kept');

      const activeAgents = [
        {
          status: 'running',
          session: { id: 'sess-shared', header: { id: 'sess-shared' }, _cwd: activeDesk.wtPath }
        }
      ];
      const store = makeStore(dshHome);
      const archiveId = store.ensureProjectArchive({ workspaceId: 'ws-5', name: 'IsoRepo', path: repoDir }).meta.archiveId;
      const orchestrator = new WorktreeOrchestrator(makeFakeCtx(activeAgents), store);

      // Seed stale pending cards: ext-merged (even with moved sourceSessionId!), missing-branch, unmerged-desk, kept-desk
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/ext-merged',
        worktreePath: mergedExt.wtPath,
        baseBranch: 'main',
        titles: ['feat: ext merged'],
        changedFiles: 5,
        conflicts: 0,
        sourceSessionId: 'sess-shared', // moved to activeDesk!
        status: 'pending',
        testsPassed: true,
        updatedAt: new Date().toISOString()
      });
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/stale-missing',
        worktreePath: path.join(repoDir, '.agents', 'worktrees', 'pm', 'stale-missing'),
        baseBranch: 'main',
        titles: ['gone'],
        changedFiles: 3,
        conflicts: 0,
        status: 'pending',
        testsPassed: true,
        updatedAt: new Date().toISOString()
      });
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/unmerged-desk',
        worktreePath: unmergedDesk.wtPath,
        baseBranch: 'main',
        titles: ['feat: unmerged'],
        changedFiles: 1,
        conflicts: 0,
        status: 'pending',
        testsPassed: true,
        updatedAt: new Date().toISOString()
      });
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/kept-desk',
        worktreePath: keptDesk.wtPath,
        baseBranch: 'main',
        titles: ['feat: kept'],
        changedFiles: 1,
        conflicts: 0,
        status: 'kept',
        testsPassed: true,
        updatedAt: new Date().toISOString()
      });

      const changed = await orchestrator.reconcileCommittedPmWorktreesAsync(archiveId, 'IsoRepo', repoDir, { force: true });
      assert(changed >= 2, `Reconcile must sync ext-merged & prune stale-missing, got changed=${changed}`);

      const cards = store.getMetaByArchiveId(archiveId).readyWorktrees;
      assert(cards.find((c) => c.branch === 'pm/ext-merged')?.status === 'merged', 'ext-merged must sync to merged');
      assert(!cards.some((c) => c.branch === 'pm/stale-missing'), 'stale-missing must be pruned');
      assert(cards.find((c) => c.branch === 'pm/unmerged-desk')?.status === 'pending', 'unmerged-desk must stay pending');
      assert(cards.find((c) => c.branch === 'pm/kept-desk')?.status === 'kept', 'kept-desk must stay kept');

      // Other worktrees MUST be completely untouched!
      assert(fs.existsSync(activeDesk.wtPath), 'activeDesk must be protected');
      assert(fs.existsSync(path.join(dirtyDesk.wtPath, 'unsaved.txt')), 'dirtyDesk must be protected');
      assert(fs.existsSync(unmergedDesk.wtPath), 'unmergedDesk must be protected');
      assert(fs.existsSync(keptDesk.wtPath), 'keptDesk must be protected');

      await waitFor(
        () => !fs.existsSync(mergedExt.wtPath) && !git(repoDir, ['rev-parse', '--verify', 'refs/heads/pm/ext-merged'], true),
        8000,
        'ext-merged worktree & branch cleanup'
      );

      // Also verify reconcile works when .agents/worktrees/pm/ directory does NOT exist at all!
      const noPoolDir = path.join(tmpRoot, 'case5b-no-pool-dir');
      const noPoolRepo = path.join(noPoolDir, 'repo');
      initRepo(noPoolRepo);
      const noPoolStore = makeStore(path.join(noPoolDir, 'dsh'));
      const noPoolArchive = noPoolStore.ensureProjectArchive({ workspaceId: 'ws-5b', name: 'NoPool', path: noPoolRepo }).meta.archiveId;
      noPoolStore.upsertReadyWorktree(noPoolArchive, {
        branch: 'pm/ghost-branch',
        worktreePath: path.join(noPoolRepo, '.agents', 'worktrees', 'pm', 'ghost-branch'),
        baseBranch: 'main',
        titles: ['ghost'],
        changedFiles: 5,
        conflicts: 0,
        status: 'pending',
        testsPassed: true,
        updatedAt: new Date().toISOString()
      });
      const noPoolOrch = new WorktreeOrchestrator(makeFakeCtx(), noPoolStore);
      const pruned = await noPoolOrch.reconcileCommittedPmWorktreesAsync(noPoolArchive, 'NoPool', noPoolRepo, { force: true });
      assert(pruned === 1, `Reconcile without .agents/worktrees/pm must still prune ghost card, got ${pruned}`);
      assert(noPoolStore.getMetaByArchiveId(noPoolArchive).readyWorktrees.length === 0, 'Ghost card must be removed');
      console.log('[PASS] 5. Startup/refresh reconcile audits all stale pending cards (even without pm pool dir) while protecting other desks');
    }

    // =========================================================================
    // 6. Main advances during merge (conflict refresh & clean rollback) + HTTP POST /worktree/merge
    // =========================================================================
    {
      const caseDir = path.join(tmpRoot, 'case6-main-advance-and-http');
      const prevDshHome = process.env.DSH_HOME;
      process.env.DSH_HOME = path.join(caseDir, 'dsh');
      const repoDir = path.join(caseDir, 'repo');
      initRepo(repoDir);

      try {
        const wsEntity = { id: 'ws-http', defaultEnvironmentId: 'env-http', title: 'HttpRepo', sessionIds: [] };
        let routeHandler = null;
        const fakeCtx = {
          get(service) {
            if (service === 'workspaceRegistry') {
              return {
                list: () => [wsEntity],
                get: (id) => (id === wsEntity.id ? wsEntity : undefined),
                resolveBySession: () => undefined,
                environments: { mainDirectory: () => repoDir }
              };
            }
            if (service === 'sessions') return { list: () => [], get: () => undefined };
            if (service === 'agents') return { list: () => [], get: () => undefined };
            if (service === 'workingDirectory') return { get: () => repoDir };
            if (service === 'webServer') {
              return {
                register(def) {
                  routeHandler = def.handler;
                  return () => undefined;
                }
              };
            }
            if (service === 'profileContext') return { runtimeVersion: '0.4.0-rc.1' };
            return undefined;
          },
          on: () => () => undefined,
          effect: (fn) => {
            fn();
            return () => undefined;
          }
        };

        hostMod.apply(fakeCtx);
        assert(typeof routeHandler === 'function', 'Host HTTP handler not registered');

        const callApi = async (method, subPath, body) => {
          let statusCode = 200;
          let raw = '';
          const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
          const req = {
            method,
            url: `/api/pixel-office-pm${subPath}`,
            async *[Symbol.asyncIterator]() {
              if (payload) yield payload;
            },
            on() {}
          };
          const res = {
            writeHead(code) {
              statusCode = code;
            },
            end(chunk) {
              raw = chunk ? String(chunk) : '';
            }
          };
          await routeHandler(req, res);
          return { statusCode, json: raw ? JSON.parse(raw) : null };
        };

        const snap0 = (await callApi('GET', '/snapshot')).json;
        const pmId = snap0.leaders[0].id;
        const archiveId = snap0.leaders[0].archiveId;
        const store = makeStore(process.env.DSH_HOME);

        // Seed a missing-branch stale pending card -> POST /worktree/merge must return 409 + snapshot with card removed!
        store.upsertReadyWorktree(archiveId, {
          branch: 'pm/http-missing',
          worktreePath: path.join(repoDir, '.agents', 'worktrees', 'pm', 'http-missing'),
          baseBranch: 'main',
          titles: ['stale'],
          changedFiles: 5,
          conflicts: 0,
          status: 'pending',
          testsPassed: true,
          updatedAt: new Date().toISOString()
        });
        const missingHttp = await callApi('POST', '/worktree/merge', { pmId, branch: 'pm/http-missing' });
        assert(missingHttp.statusCode === 409 && missingHttp.json?.cardRemoved === true, `Expected 409 cardRemoved: ${JSON.stringify(missingHttp)}`);
        assert(
          !(missingHttp.json?.snapshot?.leaders?.[0]?.readyWorktrees ?? []).some((c) => c.branch === 'pm/http-missing'),
          '409 response snapshot must already exclude removed stale card'
        );

        // Seed an externally merged card -> POST /worktree/merge returns 200 idempotent merged + snapshot!
        const ext = addWorktreeCommit(repoDir, 'pm/http-ext', 'http-ext.txt', 'hello\n', 'feat: http ext');
        git(repoDir, ['merge', '--no-ff', 'pm/http-ext', '-m', "Merge branch 'pm/http-ext'"]);
        store.upsertReadyWorktree(archiveId, {
          branch: 'pm/http-ext',
          worktreePath: ext.wtPath,
          baseBranch: 'main',
          titles: ['feat: http ext'],
          changedFiles: 5,
          conflicts: 0,
          status: 'pending',
          testsPassed: true,
          updatedAt: new Date().toISOString()
        });
        const extHttp1 = await callApi('POST', '/worktree/merge', { pmId, branch: 'pm/http-ext' });
        assert(extHttp1.statusCode === 200 && extHttp1.json?.ok === true && extHttp1.json?.alreadyMerged === true, `Expected 200 idempotent sync: ${JSON.stringify(extHttp1)}`);
        const extCard1 = (extHttp1.json?.snapshot?.leaders?.[0]?.readyWorktrees ?? []).find((c) => c.branch === 'pm/http-ext');
        assert(extCard1?.status === 'merged', `Snapshot card must be merged: ${JSON.stringify(extCard1)}`);

        // Repeat HTTP POST /worktree/merge on the already-merged card -> STILL 200 idempotent!
        const extHttp2 = await callApi('POST', '/worktree/merge', { pmId, branch: 'pm/http-ext' });
        assert(extHttp2.statusCode === 200 && extHttp2.json?.ok === true && extHttp2.json?.alreadyMerged === true, `Repeat HTTP merge must stay 200 idempotent: ${JSON.stringify(extHttp2)}`);

        // Main advances with a conflicting edit before merge -> HTTP 409 refreshes card conflict count and leaves main untouched!
        const conflictBr = addWorktreeCommit(repoDir, 'pm/http-conflict', 'base.txt', 'branch conflict\n', 'feat: branch edit');
        fs.writeFileSync(path.join(repoDir, 'base.txt'), 'main conflict\n', 'utf8');
        git(repoDir, ['add', 'base.txt']);
        git(repoDir, ['commit', '-m', 'chore: main conflicting advance']);
        const mainBeforeConflict = git(repoDir, ['rev-parse', 'main']);
        store.upsertReadyWorktree(archiveId, {
          branch: 'pm/http-conflict',
          worktreePath: conflictBr.wtPath,
          baseBranch: 'main',
          titles: ['feat: branch edit'],
          changedFiles: 1,
          conflicts: 0,
          headCommit: conflictBr.headCommit,
          baseCommit: conflictBr.baseCommit,
          status: 'pending',
          testsPassed: true,
          updatedAt: new Date().toISOString()
        });
        const conflictHttp = await callApi('POST', '/worktree/merge', { pmId, branch: 'pm/http-conflict' });
        assert(conflictHttp.statusCode === 409 && conflictHttp.json?.hasConflicts === true, `Expected 409 conflict: ${JSON.stringify(conflictHttp)}`);
        assert(git(repoDir, ['rev-parse', 'main']) === mainBeforeConflict, 'Conflicting merge must leave main untouched');
        const conflictCard = (conflictHttp.json?.snapshot?.leaders?.[0]?.readyWorktrees ?? []).find((c) => c.branch === 'pm/http-conflict');
        assert(conflictCard?.status === 'pending' && conflictCard.conflicts > 0, `Conflict card must refresh conflict count: ${JSON.stringify(conflictCard)}`);

        console.log('[PASS] 6. HTTP POST /worktree/merge returns authoritative snapshots on 200 idempotent sync, 409 stale-card removal, and main-advance conflict refresh');
      } finally {
        if (prevDshHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = prevDshHome;
      }
    }

    console.log('\n[ALL PASS] Merge Card Real-Git Truth & Idempotent Reconciliation Suite Passed (6/6 groups)!');
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
    } catch {
      // best-effort temp cleanup on Windows
    }
  }
}

await main();
