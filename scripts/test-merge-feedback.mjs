import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM Merge Feedback Test Failed: ${msg}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function makeRepo(root, name, { conflict }) {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, '.gitignore'), '.agents/\n', 'utf8');
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'bench@example.com']);
  git(repo, ['config', 'user.name', 'Bench']);
  for (let i = 1; i <= 15; i += 1) {
    fs.writeFileSync(
      path.join(repo, `file-${String(i).padStart(2, '0')}.txt`),
      `base ${i}\n`,
      'utf8'
    );
  }
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'chore: base']);

  const worktreePath = path.join(repo, '.agents', 'worktrees', 'pm', 'task-bench');
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repo, ['worktree', 'add', '-b', 'pm/task-bench', worktreePath, 'main']);
  for (let i = 1; i <= 15; i += 1) {
    fs.appendFileSync(
      path.join(worktreePath, `file-${String(i).padStart(2, '0')}.txt`),
      `branch ${i}\n`,
      'utf8'
    );
  }
  git(worktreePath, ['add', '.']);
  git(worktreePath, ['commit', '-m', 'feat: 15 files']);
  if (conflict) {
    fs.appendFileSync(path.join(repo, 'file-01.txt'), 'main conflict line\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: conflicting main change']);
  }
  return { repo, worktreePath, branch: 'pm/task-bench' };
}

