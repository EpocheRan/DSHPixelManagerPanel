import { Type, type Static } from '@sinclair/typebox';

export const TaskStatusSchema = Type.Union([
  Type.Literal('error'),
  Type.Literal('confirm'),
  Type.Literal('done'),
  Type.Literal('running'),
  Type.Literal('queued')
]);

export type TaskStatus = Static<typeof TaskStatusSchema>;

export const ChatMessageSchema = Type.Object({
  id: Type.Optional(Type.String({ minLength: 1 })),
  role: Type.Union([
    Type.Literal('user'),
    Type.Literal('ai'),
    Type.Literal('sys'),
    Type.Literal('err')
  ]),
  text: Type.String({ minLength: 1 }),
  timestamp: Type.Optional(Type.String({ minLength: 1 })),
  cardType: Type.Optional(Type.Literal('branch_acceptance')),
  branch: Type.Optional(Type.String({ minLength: 1 }))
});

export type ChatMessage = Static<typeof ChatMessageSchema>;

export const TaskTimerStateSchema = Type.Object({
  /** Initial start epoch ms (Host clock) of the current execution turn (including prewarm). */
  startedAtMs: Type.Integer({ minimum: 0 }),
  /** Start epoch ms (Host clock) of the active running segment; omitted when paused or settled. */
  runningSinceMs: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Accumulated active execution duration (ms) from prior segments in the current turn. */
  accumulatedMs: Type.Integer({ minimum: 0 }),
  /** Settlement epoch ms (Host clock) when the turn ended (done/error). */
  endedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
  /** True while execution is frozen awaiting user confirmation or manual pause. */
  paused: Type.Optional(Type.Boolean()),
  /** Provenance of the timing anchor for diagnostics and rehydration. */
  source: Type.Optional(
    Type.Union([
      Type.Literal('turn_start'),
      Type.Literal('dispatch'),
      Type.Literal('rehydrated')
    ])
  )
});

export type TaskTimerState = Static<typeof TaskTimerStateSchema>;

export const OutputTruncationSourceSchema = Type.Union([
  Type.Literal('turn_end_max_tokens'),
  Type.Literal('request_finish_max_tokens'),
  Type.Literal('text_fallback')
]);

export type OutputTruncationSource = Static<typeof OutputTruncationSourceSchema>;

export const OutputTruncationPhaseSchema = Type.Union([
  Type.Literal('continuing'),
  Type.Literal('exhausted'),
  Type.Literal('paused')
]);

export type OutputTruncationPhase = Static<typeof OutputTruncationPhaseSchema>;

export const OutputTruncationStateSchema = Type.Object({
  /** True while the latest observed output in this session was truncated at the output token cap. */
  truncated: Type.Boolean(),
  /** Provider/DSH stop reason identifier (e.g. 'max-tokens'). */
  stopReason: Type.String({ minLength: 1 }),
  /** Provenance of the truncation detection signal (structured event vs strict text fallback). */
  source: OutputTruncationSourceSchema,
  /** Current remediation phase: auto-continuing, exhausted (needs human/PM), or paused (auto-continue disabled). */
  phase: OutputTruncationPhaseSchema,
  /** Number of automatic continuations already dispatched for the current truncation chain. */
  continuationCount: Type.Integer({ minimum: 0 }),
  /** Configured maximum automatic continuations before stopping. */
  maxContinuations: Type.Integer({ minimum: 0 }),
  /** Turn number of the latest truncated turn/end (idempotency anchor). */
  turn: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Durable session seq of the latest truncated turn/end (strong idempotency anchor). */
  turnEndSeq: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Observed output tokens when reported by DSH usage/request-finish. */
  outputTokens: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Observed output token cap when reported by DSH request-finish/request-header. */
  maxOutputTokens: Type.Optional(Type.Integer({ minimum: 0 })),
  /** True while waiting for an active turn/debounce window before dispatching continuation. */
  pendingContinuation: Type.Optional(Type.Boolean()),
  /** Latest ISO timestamp when this truncation state was updated. */
  updatedAt: Type.String({ minLength: 1 })
});

export type OutputTruncationState = Static<typeof OutputTruncationStateSchema>;

export const ChildActivityStopReasonSchema = Type.Union([
  Type.Literal('completed'),
  Type.Literal('aborted'),
  Type.Literal('error'),
  Type.Literal('max-tokens'),
  Type.Literal('refusal'),
  Type.Literal('killed'),
  Type.Literal('failed'),
  Type.Literal('orphaned')
]);

export type ChildActivityStopReason = Static<typeof ChildActivityStopReasonSchema>;

export const ActiveChildRunSchema = Type.Object({
  /** Unique run identifier (DSH SubagentRunId, JobId, or fallback childSessionId). */
  runId: Type.String({ minLength: 1 }),
  /** Kind of background child execution. */
  kind: Type.Union([Type.Literal('subagent'), Type.Literal('job')]),
  /** Child session ID (for subagents) or job ID (for background jobs). */
  childId: Type.String({ minLength: 1 }),
  /** Direct parent session ID (may itself be a subagent for nested trees). */
  parentSessionId: Type.String({ minLength: 1 }),
  /** Top-level workspace / QA / PM session ID owning this execution tree. */
  rootSessionId: Type.String({ minLength: 1 }),
  /** Optional provider or job kind (e.g. 'spawn', 'fork', 'acp', 'bash'). */
  provider: Type.Optional(Type.String({ minLength: 1 })),
  /** True for in-process local subagents backed by ctx.agents/ctx.sessions. */
  local: Type.Optional(Type.Boolean()),
  /** Nesting depth relative to rootSessionId (1 = direct child, 2+ = nested). */
  depth: Type.Optional(Type.Integer({ minimum: 1 })),
  /** True when this child agent is currently paused awaiting user confirmation/approval. */
  paused: Type.Optional(Type.Boolean()),
  /** Epoch ms when this child run started. */
  startedAtMs: Type.Integer({ minimum: 0 }),
  /** Epoch ms of the most recent observed activity/heartbeat for orphan detection. */
  lastActivityAtMs: Type.Integer({ minimum: 0 })
});

export type ActiveChildRun = Static<typeof ActiveChildRunSchema>;

export const SessionChildActivitySchema = Type.Object({
  /** Count of currently running/paused subagents across the entire descendant tree. */
  activeSubagents: Type.Integer({ minimum: 0 }),
  /** Count of currently running/stopping background jobs owned by root or descendants. */
  activeJobs: Type.Integer({ minimum: 0 }),
  /** Count of active subagents currently paused awaiting user confirmation/approval. */
  pausedSubagents: Type.Optional(Type.Integer({ minimum: 0 })),
  /** True while parent's own turn is idle/settled and waiting for children or post-child parent wake. */
  waitingForChildren: Type.Boolean(),
  /** True during the brief post-child wake window while waiting for DSH to deliver child settlement to parent. */
  awaitingParentWake: Type.Optional(Type.Boolean()),
  /** Active child runs tracked under this root session (capped for snapshot/meta safety). */
  activeRuns: Type.Optional(Type.Array(ActiveChildRunSchema)),
  /** Counts of settled children in the current execution cycle. */
  settledCompleted: Type.Optional(Type.Integer({ minimum: 0 })),
  settledFailed: Type.Optional(Type.Integer({ minimum: 0 })),
  settledAborted: Type.Optional(Type.Integer({ minimum: 0 })),
  settledOrphaned: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Most recent non-completed terminal stop reason observed among children in this cycle. */
  lastAbnormalReason: Type.Optional(ChildActivityStopReasonSchema),
  /** Diagnostic summary of the most recent abnormal child settlement. */
  lastAbnormalDetail: Type.Optional(Type.String({ minLength: 1 })),
  /** ISO timestamp of the latest update. */
  updatedAt: Type.String({ minLength: 1 })
});

export type SessionChildActivity = Static<typeof SessionChildActivitySchema>;

export const QuickQaSessionSchema = Type.Object({
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  title: Type.String({ minLength: 1, maxLength: 80 }),
  updatedAt: Type.String({ minLength: 1 }),
  status: Type.Optional(
    Type.Union([
      Type.Literal('running'),
      Type.Literal('confirm'),
      Type.Literal('done'),
      Type.Literal('error')
    ])
  ),
  /** True once the latest completed Q&A output has been read by the user. */
  read: Type.Optional(Type.Boolean()),
  subagents: Type.Optional(Type.Integer({ minimum: 0, maximum: 32 })),
  childActivity: Type.Optional(SessionChildActivitySchema),
  timer: Type.Optional(TaskTimerStateSchema),
  truncation: Type.Optional(OutputTruncationStateSchema),
  logs: Type.Array(ChatMessageSchema)
});

