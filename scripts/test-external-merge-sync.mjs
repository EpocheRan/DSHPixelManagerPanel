import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorktreeOrchestrator } from '../dist/host/worktree-orchestrator.js';
import { PmStore } from '../dist/storage/pm-store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTempSandbox(label) {
  const base = path.join(ROOT, '.tmp-test-external-merge-sync');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, `${label}-`));
}

function initRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Test Repo\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'chore: init']);
}

function createHarness(sandboxDir, repoDir, activeAgents = []) {
  const dshHome = path.join(sandboxDir, 'dsh-home');
  fs.mkdirSync(dshHome, { recursive: true });
  const prevHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = dshHome;
  let store;
  try {
    store = new PmStore();
  } finally {
    if (prevHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevHome;
  }
  const bundle = store.ensureProjectArchive({
    workspaceId: 'ws-test',
    name: 'TestRepo',
    path: repoDir
  });
  const ctx = {
    get(service) {
      if (service === 'agents') {
        return {
          list: () => activeAgents
        };
      }
      if (service === 'workingDirectory') {
        return {
          get: (session) => session._cwd
        };
      }
      return undefined;
    }
  };
  const orchestrator = new WorktreeOrchestrator(ctx, store);
  return { store, orchestrator, archiveId: bundle.meta.archiveId };
}

async function runTests() {
  const tmpBase = path.join(ROOT, '.tmp-test-external-merge-sync');
  try {
    // --- Case 1: Externally merged branch (git merge --no-ff) clicked via mergeApprovedBranch ---
    {
      const sandbox = makeTempSandbox('case1');
      const repoDir = path.join(sandbox, 'repo');
      initRepo(repoDir);

      const wtDir = path.join(repoDir, '.agents', 'worktrees', 'pm', 'b7595f5c-35jmov');
      fs.mkdirSync(path.dirname(wtDir), { recursive: true });
      git(repoDir, ['worktree', 'add', '-b', 'pm/b7595f5c-35jmov', wtDir, 'main']);
      fs.writeFileSync(path.join(wtDir, 'feature.txt'), 'renamed header buttons\n', 'utf8');
      git(wtDir, ['add', 'feature.txt']);
      git(wtDir, ['commit', '-m', 'ui: rename header buttons']);

      // Simulate external CLI merge into main (exact scenario of f7adf4f)
      git(repoDir, ['merge', '--no-ff', 'pm/b7595f5c-35jmov', '-m', "Merge branch 'pm/b7595f5c-35jmov'"]);
      const mainHeadBefore = git(repoDir, ['rev-parse', 'main']);

      const { store, orchestrator, archiveId } = createHarness(sandbox, repoDir);
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/b7595f5c-35jmov',
        worktreePath: wtDir,
        baseBranch: 'main',
        titles: ['ui: rename header buttons'],
        changedFiles: 1,
        conflicts: 0,
        testsPassed: true,
        sourceSessionId: 'session-b7595f5c',
        status: 'pending',
        updatedAt: new Date().toISOString()
      });

      const res = await orchestrator.mergeApprovedBranch(archiveId, 'TestRepo', repoDir, 'pm/b7595f5c-35jmov');
      assert(res.ok === true, `Expected idempotent external-merge sync to succeed, got: ${JSON.stringify(res)}`);
      assert(res.card?.status === 'merged', `Expected card status 'merged', got ${res.card?.status}`);
      assert(git(repoDir, ['rev-parse', 'main']) === mainHeadBefore, 'Must NOT create a fake commit on main');
      const persisted = store.getMetaByArchiveId(archiveId)?.readyWorktrees.find((c) => c.branch === 'pm/b7595f5c-35jmov');
      assert(persisted?.status === 'merged', 'Persisted readyWorktrees card must be updated to merged');
      console.log('[PASS] Case 1: mergeApprovedBranch idempotently syncs externally merged pending card without fake commit.');
    }

    // --- Case 2: sourceSessionId moved to new worktree (fz7joi) -> GC still syncs & cleans old merged worktree (35jmov) ---
    {
      const sandbox = makeTempSandbox('case2');
      const repoDir = path.join(sandbox, 'repo');
      initRepo(repoDir);

      const oldWt = path.join(repoDir, '.agents', 'worktrees', 'pm', 'b7595f5c-35jmov');
      fs.mkdirSync(path.dirname(oldWt), { recursive: true });
      git(repoDir, ['worktree', 'add', '-b', 'pm/b7595f5c-35jmov', oldWt, 'main']);
      fs.writeFileSync(path.join(oldWt, 'header.txt'), 'header change\n', 'utf8');
      git(oldWt, ['add', 'header.txt']);
      git(oldWt, ['commit', '-m', 'ui: header change']);
      git(repoDir, ['merge', '--no-ff', 'pm/b7595f5c-35jmov', '-m', "Merge branch 'pm/b7595f5c-35jmov'"]);

      const newWt = path.join(repoDir, '.agents', 'worktrees', 'pm', 'b7595f5c-fz7joi');
      git(repoDir, ['worktree', 'add', '-b', 'pm/b7595f5c-fz7joi', newWt, 'main']);

      const activeAgents = [
        {
          status: 'running',
          session: {
            id: 'session-b7595f5c',
            header: { id: 'session-b7595f5c' },
            _cwd: newWt
          }
        }
      ];
      const { store, orchestrator, archiveId } = createHarness(sandbox, repoDir, activeAgents);
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/b7595f5c-35jmov',
        worktreePath: oldWt,
        baseBranch: 'main',
        titles: ['ui: header change'],
        changedFiles: 1,
        conflicts: 0,
        testsPassed: true,
        sourceSessionId: 'session-b7595f5c',
        status: 'pending',
        updatedAt: new Date().toISOString()
      });

      const report = await orchestrator.runWorktreeGcAsync(archiveId, 'TestRepo', repoDir, { force: true });
      assert(
        report.syncedExternalMerges.includes('pm/b7595f5c-35jmov'),
        `Expected GC to sync external merge even while sourceSessionId runs in new worktree, got ${JSON.stringify(report)}`
      );
      assert(
        report.cleanedMerged.includes('pm/b7595f5c-35jmov'),
        `Expected GC to clean old merged worktree, got ${JSON.stringify(report)}`
      );
      assert(fs.existsSync(newWt), 'Active new worktree must stay completely untouched');
      const persisted = store.getMetaByArchiveId(archiveId)?.readyWorktrees.find((c) => c.branch === 'pm/b7595f5c-35jmov');
      assert(persisted?.status === 'merged', 'Persisted card must be marked merged after GC');
      console.log('[PASS] Case 2: WorktreeGC syncs & cleans old merged worktree even when sourceSessionId moved to new worktree.');
    }

    // --- Case 3: Anti-fake-merge guard preserved for never-committed empty branch at main tip ---
    {
      const sandbox = makeTempSandbox('case3');
      const repoDir = path.join(sandbox, 'repo');
      initRepo(repoDir);

      const emptyWt = path.join(repoDir, '.agents', 'worktrees', 'pm', 'empty-shell');
      fs.mkdirSync(path.dirname(emptyWt), { recursive: true });
      git(repoDir, ['worktree', 'add', '-b', 'pm/empty-shell', emptyWt, 'main']);

      const { store, orchestrator, archiveId } = createHarness(sandbox, repoDir);
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/empty-shell',
        worktreePath: emptyWt,
        baseBranch: 'main',
        titles: ['unrelated title'],
        changedFiles: 0,
        conflicts: 0,
        testsPassed: true,
        status: 'pending',
        updatedAt: new Date().toISOString()
      });

      const res = await orchestrator.mergeApprovedBranch(archiveId, 'TestRepo', repoDir, 'pm/empty-shell');
      assert(res.ok === false, `Empty never-committed branch MUST still be rejected, got ${JSON.stringify(res)}`);
      assert(res.message.includes('没有可合并的提交变更'), `Unexpected rejection message: ${res.message}`);
      assert(!res.message.includes('请先提交工位改动'), `Must not mislead with commit prompt on clean empty branch: ${res.message}`);
      assert(res.cardRemoved === true, `Expected stale empty-shell pending card to be removed, got ${JSON.stringify(res)}`);
      const persisted = store.getMetaByArchiveId(archiveId)?.readyWorktrees.find((c) => c.branch === 'pm/empty-shell');
      assert(!persisted, `Empty branch stale pending card must be removed and NEVER marked merged, got ${JSON.stringify(persisted)}`);
      console.log('[PASS] Case 3: Anti-fake-merge guard preserved & stale empty-shell card cleared without misleading prompt.');
    }

    console.log('[DONE] All external-merge sync & moved-session GC regression tests passed.');
  } finally {
    if (fs.existsSync(tmpBase)) {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }
}

await runTests();
