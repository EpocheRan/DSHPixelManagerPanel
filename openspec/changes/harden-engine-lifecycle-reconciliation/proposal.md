# Change: Harden Engine Lifecycle Reconciliation, Auto-Merge Backfill & Followup Ownership

## Why
Worker desks and Quick Q&A sessions could become permanently stuck in `[running]` after missing a single status event, idling a local subagent, or restarting/hot-reloading the plugin. Meanwhile, `PmDispatchWaitGuard.reconcileFromStore` silently cleared `awaitingReport` on restart without back-filling missed PM feedback or triggering `auto_green` branch merges, and `followup_desk` omitted pre-prompt echo registration causing PM's own follow-up prompts to be misclassified as `user_direct` (downgrading completion to `cc_only` and silently aborting auto-merge).

## What Changes
- **Startup & Periodic Lifecycle Reconciliation**: Reconcile persisted `running` desks, standing Quick Q&As, `awaitingReport` sessions, and active child runs against authoritative host agent/session truth on startup/reload and periodic sweeps; immediately converge finished sessions to `done`, stop canvas timers, and retire idle local subagents.
- **Idempotent Feedback & Auto-Merge Backfill**: Before clearing `awaitingReport`, back-fill missed PM completion feedback using persisted `lastReportedSeq` / `reportAfterUserSeq` watermarks; persist unconsumed `MessageEngine` envelopes across reloads; auto-trigger `auto_green` merge on reconciled clean commits and after `followup_desk` or genuine user direct-chat commits with persisted `lastMergedCommit` / per-commit fallback idempotency.
- **Pre-Prompt PM Dispatch Tagging & Robust Serial Merge Pipeline**: Register PM dispatch echo before sending any prompt (`dispatch_desk`, `followup_desk`, `promote_quick_qa`, `start_quick_qa`); keep `ResourceGovernor.withBranchMergeLock` isolated from slow `dist` rebuilds and individual merge failures; surface clear fallback notices when dirty uncommitted edits block auto-merge.

## Impact
- Affected specs: `pm-session-governance`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/storage/pm-store.ts`, `src/host/runtime-hub.ts`, `src/host/child-activity-tracker.ts`, `src/host/pm-engine.ts`, `src/host/message-engine.ts`, `src/host/index.ts`
