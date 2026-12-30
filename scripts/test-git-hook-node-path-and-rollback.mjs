import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) throw new Error(`Git Hook PATH & Rollback Test Failed: ${msg}`);
}

function git(cwd, args, opts = {}) {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: opts.env ?? { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { ok: true, stdout: String(out ?? '').trim(), stderr: '' };
  } catch (err) {
    if (opts.allowFail) {
      return {
        ok: false,
        stdout: String(err.stdout ?? '').trim(),
        stderr: String(err.stderr ?? err.message ?? '').trim()
      };
    }
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${err.stderr || err.message}`);
  }
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitignore'), '.agents/\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'README.md'), '# hook test\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'original tracked\n', 'utf8');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'hooktest@example.com']);
  git(dir, ['config', 'user.name', 'Hook Tester']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: init']);
}

function addWorktreeFeature(repoDir, branch, fileName, content, msg) {
  const slug = branch.replace(/^pm\//, '');
  const wtPath = path.join(repoDir, '.agents', 'worktrees', 'pm', slug);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  git(repoDir, ['worktree', 'add', '-b', branch, wtPath, 'main']);
  fs.writeFileSync(path.join(wtPath, fileName), content, 'utf8');
  git(wtPath, ['add', fileName]);
  git(wtPath, ['commit', '-m', msg]);
  return wtPath;
}

function installHook(repoDir, hookName, scriptContent) {
  const hookPath = path.join(repoDir, '.git', 'hooks', hookName);
  fs.writeFileSync(hookPath, scriptContent.replace(/\r\n/g, '\n'), { encoding: 'utf8', mode: 0o755 });
  try {
    fs.chmodSync(hookPath, 0o755);
  } catch {
    // chmod is a no-op on Windows
  }
  return hookPath;
}

function stripNodeFromPath(envObj) {
  const copy = { ...envObj };
  const isWin = process.platform === 'win32';
  const delim = isWin ? ';' : ':';
  const nodeBin = isWin ? 'node.exe' : 'node';
  const pathKeys = Object.keys(copy).filter((k) => k.toLowerCase() === 'path');
  const keepKey = pathKeys[0] ?? 'PATH';
  const kept = [];
  for (const k of pathKeys) {
    const val = copy[k] ?? '';
    for (const seg of val.split(delim)) {
      const cleaned = seg.trim().replace(/^"(.*)"$/, '$1');
      if (!cleaned) continue;
      if (fs.existsSync(path.join(cleaned, nodeBin)) || fs.existsSync(path.join(cleaned, 'node'))) {
        continue;
      }
      kept.push(seg.trim());
    }
    if (k !== keepKey) delete copy[k];
  }
  copy[keepKey] = kept.join(delim);
  return copy;
}

function withEnvTemporarily(overrides, fn) {
  const snapshot = { ...process.env };
  for (const k of Object.keys(process.env)) {
    delete process.env[k];
  }
  Object.assign(process.env, overrides);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of Object.keys(process.env)) {
        delete process.env[k];
      }
      Object.assign(process.env, snapshot);
    });
}

const [{ buildGitSubprocessEnv }, { PmStore }, { WorktreeOrchestrator }] = await Promise.all([
  import(pathToFileURL(path.join(ROOT, 'dist/host/git-env.js')).href),
  import(pathToFileURL(path.join(ROOT, 'dist/storage/pm-store.js')).href),
  import(pathToFileURL(path.join(ROOT, 'dist/host/worktree-orchestrator.js')).href)
]);

const fakeCtx = { get: () => undefined, on: () => () => undefined };

async function main() {
  // =========================================================================
  // 1. Unit tests: cross-OS PATH normalization, Windows Path/PATH casing,
  //    Electron DSH.exe runtime discovery, user PATH precedence, POSIX `:`
  // =========================================================================
  {
    // 1a. Windows mixed-case `Path` + `PATH` duplicates without node -> single key, verified node prepended
    const winFiles = new Set([
      'D:\\Program Files\\DSH\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'
    ]);
    const winEnv = buildGitSubprocessEnv({
      platform: 'win32',
      execPath: 'D:\\Program Files\\DSH\\DSH.exe',
      homeDir: 'C:\\Users\\demo',
      baseEnv: {
        Path: 'C:\\Windows\\System32;D:\\Program Files\\Git\\cmd',
        PATH: 'D:\\Program Files\\Git\\cmd;C:\\Windows',
        DSH_DESKTOP_NODE_EXECUTABLE: 'D:\\Program Files\\DSH\\DSH.exe'
      },
      optionalLocks: true,
      fileExists: (p) => winFiles.has(p),
      readDirNames: () => []
    });
    const pathKeys = Object.keys(winEnv).filter((k) => k.toLowerCase() === 'path');
    assert(pathKeys.length === 1, `Windows env must collapse Path/PATH into 1 key, got ${JSON.stringify(pathKeys)}`);
    const winParts = winEnv[pathKeys[0]].split(';');
    assert(
      winParts[0] === 'D:\\Program Files\\DSH\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin',
      `Verified DSH node/bin must be prepended when PATH lacks node, got ${JSON.stringify(winParts)}`
    );
    assert(winParts.includes('D:\\Program Files\\Git\\cmd'), 'Existing Git path must be preserved');
    assert(winEnv.GIT_OPTIONAL_LOCKS === '0', 'GIT_OPTIONAL_LOCKS must be set when optionalLocks=true');

    // 1b. Windows when user PATH already contains a runnable node.exe -> keep user node FIRST!
    const userNodeFiles = new Set([
      'C:\\nvm\\v22\\node.exe',
      'C:\\Users\\demo\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe'
    ]);
    const userWinEnv = buildGitSubprocessEnv({
      platform: 'win32',
      execPath: 'C:\\Users\\demo\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe',
      homeDir: 'C:\\Users\\demo',
      baseEnv: { Path: 'C:\\nvm\\v22;C:\\Windows\\System32' },
      fileExists: (p) => userNodeFiles.has(p),
      readDirNames: () => ['dsh-primary-runtime']
    });
    const userParts = userWinEnv.Path.split(';');
    assert(userParts[0] === 'C:\\nvm\\v22', `User PATH node must keep precedence, got ${JSON.stringify(userParts)}`);
    assert(
      userParts[userParts.length - 1] === 'C:\\Users\\demo\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin',
      `DSH runtime node should be appended as fallback, got ${JSON.stringify(userParts)}`
    );

    // 1c. POSIX / WSL / macOS `:` delimiter
    const posixFiles = new Set(['/opt/dsh/runtime/dependencies/node/bin/node']);
    const posixEnv = buildGitSubprocessEnv({
      platform: 'linux',
      execPath: '/opt/dsh/runtime/dependencies/node/bin/node',
      homeDir: '/home/dev',
      baseEnv: { PATH: '/usr/bin:/bin' },
      fileExists: (p) => posixFiles.has(p),
      readDirNames: () => []
    });
    assert(
      posixEnv.PATH === '/opt/dsh/runtime/dependencies/node/bin:/usr/bin:/bin',
      `POSIX PATH must use ':' and prepend node bin, got ${posixEnv.PATH}`
    );

    console.log('[PASS] 1. Cross-OS git-env PATH normalization (Windows Path/PATH, Electron DSH.exe, user precedence, POSIX)');
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-git-hook-'));
  try {
    // =========================================================================
    // 2. Real Git + `#!/usr/bin/env node` prepare-commit-msg hook WITH PATH stripped of node
    //    (1) Prove raw git without our env reproduces `/usr/bin/env: 'node': No such file or directory`
    //    (2) Prove WorktreeOrchestrator.mergeApprovedBranch succeeds AND genuinely runs the hook!
    // =========================================================================
    {
      const caseDir = path.join(tmpRoot, 'case2-env-node-hook-pass');
      const dshHome = path.join(caseDir, 'dsh');
      const repoDir = path.join(caseDir, 'repo');
      initRepo(repoDir);

      const wtPath = addWorktreeFeature(repoDir, 'pm/ui-ae7w61', 'feature.ts', 'export const ui = 1;\n', 'feat: ui change');
      const markerPath = path.join(repoDir, '.git', 'hook-ran-marker.txt');
      const hookContent = [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        `fs.writeFileSync(${JSON.stringify(markerPath)}, "hook-ok:" + process.version, "utf8");`,
        'process.exit(0);',
        ''
      ].join('\n');
      const hookFile = installHook(repoDir, 'prepare-commit-msg', hookContent);

      // 2a. Verify raw git with node stripped from PATH reproduces the exact user error
      const strippedEnv = stripNodeFromPath(process.env);
      const rawFail = git(repoDir, ['merge', '--no-ff', 'pm/ui-ae7w61', '-m', 'merge: pm/ui-ae7w61'], {
        env: strippedEnv,
        allowFail: true
      });
      assert(
        rawFail.ok === false && /\/usr\/bin\/env:.*node.*No such file or directory/i.test(`${rawFail.stdout}\n${rawFail.stderr}`),
        `Expected raw git without node in PATH to reproduce env-node error, got: ${JSON.stringify(rawFail)}`
      );
      assert(git(repoDir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true }).ok, 'Raw failed hook must leave MERGE_HEAD');
      git(repoDir, ['merge', '--abort']);
      assert(!fs.existsSync(markerPath), 'Failed raw hook must not have written marker');

      // 2b. Now run WorktreeOrchestrator.mergeApprovedBranch with node stripped from process.env!
      const store = new PmStore(dshHome);
      const archiveId = store.ensureProjectArchive({ workspaceId: 'ws-hook-pass', name: 'HookPassRepo', path: repoDir }).meta.archiveId;
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/ui-ae7w61',
        worktreePath: wtPath,
        baseBranch: 'main',
        titles: ['feat: ui change'],
        changedFiles: 1,
        conflicts: 0,
        testsPassed: true,
        status: 'pending',
        updatedAt: new Date().toISOString()
      });
      const orchestrator = new WorktreeOrchestrator(fakeCtx, store);

      const res = await withEnvTemporarily(strippedEnv, () =>
        orchestrator.mergeApprovedBranch(archiveId, 'HookPassRepo', repoDir, 'pm/ui-ae7w61')
      );
      assert(res.ok === true && res.card?.status === 'merged', `Expected merge with #!/usr/bin/env node hook to succeed: ${JSON.stringify(res)}`);
      assert(fs.existsSync(markerPath), 'Hook marker file missing -> hook MUST NOT be bypassed with --no-verify!');
      assert(fs.readFileSync(markerPath, 'utf8').startsWith('hook-ok:v'), 'Hook must execute under real Node');
      assert(fs.readFileSync(hookFile, 'utf8') === hookContent, 'User repository hook file must never be modified');
      assert(fs.existsSync(path.join(repoDir, 'feature.ts')), 'Merged file must exist on main');
      assert(!git(repoDir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true }).ok, 'No MERGE_HEAD may remain after success');

      console.log('[PASS] 2. Real #!/usr/bin/env node prepare-commit-msg hook executes and merges cleanly even when process PATH lacks node');
    }

    // =========================================================================
    // 3. Real Git hook failure leaving MERGE_HEAD -> verified safe abort,
    //    untracked user file preserved, card stays pending, clear Chinese message
    // =========================================================================
    {
      const caseDir = path.join(tmpRoot, 'case3-hook-fail-safe-abort');
      const dshHome = path.join(caseDir, 'dsh');
      const repoDir = path.join(caseDir, 'repo');
      initRepo(repoDir);

      // Unrelated untracked file in main MUST survive safe abort untouched!
      const untrackedFile = path.join(repoDir, 'user-draft-notes.md');
      fs.writeFileSync(untrackedFile, 'do not lose my notes\n', 'utf8');

      const wtPath = addWorktreeFeature(repoDir, 'pm/hook-blocked', 'blocked.ts', 'export const x = 1;\n', 'feat: blocked by hook');
      installHook(
        repoDir,
        'prepare-commit-msg',
        [
          '#!/usr/bin/env node',
          'console.error("policy gate: merge commit blocked by repo hook");',
          'process.exit(1);',
          ''
        ].join('\n')
      );
      const mainHeadBefore = git(repoDir, ['rev-parse', 'main']).stdout;

      const store = new PmStore(dshHome);
      const archiveId = store.ensureProjectArchive({ workspaceId: 'ws-hook-fail', name: 'HookFailRepo', path: repoDir }).meta.archiveId;
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/hook-blocked',
        worktreePath: wtPath,
        baseBranch: 'main',
        titles: ['feat: blocked by hook'],
        changedFiles: 1,
        conflicts: 0,
        testsPassed: true,
        status: 'pending',
        updatedAt: new Date().toISOString()
      });
      const orchestrator = new WorktreeOrchestrator(fakeCtx, store);

      const strippedEnv = stripNodeFromPath(process.env);
      const res = await withEnvTemporarily(strippedEnv, () =>
        orchestrator.mergeApprovedBranch(archiveId, 'HookFailRepo', repoDir, 'pm/hook-blocked')
      );
      assert(res.ok === false && res.rollbackFailed !== true, `Expected hook-blocked failure with clean rollback: ${JSON.stringify(res)}`);
      assert(/Git hook 阻断/.test(res.message) && /已自动回滚并清理未完成合并/.test(res.message), `Message must explain hook block & verified rollback: ${res.message}`);
      assert(!git(repoDir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true }).ok, 'MERGE_HEAD must be completely cleared after safe abort');
      assert(git(repoDir, ['rev-parse', 'main']).stdout === mainHeadBefore, 'main HEAD must remain unchanged');
      assert(!fs.existsSync(path.join(repoDir, 'blocked.ts')), 'Aborted merge file must not linger on main');
      assert(fs.readFileSync(untrackedFile, 'utf8') === 'do not lose my notes\n', 'Unrelated untracked user file MUST be preserved');
      assert(
        store.getMetaByArchiveId(archiveId).readyWorktrees.find((c) => c.branch === 'pm/hook-blocked')?.status === 'pending',
        'Card must stay pending after hook failure'
      );

      console.log('[PASS] 3. Failing Git hook leaves MERGE_HEAD -> verified safe abort clears MERGE_HEAD, preserves untracked files, reports clear diagnosis');
    }

    // =========================================================================
    // 4. Failed `git merge --abort` (MERGE_HEAD remains) + pre-existing MERGE_HEAD preflight guard
    //    NEVER falsely report "已自动回滚" when MERGE_HEAD still exists!
    // =========================================================================
    {
      const caseDir = path.join(tmpRoot, 'case4-abort-fails-preserves-state');
      const dshHome = path.join(caseDir, 'dsh');
      const repoDir = path.join(caseDir, 'repo');
      initRepo(repoDir);

      const wtPath = addWorktreeFeature(repoDir, 'pm/abort-stuck', 'tracked.txt', 'branch updated tracked\n', 'feat: update tracked');
      // Hook modifies a tracked file (`tracked.txt`) AND exits non-zero.
      // When git tries `git merge --abort`, git refuses to overwrite the dirty working-tree change
      // on `tracked.txt`, leaving MERGE_HEAD intact — we MUST detect this and report accurately!
      installHook(
        repoDir,
        'prepare-commit-msg',
        [
          '#!/usr/bin/env node',
          'const fs = require("node:fs");',
          'fs.writeFileSync("tracked.txt", "dirty modification during hook\\n", "utf8");',
          'console.error("hook failed after mutating tracked.txt");',
          'process.exit(1);',
          ''
        ].join('\n')
      );

      const store = new PmStore(dshHome);
      const archiveId = store.ensureProjectArchive({ workspaceId: 'ws-abort-fail', name: 'AbortFailRepo', path: repoDir }).meta.archiveId;
      store.upsertReadyWorktree(archiveId, {
        branch: 'pm/abort-stuck',
        worktreePath: wtPath,
        baseBranch: 'main',
        titles: ['feat: update tracked'],
        changedFiles: 1,
        conflicts: 0,
        testsPassed: true,
        status: 'pending',
        updatedAt: new Date().toISOString()
      });
      const orchestrator = new WorktreeOrchestrator(fakeCtx, store);

      const res = await orchestrator.mergeApprovedBranch(archiveId, 'AbortFailRepo', repoDir, 'pm/abort-stuck');
      assert(res.ok === false, `Expected failure: ${JSON.stringify(res)}`);
      assert(res.rollbackFailed === true, `Expected rollbackFailed=true when git merge --abort cannot clear MERGE_HEAD: ${JSON.stringify(res)}`);
      assert(!/已自动回滚并清理|合并失败并已自动回滚/.test(res.message), `MUST NOT falsely claim rolled back: ${res.message}`);
      assert(/MERGE_HEAD/.test(res.message) && /git merge --abort/.test(res.message), `Message must explain MERGE_HEAD remains & give manual recovery: ${res.message}`);
      assert(git(repoDir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true }).ok, 'MERGE_HEAD should genuinely remain for recovery');
      assert(
        fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8') === 'dirty modification during hook\n',
        'Dirty working-tree modification must NOT be destroyed by reset --hard'
      );

      // Subsequent preflight while MERGE_HEAD exists must accurately report unfinished merge state
      const pfWhileStuck = await orchestrator.preflightMergeAsync(repoDir, 'pm/abort-stuck', 'main');
      assert(
        pfWhileStuck.ok === false && pfWhileStuck.dirtyMain === true && /MERGE_HEAD/.test(pfWhileStuck.message),
        `Preflight must detect existing MERGE_HEAD cleanly: ${JSON.stringify(pfWhileStuck)}`
      );

      console.log('[PASS] 4. When git merge --abort fails, MERGE_HEAD & dirty edits are preserved and error truthfully reports recovery command');
    }

    // =========================================================================
    // 5. `commitWorktreeForAutoMergeAsync` runs `#!/usr/bin/env node` pre-commit hook even with stripped PATH
    // =========================================================================
    {
      const caseDir = path.join(tmpRoot, 'case5-autocommit-env-node-hook');
      const dshHome = path.join(caseDir, 'dsh');
      const repoDir = path.join(caseDir, 'repo');
      initRepo(repoDir);

      const preCommitMarker = path.join(repoDir, '.git', 'pre-commit-ran.txt');
      installHook(
        repoDir,
        'pre-commit',
        [
          '#!/usr/bin/env node',
          'const fs = require("node:fs");',
          `fs.writeFileSync(${JSON.stringify(preCommitMarker)}, "pre-commit-ok:" + process.version, "utf8");`,
          'process.exit(0);',
          ''
        ].join('\n')
      );
      const wtPath = path.join(repoDir, '.agents', 'worktrees', 'pm', 'auto-commit-wt');
      fs.mkdirSync(path.dirname(wtPath), { recursive: true });
      git(repoDir, ['worktree', 'add', '-b', 'pm/auto-commit-wt', wtPath, 'main']);
      fs.writeFileSync(path.join(wtPath, 'auto.ts'), 'export const a = 42;\n', 'utf8');

      const store = new PmStore(dshHome);
      const orchestrator = new WorktreeOrchestrator(fakeCtx, store);
      const strippedEnv = stripNodeFromPath(process.env);
      const commitRes = await withEnvTemporarily(strippedEnv, () =>
        orchestrator.commitWorktreeForAutoMergeAsync(wtPath, 'auto commit test')
      );
      assert(commitRes.ok === true && commitRes.committed === true, `Auto-commit with #!/usr/bin/env node pre-commit hook failed: ${JSON.stringify(commitRes)}`);
      assert(fs.existsSync(preCommitMarker), 'pre-commit hook must have actually executed');

      console.log('[PASS] 5. commitWorktreeForAutoMergeAsync runs #!/usr/bin/env node pre-commit hook with stripped PATH');
    }

    console.log('\n[ALL PASS] Git Hook Node PATH & Safe Merge Rollback Suite Passed (5/5 groups)!');
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
    } catch {
      // best-effort temp cleanup on Windows
    }
  }
}

await main();
