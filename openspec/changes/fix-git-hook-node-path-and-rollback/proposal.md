# Change: Inject Verified Node Runtime PATH into Git Subprocesses & Harden Merge Rollback

## Why
When DSH Desktop runs on machines without a globally installed `node` on the OS `PATH`, Git subprocesses spawned by `WorktreeOrchestrator` (`git merge --no-ff`, `git commit`, `git worktree`, etc.) inherit a `PATH` lacking `node`. In repositories using Unix-style Git hooks (`#!/usr/bin/env node`, e.g., Lefthook `prepare-commit-msg` / `pre-merge-commit` / `pre-commit` or Husky), Git Bash fails with `/usr/bin/env: 'node': No such file or directory` and stops in `MERGE_HEAD` (`Not committing merge; use 'git commit' to complete the merge.`). Additionally, merge failure rollback previously did not verify whether `git merge --abort` actually cleared `MERGE_HEAD` and reported raw git stderr without user-actionable diagnostics.

## What Changes
1. **Shared Git Subprocess Environment Builder (`src/host/git-env.ts`)**:
   - Normalize Windows case-insensitive `Path`/`PATH` keys into a single canonical key without duplicates.
   - Discover verified runnable Node binary directories from `process.execPath`, `DSH_DESKTOP_NODE_EXECUTABLE`, `NODE`/`npm_node_execpath`, and DSH runtime layouts (`$DSH_HOME/dsh-runtimes/*/dependencies/node/bin`, Electron `resources/runtime/...`), preserving user PATH priority when `node` is already present and prepending verified Node bin when missing.
   - Wire all plugin Git invocations (`WorktreeOrchestrator`, `PmStore`, `ContextGovernor`) to use this environment without ever adding `--no-verify` or modifying user repository hooks.
2. **Verified Safe Merge Rollback & Clear Failure Diagnostics (`src/host/worktree-orchestrator.ts`)**:
   - After a failed `git merge`, verify `MERGE_HEAD` before and after `git merge --abort` (never using destructive `git reset --hard`), preserving any unrelated user untracked/uncommitted files.
   - Report accurately whether unfinished merge state was cleanly rolled back, not created, or failed to abort (with manual recovery instructions and zero false "已自动回滚" claims).
   - Translate Git hook / missing-node / conflict failures into concise, accurate Chinese diagnostics while preserving original details.
   - Align `git merge` timeout with commit hooks (`120_000ms`) so legitimate verification hooks do not time out prematurely.

## Impact
- Affected specs: `pm-session-governance`
- Affected code: `src/host/git-env.ts`, `src/host/worktree-orchestrator.ts`, `src/storage/pm-store.ts`, `src/host/context-governor.ts`
