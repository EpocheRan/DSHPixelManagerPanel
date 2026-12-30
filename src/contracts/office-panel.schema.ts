import { Type, type Static } from '@sinclair/typebox';

export const TaskStatusSchema = Type.Union([
  Type.Literal('error'),
  Type.Literal('confirm'),
  Type.Literal('done'),
  Type.Literal('running')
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

export const QuickQaSessionSchema = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 80 }),
  updatedAt: Type.String({ minLength: 1 }),
  status: Type.Optional(
    Type.Union([
      Type.Literal('running'),
      Type.Literal('done'),
      Type.Literal('error')
    ])
  ),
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
  waitingMerge: Type.Boolean()
});

export type WorktreeInfo = Static<typeof WorktreeInfoSchema>;

export const OfficeTaskSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  pmId: Type.String({ minLength: 1 }),
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  status: TaskStatusSchema,
  /** Completed result already acknowledged as read (kept visible only while selected). */
  read: Type.Optional(Type.Boolean()),
  subagents: Type.Integer({ minimum: 0, maximum: 32 }),
  title: Type.String({ minLength: 1, maxLength: 120 }),
  taskTitle: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  seatOrder: Type.Optional(Type.Integer({ minimum: 1 })),
  progress: Type.String({ minLength: 1 }),
  updatedAt: Type.Optional(Type.String({ minLength: 1 })),
  question: Type.Optional(Type.String({ minLength: 1 })),
  choices: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  errorMsg: Type.Optional(Type.String({ minLength: 1 })),
  worktree: Type.Optional(WorktreeInfoSchema),
  logs: Type.Array(ChatMessageSchema)
});

export type OfficeTask = Static<typeof OfficeTaskSchema>;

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
    Type.Literal('shared'),
    Type.Literal('ask')
  ]),
  mergePolicy: Type.Union([
    Type.Literal('confirm'),
    Type.Literal('auto_green')
  ]),
  contextPolicy: Type.Union([
    Type.Literal('auto'),
    Type.Literal('notify')
  ]),
  archivePolicy: Type.Union([
    Type.Literal('on_read'),
    Type.Literal('3d'),
    Type.Literal('manual')
  ]),
  reportStyle: Type.Union([
    Type.Literal('urgent'),
    Type.Literal('milestone')
  ]),
  pmRollover: Type.Union([
    Type.Literal('day_and_ctx'),
    Type.Literal('ctx_only')
  ]),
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

export const PmHistorySegmentSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  dateLabel: Type.String({ minLength: 1 }),
  title: Type.String({ minLength: 1 }),
  summary: Type.Optional(Type.String()),
  rolloverReason: Type.Optional(Type.String()),
  createdAt: Type.String({ minLength: 1 }),
  messages: Type.Array(ChatMessageSchema)
});

export type PmHistorySegment = Static<typeof PmHistorySegmentSchema>;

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
  testsPassed: Type.Boolean(),
  /** Session that produced/owned this branch when registered from a turn settle. */
  sourceSessionId: Type.Optional(Type.String({ minLength: 1 })),
  /** Snapshot-only flag: a related worktree session is still running. Never persisted as ready. */
  inProgress: Type.Optional(Type.Boolean()),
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
  pmSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  pmModelLabel: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  quickQaSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  dispatchedSessions: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), PmDispatchedSessionRecordSchema)
  ),
  mergedFromArchiveIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  previousPmSessionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  mergedIntoArchiveId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  mergedAt: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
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
  chat: Type.Optional(Type.Array(ChatMessageSchema)),
  timeline: Type.Optional(Type.Array(PmHistorySegmentSchema)),
  projectFile: Type.Optional(Type.String()),
  memoryFile: Type.Optional(Type.String()),
  pendingNotes: Type.Optional(Type.Array(PmPendingNoteSchema)),
  repoSources: Type.Optional(Type.Array(RepoSourceRefSchema)),
  prefOverrides: Type.Optional(PmPreferenceOverridesSchema),
  readyWorktrees: Type.Optional(Type.Array(WorktreeAcceptanceCardSchema)),
  /** Session IDs whose completed result has been explicitly acknowledged as read. */
  readCompletedSessionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  suggestedRecovery: Type.Optional(Type.Union([UnboundArchiveSummarySchema, Type.Null()])),
  pmSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  pmSessionHistory: Type.Optional(Type.Array(PmSessionHistoryOptionSchema)),
  pmModelLabel: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  pmModelSelection: Type.Optional(
    Type.Union([
      Type.Object({
        provider: Type.String({ minLength: 1 }),
        model: Type.String({ minLength: 1 }),
        reasoningEffort: Type.Optional(Type.String({ minLength: 1 }))
      }),
      Type.Null()
    ])
  ),
  quickQaSessionId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  quickQaSessionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  deskSeatOrder: Type.Optional(
    Type.Record(Type.String({ minLength: 1 }), Type.Integer({ minimum: 1 }))
  ),
  awaitingDispatches: Type.Optional(Type.Array(PmAwaitingDispatchSchema))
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
  desksPerRow: Type.Union([Type.Literal(3), Type.Literal(8)]),
  deskRows: Type.Integer({ minimum: 1 })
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
  dshVersion: Type.String({ minLength: 1 }),
  globalPreferences: PmPreferencesSchema,
  availableModels: Type.Optional(Type.Array(AvailableModelOptionSchema)),
  leaders: Type.Array(PmLeaderSchema),
  tasks: Type.Array(OfficeTaskSchema),
  unboundArchives: Type.Array(UnboundArchiveSummarySchema)
});

export type StudioSnapshot = Static<typeof StudioSnapshotSchema>;

export const MarkTaskReadResponseSchema = Type.Object({
  ok: Type.Boolean(),
  taskId: Type.String(),
  alreadyRead: Type.Optional(Type.Boolean()),
  error: Type.Optional(Type.String({ minLength: 1 })),
  snapshot: StudioSnapshotSchema
});

export type MarkTaskReadResponse = Static<typeof MarkTaskReadResponseSchema>;