export type QuickQaSession = Static<typeof QuickQaSessionSchema>;

const WorkspaceGitCapabilitySchema = Type.Union([
  Type.Literal('git_ready'),
  Type.Literal('git_empty'),
  Type.Literal('non_git')
]);

export type WorkspaceGitCapability = Static<typeof WorkspaceGitCapabilitySchema>;

const TaskMutationClassSchema = Type.Union([
  Type.Literal('readonly'),
  Type.Literal('independent_artifact'),
  Type.Literal('repo_mutation')
]);

export type TaskMutationClass = Static<typeof TaskMutationClassSchema>;

const IsolationModeSchema = Type.Union([
  Type.Literal('auto'),
  Type.Literal('shared'),
  Type.Literal('worktree')
]);

export type IsolationMode = Static<typeof IsolationModeSchema>;

const PmDispatchedSessionRecordSchema = Type.Object({
  kind: Type.Union([Type.Literal('qa'), Type.Literal('desk')]),
  title: Type.String({ minLength: 1, maxLength: 120 }),
  awaitingReport: Type.Boolean(),
  mutationClass: Type.Optional(TaskMutationClassSchema),
  lastReportedSeq: Type.Optional(Type.Integer({ minimum: -1 })),
  reportAfterUserSeq: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Latest branch HEAD commit already processed by auto-merge for idempotent reconciliation across restarts. */
  lastMergedCommit: Type.Optional(Type.String({ minLength: 1 })),
  /** Latest human direct-chat user/message seq observed on a worker session for restart-safe settlement & auto-merge. */
  lastUserDirectSeq: Type.Optional(Type.Integer({ minimum: 0 })),
  dispatchedAt: Type.String({ minLength: 1 })
});

export type PmDispatchedSessionRecord = Static<typeof PmDispatchedSessionRecordSchema>;

export const PmAwaitingDispatchSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  kind: Type.Union([Type.Literal('qa'), Type.Literal('desk')]),
  action: Type.Union([
    Type.Literal('dispatch_desk'),
    Type.Literal('followup_desk'),
    Type.Literal('start_quick_qa'),
    Type.Literal('promote_quick_qa')
  ]),
  title: Type.String({ minLength: 1, maxLength: 120 }),
  dispatchedAt: Type.String({ minLength: 1 })
});

export type PmAwaitingDispatch = Static<typeof PmAwaitingDispatchSchema>;

export const PmStudioActionSchema = Type.Union([
  Type.Literal('snapshot'),
  Type.Literal('dispatch_desk'),
  Type.Literal('followup_desk'),
  Type.Literal('start_quick_qa'),
  Type.Literal('promote_quick_qa'),
  Type.Literal('stop_session'),
  Type.Literal('revoke_desk'),
  Type.Literal('read_file'),
  Type.Literal('write_file'),
  Type.Literal('read_message_detail'),
  Type.Literal('read_contract'),
  Type.Literal('update_whiteboard'),
  Type.Literal('add_pending_note'),
  Type.Literal('rebind_archive')
]);

export type PmStudioAction = Static<typeof PmStudioActionSchema>;

/** Single source of truth for the `pixel_pm_studio` tool `action` enum. */
export const PM_STUDIO_ACTIONS: readonly PmStudioAction[] = [
  'snapshot',
  'dispatch_desk',
  'followup_desk',
  'start_quick_qa',
  'promote_quick_qa',
  'stop_session',
  'revoke_desk',
  'read_file',
  'write_file',
  'read_message_detail',
  'read_contract',
  'update_whiteboard',
  'add_pending_note',
  'rebind_archive'
];

export const PmStopSessionInputSchema = Type.Object({
  action: Type.Literal('stop_session'),
  pmId: Type.String({ minLength: 1 }),
  sessionId: Type.String({ minLength: 1 })
});

export const PmSessionStopSummarySchema = Type.Object({
  /** True when an executing turn was actually cancelled (false for idempotent already-ended stops). */
  turnCancelled: Type.Boolean(),
  /** Background jobs owned by the session whose cancellation was requested. */
  killedJobs: Type.Integer({ minimum: 0 }),
  /** Background jobs still winding down after the bounded wait. */
  jobsStillStopping: Type.Integer({ minimum: 0 }),
  /** Running descendant subagents that received an interrupt. */
  interruptedSubagents: Type.Integer({ minimum: 0 }),
  /** Still-pending queued prompts dropped so the stop holds (none of them had been processed). */
  droppedQueuedPrompts: Type.Integer({ minimum: 0 })
});

export type PmSessionStopSummary = Static<typeof PmSessionStopSummarySchema>;

export const PmStopSessionStatusSchema = Type.Union([
  Type.Literal('stopped'),
  Type.Literal('already_ended'),
  Type.Literal('not_found'),
  Type.Literal('stop_failed')
]);

export type PmStopSessionStatus = Static<typeof PmStopSessionStatusSchema>;

export const PmStopSessionResultSchema = Type.Object({
  ok: Type.Boolean(),
  async: Type.Literal(false),
  action: Type.Literal('stop_session'),
  status: PmStopSessionStatusSchema,
  /** Effective session that was stopped (latest worker of a handoff chain); empty only for a missing sessionId. */
  sessionId: Type.String(),
  requestedSessionId: Type.Optional(Type.String({ minLength: 1 })),
  workspaceName: Type.Optional(Type.String({ minLength: 1 })),
  kind: Type.Optional(Type.Union([Type.Literal('desk'), Type.Literal('qa')])),
  title: Type.Optional(Type.String({ minLength: 1 })),
  stop: PmSessionStopSummarySchema,
  /** Branch kept intact by the stop (null when the session has no isolated Worktree). */
  worktreeBranch: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  code: Type.Optional(Type.String({ minLength: 1 })),
  error: Type.Optional(Type.String({ minLength: 1 })),
  nextStep: Type.String({ minLength: 1 })
});

export type PmStopSessionResult = Static<typeof PmStopSessionResultSchema>;

export const PmRevokeDeskInputSchema = Type.Object({
  action: Type.Literal('revoke_desk'),
  pmId: Type.String({ minLength: 1 }),
  sessionId: Type.String({ minLength: 1 }),
  /** Must only be true after the human explicitly approved discarding commits that are not merged into the base branch. */
  confirmUnmerged: Type.Optional(Type.Boolean())
});

export const PmRevokeDeskStatusSchema = Type.Union([
  Type.Literal('revoked'),
  Type.Literal('already_merged'),
  Type.Literal('already_revoked'),
  Type.Literal('already_cleaned'),
  Type.Literal('blocked'),
  Type.Literal('not_found'),
  Type.Literal('failed')
]);

export type PmRevokeDeskStatus = Static<typeof PmRevokeDeskStatusSchema>;

export const PmRevokeWorktreeOutcomeSchema = Type.Object({
  hadWorktree: Type.Boolean(),
  branch: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  worktreeRemoved: Type.Boolean(),
  branchDeleted: Type.Boolean(),
  /** Commits on the branch that are not merged into the base branch. */
  aheadCommits: Type.Integer({ minimum: 0 }),
  /** Uncommitted/untracked entries observed in the Worktree. */
  dirtyFiles: Type.Integer({ minimum: 0 })
});

export type PmRevokeWorktreeOutcome = Static<typeof PmRevokeWorktreeOutcomeSchema>;

export const PmRevokeCleanupSchema = Type.Object({
  sessionArchived: Type.Boolean(),
  canvasCleared: Type.Boolean(),
  readStateCleared: Type.Boolean(),
  awaitingCleared: Type.Boolean(),
  feedbackEventsCleared: Type.Integer({ minimum: 0 }),
  messageEnvelopesCleared: Type.Integer({ minimum: 0 }),
  cardsRemoved: Type.Integer({ minimum: 0 })
});

export type PmRevokeCleanup = Static<typeof PmRevokeCleanupSchema>;

