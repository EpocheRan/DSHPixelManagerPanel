export {
  ArchiveDigestItemSchema,
  ArchiveDigestSchema,
  BentoPodLayoutSchema,
  ChatMessageSchema,
  ContextGovernanceDecisionSchema,
  DrawerStateSchema,
  ForwardedAttachmentSourceSchema,
  ForwardedAttachmentsSummarySchema,
  HandoffPacketSchema,
  OfficeTaskSchema,
  OutputTruncationPhaseSchema,
  OutputTruncationSourceSchema,
  OutputTruncationStateSchema,
  PendingNoteTargetSchema,
  PmAttachmentBatchSchema,
  PmAwaitingDispatchSchema,
  PmGovernanceStateSchema,
  PmHistorySegmentSchema,
  PmLeaderSchema,
  PmMetaSchema,
  PmPendingNoteSchema,
  PmPreferenceOverridesSchema,
  PmPreferencesSchema,
  PmSessionHistoryOptionSchema,
  PmToolPolicySchema,
  PromptBudgetEntrySchema,
  QuickQaSessionSchema,
  RepoSourceRefSchema,
  StudioScalePresetSchema,
  StudioSnapshotDeltaSchema,
  StudioSnapshotSchema,
  StudioUiStateSchema,
  TaskStatusSchema,
  TaskTimerStateSchema,
  UnboundArchiveSummarySchema,
  WorkRoundStateSchema,
  WorkspaceSessionLifecycleSchema,
  WorktreeAcceptanceCardSchema,
  WorktreeInfoSchema,
  type ArchiveDigest,
  type ArchiveDigestItem,
  type BentoPodLayout,
  type ChatMessage,
  type ContextGovernanceDecision,
  type DrawerState,
  type ForwardedAttachmentSource,
  type ForwardedAttachmentsSummary,
  type HandoffPacket,
  type OfficeTask,
  type OutputTruncationPhase,
  type OutputTruncationSource,
  type OutputTruncationState,
  type PendingNoteTarget,
  type PmAttachmentBatch,
  type PmAwaitingDispatch,
  type PmGovernanceState,
  type PmHistorySegment,
  type PmLeader,
  type PmMeta,
  type PmPendingNote,
  type PmPreferenceOverrides,
  type PmPreferences,
  type PmSessionHistoryOption,
  type PmToolPolicy,
  type PromptBudgetEntry,
  type QuickQaSession,
  type RepoSourceRef,
  type StudioScalePreset,
  type StudioSnapshot,
  type StudioSnapshotDelta,
  type StudioUiState,
  type TaskStatus,
  type TaskTimerState,
  type UnboundArchiveSummary,
  type WorkRoundState,
  type WorkspaceSessionLifecycle,
  type WorktreeAcceptanceCard,
  type WorktreeInfo
} from './contracts/office-panel.schema.js';
export { assertValidContract } from './contracts/validator.js';
export {
  applyStudioSnapshotDelta,
  computeStudioSnapshotDelta,
  stripDuplicateLeaderChat
} from './contracts/snapshot-delta.js';
export {
  computeBentoPodLayouts,
  type BentoGridConfig,
  type BentoGridResult
} from './layout/bento-grid.js';
export { loadManagedPrompt, verifyAllManagedPrompts, type ManagedPromptId } from './prompts/loader.js';
export { GLOBAL_PROMPT_MAX_CHARS, PROMPT_REGISTRY } from './prompts/registry.js';
export {
  DEFAULT_GLOBAL_PREFERENCES,
  PmStore,
  sanitizeArchivePolicy,
  type ProjectArchiveBundle,
  type WorkspaceDescriptor
} from './storage/pm-store.js';
export {
  analyzeSessionEvents,
  ContextGovernor,
  evaluateContextGovernance,
  formatContinuationTitle,
  formatHandoffPacketMarkdown,
  inspectSessionLogMetrics,
  readRealGitHandoffSnapshot,
  SESSION_GOVERNANCE_DEFAULTS,
  type ContextSignalInput,
  type SessionContextObservation,
  type SessionLogMetrics,
  type WorkerHandoffResult
} from './host/context-governor.js';
export {
  evaluatePmRotation,
  PmSessionGovernor,
  type PmRotationDecision,
  type PmRotationExecutionResult,
  type PmRotationReason,
  type PmRotationRuntimeHooks,
  type PmRotationSignalInput
} from './host/pm-session-governor.js';
export {
  computeSessionDebts,
  describeDebtReason,
  hasCrossedOffworkToNewWorkday,
  isAcknowledgedDeskStillSeated,
  isScheduledWorkDay,
  isWithinScheduledWorkHours,
  resolveWorkSchedule,
  WorkspaceArchiveGovernor,
  type SessionDebtReason,
  type SweepArchiveResult,
  type WorkScheduleConfig,
  type WorkspaceRuntimeStateProvider,
  type WorkspaceSessionRuntimeView
} from './host/workspace-archive-governor.js';
export {
  LegacySessionMigrator,
  type LegacyMigrationPlan,
  type LegacyMigrationReceipt,
  type LegacyMigrationRunResult,
  type LegacyRollbackResult
} from './host/legacy-migration.js';
export { WorktreeOrchestrator, type MergePreflightResult } from './host/worktree-orchestrator.js';
export {
  PmDispatchWaitGuard,
  type PmDispatchAction,
  type PmGuardLogEntry,
  type PmWaitGuardDecision
} from './host/pm-dispatch-wait-guard.js';
export { PmEngine, type RouteDecision } from './host/pm-engine.js';
export { RuntimeHub, type SnapshotListener } from './host/runtime-hub.js';
export {
  AUTO_CONTINUE_PROMPT_PREFIX,
  AUTO_CONTINUE_SOURCE_KIND,
  buildAutoContinuationPrompt,
  DEFAULT_CONTINUATION_DEBOUNCE_MS,
  DEFAULT_MAX_AUTO_CONTINUATIONS,
  detectTruncationFromRequestFinish,
  detectTruncationFromSessionEvents,
  detectTruncationFromTextFallback,
  detectTruncationFromTurnEnd,
  formatTruncationErrorMessage,
  formatTruncationProgressMessage,
  isAutoContinuationPromptText,
  MANUAL_CONTINUE_PROMPT_PREFIX,
  MAX_ALLOWED_AUTO_CONTINUATIONS,
  OutputTruncationGovernor,
  type AutoContinuationDeliveryContext,
  type DetectedTruncation,
  type HandleTurnEndTruncationParams,
  type OutputTruncationGovernorOptions,
  type RequestFinishTruncationHint,
  type TruncationSessionKind,
  type TurnEndTruncationOutcome
} from './host/output-truncation-governor.js';
export { SessionTimerTracker, type RehydrateTimerOptions } from './host/session-timer-tracker.js';
export {
  computeTaskElapsedMs,
  createClockAnchor,
  estimateServerNowMs,
  formatWorkerTimerText,
  resolveWorkerTimerTier,
  type ClockAnchor,
  type WorkerTimerDisplayMode,
  type WorkerTimerTier
} from './client/task-timer.js';
export {
  DEFAULT_PM_TOOL_POLICY,
  QA_DENY_WRITE_TOOLS,
  resolvePmAgentToolPolicy,
  resolveQuickQaToolPolicy,
  type PmAgentToolPolicyResolution,
  type QuickQaToolPolicyResolution
} from './host/tool-policy.js';
export { READ_EXIT_CADENCE } from './client/desk-lifecycle.js';
export {
  DEFAULT_STUDIO_UI_STATE,
  DRAWER_FALLBACK_MAX_HEIGHT,
  DRAWER_MAX_SAVED_HEIGHT,
  DRAWER_MIN_EXPANDED_HEIGHT,
  LEGACY_DRAWER_HEIGHT_STORAGE_KEY,
  STUDIO_DEFAULT_SCALE,
  STUDIO_SCALE_PRESETS,
  STUDIO_UI_STATE_STORAGE_KEY
} from './client/studio-ui-state.js';
