export {
  ActiveChildRunSchema,
  ArchiveDigestItemSchema,
  ArchiveDigestSchema,
  BentoPodLayoutSchema,
  ChatMessageSchema,
  ChildActivityStopReasonSchema,
  ContextGovernanceDecisionSchema,
  DeliverablePreviewContentKindSchema,
  DeliverablePreviewResponseSchema,
  DrawerStateSchema,
  ForwardedAttachmentSourceSchema,
  ForwardedAttachmentsSummarySchema,
  HandoffPacketSchema,
  LeaderColdDataResponseSchema,
  MergeClosureDelegationSchema,
  MergeClosureStateSchema,
  OfficeTaskSchema,
  OutputTruncationPhaseSchema,
  OutputTruncationSourceSchema,
  OutputTruncationStateSchema,
  PendingNoteTargetSchema,
  PmAttachmentBatchSchema,
  PmAutoFeedbackEventKindSchema,
  PmAutoFeedbackEventSchema,
  PmAwaitingDispatchSchema,
  PmGovernanceStateSchema,
  PmHistorySegmentSchema,
  PmLeaderSchema,
  PmMessageAckStateSchema,
  PmMessageDeliveryModeSchema,
  PmMessageEnvelopeSchema,
  PmMessageOriginSchema,
  PmMessagePrioritySchema,
  PmMessageTopicSchema,
  PmMetaSchema,
  PmPendingNoteSchema,
  PmPreferenceOverridesSchema,
  PmPreferencesSchema,
  PmRevokeCleanupSchema,
  PmRevokeDeskInputSchema,
  PmRevokeDeskResultSchema,
  PmRevokeDeskStatusSchema,
  PmRevokeWorktreeOutcomeSchema,
  PmRevokedSessionSchema,
  PmSegmentCleanupItemSchema,
  PmSegmentCleanupReasonSchema,
  PmSegmentCleanupReportSchema,
  PmSegmentSnapshotMessageSchema,
  PmSegmentSnapshotMetaSchema,
  PmSegmentSnapshotResponseSchema,
  PmSegmentSnapshotSchema,
  PmSessionHistoryOptionSchema,
  PmSessionStopSummarySchema,
  PmStopSessionInputSchema,
  PmStopSessionResultSchema,
  PmStopSessionStatusSchema,
  PmStoppedSessionSchema,
  PmStudioActionSchema,
  PmToolPolicySchema,
  PM_STUDIO_ACTIONS,
  ProjectContractStateSchema,
  PromptBudgetEntrySchema,
  QuickQaSessionSchema,
  RepoSourceRefSchema,
  ResourceSnapshotSummarySchema,
  SessionChildActivitySchema,
  StudioScalePresetSchema,
  StudioSnapshotDeltaSchema,
  StudioSnapshotSchema,
  StudioUiStateSchema,
  TaskDispatchAttemptOutcomeSchema,
  TaskDispatchAttemptSchema,
  TaskDispatchDuplicateRefSchema,
  TaskDispatchLedgerEntrySchema,
  TaskFailureClassSchema,
  TaskFingerprintBasisSchema,
  TaskFingerprintSchema,
  TaskStatusSchema,
  TaskTimerStateSchema,
  UnboundArchiveSummarySchema,
  WorkRoundStateSchema,
  WorkspaceSessionLifecycleSchema,
  WorktreeAcceptanceCardSchema,
  WorktreeInfoSchema,
  type ActiveChildRun,
  type ArchiveDigest,
  type ArchiveDigestItem,
  type BentoPodLayout,
  type ChatMessage,
  type ChildActivityStopReason,
  type ContextGovernanceDecision,
  type DeliverablePreviewContentKind,
  type DeliverablePreviewResponse,
  type DrawerState,
  type ForwardedAttachmentSource,
  type ForwardedAttachmentsSummary,
  type HandoffPacket,
  type LeaderColdDataResponse,
  type MergeClosureDelegation,
  type MergeClosureState,
  type OfficeTask,
  type OutputTruncationPhase,
  type OutputTruncationSource,
  type OutputTruncationState,
  type PendingNoteTarget,
  type PmAttachmentBatch,
  type PmAutoFeedbackEvent,
  type PmAutoFeedbackEventKind,
  type PmAwaitingDispatch,
  type PmGovernanceState,
  type PmHistorySegment,
  type PmLeader,
  type PmMessageAckState,
  type PmMessageDeliveryMode,
  type PmMessageEnvelope,
  type PmMessageOrigin,
  type PmMessagePriority,
  type PmMessageTopic,
  type PmMeta,
  type PmPendingNote,
  type PmPreferenceOverrides,
  type PmPreferences,
  type PmRevokeCleanup,
  type PmRevokeDeskResult,
  type PmRevokeDeskStatus,
  type PmRevokeWorktreeOutcome,
  type PmRevokedSession,
  type PmSegmentCleanupItem,
  type PmSegmentCleanupReason,
  type PmSegmentCleanupReport,
  type PmSegmentSnapshot,
  type PmSegmentSnapshotMessage,
  type PmSegmentSnapshotMeta,
  type PmSegmentSnapshotResponse,
  type PmSessionHistoryOption,
  type PmSessionStopSummary,
  type PmStopSessionResult,
  type PmStopSessionStatus,
  type PmStoppedSession,
  type PmStudioAction,
  type PmToolPolicy,
  type ProjectContractState,
  type PromptBudgetEntry,
  type QuickQaSession,
  type RepoSourceRef,
  type ResourceSnapshotSummary,
  type SessionChildActivity,
  type StudioScalePreset,
  type StudioSnapshot,
  type StudioSnapshotDelta,
  type StudioUiState,
  type TaskDispatchAttempt,
  type TaskDispatchAttemptOutcome,
  type TaskDispatchDuplicateRef,
  type TaskDispatchLedgerEntry,
  type TaskFailureClass,
  type TaskFingerprint,
  type TaskFingerprintBasis,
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
  stripColdLeaderFields,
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
  extractMergeClosureEscalation,
  isAgentClosableMergeBlocker,
  MAX_MERGE_CLOSURE_ATTEMPTS,
  MERGE_CLOSURE_ESCALATION_MARKER,
  MergeClosureDelegate,
  type MergeClosureBlocker,
  type MergeClosureDelegateDeps,
  type MergeClosureDelegationResult,
  type MergeClosureDispatchRequest,
  type MergeClosureDispatchResult,
  type MergeClosureNeedsHumanNotice
} from './host/merge-closure-delegate.js';
export {
  PmDispatchWaitGuard,
  type PmDispatchAction,
  type PmGuardLogEntry,
  type PmWaitGuardDecision
} from './host/pm-dispatch-wait-guard.js';
export { PmEngine, type RouteDecision } from './host/pm-engine.js';
export {
  ANTI_DUPLICATE_HINT,
  appendAntiDuplicateHint,
  buildTaskFingerprint,
  classifyFailureReason,
  DispatchDedupGovernor,
  MAX_TASK_REDISPATCHES,
  type DispatchGateCode,
  type DispatchGateDecision,
  type TaskFingerprintInput
} from './host/dispatch-dedup-governor.js';
export { RuntimeHub, type SnapshotListener } from './host/runtime-hub.js';
export {
  ResourceGovernor,
  TOKEN_BUDGET_DEFAULTS,
  type DispatchPriority,
  type PendingDispatchRecord
} from './host/resource-governor.js';
export {
  DEFAULT_COALESCE_WINDOW_MS,
  MAX_DELIVERY_RETRIES,
  MAX_LEDGER_ENVELOPES_PER_ARCHIVE,
  MessageEngine,
  type IngestMessageInput,
  type MessageEngineOptions,
  type MessageWakeBatch,
  type ReadMessageDetailResult
} from './host/message-engine.js';
export {
  ContractRegistry,
  type ContractSnapshotView,
  type IncrementalContractPromptResult
} from './host/contract-registry.js';
export {
  collapseHandoffTaskChains,
  projectQueuedTasks,
  resolveLatestHandoffSessionId,
  type QueuedTaskProjectionItem
} from './host/task-facade.js';
export {
  ChildActivityTracker,
  DEFAULT_LOCAL_AGENT_MISSING_GRACE_MS,
  DEFAULT_ORPHAN_INACTIVITY_TIMEOUT_MS,
  DEFAULT_ORPHAN_PAUSED_TIMEOUT_MS,
  DEFAULT_POST_CHILD_WAKE_GRACE_MS,
  DEFAULT_RECONCILE_INTERVAL_MS,
  formatChildActivityProgress,
  formatChildActivitySummary,
  type ChildActivityTrackerOptions,
  type ChildSettlementResolution
} from './host/child-activity-tracker.js';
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
  isExternalAgentBridgeProvider,
  isExternalAgentBridgeProviderInContext,
  type ProviderBridgeHint
} from './host/model-catalog.js';
export {
  isPmBridgeContextText,
  PM_BRIDGE_CONTEXT_SOURCE_KIND,
  PM_BRIDGE_CONTEXT_TEXT_RE,
  PmBridgeGuardTracker,
  type PmBridgeGuardInput,
  type PmBridgeGuardResult,
  type PmBridgeNoticeMessage
} from './host/pm-bridge-guard.js';
export {
  buildAutoMergeOutcomeFeedback,
  buildWorkerSettledFeedbackPayload,
  runPostMergeDistRefresh,
  type PostMergeDistRefreshResult,
  type WorkerSettledFeedbackInput,
  type WorkerSettledFeedbackOutput
} from './host/post-merge-closing.js';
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