export const PmRevokeDeskResultSchema = Type.Object({
  ok: Type.Boolean(),
  async: Type.Literal(false),
  action: Type.Literal('revoke_desk'),
  status: PmRevokeDeskStatusSchema,
  /** Effective session that was revoked (latest worker of a handoff chain); empty only for a missing sessionId. */
  sessionId: Type.String(),
  requestedSessionId: Type.Optional(Type.String({ minLength: 1 })),
  workspaceName: Type.Optional(Type.String({ minLength: 1 })),
  title: Type.Optional(Type.String({ minLength: 1 })),
  stop: PmSessionStopSummarySchema,
  worktree: PmRevokeWorktreeOutcomeSchema,
  cleanup: PmRevokeCleanupSchema,
  blocked: Type.Optional(Type.Boolean()),
  needsConfirmation: Type.Optional(Type.Boolean()),
  code: Type.Optional(Type.String({ minLength: 1 })),
  error: Type.Optional(Type.String({ minLength: 1 })),
  /** Uncommitted/untracked paths that caused a hard block (bounded preview). */
  dirtyPaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  nextStep: Type.String({ minLength: 1 })
});

export type PmRevokeDeskResult = Static<typeof PmRevokeDeskResultSchema>;

export const PmStoppedSessionSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  stoppedAt: Type.String({ minLength: 1 }),
  branch: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()]))
});

export type PmStoppedSession = Static<typeof PmStoppedSessionSchema>;

export const PmRevokedSessionSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  revokedAt: Type.String({ minLength: 1 }),
  branch: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  title: Type.Optional(Type.String({ minLength: 1 }))
});

export type PmRevokedSession = Static<typeof PmRevokedSessionSchema>;

/** Classification of the last failure reason of a dispatched task attempt. */
export const TaskFailureClassSchema = Type.Union([
  Type.Literal('self_healable'),
  Type.Literal('not_self_healable'),
  Type.Literal('unknown')
]);

export type TaskFailureClass = Static<typeof TaskFailureClassSchema>;

export const TaskFingerprintBasisSchema = Type.Union([
  Type.Literal('task_key'),
  Type.Literal('title'),
  Type.Literal('prompt')
]);

export type TaskFingerprintBasis = Static<typeof TaskFingerprintBasisSchema>;

/** Stable identity of one dispatchable task used by the engine-level dedup / redispatch gate. */
export const TaskFingerprintSchema = Type.Object({
  key: Type.String({ minLength: 1 }),
  basis: TaskFingerprintBasisSchema,
  /** Human-readable normalized label the key was derived from. */
  label: Type.String({ minLength: 1 })
});

export type TaskFingerprint = Static<typeof TaskFingerprintSchema>;

export const TaskDispatchAttemptOutcomeSchema = Type.Union([
  Type.Literal('running'),
  Type.Literal('produced'),
  Type.Literal('failed'),
  Type.Literal('ended_no_output')
]);

export type TaskDispatchAttemptOutcome = Static<typeof TaskDispatchAttemptOutcomeSchema>;

export const TaskDispatchAttemptSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  dispatchedAt: Type.String({ minLength: 1 }),
  endedAt: Type.Optional(Type.String({ minLength: 1 })),
  /** Last recorded outcome; the gate always re-derives `produced` / `ended` from live facts. */
  outcome: TaskDispatchAttemptOutcomeSchema,
  /** Latest failure notification text (a signal only; never a failure verdict on its own). */
  failureReason: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
  failureClass: Type.Optional(TaskFailureClassSchema),
  branch: Type.Optional(Type.String({ minLength: 1 })),
  artifactPaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 10 })),
  /** Previous attempt this one re-dispatches (redispatch ledger). */
  redispatchOf: Type.Optional(Type.String({ minLength: 1 })),
  /** Why the previous attempt was re-dispatched (redispatch ledger). */
  redispatchReason: Type.Optional(Type.String({ minLength: 1, maxLength: 400 }))
});

export type TaskDispatchAttempt = Static<typeof TaskDispatchAttemptSchema>;

export const TaskDispatchLedgerEntrySchema = Type.Object({
  fingerprint: Type.String({ minLength: 1 }),
  title: Type.String({ minLength: 1, maxLength: 120 }),
  mutationClass: Type.Optional(TaskMutationClassSchema),
  attempts: Type.Array(TaskDispatchAttemptSchema, { maxItems: 8 }),
  /** Number of dispatches after the first attempt for this fingerprint. */
  redispatchCount: Type.Integer({ minimum: 0 })
});

export type TaskDispatchLedgerEntry = Static<typeof TaskDispatchLedgerEntrySchema>;

/** Reference to the existing desk that makes a dispatch a duplicate. */
export const TaskDispatchDuplicateRefSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  title: Type.String({ minLength: 1 }),
  status: Type.Union([
    Type.Literal('running'),
    Type.Literal('queued'),
    Type.Literal('unsettled'),
    Type.Literal('stopped'),
    Type.Literal('delivered')
  ])
});

export type TaskDispatchDuplicateRef = Static<typeof TaskDispatchDuplicateRefSchema>;

export const WorktreeInfoSchema = Type.Object({
  branch: Type.String({ minLength: 1 }),
  path: Type.String({ minLength: 1 }),
  baseBranch: Type.Optional(Type.String({ minLength: 1 })),
  changedFiles: Type.Integer({ minimum: 0 }),
  /** Files changed on the branch relative to base (committed only). */
  committedFiles: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Uncommitted/untracked entries currently present in the worktree. */
  dirtyFiles: Type.Optional(Type.Integer({ minimum: 0 })),
  conflicts: Type.Integer({ minimum: 0 }),
  testsPassed: Type.Boolean(),
  waitingMerge: Type.Boolean(),
  /** Snapshot-only flag: auto_green settle/merge pipeline is actively running for this worktree. */
  autoMerging: Type.Optional(Type.Boolean()),
  /** Snapshot-only flag: auto_green fell back to manual intervention for this worktree. */
  autoMergeFallback: Type.Optional(Type.Boolean())
});

export type WorktreeInfo = Static<typeof WorktreeInfoSchema>;

export const OfficeTaskSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  pmId: Type.String({ minLength: 1 }),
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  /** Task source role: seated coding desk ('desk', default) or standing Quick Q&A ('qa'). */
  kind: Type.Optional(Type.Union([Type.Literal('desk'), Type.Literal('qa')])),
  /** 1-based queue position when status === 'queued' (non-blocking concurrency overflow). */
  queuePosition: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Scheduling priority when status === 'queued'. */
  queuePriority: Type.Optional(
    Type.Union([
      Type.Literal('p0_rescue'),
      Type.Literal('p1_task'),
      Type.Literal('p2_background')
    ])
  ),
  /** Number of worker handoffs folded into this high-level task (sessionId always points to latest worker). */
  handoffChainCount: Type.Optional(Type.Integer({ minimum: 0 })),
  status: TaskStatusSchema,
  /** Completed result already acknowledged as read (kept visible only while selected). */
  read: Type.Optional(Type.Boolean()),
  subagents: Type.Integer({ minimum: 0, maximum: 32 }),
  title: Type.String({ minLength: 1, maxLength: 120 }),
  taskTitle: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  seatOrder: Type.Optional(Type.Integer({ minimum: 1 })),
  progress: Type.String({ minLength: 1 }),
  updatedAt: Type.Optional(Type.String({ minLength: 1 })),
  /** Timestamp when completed result was acknowledged (stays seated for 20m after ack/touch). */
  acknowledgedAt: Type.Optional(Type.String({ minLength: 1 })),
  /** True when DSH already compacted >= 1 time and context pressure is still >= 80%. */
  handoffSuggested: Type.Optional(Type.Boolean()),
  /** Current context pressure ratio (0..2) when known. */
  contextRatio: Type.Optional(Type.Number({ minimum: 0, maximum: 2 })),
  /** Number of DSH compactions counted from the session log. */
  compactionCount: Type.Optional(Type.Integer({ minimum: 0 })),
  question: Type.Optional(Type.String({ minLength: 1 })),
  choices: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  errorMsg: Type.Optional(Type.String({ minLength: 1 })),
  worktree: Type.Optional(WorktreeInfoSchema),
  timer: Type.Optional(TaskTimerStateSchema),
  truncation: Type.Optional(OutputTruncationStateSchema),
  childActivity: Type.Optional(SessionChildActivitySchema),
  logs: Type.Array(ChatMessageSchema)
});

export type OfficeTask = Static<typeof OfficeTaskSchema>;

const ModelSelectionSchema = Type.Object({
  provider: Type.String({ minLength: 1 }),
  model: Type.String({ minLength: 1 }),
  reasoningEffort: Type.Optional(Type.String({ minLength: 1 }))
});

export type ModelSelection = Static<typeof ModelSelectionSchema>;

const TaskModelPreferenceSchema = Type.Union([
  Type.Object({
    mode: Type.Literal('follow_pm')
  }),
  Type.Object({
    mode: Type.Literal('custom'),
    provider: Type.String({ minLength: 1 }),
    model: Type.String({ minLength: 1 }),
    reasoningEffort: Type.Optional(Type.String({ minLength: 1 }))
  })
]);