async function withTimerLag(operation) {
  let lagMs = 0;
  const start = performance.now();
  const timerDone = new Promise((resolve) => {
    setTimeout(() => {
      lagMs = performance.now() - start;
      resolve();
    }, 20);
  });
  const t0 = performance.now();
  const result = await operation();
  const totalMs = performance.now() - t0;
  await timerDone;
  return { result, totalMs, lagMs };
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-merge-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = path.join(tmpRoot, 'home');
  try {
    const { PmStore } = await import(pathToFileURL(path.join(ROOT, 'dist/storage/pm-store.js')).href);
    const { WorktreeOrchestrator } = await import(
      pathToFileURL(path.join(ROOT, 'dist/host/worktree-orchestrator.js')).href
    );
    const ctx = { get: () => undefined, on: () => () => undefined };
    const store = new PmStore(process.env['DSH_HOME']);
    const orchestrator = new WorktreeOrchestrator(ctx, store);

    const seed = (scenario) => {
      const bundle = store.ensureProjectArchive({
        workspaceId: `ws-${scenario}`,
        name: 'MergeBench',
        path: scenario.repo
      });
      store.upsertReadyWorktree(bundle.meta.archiveId, {
        branch: scenario.branch,
        worktreePath: scenario.worktreePath,
        baseBranch: 'main',
        titles: ['15 files'],
        changedFiles: 15,
        conflicts: 0,
        testsPassed: true,
        status: 'pending',
        updatedAt: new Date().toISOString()
      });
      return bundle.meta.archiveId;
    };

    // 1. 15-file / 1-conflict: preflight must fail fast without blocking the
    // Host event loop and without touching main.
    const conflictRepo = makeRepo(tmpRoot, 'conflict-repo', { conflict: true });
    const conflictArchive = seed(conflictRepo);
    const conflictRun = await withTimerLag(() =>
      orchestrator.mergeApprovedBranch(
        conflictArchive,
        'MergeBench',
        conflictRepo.repo,
        conflictRepo.branch
      )
    );
    assert(conflictRun.result.ok === false, 'conflicting branch must not merge');
    assert(
      /冲突/.test(conflictRun.result.message),
      `conflict result must explain the conflict, got ${conflictRun.result.message}`
    );
    assert(
      conflictRun.lagMs < 150,
      `conflict preflight blocked the event loop for ${conflictRun.lagMs.toFixed(1)}ms (must stay async)`
    );
    assert(
      git(conflictRepo.repo, ['log', '-1', '--format=%s']) === 'chore: conflicting main change',
      'conflict preflight must not change main'
    );
    const updatedConflictCard = store
      .getMetaByArchiveId(conflictArchive)
      ?.readyWorktrees.find((w) => w.branch === conflictRepo.branch);
    assert(
      updatedConflictCard?.conflicts === 1,
      `conflict preflight must refresh the stored card conflict count, got ${JSON.stringify(updatedConflictCard)}`
    );

    // 2. Clean 15-file branch: merge succeeds, worktree/branch are cleaned up,
    // card becomes merged, and the event loop is not blocked for the merge duration.
    const cleanRepo = makeRepo(tmpRoot, 'clean-repo', { conflict: false });
    const cleanArchive = seed(cleanRepo);
    const [first, second] = await Promise.all([
      orchestrator.mergeApprovedBranch(cleanArchive, 'MergeBench', cleanRepo.repo, cleanRepo.branch).then(
        (result) => ({ result, totalMs: 0, lagMs: 0 })
      ),
      orchestrator.mergeApprovedBranch(cleanArchive, 'MergeBench', cleanRepo.repo, cleanRepo.branch).then(
        (result) => ({ result, totalMs: 0, lagMs: 0 })
      )
    ]);
    const results = [first.result, second.result];
    assert(
      results.filter((r) => r.ok).length === 1,
      `exactly one concurrent merge should succeed, got ${JSON.stringify(results)}`
    );
    assert(
      results.some((r) => !r.ok && /正在合并|已有合并在执行/.test(r.message)),
      `second concurrent merge must be rejected as in-flight, got ${JSON.stringify(results)}`
    );
    assert(
      /已成功合并/.test(results.find((r) => r.ok).message),
      'successful merge must report success'
    );
    const card = store
      .getMetaByArchiveId(cleanArchive)
      ?.readyWorktrees.find((w) => w.branch === cleanRepo.branch);
    assert(card?.status === 'merged', `merged card status expected, got ${JSON.stringify(card)}`);
    let branchGone = false;
    const cleanupDeadline = Date.now() + 10_000;
    while (Date.now() < cleanupDeadline) {
      if (!fs.existsSync(cleanRepo.worktreePath)) {
        try {
          git(cleanRepo.repo, ['rev-parse', '--verify', cleanRepo.branch]);
        } catch {
          branchGone = true;
        }
      }
      if (!fs.existsSync(cleanRepo.worktreePath) && branchGone) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert(
      !fs.existsSync(cleanRepo.worktreePath),
      `worktree directory should be cleaned in the background: ${cleanRepo.worktreePath}`
    );
    assert(branchGone, 'merged branch should be deleted');
    assert(
      /已合并/.test(store.readManagedFile(cleanArchive, 'project.md')),
      'project.md should record the merge delivery'
    );

    // 3. A fresh clean merge measured in isolation: full merge may take hundreds
    // of milliseconds of git work, but must not monopolize the event loop.
    const measuredRepo = makeRepo(tmpRoot, 'measured-repo', { conflict: false });
    const measuredArchive = seed(measuredRepo);
    const measured = await withTimerLag(() =>
      orchestrator.mergeApprovedBranch(
        measuredArchive,
        'MergeBench',
        measuredRepo.repo,
        measuredRepo.branch
      )
    );
    assert(measured.result.ok === true, `clean merge failed: ${measured.result.message}`);
    assert(
      measured.lagMs < 150,
      `async 15-file merge blocked the event loop for ${measured.lagMs.toFixed(1)}ms (must stay async)`
    );

    console.log(
      `[PASS] Merge feedback test passed: conflict preflight=${conflictRun.totalMs.toFixed(
        1
      )}ms (lag=${conflictRun.lagMs.toFixed(1)}ms), 15-file merge=${measured.totalMs.toFixed(
        1
      )}ms (lag=${measured.lagMs.toFixed(1)}ms), in-flight guard OK, worktree/branch cleanup OK.`
    );
  } finally {
    if (prevDshHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevDshHome;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      // Ignore transient Windows git handle cleanup locks in temp dir
    }
  }
}

await main();
