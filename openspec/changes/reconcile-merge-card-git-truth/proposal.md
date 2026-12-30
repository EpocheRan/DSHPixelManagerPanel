# Change: Reconcile Merge Acceptance Cards Against Real Git Truth

## Why
When a worktree branch (such as `pm/b7595f5c-35jmov`) is already merged externally, deleted, squash/cherry-pick integrated, or has zero committed diff relative to `main`, stale `pending` entries in `readyWorktrees` can remain visible (e.g. showing "5 文件 · 零冲突"). Clicking「合并到 main」previously relied on stale card state and returned a misleading error（「相对 main 没有可合并的提交变更；请先提交工位改动后再合并」) without syncing or cleaning the stale card.

## What Changes
1. **Single-source-of-truth Git verification (`preflightMergeAsync` & `inspectBranchMergeProofAsync`)**:
   - Inspect real branch existence, commit/diff delta, worktree dirty status, ancestor/merge-parent/`headCommit`/reflog history, and patch equivalence (`merge-tree --write-tree` tree equality and `git cherry`).
   - Record optional `headCommit` and `baseCommit` on `WorktreeAcceptanceCardSchema` so even deleted branches can be cryptographically verified as merged or missing.
2. **Idempotent & accurate merge semantics (`mergeApprovedBranch` & `POST /worktree/merge`)**:
   - Already-merged card or branch (via UI, CLI, fast-forward, squash, or cherry-pick): idempotently mark `merged`, clean up clean worktree/branch, broadcast snapshot, and return success without creating empty/fake commits.
   - Missing (unmerged) branch or true zero-diff (clean/absent worktree, unmerged) branch: remove stale `pending` card from `readyWorktrees` (never mark `merged`), broadcast updated snapshot, and report accurate reason without misleadingly instructing the user to commit edits.
   - Dirty worktree: strictly protect uncommitted changes and instruct the user to commit or clean the worktree.
   - Concurrent double-clicks and `main` advancing during merge: serialized safely without corrupting `main` or leaving stale cards.
3. **Startup, refresh, and post-merge reconciliation (`reconcileCommittedPmWorktreesAsync`, `runWorktreeGcAsync`, `PmStore`)**:
   - Audit every `pending` card against real Git truth even when `.agents/worktrees/pm/` is absent or the worktree directory was already removed.
   - Prevent `merged` cards from resurrecting across refreshes, restarts, or archive merges, while strictly protecting other active/dirty/unmerged worktrees.

## Impact
- Affected specs: `pm-session-governance`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/storage/pm-store.ts`, `src/host/worktree-orchestrator.ts`, `src/host/runtime-hub.ts`, `src/host/index.ts`, `src/client/api.ts`, `src/client/components/StudioMainPanel.ts`