export type TaskModelPreference = Static<typeof TaskModelPreferenceSchema>;

const ModelReasoningEffortOptionSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  label: Type.String({ minLength: 1 })
});

const AvailableModelOptionSchema = Type.Object({
  provider: Type.String({ minLength: 1 }),
  providerName: Type.String({ minLength: 1 }),
  model: Type.String({ minLength: 1 }),
  modelName: Type.String({ minLength: 1 }),
  reasoningEfforts: Type.Array(ModelReasoningEffortOptionSchema),
  defaultReasoningEffort: Type.Optional(Type.String({ minLength: 1 }))
});

export type AvailableModelOption = Static<typeof AvailableModelOptionSchema>;

export const PmToolPolicySchema = Type.Union([
  Type.Literal('full_access'),
  Type.Literal('dispatcher_only')
]);

export type PmToolPolicy = Static<typeof PmToolPolicySchema>;

export const PmPreferencesSchema = Type.Object({
  isolation: Type.Union([
    Type.Literal('worktree'),
    Type.Literal('shared')
  ]),
  mergePolicy: Type.Union([
    Type.Literal('confirm'),
    Type.Literal('auto_green')
  ]),
  archivePolicy: Type.Union([
    Type.Literal('rounds'),
    Type.Literal('manual')
  ]),
  /** Whether to show the auto-archived sessions receipt card at the top of PM chat ('show' | 'hide', default 'show'). */
  autoArchiveDigestNotice: Type.Optional(
    Type.Union([Type.Literal('show'), Type.Literal('hide')])
  ),
  /** Minutes a completed acknowledged desk stays seated before leaving the canvas (0 = immediately, default 20). */
  deskIdleOffMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 240 })),
  /** Hours of user inactivity before PM rotates to a fresh offwork segment / next work round (default 5). */
  workRoundGapHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 48 })),
  /** Minutes after a completed debt-free PM session becomes idle (or new round starts) before auto-archiving (default 30). */
  roundSweepGraceMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 240 })),
  /** Working weekdays using ISO numbering 1=Mon .. 7=Sun (default [1,2,3,4,5]; 996=[1,2,3,4,5,6]). */
  workDays: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 7 }), { minItems: 1, maxItems: 7 })),
  /** Daily workday start hour in local time 0..23 (default 9). */
  workStartHour: Type.Optional(Type.Integer({ minimum: 0, maximum: 23 })),
  /** Daily workday end hour in local time 1..24 (default 18). */
  workEndHour: Type.Optional(Type.Integer({ minimum: 1, maximum: 24 })),
  pmRollover: Type.Union([
    Type.Literal('day_and_ctx'),
    Type.Literal('ctx_only')
  ]),
  /** Maximum automatic continuations when a turn hits output token limit (default 2, 0 disables). */
  maxAutoContinuations: Type.Optional(Type.Integer({ minimum: 0, maximum: 5 })),
  /** Strategy when user bypasses PM to chat directly in a worker session ('cc_only' default, or 'brief_summary'). */
  directOverrideNotify: Type.Optional(
    Type.Union([Type.Literal('cc_only'), Type.Literal('brief_summary')])
  ),
  /** Soft concurrency cap for simultaneous running worker desks per project (default 6, any positive integer). */
  maxConcurrentDesks: Type.Optional(Type.Integer({ minimum: 1 })),
  pmToolPolicy: PmToolPolicySchema,
  taskModel: TaskModelPreferenceSchema
});

export type PmPreferences = Static<typeof PmPreferencesSchema>;

export const PmPreferenceOverridesSchema = Type.Partial(PmPreferencesSchema);

export type PmPreferenceOverrides = Static<typeof PmPreferenceOverridesSchema>;

export const PendingNoteTargetSchema = Type.Union([
  Type.Literal('memory.md'),
  Type.Literal('project.md'),
  Type.Literal('change_task')
]);

export type PendingNoteTarget = Static<typeof PendingNoteTargetSchema>;

export const PmPendingNoteSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  text: Type.String({ minLength: 1 }),
  source: Type.String({ minLength: 1 }),
  target: PendingNoteTargetSchema,
  createdAt: Type.String({ minLength: 1 })
});

export type PmPendingNote = Static<typeof PmPendingNoteSchema>;

export const RepoSourceRefSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  label: Type.String({ minLength: 1 }),
  path: Type.String({ minLength: 1 }),
  manual: Type.Boolean(),
  preview: Type.String()
});

export type RepoSourceRef = Static<typeof RepoSourceRefSchema>;

/** One frozen conversation turn inside a historical PM segment snapshot (user prompt or PM reply body only). */
export const PmSegmentSnapshotMessageSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  role: Type.Union([Type.Literal('user'), Type.Literal('pm')]),
  text: Type.String(),
  ts: Type.String({ minLength: 1 }),
  /** True when the original body exceeded the per-message cap and was clipped. */
  clipped: Type.Optional(Type.Boolean())
});

export type PmSegmentSnapshotMessage = Static<typeof PmSegmentSnapshotMessageSchema>;

/** Lightweight snapshot facts kept inside `<segId>.json` so the status table never loads the snapshot body. */
export const PmSegmentSnapshotMetaSchema = Type.Object({
  capturedAt: Type.String({ minLength: 1 }),
  startedAt: Type.String({ minLength: 1 }),
  endedAt: Type.String({ minLength: 1 }),
  sourceSessionId: Type.Optional(Type.String({ minLength: 1 })),
  messageCount: Type.Integer({ minimum: 0 }),
  originalMessageCount: Type.Integer({ minimum: 0 }),
  truncatedCount: Type.Integer({ minimum: 0 }),
  byteSize: Type.Integer({ minimum: 0 }),
  byteCap: Type.Integer({ minimum: 1 })
});

export type PmSegmentSnapshotMeta = Static<typeof PmSegmentSnapshotMetaSchema>;

/** Static, read-only conversation snapshot persisted as `<segId>.messages.json`. */
export const PmSegmentSnapshotSchema = Type.Object({
  schemaVersion: Type.Literal(1),
  segId: Type.String({ minLength: 1 }),
  sourceSessionId: Type.Optional(Type.String({ minLength: 1 })),
  rolloverReason: Type.Optional(Type.String()),
  snapshotCreatedAt: Type.String({ minLength: 1 }),
  originalMessageCount: Type.Integer({ minimum: 0 }),
  messageCount: Type.Integer({ minimum: 0 }),
  truncatedCount: Type.Integer({ minimum: 0 }),
  byteSize: Type.Integer({ minimum: 0 }),
  byteCap: Type.Integer({ minimum: 1 }),
  messages: Type.Array(PmSegmentSnapshotMessageSchema)
});

export type PmSegmentSnapshot = Static<typeof PmSegmentSnapshotSchema>;

export const PmSegmentSnapshotResponseSchema = Type.Object({
  ok: Type.Boolean(),
  snapshot: Type.Union([PmSegmentSnapshotSchema, Type.Null()])
});

export type PmSegmentSnapshotResponse = Static<typeof PmSegmentSnapshotResponseSchema>;

export const PmSegmentCleanupReasonSchema = Type.Union([
  Type.Literal('no-session-empty'),
  Type.Literal('action-pseudo-cut'),
  Type.Literal('legacy-shell')
]);

export type PmSegmentCleanupReason = Static<typeof PmSegmentCleanupReasonSchema>;

export const PmSegmentCleanupItemSchema = Type.Object({
  segId: Type.String({ minLength: 1 }),
  reason: PmSegmentCleanupReasonSchema,
  detail: Type.String({ minLength: 1 }),
  title: Type.String(),
  createdAt: Type.String(),
  pmSessionId: Type.Optional(Type.String({ minLength: 1 })),
  files: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  summaryBackfilledTo: Type.Optional(Type.String({ minLength: 1 }))
});

export type PmSegmentCleanupItem = Static<typeof PmSegmentCleanupItemSchema>;

/** Pending-delete manifest written to disk BEFORE any history file is physically removed. */
export const PmSegmentCleanupReportSchema = Type.Object({
  schemaVersion: Type.Literal(1),
  archiveId: Type.String({ minLength: 1 }),
  createdAt: Type.String({ minLength: 1 }),
  inspectedCount: Type.Integer({ minimum: 0 }),
  deletedCount: Type.Integer({ minimum: 0 }),
  items: Type.Array(PmSegmentCleanupItemSchema)
});

export type PmSegmentCleanupReport = Static<typeof PmSegmentCleanupReportSchema>;

export const PmHistorySegmentSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  dateLabel: Type.String({ minLength: 1 }),
  title: Type.String({ minLength: 1 }),
  summary: Type.Optional(Type.String()),
  rolloverReason: Type.Optional(Type.String()),
  pmSessionId: Type.Optional(Type.String({ minLength: 1 })),
  createdAt: Type.String({ minLength: 1 }),
  messages: Type.Array(ChatMessageSchema),
  /** Present only when a static conversation snapshot (`<segId>.messages.json`) exists on disk. */
  snapshot: Type.Optional(PmSegmentSnapshotMetaSchema)
});

export type PmHistorySegment = Static<typeof PmHistorySegmentSchema>;

export const PmGovernanceStateSchema = Type.Object({
  lastRotationAt: Type.Optional(Type.String({ minLength: 1 })),
  rotationReason: Type.Optional(
    Type.Union([
      Type.Literal('offwork'),
      Type.Literal('compacted_high'),
      Type.Literal('stuck')
    ])
  ),
  consecutiveFailures: Type.Optional(Type.Integer({ minimum: 0 })),
  nextRetryAt: Type.Optional(Type.String({ minLength: 1 })),
  inflightTargetSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  handoffBrief: Type.Optional(Type.String()),
  /** Directed rotation lineage map (newSessionId -> predecessorSessionId) for cross-segment continuity. */
  rotationParents: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), Type.String({ minLength: 1 }))
  )
});

export type PmGovernanceState = Static<typeof PmGovernanceStateSchema>;

const PmImageAttachmentRefSchema = Type.Object({
  attachmentId: Type.String({ minLength: 1 }),
  mediaType: Type.String({ minLength: 1 }),
  bytes: Type.Optional(Type.Integer({ minimum: 0 })),
  width: Type.Optional(Type.Integer({ minimum: 0 })),
  height: Type.Optional(Type.Integer({ minimum: 0 })),
  name: Type.Optional(Type.String({ minLength: 1 }))
});

const PmFileAttachmentRefSchema = Type.Object({
  attachmentId: Type.String({ minLength: 1 }),
  name: Type.String({ minLength: 1 }),
  bytes: Type.Optional(Type.Integer({ minimum: 0 }))
});

export const PmAttachmentBatchSchema = Type.Object({
  /** PM session ID where the user originally uploaded this attachment batch. */
  sourceSessionId: Type.String({ minLength: 1 }),
  /** 1-based human user turn ordinal within sourceSessionId when known. */
  sourceTurn: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Latest durable session event seq among human user messages in this batch. */
  sourceSeq: Type.Optional(Type.Integer({ minimum: 0 })),
  /** ISO timestamp when this attachment batch was captured. */
  capturedAt: Type.String({ minLength: 1 }),
  images: Type.Array(PmImageAttachmentRefSchema),
  files: Type.Array(PmFileAttachmentRefSchema)
});

export type PmAttachmentBatch = Static<typeof PmAttachmentBatchSchema>;

export const ForwardedAttachmentSourceSchema = Type.Union([
  Type.Literal('current_turn'),
  Type.Literal('prior_turn'),
  Type.Literal('prior_segment')
]);

export type ForwardedAttachmentSource = Static<typeof ForwardedAttachmentSourceSchema>;

export const ForwardedAttachmentsSummarySchema = Type.Object({
  images: Type.Integer({ minimum: 0 }),
  files: Type.Integer({ minimum: 0 }),
  skippedImages: Type.Integer({ minimum: 0 }),
  skippedFiles: Type.Integer({ minimum: 0 }),
  source: Type.Optional(ForwardedAttachmentSourceSchema),
  sourceSessionId: Type.Optional(Type.String({ minLength: 1 })),
  sourceTurn: Type.Optional(Type.Integer({ minimum: 1 })),
  sourceSeq: Type.Optional(Type.Integer({ minimum: 0 })),
  turnsAgo: Type.Optional(Type.Integer({ minimum: 0 })),
  warning: Type.Optional(Type.String({ minLength: 1 }))
});

export type ForwardedAttachmentsSummary = Static<typeof ForwardedAttachmentsSummarySchema>;

export const WorkRoundStateSchema = Type.Object({
  roundId: Type.String({ minLength: 1 }),
  roundStartedAt: Type.String({ minLength: 1 }),
  lastUserMessageAt: Type.String({ minLength: 1 }),
  sweptAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()]))
});

export type WorkRoundState = Static<typeof WorkRoundStateSchema>;

export const WorkspaceSessionLifecycleSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  dispatchedByPm: Type.Boolean(),
  role: Type.Optional(Type.Union([Type.Literal('desk'), Type.Literal('qa')])),
  acknowledgedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  lastTouchedAt: Type.Optional(Type.String({ minLength: 1 })),
  lastTouchedRoundId: Type.Optional(Type.String({ minLength: 1 })),
  missionEnded: Type.Optional(
    Type.Union([
      Type.Literal('merged'),
      Type.Literal('handed_off'),
      Type.Literal('qa_done'),
      Type.Null()
    ])
  ),
  handoffChildSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  archivedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  archivedBy: Type.Optional(
    Type.Union([
      Type.Literal('rounds'),
      Type.Literal('mission'),
      Type.Literal('user'),
      Type.Literal('migration'),
      Type.Null()
    ])
  ),
  /** Timestamp when the user explicitly dismissed archive suggestions for this session. */
  suggestionDismissedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()]))
});

export type WorkspaceSessionLifecycle = Static<typeof WorkspaceSessionLifecycleSchema>;

export const ArchiveDigestItemSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  title: Type.String({ minLength: 1 }),
  reason: Type.String({ minLength: 1 }),
  kind: Type.Optional(
    Type.Union([
      Type.Literal('desk'),
      Type.Literal('qa'),
      Type.Literal('empty'),
      Type.Literal('pm'),
      Type.Literal('manual')
    ])
  )
});

export type ArchiveDigestItem = Static<typeof ArchiveDigestItemSchema>;

export const ArchiveDigestSchema = Type.Object({
  roundId: Type.String({ minLength: 1 }),
  archivedSessionIds: Type.Array(Type.String({ minLength: 1 })),
  suggestedSessionIds: Type.Array(Type.String({ minLength: 1 })),
  debtSessionIds: Type.Array(Type.String({ minLength: 1 })),
  archivedItems: Type.Optional(Type.Array(ArchiveDigestItemSchema)),
  suggestedItems: Type.Optional(Type.Array(ArchiveDigestItemSchema)),
  debtItems: Type.Optional(Type.Array(ArchiveDigestItemSchema)),
  backupId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  createdAt: Type.String({ minLength: 1 }),
  dismissedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()]))
});

export type ArchiveDigest = Static<typeof ArchiveDigestSchema>;

const PmDeliverableCategorySchema = Type.Union([
  Type.Literal('html'),
  Type.Literal('image'),
  Type.Literal('office'),
  Type.Literal('pdf'),
  Type.Literal('data'),
  Type.Literal('document'),
  Type.Literal('archive'),
  Type.Literal('other')
]);

export type PmDeliverableCategory = Static<typeof PmDeliverableCategorySchema>;

const PmDeliverableItemSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  filePath: Type.String({ minLength: 1 }),
  displayPath: Type.String({ minLength: 1 }),
  fileName: Type.String({ minLength: 1 }),
  extension: Type.String(),
  category: PmDeliverableCategorySchema,
  sizeBytes: Type.Integer({ minimum: 0 }),
  description: Type.Optional(Type.String({ minLength: 1 })),
  sourceKind: Type.Union([Type.Literal('present'), Type.Literal('artifact_write')]),
  sourceSessionId: Type.String({ minLength: 1 }),
  sourceTitle: Type.String({ minLength: 1 }),
  sourceRole: Type.Union([Type.Literal('desk'), Type.Literal('qa')]),
  sourceSeq: Type.Optional(Type.Integer({ minimum: 0 })),
  createdAt: Type.String({ minLength: 1 }),
  updatedAt: Type.String({ minLength: 1 }),
  dismissedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()]))
});

export type PmDeliverableItem = Static<typeof PmDeliverableItemSchema>;

export const PmAutoFeedbackEventKindSchema = Type.Union([
  Type.Literal('desk_done'),
  Type.Literal('qa_done'),
  Type.Literal('truncated'),
  Type.Literal('error'),
  Type.Literal('auto_merge')
]);

export type PmAutoFeedbackEventKind = Static<typeof PmAutoFeedbackEventKindSchema>;

export const PmAutoFeedbackEventSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  kind: PmAutoFeedbackEventKindSchema,
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  title: Type.String({ minLength: 1 }),
  summary: Type.String({ minLength: 1 }),
  worktreeBranch: Type.Optional(Type.String({ minLength: 1 })),
  deliverableCount: Type.Optional(Type.Integer({ minimum: 0 })),
  createdAt: Type.String({ minLength: 1 })
});

export type PmAutoFeedbackEvent = Static<typeof PmAutoFeedbackEventSchema>;

export const PmMessagePrioritySchema = Type.Union([
  Type.Literal('urgent'),
  Type.Literal('normal'),
  Type.Literal('low')
]);

export type PmMessagePriority = Static<typeof PmMessagePrioritySchema>;

export const PmMessageTopicSchema = Type.Union([
  Type.Literal('worker_done'),
  Type.Literal('worker_error'),
  Type.Literal('worker_truncated'),
  Type.Literal('qa_done'),
  Type.Literal('branch_merged'),
  Type.Literal('branch_blocked'),
  Type.Literal('direct_override_done')
]);

export type PmMessageTopic = Static<typeof PmMessageTopicSchema>;

export const PmMessageDeliveryModeSchema = Type.Union([
  Type.Literal('wake_pm'),
  Type.Literal('cc_only')
]);

export type PmMessageDeliveryMode = Static<typeof PmMessageDeliveryModeSchema>;

export const PmMessageOriginSchema = Type.Union([
  Type.Literal('pm_dispatched'),
  Type.Literal('user_direct'),
  Type.Literal('system')
]);

export type PmMessageOrigin = Static<typeof PmMessageOriginSchema>;

export const PmMessageAckStateSchema = Type.Union([
  Type.Literal('pending'),
  Type.Literal('delivered'),
  Type.Literal('consumed'),
  Type.Literal('dead_letter')
]);

export type PmMessageAckState = Static<typeof PmMessageAckStateSchema>;

export const PmMessageEnvelopeSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  rev: Type.Integer({ minimum: 1 }),
  archiveId: Type.String({ minLength: 1 }),
  topic: PmMessageTopicSchema,
  priority: PmMessagePrioritySchema,
  deliveryMode: PmMessageDeliveryModeSchema,
  ackState: PmMessageAckStateSchema,
  origin: PmMessageOriginSchema,
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  title: Type.String({ minLength: 1 }),
  summary: Type.String({ minLength: 1 }),
  detailPreview: Type.Optional(Type.String()),
  worktreeBranch: Type.Optional(Type.String({ minLength: 1 })),
  deliverableNames: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  errorMsg: Type.Optional(Type.String({ minLength: 1 })),
  createdAt: Type.String({ minLength: 1 }),
  deliveredAt: Type.Optional(Type.String({ minLength: 1 })),
  consumedAt: Type.Optional(Type.String({ minLength: 1 })),
  retryCount: Type.Integer({ minimum: 0 })
});

export type PmMessageEnvelope = Static<typeof PmMessageEnvelopeSchema>;

export const ProjectContractStateSchema = Type.Object({
  rev: Type.Integer({ minimum: 0 }),
  updatedAt: Type.String({ minLength: 1 }),
  whiteboard: Type.String(),
  whiteboardHash: Type.String(),
  conventionsHash: Type.String(),
  memoryHash: Type.String(),
  acceptanceByTask: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.String())),
  acceptanceHash: Type.Optional(Type.String())
});

export type ProjectContractState = Static<typeof ProjectContractStateSchema>;

export const ResourceSnapshotSummarySchema = Type.Object({
  activeMergeLocks: Type.Integer({ minimum: 0 }),
  queuedDispatches: Type.Integer({ minimum: 0 }),
  maxConcurrentDesks: Type.Integer({ minimum: 1 }),
  tokenBudgetSavedChars: Type.Integer({ minimum: 0 }),
  pendingMessages: Type.Integer({ minimum: 0 }),
  activeUserDirectOverrides: Type.Integer({ minimum: 0 })
});

export type ResourceSnapshotSummary = Static<typeof ResourceSnapshotSummarySchema>;

export const LeaderColdDataResponseSchema = Type.Object({
  ok: Type.Boolean(),
  pmId: Type.String({ minLength: 1 }),
  projectFile: Type.Optional(Type.String()),
  memoryFile: Type.Optional(Type.String()),
  timeline: Type.Optional(Type.Array(PmHistorySegmentSchema)),
  recentAutoArchivedItems: Type.Optional(Type.Array(ArchiveDigestItemSchema)),
  archiveDigest: Type.Optional(Type.Union([ArchiveDigestSchema, Type.Null()]))
});

export type LeaderColdDataResponse = Static<typeof LeaderColdDataResponseSchema>;

export const DeliverablePreviewContentKindSchema = Type.Union([
  Type.Literal('html'),
  Type.Literal('image'),
  Type.Literal('text'),
  Type.Literal('unsupported')
]);

export type DeliverablePreviewContentKind = Static<typeof DeliverablePreviewContentKindSchema>;

export const DeliverablePreviewResponseSchema = Type.Object({
  ok: Type.Boolean(),
  code: Type.Optional(Type.String({ minLength: 1 })),
  error: Type.Optional(Type.String({ minLength: 1 })),
  fileName: Type.Optional(Type.String({ minLength: 1 })),
  displayPath: Type.Optional(Type.String({ minLength: 1 })),
  category: Type.Optional(PmDeliverableCategorySchema),
  mimeType: Type.Optional(Type.String({ minLength: 1 })),
  sizeBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  contentKind: Type.Optional(DeliverablePreviewContentKindSchema),
  content: Type.Optional(Type.String()),
  truncated: Type.Optional(Type.Boolean())
});

export type DeliverablePreviewResponse = Static<typeof DeliverablePreviewResponseSchema>;

export const MergeClosureStateSchema = Type.Union([
  Type.Literal('agent_working'),
  Type.Literal('needs_human')
]);

export type MergeClosureState = Static<typeof MergeClosureStateSchema>;

/** State of a merge closure delegated to an agent after a manual merge was blocked. */
export const MergeClosureDelegationSchema = Type.Object({
  state: MergeClosureStateSchema,
  /** Closure agent session that owns unblocking this branch (absent when no agent could be dispatched). */
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  /** Human-readable blocker that triggered the delegation. */
  blocker: Type.String({ minLength: 1 }),
  /** Number of closure agent dispatches for the current manual merge attempt. */
  attempts: Type.Integer({ minimum: 1 }),
  /** Why human decision is required (only present for `needs_human`). */
  reason: Type.Optional(Type.String({ minLength: 1 })),
  startedAt: Type.String({ minLength: 1 }),
  updatedAt: Type.String({ minLength: 1 })
});

export type MergeClosureDelegation = Static<typeof MergeClosureDelegationSchema>;

export const WorktreeAcceptanceCardSchema = Type.Object({
  branch: Type.String({ minLength: 1 }),
  worktreePath: Type.String({ minLength: 1 }),
  baseBranch: Type.String({ minLength: 1 }),
  titles: Type.Array(Type.String({ minLength: 1 })),
  changedFiles: Type.Integer({ minimum: 0 }),
  conflicts: Type.Integer({ minimum: 0 }),
  /** Exact conflicting repository-relative file paths detected during preflight. */
  conflictFiles: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  /** Exact main-workspace paths blocking merge (tracked dirty or intersecting untracked). */
  dirtyBlockers: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  /** Branch tip commit SHA observed when the card was registered or refreshed. */
  headCommit: Type.Optional(Type.String({ minLength: 1 })),
  /** Merge-base commit SHA relative to baseBranch when registered or refreshed. */
  baseCommit: Type.Optional(Type.String({ minLength: 1 })),
  testsPassed: Type.Boolean(),
  /** Session that produced/owned this branch when registered from a turn settle. */
  sourceSessionId: Type.Optional(Type.String({ minLength: 1 })),
  /** Snapshot-only flag: a related worktree session is still running. Never persisted as ready. */
  inProgress: Type.Optional(Type.Boolean()),
  /** Snapshot-only flag: automatic merge (auto_green) is actively queued/executing for this branch. */
  autoMerging: Type.Optional(Type.Boolean()),
  /** Snapshot-only flag: auto_green fell back to manual intervention for this branch. */
  autoMergeFallback: Type.Optional(Type.Boolean()),
  /** True while PM has dispatched an automatic or manual conflict-resolution turn for this branch. */
  conflictResolving: Type.Optional(Type.Boolean()),
  /** Session ID currently resolving merge conflicts for this branch. */
  conflictResolveSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  /** Timestamp when conflict resolution was dispatched (used for startup grace & UI loading state). */
  conflictResolveStartedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  /** Agent-owned merge closure after a manual merge was blocked (agent_working / needs_human). */
  mergeClosure: Type.Optional(MergeClosureDelegationSchema),
  status: Type.Union([
    Type.Literal('pending'),
    Type.Literal('merged'),
    Type.Literal('kept')
  ]),
  updatedAt: Type.String({ minLength: 1 })
});

export type WorktreeAcceptanceCard = Static<typeof WorktreeAcceptanceCardSchema>;

export const PmMetaSchema = Type.Object({
  archiveId: Type.String({ minLength: 1 }),
  workspaceId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  workspaceName: Type.String({ minLength: 1 }),
  lastPath: Type.String({ minLength: 1 }),
  gitRemoteUrl: Type.Union([Type.String(), Type.Null()]),
  repoRootCommit: Type.Union([Type.String(), Type.Null()]),
  unboundAt: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String({ minLength: 1 }),
  updatedAt: Type.String({ minLength: 1 }),
  customRepoSources: Type.Array(Type.String({ minLength: 1 })),
  excludedRepoSources: Type.Array(Type.String({ minLength: 1 })),
  pendingNotes: Type.Array(PmPendingNoteSchema),
  readyWorktrees: Type.Array(WorktreeAcceptanceCardSchema),
  /** Verified file-level deliverables captured from worker/QA turns for one-click OS opening. */
  deliverables: Type.Optional(Type.Array(PmDeliverableItemSchema)),
  readCompletedSessionIds: Type.Array(Type.String({ minLength: 1 })),
  deskSeatOrder: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), Type.Integer({ minimum: 1 }))
  ),
  nextDeskSeatOrder: Type.Optional(Type.Integer({ minimum: 1 })),
  /** DSH completed-turn acknowledged per read session; lets newer completions raise unread. */
  readCompletedSessionTurns: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), Type.Integer({ minimum: 0 }))
  ),
  quickQa: Type.Union([QuickQaSessionSchema, Type.Null()]),
  quickQas: Type.Optional(Type.Array(QuickQaSessionSchema)),
  pmSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  pmModelLabel: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  pmModelSelection: Type.Optional(Type.Union([ModelSelectionSchema, Type.Null()])),
  quickQaSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  /** Quick Q&A session IDs whose standing card was explicitly closed by the user (never auto-restored). */
  quickQaClosedSessionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  dispatchedSessions: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), PmDispatchedSessionRecordSchema)
  ),
  /** Explicit registry of top-level workspace sessions dispatched by PM (scope boundary for auto-archival). */
  dispatchedSessionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  /** Archived historical PM hidden session IDs (never resurrected on restart or archive merge). */
  archivedPmSessions: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  /** PM segment rotation governance state (CAS + backoff). */
  pmGovernance: Type.Optional(PmGovernanceStateSchema),
  /** Persisted latest human-uploaded attachment batch per PM session ID (survives restart/reload/rotation). */
  pmAttachmentBatches: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), PmAttachmentBatchSchema)
  ),
  /** Work-round clock state (5h gap starts new round, 30m grace sweeps previous round). */
  workRound: Type.Optional(WorkRoundStateSchema),
  /** Per-session lifecycle state (acknowledgment, last touch, mission end, archival source). */
  sessionLifecycles: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), WorkspaceSessionLifecycleSchema)
  ),
  /** Persisted output-token truncation & idempotent continuation state per session (desk/qa/pm). */
  sessionTruncations: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), OutputTruncationStateSchema)
  ),
  /** Persisted active child-agent & background-job tracking state per root session for restart recovery. */
  sessionChildActivities: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), SessionChildActivitySchema)
  ),
  /** Sessions stopped by PM (`stop_session`); frozen against auto-merge / GC / auto-return until the next dispatch. */
  stoppedSessions: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), PmStoppedSessionSchema)
  ),
  /** Tombstones of desks revoked by PM (`revoke_desk`); `followup_desk` must refuse to revive them. */
  revokedSessions: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), PmRevokedSessionSchema)
  ),
  /** Engine-level dispatch dedup / redispatch ledger keyed by task fingerprint. */
  taskDispatchLedger: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), TaskDispatchLedgerEntrySchema)
  ),
  /** Latest work-round / migration archive digest shown at the top of PM conversation stream. */
  archiveDigest: Type.Optional(Type.Union([ArchiveDigestSchema, Type.Null()])),
  /** Timestamp when the user dismissed an auto-archived receipt digest (persists suppression). */
  autoArchiveDigestDismissedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  /** Rolling history of recently auto-archived workspace sessions for restoration in Project Status. */
  recentAutoArchivedItems: Type.Optional(Type.Array(ArchiveDigestItemSchema)),
  /** Canonical session IDs whose archive suggestions were explicitly dismissed by the user. */
  dismissedArchiveSuggestionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  /** Timestamp when one-time legacy session migration completed. */
  legacyMigrationCompletedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  /** Backup identifier for one-click rollback of the latest legacy migration. */
  legacyMigrationBackupId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  mergedFromArchiveIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  previousPmSessionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  mergedIntoArchiveId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  mergedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  /** Persisted message ledger cursor inherited across PM segment rotations. */
  lastConsumedMessageRev: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Bounded unconsumed (pending/delivered) PM message envelopes persisted for restart/reload replay. */
  pendingMessageEnvelopes: Type.Optional(Type.Array(PmMessageEnvelopeSchema)),
  /** Persisted versioned contract state (whiteboard, hashes, task acceptance). */
  contractState: Type.Optional(ProjectContractStateSchema),
  unboundBy: Type.Optional(
    Type.Union([
      Type.Literal('manual'),
      Type.Literal('workspace_deleted'),
      Type.Literal('merged'),
      Type.Null()
    ])
  )
});

export type PmMeta = Static<typeof PmMetaSchema>;

export const UnboundArchiveSummarySchema = Type.Object({
  archiveId: Type.String({ minLength: 1 }),
  workspaceName: Type.String({ minLength: 1 }),
  lastPath: Type.String({ minLength: 1 }),
  gitRemoteUrl: Type.Union([Type.String(), Type.Null()]),
  repoRootCommit: Type.Union([Type.String(), Type.Null()]),
  unboundAt: Type.String({ minLength: 1 }),
  matchReason: Type.Optional(
    Type.Union([
      Type.Literal('git'),
      Type.Literal('path'),
      Type.Literal('name'),
      Type.Literal('manual')
    ])
  )
});

export type UnboundArchiveSummary = Static<typeof UnboundArchiveSummarySchema>;

export const PmSessionHistoryOptionSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  title: Type.Optional(Type.String({ minLength: 1 })),
  updatedAt: Type.Optional(Type.String({ minLength: 1 })),
  current: Type.Boolean()
});

export type PmSessionHistoryOption = Static<typeof PmSessionHistoryOptionSchema>;

export const PmLeaderSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  workspaceId: Type.Optional(Type.String({ minLength: 1 })),
  workspacePath: Type.Optional(Type.String({ minLength: 1 })),
  gitCapability: Type.Optional(WorkspaceGitCapabilitySchema),
  archiveId: Type.Optional(Type.String({ minLength: 1 })),
  name: Type.String({ minLength: 1 }),
  short: Type.String({ minLength: 1, maxLength: 16 }),
  accent: Type.String({ pattern: '^#[0-9a-fA-F]{6}$' }),
  shirt: Type.Optional(Type.String({ pattern: '^#[0-9a-fA-F]{6}$' })),
  hair: Type.Optional(Type.String({ pattern: '^#[0-9a-fA-F]{6}$' })),
  skin: Type.Optional(Type.String({ pattern: '^#[0-9a-fA-F]{6}$' })),
  quickQa: Type.Union([QuickQaSessionSchema, Type.Null()]),
  quickQas: Type.Optional(Type.Array(QuickQaSessionSchema)),
  chat: Type.Optional(Type.Array(ChatMessageSchema)),
  timeline: Type.Optional(Type.Array(PmHistorySegmentSchema)),
  projectFile: Type.Optional(Type.String()),
  memoryFile: Type.Optional(Type.String()),
  pendingNotes: Type.Optional(Type.Array(PmPendingNoteSchema)),
  repoSources: Type.Optional(Type.Array(RepoSourceRefSchema)),
  prefOverrides: Type.Optional(PmPreferenceOverridesSchema),
  readyWorktrees: Type.Optional(Type.Array(WorktreeAcceptanceCardSchema)),
  /** Verified file-level deliverables delivered to PM chat for direct default-app opening. */
  deliverables: Type.Optional(Type.Array(PmDeliverableItemSchema)),
  /** Rolling structured worker/merge auto-feedback events surfaced separately from human chat bubbles. */
  recentFeedbackEvents: Type.Optional(Type.Array(PmAutoFeedbackEventSchema)),
  /** Bounded structured message envelopes managed by MessageEngine (Headless API projection). */
  recentMessageEnvelopes: Type.Optional(Type.Array(PmMessageEnvelopeSchema)),
  /** Monotonic project contract revision managed by ContractRegistry. */
  contractRev: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Compact runtime resource summary (locks, queue, token savings, user direct overrides). */
  resourceSummary: Type.Optional(ResourceSnapshotSummarySchema),
  /** Session IDs whose completed result has been explicitly acknowledged as read. */
  readCompletedSessionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  suggestedRecovery: Type.Optional(Type.Union([UnboundArchiveSummarySchema, Type.Null()])),
  pmSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  /** True while this project's PM session itself is actively thinking/streaming (excluding paused/confirm). */
  pmRunning: Type.Optional(Type.Boolean()),
  pmTruncation: Type.Optional(Type.Union([OutputTruncationStateSchema, Type.Null()])),
  pmSessionHistory: Type.Optional(Type.Array(PmSessionHistoryOptionSchema)),
  pmModelLabel: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  pmModelSelection: Type.Optional(Type.Union([ModelSelectionSchema, Type.Null()])),
  quickQaSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  quickQaSessionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  deskSeatOrder: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), Type.Integer({ minimum: 1 }))
  ),
  awaitingDispatches: Type.Optional(Type.Array(PmAwaitingDispatchSchema)),
  archivedPmSessions: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  archiveDigest: Type.Optional(Type.Union([ArchiveDigestSchema, Type.Null()])),
  autoArchiveDigestDismissedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  recentAutoArchivedItems: Type.Optional(Type.Array(ArchiveDigestItemSchema)),
  workRound: Type.Optional(Type.Union([WorkRoundStateSchema, Type.Null()])),
  pmGovernance: Type.Optional(Type.Union([PmGovernanceStateSchema, Type.Null()])),
  sessionLifecycles: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), WorkspaceSessionLifecycleSchema)
  ),
  legacyMigrationBackupId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()]))
});

export type PmLeader = Static<typeof PmLeaderSchema>;

export const BentoPodLayoutSchema = Type.Object({
  leaderId: Type.String({ minLength: 1 }),
  col: Type.Integer({ minimum: 0 }),
  row: Type.Integer({ minimum: 0 }),
  colSpan: Type.Union([Type.Literal(1), Type.Literal(2)]),
  rowSpan: Type.Integer({ minimum: 1 }),
  x: Type.Number({ minimum: 0 }),
  y: Type.Number({ minimum: 0 }),
  w: Type.Number({ exclusiveMinimum: 0 }),
  h: Type.Number({ exclusiveMinimum: 0 }),
  desksPerRow: Type.Integer({ minimum: 1 }),
  deskRows: Type.Integer({ minimum: 1 }),
  qaCols: Type.Optional(Type.Integer({ minimum: 0 })),
  qaRows: Type.Optional(Type.Integer({ minimum: 0 })),
  maxQaPerRow: Type.Optional(Type.Integer({ minimum: 1 })),
  dividerX: Type.Optional(Type.Number({ minimum: 0 })),
  deskStartX: Type.Optional(Type.Number({ minimum: 0 }))
});

export type BentoPodLayout = Static<typeof BentoPodLayoutSchema>;

export const DrawerStateSchema = Type.Object({
  height: Type.Number({ minimum: 42 }),
  lastExpandedHeight: Type.Number({ minimum: 120 }),
  statusFilter: Type.Union([Type.Literal('all'), TaskStatusSchema]),
  scope: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('current')])),
  search: Type.String()
});

export type DrawerState = Static<typeof DrawerStateSchema>;

export const PromptBudgetEntrySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  file: Type.String({ minLength: 1 }),
  maxChars: Type.Integer({ minimum: 100 }),
  maxLines: Type.Integer({ minimum: 5 }),
  requiredAnchors: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  forbiddenPatterns: Type.Array(Type.String({ minLength: 1 }))
});

export type PromptBudgetEntry = Static<typeof PromptBudgetEntrySchema>;

export const HandoffPacketSchema = Type.Object({
  goal: Type.String({ minLength: 1 }),
  gitRef: Type.String({ minLength: 1 }),
  completed: Type.Array(Type.String({ minLength: 1 })),
  decisions: Type.Array(Type.String({ minLength: 1 })),
  nextSteps: Type.Array(Type.String({ minLength: 1 })),
  sourceSessionId: Type.String({ minLength: 1 })
});

export type HandoffPacket = Static<typeof HandoffPacketSchema>;

export const ContextGovernanceDecisionSchema = Type.Object({
  action: Type.Union([
    Type.Literal('none'),
    Type.Literal('warn'),
    Type.Literal('compact'),
    Type.Literal('handoff')
  ]),
  ratio: Type.Number({ minimum: 0, maximum: 2 }),
  reason: Type.String({ minLength: 1 })
});

export type ContextGovernanceDecision = Static<typeof ContextGovernanceDecisionSchema>;

export const StudioSnapshotSchema = Type.Object({
  revision: Type.Integer({ minimum: 0 }),
  hostInstanceId: Type.Optional(Type.String({ minLength: 1 })),
  /** Host epoch ms when this snapshot was built, used for client monotonic clock calibration. */
  serverTimeMs: Type.Optional(Type.Integer({ minimum: 0 })),
  dshVersion: Type.String({ minLength: 1 }),
  globalPreferences: PmPreferencesSchema,
  availableModels: Type.Optional(Type.Array(AvailableModelOptionSchema)),
  leaders: Type.Array(PmLeaderSchema),
  tasks: Type.Array(OfficeTaskSchema),
  unboundArchives: Type.Array(UnboundArchiveSummarySchema)
});

export type StudioSnapshot = Static<typeof StudioSnapshotSchema>;

export const StudioSnapshotDeltaSchema = Type.Object({
  baseRevision: Type.Integer({ minimum: 0 }),
  revision: Type.Integer({ minimum: 0 }),
  hostInstanceId: Type.Optional(Type.String({ minLength: 1 })),
  serverTimeMs: Type.Optional(Type.Integer({ minimum: 0 })),
  dshVersion: Type.Optional(Type.String({ minLength: 1 })),
  globalPreferences: Type.Optional(PmPreferencesSchema),
  availableModels: Type.Optional(Type.Array(AvailableModelOptionSchema)),
  availableModelsRemoved: Type.Optional(Type.Boolean()),
  tasksOrder: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  taskUpserts: Type.Optional(Type.Array(OfficeTaskSchema)),
  unboundArchives: Type.Optional(Type.Array(UnboundArchiveSummarySchema)),
  leadersOrder: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  leaderPatches: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), Type.Partial(PmLeaderSchema))
  ),
  leaderRemovedFields: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), Type.Array(Type.String({ minLength: 1 })))
  )
});

export type StudioSnapshotDelta = Static<typeof StudioSnapshotDeltaSchema>;

export const MarkTaskReadResponseSchema = Type.Object({
  ok: Type.Boolean(),
  taskId: Type.String(),
  alreadyRead: Type.Optional(Type.Boolean()),
  error: Type.Optional(Type.String({ minLength: 1 })),
  snapshot: StudioSnapshotSchema
});

export type MarkTaskReadResponse = Static<typeof MarkTaskReadResponseSchema>;

export const StudioScalePresetSchema = Type.Union([
  Type.Literal(1.45),
  Type.Literal(1.75),
  Type.Literal(2.15)
]);

export type StudioScalePreset = Static<typeof StudioScalePresetSchema>;

export const StudioUiStateSchema = Type.Object({
  version: Type.Literal(1),
  pixelScale: StudioScalePresetSchema,
  drawerExpanded: Type.Boolean(),
  drawerExpandedHeight: Type.Integer({ minimum: 120, maximum: 900 }),
  pmHistorySegmentBannerDismissed: Type.Optional(Type.Boolean())
});

export type StudioUiState = Static<typeof StudioUiStateSchema>;
