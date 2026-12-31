import { randomUUID } from 'node:crypto';
import {
  StudioSnapshotSchema,
  type ArchiveDigest,
  type AvailableModelOption,
  type ChatMessage,
  type OfficeTask,
  type OutputTruncationState,
  type PmAutoFeedbackEvent,
  type PmDeliverableItem,
  type PmHistorySegment,
  type PmLeader,
  type PmMessageEnvelope,
  type PmMessageOrigin,
  type PmMeta,
  type PmSessionHistoryOption,
  type ResourceSnapshotSummary,
  type StudioSnapshot,
  type TaskStatus,
  type WorktreeAcceptanceCard
} from '../contracts/office-panel.schema.js';
import { assertValidContract } from '../contracts/validator.js';
import {
  cleanRealSessionTitle,
  resolveTaskDisplayTitle,
  summarizePromptAsTempTitle
} from '../contracts/session-title.js';
import { loadManagedPrompt } from '../prompts/loader.js';
import type { PmStore, WorkspaceDescriptor } from '../storage/pm-store.js';
import type { ContextGovernor } from './context-governor.js';
import type { DispatchDedupGovernor } from './dispatch-dedup-governor.js';
import type { PmSessionGovernor } from './pm-session-governor.js';
import { collapseHandoffTaskChains } from './task-facade.js';
import {
  isAcknowledgedDeskStillSeated,
  WorkspaceArchiveGovernor,
  type WorkspaceRuntimeStateProvider,
  type WorkspaceSessionRuntimeView
} from './workspace-archive-governor.js';
import {
  extractModelSelectionFromProjectionValue,
  extractModelSelectionFromSessionEvent,
  formatModelLabel,
  isExternalAgentBridgeProvider,
  isExternalAgentBridgeProviderInContext,
  listAvailableModels,
  readLivePmModelSelection,
  sameModelSelection,
  type ResolvedModelSelection
} from './model-catalog.js';
import type { PmDispatchWaitGuard } from './pm-dispatch-wait-guard.js';
import { SessionTimerTracker } from './session-timer-tracker.js';
import type {
  HostAgentDefaultModelService,
  HostAgentsService,
  HostAuxiliaryModelService,
  HostAuxiliaryRoute,
  HostAuxiliarySlot,
  HostContext,
  HostJobEvent,
  HostJobsService,
  HostLlmService,
  HostProfileContextService,
  HostSession,
  HostSessionControllerService,
  HostSessionEvent,
  HostSessionProjectionsService,
  HostSessionQueryService,
  HostSessionReadState,
  HostSessionStatusService,
  HostSessionSummary,
  HostSessionsService,
  HostSubagentRunEndInfo,
  HostSubagentRunInfo,
  HostWorkingDirectoryService,
  HostWorkspaceControllerService,
  HostWorktreesService,
  WorkspaceRegistryService
} from './dsh-types.js';
import {
  ChildActivityTracker,
  formatChildActivityProgress,
  type ChildActivityTrackerOptions,
  type ChildSettlementResolution
} from './child-activity-tracker.js';
import {
  eventHasHumanAttachmentPart,
  extractLatestHumanAttachmentBatch
} from './attachment-forwarder.js';
import { extractTurnDeliverables } from './deliverable-engine.js';
import {
  AUTO_CONTINUE_SOURCE_KIND,
  buildAutoContinuationPrompt,
  DEFAULT_MAX_AUTO_CONTINUATIONS,
  detectTruncationFromSessionEvents,
  detectTruncationFromTextFallback,
  formatTruncationErrorMessage,
  formatTruncationProgressMessage,
  OutputTruncationGovernor,
  type AutoContinuationDeliveryContext,
  type TruncationSessionKind
} from './output-truncation-governor.js';
import {
  anyPathOccupies,
  derivePmBranchFromWorktreePath,
  extractFirstPromptFromProjectionValues,
  extractFirstPromptFromSessionSummary,
  extractLatestAssistantTurnOutput,
  extractRawUserMessageText,
  extractRecentHumanPrompts,
  extractTextFromUserEvent,
  extractTitleFromProjectionValues,
  extractTitleFromSessionSummary,
  isAutoContinueUserEvent,
  normalizeFsPath,
  sanitizeTaskTitle
} from './session-event-utils.js';
import type { WorktreeOrchestrator } from './worktree-orchestrator.js';

export interface WorkerSettledPayload {
  readonly archiveId: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly sessionId: string;
  readonly kind: 'qa' | 'desk';
  readonly origin?: PmMessageOrigin;
  readonly title: string;
  readonly outputText: string;
  readonly errorMsg?: string;
  readonly truncation?: OutputTruncationState;
  readonly contextRatio?: number;
  readonly worktreeBranch?: string;
  readonly worktreeChangedFiles?: number;
  readonly deliverables?: readonly PmDeliverableItem[];
  readonly childActivitySummary?: string;
  readonly feedbackEpoch?: number;
}

const LEADER_PALETTES: readonly { accent: string; shirt: string; hair: string; skin: string }[] = [
  { accent: '#5b8def', shirt: '#3a66c4', hair: '#2a2232', skin: '#f3c6a5' },
  { accent: '#a78bfa', shirt: '#7c5ce6', hair: '#1f2335', skin: '#f0bfa0' },
  { accent: '#34d399', shirt: '#218c66', hair: '#3b271c', skin: '#e6b18a' },
  { accent: '#f59e0b', shirt: '#b87014', hair: '#241c1a', skin: '#f4caa8' },
  { accent: '#f472b6', shirt: '#b5437c', hair: '#2b1e2e', skin: '#f2c4a6' },
  { accent: '#38bdf8', shirt: '#2178a8', hair: '#1d2636', skin: '#ecc09f' }
];

const DEFAULT_QUICK_QA_IDLE_DISMISS_MS = 10 * 60 * 1000;

/** Progress text shown on a desk/QA frozen by `pixel_pm_studio(action="stop_session")`. */
const PM_STOPPED_SESSION_MESSAGE = '已由 PM 停止（会话与 Worktree 保留，可继续追加指令）';

/** Bounded tail window used only when a resumed session predates plugin attach. */
const TITLE_TAIL_READ_EVENTS = 240;
/** Longest message preview retained for the client's minimap fallback. */
const SNAPSHOT_MESSAGE_PREVIEW_CHARS = 200;

function previewMessage(message: ChatMessage): ChatMessage {
  if (message.text.length <= SNAPSHOT_MESSAGE_PREVIEW_CHARS) return message;
  return { ...message, text: message.text.slice(0, SNAPSHOT_MESSAGE_PREVIEW_CHARS) };
}

/**
 * The PM panel renders the conversation through DSH's native chat; the client
 * only uses `timeline` for minimap segment anchors and fallback previews. Send
 * at most the first user message + latest message per segment (bounded) instead
 * of duplicating the entire PM archive into every SSE snapshot.
 */
function projectTimelineForSnapshot(timeline: readonly PmHistorySegment[]): PmHistorySegment[] {
  return timeline.map((segment) => {
    const firstUser = segment.messages.find((message) => message.role === 'user');
    const last = segment.messages[segment.messages.length - 1];
    const picked: ChatMessage[] = [];
    if (firstUser) picked.push(previewMessage(firstUser));
    if (last && last !== firstUser) picked.push(previewMessage(last));
    return { ...segment, messages: picked };
  });
}

function resolveQuickQaIdleDismissMs(): number {
  const raw = process.env['PIXEL_PM_QA_IDLE_MS'];
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_QUICK_QA_IDLE_DISMISS_MS;
}

function shortenName(name: string): string {
  const clean = name.trim();
  return clean.length <= 14 ? clean : `${clean.slice(0, 13)}~`;
}

function hashIndex(seed: string, mod: number): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return h % mod;
}

export type SnapshotListener = (snapshot: StudioSnapshot) => void;

interface WorkspaceProjection {
  readonly available: boolean;
  readonly complete: boolean;
  readonly registry: WorkspaceRegistryService | null;
  readonly workspaces: WorkspaceDescriptor[];
}

interface DurableTerminalFailureInfo {
  readonly failed: boolean;
  readonly message?: string;
  readonly turn?: number;
}

/**
 * Inspect a session's durable event tail to determine whether the latest turn
 * ended in a terminal failure without any subsequent `turn/start` or `user/message`.
 */
function inspectLatestDurableTurnFailure(events: readonly HostSessionEvent[]): DurableTerminalFailureInfo {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev?.type) continue;
    if (ev.type === 'turn/start' || ev.type === 'user/message') {
      return { failed: false };
    }
    if (ev.type === 'turn/end') {
      const reasonObj = ev.data?.['reason'] as
        | { readonly kind?: unknown; readonly error?: { readonly message?: unknown } }
        | undefined;
      const kind = typeof reasonObj?.kind === 'string' ? reasonObj.kind : '';
      const turn =
        typeof ev.data?.['turn'] === 'number' && Number.isFinite(ev.data['turn'])
          ? Math.floor(ev.data['turn'])
          : undefined;
      if (kind === 'error' || kind === 'aborted' || kind === 'blocked' || kind === 'interrupted') {
        const message =
          typeof reasonObj?.error?.message === 'string' && reasonObj.error.message.trim()
            ? reasonObj.error.message.trim()
            : kind === 'aborted' || kind === 'interrupted'
              ? '任务已中止'
              : kind === 'blocked'
                ? '任务被阻断终止'
                : '任务执行异常结束';
        return { failed: true, message, ...(turn !== undefined ? { turn } : {}) };
      }
      return { failed: false, ...(turn !== undefined ? { turn } : {}) };
    }
  }
  return { failed: false };
}

export class RuntimeHub {
  private readonly hostInstanceId = randomUUID();
  private revision = 0;
  private readonly listeners = new Set<SnapshotListener>();
  private readonly runningSessions = new Set<string>();
  private readonly pausedSessions = new Set<string>();
  private readonly errorSessions = new Map<string, string>();
  private readonly retryingSessions = new Set<string>();
  private readonly completedSessions = new Set<string>();
  private readonly sessionTimers = new SessionTimerTracker();
  private readonly childActivityTracker: ChildActivityTracker;
  private readonly sessionTitles = new Map<string, string>();
  private readonly currentTaskTitles = new Map<string, { readonly title: string; readonly userSeq: number }>();
  private readonly taskTitleAttemptedSeq = new Map<string, number>();
  private readonly taskTitleInflight = new Map<string, number>();
  /** Latest human prompt observed directly on `session/event` (never requires a log read). */
  private readonly lastHumanPrompt = new Map<string, { readonly text: string; readonly seq: number }>();
  private readonly firstHumanPrompt = new Map<string, string>();
  private readonly previousHumanPrompt = new Map<string, string>();
  /** Sessions whose one bounded tail scan for a title prompt already ran. */
  private readonly titleTailReadAttempted = new Set<string>();
  /** Sessions whose one-shot `sessionQuery.readTitleSnapshots` hydration already ran or is inflight. */
  private readonly titleQueryAttempted = new Set<string>();
  private readonly titleQueryInflight = new Set<string>();
  /**
   * Worktrees a session has ever entered, keyed by path/branch. A running
   * session can temporarily move to another worktree while still editing an
   * older branch via absolute paths; the merge card must stay hidden while any
   * of its historical worktrees is occupied.
   */
  private readonly sessionWorktreeHistory = new Map<
    string,
    { readonly branches: Set<string>; readonly paths: Set<string> }
  >();
  /**
   * A turn settle can be followed immediately by a queued followup that flips
   * the session back to running. Delay acceptance-card registration briefly so
   * that transient idle window never produces an actionable merge card.
   */
  private readonly pendingSettleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Debounced fallback idle-verification timers after `turn/end` in case host status-idle events are missed. */
  private readonly turnEndIdleCheckTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Latest DSH turn/end observed per session (or hydrated from live logs). */
  private readonly completedTurns = new Map<string, number>();
  /** Authoritative reading records streamed from DSH `sessionStatus.follow(signal)`. */
  private readonly dshReadStates = new Map<string, HostSessionReadState>();
  private dshReadBaselineReceived = false;
  /** Bounded rolling ring of structured worker/merge auto-feedback events per archive. */
  private readonly pmFeedbackEvents = new Map<string, PmAutoFeedbackEvent[]>();
  /** Monotonic per-session epoch bumped on read/promote/new-turn to drop stale async feedback writes. */
  private feedbackEpochSeq = 0;
  private readonly sessionFeedbackEpoch = new Map<string, number>();
  /** Worker/QA sessions currently driven by direct user chat bypassing PM. */
  private readonly userDirectSessions = new Set<string>();
  /** Short echo-suppression window so PM's own dispatch/followup prompt is never misclassified as user_direct. */
  private readonly pmDispatchedPendingEcho = new Map<string, number>();
  private userDirectOverrideHandler:
    | ((event: { readonly archiveId: string; readonly sessionId: string }) => void)
    | null = null;
  private userDirectClearHandler:
    | ((event: { readonly archiveId: string; readonly sessionId: string }) => void)
    | null = null;
  private pmTurnSettledHandler: ((archiveId: string, succeeded: boolean) => void) | null = null;
  private leaderKernelProjectionProvider:
    | ((archiveId: string) => {
        readonly recentMessageEnvelopes?: readonly PmMessageEnvelope[];
        readonly contractRev?: number;
        readonly resourceSummary?: ResourceSnapshotSummary;
        readonly queuedTasks?: readonly OfficeTask[];
      })
    | null = null;
  private dshReadBaselineReady: Promise<void> = Promise.resolve();
  private dshWorkspaceBaselineReceived = false;
  private dshWorkspaceBaselineReady: Promise<void> = Promise.resolve();
  private liveHydrationReady: Promise<void> = Promise.resolve();
  private resolveLiveHydration: (() => void) | null = null;
  /** Dedup map so best-effort DSH read-sync repair never loops on rejection. */
  private readonly dshSyncRepairAttempted = new Map<string, number>();
  private readonly sessionUpdatedAt = new Map<string, number>();
  /** Latest timestamp (ms) at which the user was observed actively viewing a read-only Quick Q&A session. */
  private readonly quickQaViewedAt = new Map<string, number>();
  private readonly sessionCreatedAt = new Map<string, number>();
  private readonly archivedSessions = new Set<string>();
  private readonly pinnedSessions = new Set<string>();
  private readonly blankSessions = new Set<string>();
  private readonly reportingSessions = new Set<string>();
  private readonly settlingSessions = new Set<string>();
  private readonly autoMergingBranches = new Set<string>();
  private readonly autoMergeFallbackBranches = new Set<string>();
  /** Tracks which commit hash triggered auto-merge fallback so a brand-new commit automatically re-enables auto-merge. */
  private readonly autoMergeFallbackCommits = new Map<string, string>();
  private readonly sessionAutoMergeSignaled = new Set<string>();
  private lifecycleReconcileInflight: Promise<{
    readonly converged: number;
    readonly reported: number;
    readonly autoMerged: number;
  }> | null = null;
  private readonly settledEventsCache = new Map<
    string,
    { readonly seq: number; readonly at: number; readonly events: readonly HostSessionEvent[] }
  >();
  private readonly settledEventsInflight = new Map<string, Promise<readonly HostSessionEvent[]>>();
  private activeTitleLlmCount = 0;
  private readonly titleLlmWaiters: Array<() => void> = [];
  private readonly archiveGovernor: WorkspaceArchiveGovernor;
  private readonly truncationGovernor: OutputTruncationGovernor;
  private pmRotationCheckHandler: ((archiveId: string) => Promise<void> | void) | null = null;
  private autoMergeBranchHandler:
    | ((event: {
        readonly kind: 'dirty_auto_commit' | 'auto_merge';
        readonly archiveId: string;
        readonly ws: WorkspaceDescriptor;
        readonly branch: string;
        readonly worktreePath: string;
        readonly sessionId: string;
        readonly title: string;
      }) => Promise<void> | void)
    | null = null;
  private auxTaskTitleSlot: HostAuxiliarySlot | null = null;
  private availableModels: AvailableModelOption[] = [];
  private refreshModelsInflight: Promise<AvailableModelOption[]> | null = null;
  private workerSettledHandler: ((payload: WorkerSettledPayload) => Promise<void> | void) | null = null;
  private taskLedger: DispatchDedupGovernor | null = null;
  private mergeClosureSettledHandler:
    | ((payload: {
        readonly archiveId: string;
        readonly sessionId: string;
        readonly errored: boolean;
      }) => Promise<boolean> | boolean)
    | null = null;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private activityEmitTimer: ReturnType<typeof setTimeout> | null = null;
  private gcStartupTimer: ReturnType<typeof setTimeout> | null = null;
  private gcPeriodicTimer: ReturnType<typeof setInterval> | null = null;
  private lastBroadcastAt = 0;
  private lastSnapshot: StudioSnapshot | null = null;
  private snapshotDirty = true;
  private disposed = false;

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly worktreeOrchestrator: WorktreeOrchestrator,
    private readonly contextGovernor: ContextGovernor,
    private readonly waitGuard?: PmDispatchWaitGuard,
    archiveGovernor?: WorkspaceArchiveGovernor,
    private readonly pmSessionGovernor?: PmSessionGovernor,
    truncationGovernor?: OutputTruncationGovernor,
    childActivityOptions?: ChildActivityTrackerOptions
  ) {
    this.archiveGovernor = archiveGovernor ?? new WorkspaceArchiveGovernor(ctx, store, contextGovernor);
    this.truncationGovernor = truncationGovernor ?? new OutputTruncationGovernor(store);
    this.childActivityTracker = new ChildActivityTracker(ctx, store, {
      ...childActivityOptions,
      resolveArchiveId: (sid) => this.resolveArchiveIdForSession(sid),
      isParentRunning: (sid) => this.runningSessions.has(sid),
      isParentSessionSettledAfter: (rootSid, runStartedAtMs) =>
        this.isParentSessionSettledAfter(rootSid, runStartedAtMs),
      onChildActivated: (rootSid) => this.handleChildActivated(rootSid),
      onReadyToSettle: (rootSid, resolution) => this.handlePostChildReadyToSettle(rootSid, resolution),
      onStateChanged: () => this.scheduleBroadcast()
    });
  }

  public getArchiveGovernor(): WorkspaceArchiveGovernor {
    return this.archiveGovernor;
  }

  public getTruncationGovernor(): OutputTruncationGovernor {
    return this.truncationGovernor;
  }

  public getChildActivityTracker(): ChildActivityTracker {
    return this.childActivityTracker;
  }

  /**
   * Authoritative check for whether a lingering background shell job (`job:*`) belongs to a parent session
   * that has already completed/acknowledged/merged past `runStartedAtMs` (e.g., a timed-out `pwsh` command
   * left behind after the agent recovered in subsequent steps and finished its turn).
   */
  private isParentSessionSettledAfter(rootSessionId: string, runStartedAtMs: number): boolean {
    if (!rootSessionId) return false;
    const liveAgent = this.ctx.get<HostAgentsService>('agents')?.get(rootSessionId);
    if (
      this.runningSessions.has(rootSessionId) ||
      liveAgent?.status === 'running' ||
      liveAgent?.status === 'paused' ||
      liveAgent?.status === 'confirm'
    ) {
      return false;
    }

    const archiveId = this.resolveArchiveIdForSession(rootSessionId);
    const meta = archiveId ? this.store.getMetaByArchiveId(archiveId) : null;
    if (meta) {
      const lc = meta.sessionLifecycles?.[rootSessionId];
      if (lc?.missionEnded || lc?.archivedAt) {
        return true;
      }
      const ackMs = lc?.acknowledgedAt ? Date.parse(lc.acknowledgedAt) : NaN;
      if (Number.isFinite(ackMs) && runStartedAtMs > 0 && ackMs > runStartedAtMs) {
        return true;
      }
      const dispatched = meta.dispatchedSessions?.[rootSessionId];
      if (dispatched?.awaitingReport === false && meta.readCompletedSessionIds.includes(rootSessionId)) {
        const dshState = this.dshReadStates.get(rootSessionId);
        const persistedReadTurn = meta.readCompletedSessionTurns?.[rootSessionId];
        const hasNewerUnread = Boolean(
          dshState &&
            (dshState.manualUnread ||
              (persistedReadTurn !== undefined && dshState.completedTurn > persistedReadTurn))
        );
        if (!hasNewerUnread) {
          return true;
        }
      }
    }

    const liveSession = this.ctx.get<HostSessionsService>('sessions')?.get(rootSessionId);
    if (liveSession && typeof liveSession.snapshotEvents === 'function') {
      let events: readonly HostSessionEvent[] = [];
      try {
        events = liveSession.snapshotEvents();
      } catch {
        events = [];
      }
      let lastTurnEndTime = 0;
      let lastTurnEndCompleted = false;
      let hasLaterStepOrToolAfterJob = false;
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (!ev?.type) continue;
        const evTime = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : 0;
        if (ev.type === 'turn/start' && evTime > lastTurnEndTime) {
          // A newer open turn is in progress after the last turn/end.
          return false;
        }
        if (ev.type === 'turn/end' && lastTurnEndTime === 0) {
          const kind = (ev.data?.['reason'] as { readonly kind?: unknown } | undefined)?.kind;
          lastTurnEndTime = evTime;
          lastTurnEndCompleted = kind === 'completed';
          continue;
        }
        if (
          lastTurnEndCompleted &&
          runStartedAtMs > 0 &&
          evTime > runStartedAtMs + 1_000 &&
          (ev.type === 'step/start' || ev.type === 'tool/call')
        ) {
          hasLaterStepOrToolAfterJob = true;
          break;
        }
      }
      if (lastTurnEndCompleted && runStartedAtMs > 0 && lastTurnEndTime > runStartedAtMs) {
        if (hasLaterStepOrToolAfterJob) {
          return true;
        }
        const awaiting = meta?.dispatchedSessions?.[rootSessionId]?.awaitingReport;
        if (awaiting === false && Date.now() - lastTurnEndTime >= 5 * 60_000) {
          return true;
        }
      }
    }
    return false;
  }

  private handleChildActivated(rootSessionId: string): void {
    if (this.disposed || !rootSessionId) return;
    this.cancelPendingSettle(rootSessionId);
    this.completedSessions.delete(rootSessionId);
    this.errorSessions.delete(rootSessionId);
    if (!this.pausedSessions.has(rootSessionId)) {
      if (!this.sessionTimers.get(rootSessionId)) {
        // Rehydrate from durable turn/start or earliest child startedAtMs so hot-reload never resets the timer to 00:00.
        this.rehydrateSessionTimer(rootSessionId, true);
      } else {
        this.sessionTimers.onRunningObserved(rootSessionId);
      }
    }
    const qaMeta = this.store.findMetaByQuickQaSessionId(rootSessionId);
    if (qaMeta) {
      const existingQa = this.store.getStandingQuickQas(qaMeta).find((q) => q.sessionId === rootSessionId);
      if (existingQa && existingQa.status !== 'running') {
        this.store.upsertQuickQa(qaMeta.archiveId, rootSessionId, {
          ...existingQa,
          sessionId: rootSessionId,
          updatedAt: new Date().toISOString(),
          status: 'running'
        });
      }
    }
    this.scheduleBroadcast();
  }

  private handlePostChildReadyToSettle(rootSessionId: string, resolution: ChildSettlementResolution): void {
    if (this.disposed || !rootSessionId) return;
    if (this.runningSessions.has(rootSessionId)) return;
    if (this.truncationGovernor.isContinuing(rootSessionId)) return;

    const blockedByTruncation = this.truncationGovernor.isBlockedByTruncation(rootSessionId);
    if (blockedByTruncation) {
      this.scheduleBroadcast();
      return;
    }

    if (resolution.outcome === 'error') {
      const errMsg = resolution.errorMsg ?? '子 Agent 执行异常结束';
      this.cancelPendingSettle(rootSessionId);
      this.completedSessions.delete(rootSessionId);
      this.pausedSessions.delete(rootSessionId);
      this.sessionTimers.onError(rootSessionId);
      this.errorSessions.set(rootSessionId, errMsg);
      this.noteTaskFailureSignal(rootSessionId, errMsg);
      void this.notifyDispatchedWorkerSettled(rootSessionId, errMsg, {
        ...(resolution.summary ? { childActivitySummary: resolution.summary } : {})
      });
      this.scheduleBroadcast();
      return;
    }

    if (this.errorSessions.has(rootSessionId)) return;
    this.pausedSessions.delete(rootSessionId);
    this.sessionTimers.onTurnEnd(rootSessionId);
    this.completedSessions.add(rootSessionId);
    this.scheduleTurnSettled(rootSessionId);
    void this.notifyDispatchedWorkerSettled(rootSessionId, undefined, {
      ...(resolution.summary ? { childActivitySummary: resolution.summary } : {})
    });
    this.scheduleBroadcast();
  }

  private handleParentIdleTransition(
    sid: string,
    wasRunning: boolean,
    opts: { readonly allowNotifyWithoutWasRunning: boolean }
  ): void {
    // Subagent child sessions never settle as top-level workspace tasks
    const liveSess = this.ctx.get<HostSessionsService>('sessions')?.get(sid);
    if (liveSess?.header?.origin === 'subagent') {
      this.runningSessions.delete(sid);
      return;
    }

    if (this.truncationGovernor.isContinuing(sid)) {
      // Turn ended at max-tokens and automatic continuation is scheduled/in-flight:
      // keep running visual state, never mark done or fire settled auto-feedback.
      this.runningSessions.add(sid);
      this.completedSessions.delete(sid);
      this.scheduleBroadcast();
      return;
    }

    this.runningSessions.delete(sid);
    this.pausedSessions.delete(sid);
    this.cancelTurnEndIdleCheck(sid);

    if (this.waitGuard) {
      const pmMeta = this.store.findMetaByPmSessionId(sid);
      if (pmMeta) {
        this.waitGuard.onPmTurnEnd(pmMeta.archiveId, sid, 'agent_idle');
        this.pmTurnSettledHandler?.(pmMeta.archiveId, true);
      }
    }

    const childEval = this.childActivityTracker.evaluateParentIdle(sid);
    if (childEval.blockSettlement) {
      // Active subagents/jobs or post-child wake window: keep running visual & timer state,
      // never enter completedSessions, never schedule acceptance card, never auto-report done.
      this.cancelPendingSettle(sid);
      this.completedSessions.delete(sid);
      this.scheduleBroadcast();
      return;
    }

    // Direct-chat turn has finished running: release the running brake in ResourceGovernor
    // so auto_green can merge new commits while `userDirectSessions` preserves cc_only origin for feedback.
    const settledArchiveId = this.resolveArchiveIdForSession(sid);
    if (settledArchiveId) {
      this.userDirectClearHandler?.({ archiveId: settledArchiveId, sessionId: sid });
    }

    // If a sibling idle event (`agent/status` vs `api-session/status`) already settled this session, do not double-settle.
    if (!wasRunning && (this.completedSessions.has(sid) || this.errorSessions.has(sid))) {
      this.scheduleBroadcast();
      return;
    }

    const blockedByTruncation = this.truncationGovernor.isBlockedByTruncation(sid);
    if (childEval.resolution?.outcome === 'error' && !this.errorSessions.has(sid) && !blockedByTruncation) {
      const errMsg = childEval.resolution.errorMsg ?? '子 Agent 执行失败';
      this.cancelPendingSettle(sid);
      this.completedSessions.delete(sid);
      this.sessionTimers.onError(sid);
      this.errorSessions.set(sid, errMsg);
      this.noteTaskFailureSignal(sid, errMsg);
      void this.notifyDispatchedWorkerSettled(sid, errMsg, {
        ...(childEval.resolution.summary ? { childActivitySummary: childEval.resolution.summary } : {})
      });
      this.scheduleBroadcast();
      return;
    }

    this.sessionTimers.onTurnEnd(sid);
    const childSummary = childEval.resolution?.summary;
    const tracked = this.store.findDispatchedSession(sid);
    const isPmOrQa =
      Boolean(this.store.findMetaByPmSessionId(sid)) ||
      Boolean(this.store.findMetaByQuickQaSessionId(sid)) ||
      tracked?.record.kind === 'qa';
    const shouldSettleDesk =
      wasRunning ||
      (opts.allowNotifyWithoutWasRunning &&
        !isPmOrQa &&
        !this.blankSessions.has(sid) &&
        (Boolean(tracked?.record.awaitingReport) ||
          this.completedTurns.has(sid) ||
          this.sessionWorktreeHistory.has(sid)));
    if (shouldSettleDesk && !this.errorSessions.has(sid) && !blockedByTruncation) {
      this.completedSessions.add(sid);
      this.scheduleTurnSettled(sid);
    }
    if ((wasRunning || opts.allowNotifyWithoutWasRunning) && !this.errorSessions.has(sid) && !blockedByTruncation) {
      void this.notifyDispatchedWorkerSettled(sid, undefined, {
        ...(childSummary ? { childActivitySummary: childSummary } : {})
      });
    }
    if (wasRunning || opts.allowNotifyWithoutWasRunning || shouldSettleDesk) {
      this.scheduleBroadcast();
    }
  }

  public setPmRotationCheckHandler(handler: (archiveId: string) => Promise<void> | void): void {
    this.pmRotationCheckHandler = handler;
  }

  public setAutoMergeBranchHandler(
    handler: (event: {
      readonly kind: 'dirty_auto_commit' | 'auto_merge';
      readonly archiveId: string;
      readonly ws: WorkspaceDescriptor;
      readonly branch: string;
      readonly worktreePath: string;
      readonly sessionId: string;
      readonly title: string;
    }) => Promise<void> | void
  ): void {
    this.autoMergeBranchHandler = handler;
  }

  public setBranchAutoMerging(archiveId: string, branch: string, active: boolean): void {
    const key = `${archiveId}:${branch}`;
    const changed = active ? !this.autoMergingBranches.has(key) : this.autoMergingBranches.has(key);
    if (active) {
      this.autoMergingBranches.add(key);
    } else {
      this.autoMergingBranches.delete(key);
    }
    if (changed) {
      this.snapshotDirty = true;
    }
  }

  public setBranchAutoMergeFallback(
    archiveId: string,
    branch: string,
    fallback: boolean,
    headCommit?: string
  ): void {
    const key = `${archiveId}:${branch}`;
    const changed = fallback
      ? !this.autoMergeFallbackBranches.has(key)
      : this.autoMergeFallbackBranches.has(key);
    if (fallback) {
      this.autoMergeFallbackBranches.add(key);
      if (headCommit && headCommit.trim()) {
        this.autoMergeFallbackCommits.set(key, headCommit.trim());
      }
    } else {
      this.autoMergeFallbackBranches.delete(key);
      this.autoMergeFallbackCommits.delete(key);
    }
    if (changed) {
      this.snapshotDirty = true;
    }
  }

  public isSessionLiveRunning(sessionId: string): boolean {
    if (
      this.runningSessions.has(sessionId) ||
      this.pausedSessions.has(sessionId) ||
      this.truncationGovernor.isContinuing(sessionId) ||
      this.childActivityTracker.hasBlockingActivity(sessionId)
    ) {
      return true;
    }
    const liveAgent = this.ctx.get<HostAgentsService>('agents')?.get(sessionId);
    return liveAgent?.status === 'running' && !this.completedSessions.has(sessionId) && !this.errorSessions.has(sessionId);
  }

  private resolveTruncationTarget(
    sessionId: string
  ): { readonly archiveId: string; readonly kind: TruncationSessionKind } | null {
    const pmMeta = this.store.findMetaByPmSessionId(sessionId);
    if (pmMeta) {
      return { archiveId: pmMeta.archiveId, kind: 'pm' };
    }
    const qaMeta = this.store.findMetaByQuickQaSessionId(sessionId);
    if (qaMeta) {
      return { archiveId: qaMeta.archiveId, kind: 'qa' };
    }
    const tracked = this.store.findDispatchedSession(sessionId);
    if (tracked) {
      return { archiveId: tracked.meta.archiveId, kind: tracked.record.kind };
    }
    const archiveId = this.resolveArchiveIdForSession(sessionId);
    if (archiveId) {
      return { archiveId, kind: 'desk' };
    }
    return null;
  }

  private async deliverContinuationPrompt(delivery: AutoContinuationDeliveryContext): Promise<boolean> {
    if (this.disposed) return false;
    const agents = this.ctx.get<HostAgentsService>('agents');
    const controller = this.ctx.get<HostSessionControllerService>('sessionController');
    const sessions = this.ctx.get<HostSessionsService>('sessions');

    const sendViaFollowup = async (): Promise<boolean> => {
      let liveAgent = agents?.get(delivery.sessionId);
      if (!liveAgent && controller && typeof controller.resolveAgent === 'function') {
        const resolved = await controller.resolveAgent(delivery.sessionId).catch(() => undefined);
        if (resolved && 'agent' in resolved && resolved.agent) {
          liveAgent = resolved.agent;
        }
      }
      if (!liveAgent || typeof liveAgent.followup !== 'function') return false;
      const followupMsg = Object.freeze({
        id: randomUUID(),
        role: 'user' as const,
        content: Object.freeze([Object.freeze({ type: 'text' as const, text: delivery.promptText })]),
        source: Object.freeze({
          kind: AUTO_CONTINUE_SOURCE_KIND,
          form: 'notice' as const,
          summary: delivery.summary.slice(0, 120)
        })
      });
      liveAgent.followup(followupMsg);
      if (liveAgent.session && typeof sessions?.flush === 'function') {
        await sessions.flush(liveAgent.session).catch(() => undefined);
      }
      return true;
    };

    const sendViaControllerQueue = async (): Promise<boolean> => {
      if (!controller || typeof controller.prompt !== 'function') return false;
      const ac = new AbortController();
      await controller.prompt(
        {
          requestId: randomUUID(),
          sessionId: delivery.sessionId,
          content: [{ type: 'text', text: delivery.promptText }],
          mode: 'queue'
        },
        ac.signal
      );
      return true;
    };

    // For PM hidden session strictly use non-human Agent.followup so we NEVER inject a fake
    // user bubble or pollute the human prompt queue via `controller.prompt({ mode: 'queue' })`.
    // For desk/QA sessions prefer sessionController.prompt(mode: 'queue') which wakes idle/paused agents safely.
    if (delivery.kind === 'pm') {
      return sendViaFollowup().catch(() => false);
    }
    if (await sendViaControllerQueue().catch(() => false)) return true;
    return sendViaFollowup().catch(() => false);
  }

  private applyTruncationExhausted(
    archiveId: string,
    sessionId: string,
    kind: TruncationSessionKind,
    state: OutputTruncationState,
    evTime?: number
  ): void {
    const errMsg = formatTruncationErrorMessage(state);
    this.cancelPendingSettle(sessionId);
    this.runningSessions.delete(sessionId);
    this.pausedSessions.delete(sessionId);
    this.completedSessions.delete(sessionId);

    if (kind === 'pm') {
      this.waitGuard?.onPmTurnEnd(archiveId, sessionId, 'pm_turn_truncated');
      this.pmTurnSettledHandler?.(archiveId, false);
      this.scheduleBroadcast();
      return;
    }

    this.errorSessions.set(sessionId, errMsg);
    this.sessionTimers.onError(sessionId, evTime);
    this.noteTaskFailureSignal(sessionId, errMsg);

    if (kind === 'qa') {
      const latestMeta = this.store.getMetaByArchiveId(archiveId);
      const standingList = latestMeta ? this.store.getStandingQuickQas(latestMeta) : [];
      const existingQa = standingList.find((q) => q.sessionId === sessionId);
      if (existingQa) {
        const now = new Date().toISOString();
        this.store.upsertQuickQa(archiveId, sessionId, {
          ...existingQa,
          sessionId,
          updatedAt: now,
          status: 'error',
          truncation: state,
          logs: [...existingQa.logs.slice(-6), { role: 'err', text: errMsg, timestamp: now }]
        });
      }
    }

    void this.notifyDispatchedWorkerSettled(sessionId, errMsg, { truncation: state });
    this.scheduleBroadcast();
  }

  private handleSessionTurnEndTruncation(
    archiveId: string,
    sessionId: string,
    kind: TruncationSessionKind,
    ev: HostSessionEvent,
    liveSession?: HostSession
  ) {
    const prefs = this.store.resolveEffectivePreferences(archiveId);
    const maxContinuations = prefs.maxAutoContinuations ?? DEFAULT_MAX_AUTO_CONTINUATIONS;
    const pressure = liveSession ? this.contextGovernor.readContextPressure(liveSession) : undefined;
    const contextRatio = pressure && pressure.ratio > 0 ? pressure.ratio : undefined;

    return this.truncationGovernor.handleTurnEnd({
      archiveId,
      sessionId,
      kind,
      ev,
      session: liveSession,
      maxContinuations,
      contextRatio,
      isSessionRunning: () => this.ctx.get<HostAgentsService>('agents')?.get(sessionId)?.status === 'running',
      deliverContinuation: (delivery) => this.deliverContinuationPrompt(delivery),
      onStateChanged: () => this.scheduleBroadcast(),
      onExhausted: (state) => this.applyTruncationExhausted(archiveId, sessionId, kind, state, ev.time)
    });
  }

  public setWorkerSettledHandler(handler: (payload: WorkerSettledPayload) => Promise<void> | void): void {
    this.workerSettledHandler = handler;
  }

  /** Engine-level dispatch dedup / redispatch ledger (task fingerprints, failure signals, outcomes). */
  public setTaskDispatchLedger(governor: DispatchDedupGovernor): void {
    this.taskLedger = governor;
  }

  /**
   * Record an anomaly / failure notification as a signal for the redispatch gate. A signal alone
   * never marks a task failed: the gate re-judges by `produced` + `ended` when a dispatch is evaluated.
   */
  private noteTaskFailureSignal(sessionId: string, reason: string): void {
    if (!this.taskLedger || !sessionId || !reason) return;
    const archiveId =
      this.resolveTruncationTarget(sessionId)?.archiveId ?? this.resolveArchiveIdForSession(sessionId);
    if (archiveId) {
      this.taskLedger.recordFailureSignal(archiveId, sessionId, reason);
    }
  }

  public setMergeClosureSettledHandler(
    handler: (payload: {
      readonly archiveId: string;
      readonly sessionId: string;
      readonly errored: boolean;
    }) => Promise<boolean> | boolean
  ): void {
    this.mergeClosureSettledHandler = handler;
  }

  public setUserDirectOverrideHandler(
    handler: (event: { readonly archiveId: string; readonly sessionId: string }) => void
  ): void {
    this.userDirectOverrideHandler = handler;
  }

  public setUserDirectClearHandler(
    handler: (event: { readonly archiveId: string; readonly sessionId: string }) => void
  ): void {
    this.userDirectClearHandler = handler;
  }

  public setPmTurnSettledHandler(handler: (archiveId: string, succeeded: boolean) => void): void {
    this.pmTurnSettledHandler = handler;
  }

  public setLeaderKernelProjectionProvider(
    provider: (archiveId: string) => {
      readonly recentMessageEnvelopes?: readonly PmMessageEnvelope[];
      readonly contractRev?: number;
      readonly resourceSummary?: ResourceSnapshotSummary;
      readonly queuedTasks?: readonly OfficeTask[];
    }
  ): void {
    this.leaderKernelProjectionProvider = provider;
  }

  private isSessionCurrentlyMarkedRead(meta: PmMeta, sessionId: string): boolean {
    if (!meta.readCompletedSessionIds.includes(sessionId)) return false;
    const readTurn = meta.readCompletedSessionTurns?.[sessionId];
    const latestTurn = this.completedTurns.get(sessionId);
    return readTurn === undefined || latestTurn === undefined || latestTurn <= readTurn;
  }

  public getSessionFeedbackEpoch(sessionId: string): number {
    return this.sessionFeedbackEpoch.get(sessionId.trim()) ?? 0;
  }

  public recordPmFeedbackEvent(
    archiveId: string,
    event: PmAutoFeedbackEvent,
    options?: { readonly expectedEpoch?: number }
  ): boolean {
    const sid = event.sessionId?.trim();
    if (sid) {
      if (
        options?.expectedEpoch !== undefined &&
        (this.sessionFeedbackEpoch.get(sid) ?? 0) !== options.expectedEpoch
      ) {
        return false;
      }
      const meta = this.store.getMetaByArchiveId(archiveId);
      if (meta) {
        if (this.isSessionCurrentlyMarkedRead(meta, sid)) {
          return false;
        }
        if (
          event.kind === 'qa_done' &&
          !this.store.isQuickQaSession(meta, sid) &&
          meta.dispatchedSessions?.[sid]?.kind === 'desk'
        ) {
          return false;
        }
      }
    }
    const existing = this.pmFeedbackEvents.get(archiveId) ?? [];
    const next = [event, ...existing.filter((e) => e.id !== event.id)].slice(0, 10);
    this.pmFeedbackEvents.set(archiveId, next);
    this.scheduleBroadcast();
    return true;
  }

  public clearPmFeedbackEvents(archiveId: string): void {
    const existing = this.pmFeedbackEvents.get(archiveId);
    if (!existing) return;
    for (const ev of existing) {
      if (ev.sessionId) {
        this.sessionFeedbackEpoch.set(ev.sessionId, ++this.feedbackEpochSeq);
      }
    }
    this.pmFeedbackEvents.delete(archiveId);
    this.scheduleBroadcast();
  }

  public clearPmFeedbackEventsBySessionId(sessionId: string): boolean {
    const sid = sessionId.trim();
    if (!sid) return false;
    this.sessionFeedbackEpoch.set(sid, ++this.feedbackEpochSeq);
    let removedAny = false;
    for (const [aid, existing] of this.pmFeedbackEvents.entries()) {
      const remaining = existing.filter((e) => e.sessionId !== sid);
      if (remaining.length === existing.length) continue;
      removedAny = true;
      if (remaining.length === 0) {
        this.pmFeedbackEvents.delete(aid);
      } else {
        this.pmFeedbackEvents.set(aid, remaining);
      }
    }
    return removedAny;
  }

  public clearPmFeedbackEventsForSession(_archiveId: string, sessionId: string): boolean {
    return this.clearPmFeedbackEventsBySessionId(sessionId);
  }

  public countPmFeedbackEventsForSession(sessionId: string): number {
    const sid = sessionId.trim();
    if (!sid) return 0;
    let count = 0;
    for (const events of this.pmFeedbackEvents.values()) {
      for (const ev of events) {
        if (ev.sessionId === sid) count += 1;
      }
    }
    return count;
  }

  public isBranchAutoMerging(archiveId: string, branch: string): boolean {
    if (!archiveId || !branch) return false;
    return this.autoMergingBranches.has(`${archiveId}:${branch}`);
  }

  /**
   * Force the projection into the PM-stopped state after `stop_session` confirmed quiescence:
   * never leave a zombie `running`, never settle, never auto-merge or auto-continue until the
   * next dispatch/turn explicitly resumes the session.
   */
  public markSessionStoppedByPm(archiveId: string, sessionId: string): void {
    if (!sessionId) return;
    this.cancelPendingSettle(sessionId);
    this.runningSessions.delete(sessionId);
    this.pausedSessions.delete(sessionId);
    this.retryingSessions.delete(sessionId);
    this.completedSessions.delete(sessionId);
    this.settlingSessions.delete(sessionId);
    this.sessionAutoMergeSignaled.delete(sessionId);
    this.pmDispatchedPendingEcho.delete(sessionId);
    this.userDirectSessions.delete(sessionId);
    this.childActivityTracker.clearSession(sessionId);
    this.truncationGovernor.clearSession(archiveId, sessionId);
    this.sessionTimers.onError(sessionId);
    this.errorSessions.set(sessionId, PM_STOPPED_SESSION_MESSAGE);

    const meta = this.store.getMetaByArchiveId(archiveId);
    const existingQa = meta ? this.store.getStandingQuickQas(meta).find((q) => q.sessionId === sessionId) : undefined;
    if (existingQa) {
      const now = new Date().toISOString();
      this.store.upsertQuickQa(archiveId, sessionId, {
        ...existingQa,
        sessionId,
        updatedAt: now,
        status: 'error',
        logs: [...existingQa.logs.slice(-6), { role: 'err', text: PM_STOPPED_SESSION_MESSAGE, timestamp: now }]
      });
    }
    this.scheduleBroadcast();
  }

  /**
   * Drop every in-memory trace of a revoked desk (`revoke_desk`) so no zombie `running`, stale
   * feedback event or auto-merge signal survives in the host snapshot.
   */
  public forgetRevokedSession(archiveId: string, sessionId: string, branch?: string | null): void {
    if (!sessionId) return;
    this.cancelPendingSettle(sessionId);
    this.runningSessions.delete(sessionId);
    this.pausedSessions.delete(sessionId);
    this.errorSessions.delete(sessionId);
    this.retryingSessions.delete(sessionId);
    this.completedSessions.delete(sessionId);
    this.settlingSessions.delete(sessionId);
    this.sessionAutoMergeSignaled.delete(sessionId);
    this.pmDispatchedPendingEcho.delete(sessionId);
    this.userDirectSessions.delete(sessionId);
    this.reportingSessions.delete(sessionId);
    this.settledEventsCache.delete(sessionId);
    this.settledEventsInflight.delete(sessionId);
    this.sessionTimers.delete(sessionId);
    this.childActivityTracker.clearSession(sessionId);
    this.truncationGovernor.clearSession(archiveId, sessionId);
    this.contextGovernor.clearSessionObservation(sessionId);
    this.sessionTitles.delete(sessionId);
    this.currentTaskTitles.delete(sessionId);
    this.taskTitleAttemptedSeq.delete(sessionId);
    this.taskTitleInflight.delete(sessionId);
    this.lastHumanPrompt.delete(sessionId);
    this.firstHumanPrompt.delete(sessionId);
    this.previousHumanPrompt.delete(sessionId);
    this.titleTailReadAttempted.delete(sessionId);
    this.titleQueryAttempted.delete(sessionId);
    this.titleQueryInflight.delete(sessionId);
    this.sessionWorktreeHistory.delete(sessionId);
    this.completedTurns.delete(sessionId);
    this.dshReadStates.delete(sessionId);
    this.dshSyncRepairAttempted.delete(sessionId);
    this.archivedSessions.add(sessionId);
    this.pinnedSessions.delete(sessionId);
    this.blankSessions.delete(sessionId);
    // Bumps the per-session epoch so any late async feedback write is dropped instead of resurfacing.
    this.clearPmFeedbackEventsBySessionId(sessionId);
    this.worktreeOrchestrator.invalidateSessionWorktreeCache(sessionId);
    if (branch) {
      const branchKey = `${archiveId}:${branch}`;
      this.autoMergingBranches.delete(branchKey);
      this.autoMergeFallbackBranches.delete(branchKey);
      this.autoMergeFallbackCommits.delete(branchKey);
    }
    this.scheduleBroadcast();
  }

  public attachHostEvents(): () => void {
    this.disposed = false;
    const disposers: (() => void)[] = [];

    // Hydrate persisted truncation & child-activity states before subscribing to live events.
    for (const meta of this.store.listAllMetas()) {
      if (meta.unboundAt !== null || meta.mergedIntoArchiveId) continue;
      this.truncationGovernor.hydrateFromMeta(meta.archiveId, meta);
      this.childActivityTracker.hydrateFromMeta(meta);
    }

    // Subscribe to DSH background jobs registry so background shell/tool jobs keep root sessions running.
    try {
      const jobsSvc = this.ctx.get<HostJobsService>('jobs');
      if (typeof jobsSvc?.events?.subscribe === 'function') {
        disposers.push(
          jobsSvc.events.subscribe({ owners: 'all' }, (event: HostJobEvent) => {
            this.childActivityTracker.onJobEvent(event);
          })
        );
      }
    } catch {
      // Optional service
    }

    this.childActivityTracker.startPeriodicReconcile();

    try {
      const auxSvc = this.ctx.get<HostAuxiliaryModelService>('auxiliaryModel');
      const bindSlot = auxSvc?.constructor?.bindSlot;
      if (typeof bindSlot === 'function') {
        this.auxTaskTitleSlot = bindSlot(
          this.ctx,
          {
            id: 'pixel-pm-task-title',
            defaultModel: 'auxiliary',
            defaultEffort: 'lowest',
            label: { en: 'Studio current task title', zh: '工作室当前任务名' }
          },
          'builtin'
        );
      }
    } catch {
      this.auxTaskTitleSlot = null;
    }

    const on = (event: string, fn: (...args: unknown[]) => void): void => {
      try {
        disposers.push(this.ctx.on(event, fn));
      } catch {
        // Optional event not registered in this profile
      }
    };

    const extractRequestSessionIds = (payload: unknown): string[] => {
      if (!payload || typeof payload !== 'object') return [];
      const rec = payload as { readonly sessionId?: unknown; readonly sessionIds?: unknown };
      const out: string[] = [];
      if (typeof rec.sessionId === 'string' && rec.sessionId) out.push(rec.sessionId);
      if (Array.isArray(rec.sessionIds)) {
        for (const item of rec.sessionIds) {
          if (typeof item === 'string' && item) out.push(item);
        }
      }
      return out;
    };

    const classifyPmMessageTrigger = (data: Record<string, unknown> | undefined): 'user' | 'auto_return' | 'unknown' => {
      if (!data) return 'unknown';
      const source = data['source'] as { readonly kind?: unknown } | undefined;
      if (source?.kind === 'pixel-pm-worker-settled') return 'auto_return';
      if (source?.kind === 'user') return 'user';
      return 'unknown';
    };

    // Subscribe to DSH live session projections (`title`, `titleSnapshot`, `titleInput`) so
    // auto-generated titles and user renames broadcast immediately without waiting for polling.
    try {
      const projectionsSvc = this.ctx.get<HostSessionProjectionsService>('sessionProjections');
      if (typeof projectionsSvc?.onChanged === 'function') {
        disposers.push(
          projectionsSvc.onChanged((session, key, value, seq) => {
            if (!session?.id || session.header?.origin === 'subagent') return;
            if (key === 'title' && typeof value === 'string') {
              if (this.recordRealSessionTitle(session.id, value)) {
                this.scheduleBroadcast();
              }
              return;
            }
            if (key === 'titleSnapshot' && value && typeof value === 'object') {
              const rec = value as {
                readonly title?: unknown;
                readonly source?: { readonly kind?: unknown };
              };
              const nextTitle = typeof rec.title === 'string' ? rec.title : undefined;
              const clearSeq = rec.source?.kind === 'user' && typeof seq === 'number' ? seq : undefined;
              if (this.recordRealSessionTitle(session.id, nextTitle, { clearTaskTitleIfUserRenameSeq: clearSeq })) {
                this.scheduleBroadcast();
              }
              return;
            }
            if (key === 'titleInput' && value && typeof value === 'object') {
              const first = (value as { readonly first?: { readonly text?: unknown } }).first;
              const text = typeof first?.text === 'string' ? first.text : undefined;
              if (
                this.recordPromptSummary(session.id, text) &&
                !this.sessionTitles.has(session.id) &&
                !this.currentTaskTitles.has(session.id)
              ) {
                this.scheduleBroadcast();
              }
            }
          })
        );
      }
    } catch {
      // Optional service
    }

    // Observe DSH agent/request-finish (waterfall: ALWAYS delegate to next() untouched) to capture exact maxTokens & usage.
    try {
      disposers.push(
        this.ctx.on('agent/request-finish', (rawPayload: unknown, rawNext: unknown) => {
          const p = rawPayload as { readonly agent?: { readonly id?: string } } | undefined;
          const sid = p?.agent?.id;
          if (sid) {
            this.truncationGovernor.observeRequestFinish(sid, rawPayload);
          }
          return typeof rawNext === 'function' ? (rawNext as () => unknown)() : undefined;
        })
      );
    } catch {
      // Optional event
    }

    // Cancel any pending auto-continuation immediately if a user or PM followup enters the live inbox.
    on('agent/inbox/inserted', (payload) => {
      const p = payload as
        | {
            readonly agent?: { readonly id?: string };
            readonly message?: { readonly source?: { readonly kind?: unknown }; readonly content?: unknown };
          }
        | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      const sourceKind = typeof p?.message?.source?.kind === 'string' ? p.message.source.kind : undefined;
      const msgText = extractRawUserMessageText({ type: 'user/message', data: { message: p?.message } });
      const target = this.resolveTruncationTarget(sid);
      if (
        this.truncationGovernor.onExternalFollowup(target?.archiveId, sid, {
          ...(sourceKind ? { sourceKind } : {}),
          ...(msgText ? { text: msgText } : {})
        })
      ) {
        this.errorSessions.delete(sid);
        this.scheduleBroadcast();
      }
    });

    on('session/event', (rawSession, rawEvent) => {
      const sess = rawSession as HostSession | undefined;
      const ev = rawEvent as HostSessionEvent | undefined;
      if (!sess?.id || !ev) return;

      // Always observe child heartbeats, durable `subagent/catalog` links, and parent recovery tool calls (O(1)).
      this.childActivityTracker.onSessionEvent(sess.id, ev, sess.header);
      if (sess.header?.origin === 'subagent') return;

      // Track PM Agent turn boundaries, model switches, user work-rounds, truncation & compaction events BEFORE skipping origin === 'side'
      if (
        ev.type === 'turn/start' ||
        ev.type === 'turn/end' ||
        ev.type === 'user/message' ||
        ev.type === 'compaction/end' ||
        ev.type === 'model/selection' ||
        ev.type === 'request/header'
      ) {
        const pmMeta = this.store.findMetaByPmSessionId(sess.id);
        if (pmMeta) {
          if (ev.type === 'model/selection' || ev.type === 'request/header') {
            const eventSel = extractModelSelectionFromSessionEvent(ev);
            const liveSel = readLivePmModelSelection(this.ctx, pmMeta);
            const effectiveSel = ev.type === 'model/selection' ? (eventSel ?? liveSel) : (liveSel ?? eventSel);
            this.syncPmModelSelectionToStore(pmMeta, sess.id, effectiveSel);
            // Always dirty snapshot & broadcast so UI/TaskModelPicker refreshes even on reasoningEffort-only switches
            this.scheduleBroadcast();
            return;
          }
          if (ev.type === 'turn/start') {
            const turnId = typeof ev.data?.['turn'] === 'number' ? ev.data['turn'] : undefined;
            this.waitGuard?.onPmTurnStart(pmMeta.archiveId, sess.id, { turnId });
            if (this.truncationGovernor.onTurnStart(pmMeta.archiveId, sess.id)) {
              this.scheduleBroadcast();
            }
          } else if (ev.type === 'turn/end') {
            const outcome = this.handleSessionTurnEndTruncation(pmMeta.archiveId, sess.id, 'pm', ev, sess);
            if (outcome.action === 'continuing') {
              this.runningSessions.add(sess.id);
              this.completedSessions.delete(sess.id);
              this.scheduleBroadcast();
              return;
            }
            if (outcome.action === 'exhausted' || outcome.action === 'paused' || outcome.action === 'duplicate_ignored') {
              return;
            }
            this.waitGuard?.onPmTurnEnd(pmMeta.archiveId, sess.id, 'session_turn_end');
            this.pmTurnSettledHandler?.(pmMeta.archiveId, true);
            if (this.pmRotationCheckHandler) {
              void Promise.resolve(this.pmRotationCheckHandler(pmMeta.archiveId)).catch(() => undefined);
            }
          } else if (ev.type === 'user/message') {
            const srcKind = typeof (ev.data?.['source'] as { readonly kind?: unknown } | undefined)?.kind === 'string'
              ? String((ev.data?.['source'] as { readonly kind?: unknown }).kind)
              : undefined;
            const rawText = extractRawUserMessageText(ev);
            if (
              this.truncationGovernor.onExternalFollowup(pmMeta.archiveId, sess.id, {
                ...(srcKind ? { sourceKind: srcKind } : {}),
                ...(rawText ? { text: rawText } : {})
              })
            ) {
              this.scheduleBroadcast();
            }
            const trigger = classifyPmMessageTrigger(ev.data);
            if (trigger !== 'unknown') {
              this.waitGuard?.updateActiveTurnTrigger(pmMeta.archiveId, sess.id, trigger);
            }
            if (trigger === 'user' && !isAutoContinueUserEvent(ev)) {
              const nowMs = Date.now();
              this.pmSessionGovernor?.recordUserMessage(pmMeta.archiveId, nowMs);
              this.archiveGovernor.recordUserMessage(pmMeta.archiveId, nowMs);
              if (eventHasHumanAttachmentPart(ev)) {
                try {
                  const snapshot = typeof sess.snapshotEvents === 'function' ? sess.snapshotEvents() : [];
                  const sourceEvents = snapshot.length > 0 ? snapshot : [ev];
                  const batch = extractLatestHumanAttachmentBatch(sourceEvents, sess.id);
                  if (batch) {
                    this.store.recordPmAttachmentBatch(pmMeta.archiveId, sess.id, batch);
                  }
                } catch {
                  // Best-effort incremental attachment cache update
                }
              }
            }
          } else if (ev.type === 'compaction/end') {
            const data = ev.data ?? {};
            const failed =
              data['ok'] === false ||
              data['error'] !== undefined ||
              data['status'] === 'failed' ||
              data['outcome'] === 'failed';
            const pressure = this.contextGovernor.readContextPressure(sess);
            this.pmSessionGovernor?.observeCompactionEnd(sess.id, failed, pressure.ratio);
          }
          return;
        }
      }

      // Handle turn/end structured outcomes (max-tokens truncation, error/aborted/blocked, completed) for worker & QA sessions
      if (ev.type === 'turn/end') {
        const reasonObj = ev.data?.['reason'] as { readonly kind?: unknown; readonly error?: { readonly message?: unknown } } | undefined;
        const reasonKind = typeof reasonObj?.kind === 'string' ? reasonObj.kind : '';
        const target = this.resolveTruncationTarget(sess.id);

        if (reasonKind === 'max-tokens' && target) {
          const outcome = this.handleSessionTurnEndTruncation(target.archiveId, sess.id, target.kind, ev, sess);
          if (outcome.action === 'continuing') {
            this.cancelPendingSettle(sess.id);
            this.runningSessions.add(sess.id);
            this.completedSessions.delete(sess.id);
            this.errorSessions.delete(sess.id);
            this.scheduleBroadcast();
          } else if (outcome.action === 'duplicate_ignored') {
            this.cancelPendingSettle(sess.id);
            this.completedSessions.delete(sess.id);
          }
          return;
        }

        if (target && (reasonKind === 'completed' || reasonKind === 'error' || reasonKind === 'aborted' || reasonKind === 'blocked')) {
          this.handleSessionTurnEndTruncation(target.archiveId, sess.id, target.kind, ev, sess);
        }

        if (reasonKind === 'error' || reasonKind === 'aborted' || reasonKind === 'blocked' || reasonKind === 'interrupted') {
          const isTracked =
            Boolean(this.waitGuard?.hasAwaitingSession(sess.id)) ||
            Boolean(this.store.findDispatchedSession(sess.id)?.record.awaitingReport) ||
            this.runningSessions.has(sess.id) ||
            this.childActivityTracker.hasBlockingActivity(sess.id);
          if (isTracked) {
            const errMsg =
              typeof reasonObj?.error?.message === 'string' && reasonObj.error.message
                ? reasonObj.error.message
                : reasonKind === 'aborted' || reasonKind === 'interrupted'
                  ? '任务已中止'
                  : reasonKind === 'blocked'
                    ? '任务被阻断终止'
                    : '任务执行异常结束';
            this.cancelPendingSettle(sess.id);
            this.runningSessions.delete(sess.id);
            this.pausedSessions.delete(sess.id);
            this.completedSessions.delete(sess.id);
            this.sessionTimers.onError(sess.id, ev.time);
            this.errorSessions.set(sess.id, errMsg);
            this.noteTaskFailureSignal(sess.id, errMsg);
            void this.notifyDispatchedWorkerSettled(sess.id, errMsg);
            this.scheduleBroadcast();
          }
        }
      }

      if (ev.type === 'session/title' && sess.header?.origin !== 'subagent') {
        const nextTitle = typeof ev.data?.['title'] === 'string' ? ev.data['title'].trim() : '';
        const sourceKind = (ev.data?.['source'] as { readonly kind?: unknown } | undefined)?.kind;
        const evSeq = typeof ev.seq === 'number' ? ev.seq : undefined;
        if (
          this.recordRealSessionTitle(sess.id, nextTitle, {
            clearTaskTitleIfUserRenameSeq: sourceKind === 'user' ? evSeq : undefined
          })
        ) {
          this.scheduleBroadcast();
        }
        return;
      }

      if (sess.header?.origin === 'side' || sess.header?.origin === 'subagent') return;
      if (ev.type === 'turn/start') {
        // A new turn begins: old completion/read acknowledgement must not
        // suppress the next genuinely new result.
        const target = this.resolveTruncationTarget(sess.id);
        // An explicit new turn lifts the PM stop freeze (the session is no longer stopped).
        if (target) {
          this.store.clearSessionStoppedByPm(target.archiveId, sess.id);
        }
        this.truncationGovernor.onTurnStart(target?.archiveId, sess.id);
        this.childActivityTracker.onParentTurnStart(sess.id);
        this.cancelPendingSettle(sess.id);
        this.cancelTurnEndIdleCheck(sess.id);
        this.errorSessions.delete(sess.id);
        this.completedSessions.delete(sess.id);
        this.pausedSessions.delete(sess.id);
        this.sessionTimers.onTurnStart(sess.id, ev.time);
        this.clearReadFlagForSession(sess.id);
        this.scheduleBroadcast();
        return;
      }
      if (ev.type === 'turn/end') {
        const turn = Number(ev.data?.['turn']);
        if (Number.isFinite(turn) && turn >= 0) {
          this.completedTurns.set(sess.id, Math.max(this.completedTurns.get(sess.id) ?? 0, Math.floor(turn)));
        }
        this.pausedSessions.delete(sess.id);
        if (
          !this.childActivityTracker.hasBlockingActivity(sess.id) &&
          !this.truncationGovernor.isContinuing(sess.id)
        ) {
          this.sessionTimers.onTurnEnd(sess.id, ev.time);
          if (!this.errorSessions.has(sess.id) && !this.truncationGovernor.isBlockedByTruncation(sess.id)) {
            this.scheduleTurnEndIdleCheck(sess.id);
          }
        }
        // Do not clear the read flag here: turn/end may be delivered just
        // after the user acknowledged this very turn. The snapshot compares
        // completedTurn against the persisted read turn instead, so only a
        // genuinely newer turn hides the read acknowledgement.
        this.scheduleBroadcast();
        return;
      }
      if (ev.type && (/worktree\/(entered|created)$/.test(ev.type) || ev.type === 'workspace-root/change')) {
        const data = ev.data as
          | { readonly path?: unknown; readonly cwd?: unknown; readonly branch?: unknown }
          | undefined;
        this.recordSessionWorktree(
          sess.id,
          typeof data?.path === 'string'
            ? data.path
            : typeof data?.cwd === 'string'
              ? data.cwd
              : undefined,
          typeof data?.branch === 'string' ? data.branch : undefined
        );
        return;
      }
      if (ev.type !== 'user/message') return;
      const userSrcKind = typeof (ev.data?.['source'] as { readonly kind?: unknown } | undefined)?.kind === 'string'
        ? String((ev.data?.['source'] as { readonly kind?: unknown }).kind)
        : undefined;
      if (
        userSrcKind !== 'subagent-settled' &&
        userSrcKind !== 'agent-message' &&
        !isAutoContinueUserEvent(ev)
      ) {
        this.childActivityTracker.onNewUserTask(sess.id);
      }
      const rawUserText = extractRawUserMessageText(ev);
      const userTarget = this.resolveTruncationTarget(sess.id);
      const clearedTrunc = this.truncationGovernor.onExternalFollowup(userTarget?.archiveId, sess.id, {
        ...(userSrcKind ? { sourceKind: userSrcKind } : {}),
        ...(rawUserText ? { text: rawUserText } : {})
      });
      // Detect genuine human direct-chat override on a worker/QA session bypassing PM:
      // immediately reopen task state, brake any pending settle/auto-merge, and flag user_direct.
      const pmEchoDeadline = this.pmDispatchedPendingEcho.get(sess.id);
      const isPmDispatchEcho = pmEchoDeadline !== undefined && Date.now() <= pmEchoDeadline;
      if (pmEchoDeadline !== undefined) {
        this.pmDispatchedPendingEcho.delete(sess.id);
      }
      const isGenuineHumanDirectOnWorker =
        !isPmDispatchEcho &&
        Boolean(userTarget && userTarget.kind !== 'pm') &&
        userSrcKind !== 'pixel-pm-worker-settled' &&
        userSrcKind !== 'pixel-pm-bridge-context' &&
        userSrcKind !== 'subagent-settled' &&
        userSrcKind !== 'agent-message' &&
        !isAutoContinueUserEvent(ev);
      if (isGenuineHumanDirectOnWorker && userTarget) {
        this.userDirectSessions.add(sess.id);
        if (userTarget.kind === 'qa') {
          this.restoreQuickQaCardIfNeeded(userTarget.archiveId, sess.id);
        }
        this.cancelPendingSettle(sess.id);
        this.cancelTurnEndIdleCheck(sess.id);
        this.completedSessions.delete(sess.id);
        const directMeta = this.store.getMetaByArchiveId(userTarget.archiveId);
        const isTrackedByPm = Boolean(
          directMeta?.dispatchedSessions?.[sess.id] ||
            directMeta?.dispatchedSessionIds?.includes(sess.id) ||
            (directMeta && this.store.isQuickQaSession(directMeta, sess.id))
        );
        if (isTrackedByPm) {
          const directUserSeq = typeof ev.seq === 'number' ? ev.seq : undefined;
          const directTitle = this.resolveSessionTitle(sess.id, { archiveId: userTarget.archiveId, meta: directMeta });
          this.store.markDispatchedSessionDirectFollowup(userTarget.archiveId, sess.id, directTitle, directUserSeq);
        }
        this.userDirectOverrideHandler?.({ archiveId: userTarget.archiveId, sessionId: sess.id });
      }
      // Any explicit user follow-up / manual continuation immediately invalidates prior terminal error state
      // so stale retry buttons disappear even before DSH emits `turn/start`.
      const clearedError = this.errorSessions.delete(sess.id);
      if (clearedTrunc || clearedError || isGenuineHumanDirectOnWorker) {
        this.scheduleBroadcast();
      }
      const text = extractTextFromUserEvent(ev);
      if (!text) return;
      // Engine-dispatched follow-ups (conflict closure, gate fixups, PM instructions) continue the
      // same task: a PM-tracked desk keeps its original title and never gets a prompt-derived one.
      if (isPmDispatchEcho || this.hasStableTaskTitle(sess.id)) {
        if (this.currentTaskTitles.delete(sess.id)) {
          this.scheduleBroadcast();
        }
        return;
      }
      // The event already carries the prompt text. Generate the title from it
      // directly instead of re-reading the whole session log from a snapshot.
      const userSeq = typeof ev.seq === 'number' ? ev.seq : 0;
      const previous = this.lastHumanPrompt.get(sess.id)?.text;
      this.lastHumanPrompt.set(sess.id, { text, seq: userSeq });
      this.recordPromptSummary(sess.id, text);
      if (previous !== undefined) this.previousHumanPrompt.set(sess.id, previous);
      if (!this.sessionTitles.has(sess.id) && !this.currentTaskTitles.has(sess.id)) {
        this.scheduleBroadcast();
      }
      void this.generateTaskTitleFromPrompt(sess.id, text, userSeq, previous);
    });

    on('agent/inbox/claimed', (payload) => {
      if (!this.waitGuard) return;
      const p = payload as
        | { readonly agent?: { readonly id?: string }; readonly message?: Record<string, unknown>; readonly turn?: number }
        | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      const pmMeta = this.store.findMetaByPmSessionId(sid);
      if (!pmMeta) return;
      const trigger = classifyPmMessageTrigger(p?.message);
      this.waitGuard.onPmTurnStart(pmMeta.archiveId, sid, {
        ...(typeof p?.turn === 'number' ? { turnId: p.turn } : {}),
        trigger
      });
    });

    on('agent/disposed', (payload) => {
      const p = payload as { readonly agent?: { readonly id?: string } } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      const hadRunning = this.runningSessions.delete(sid);
      const hadPaused = this.pausedSessions.delete(sid);
      if (this.waitGuard) {
        const pmMeta = this.store.findMetaByPmSessionId(sid);
        if (pmMeta) {
          this.waitGuard.onPmTurnEnd(pmMeta.archiveId, sid, 'agent_disposed');
        }
      }
      if (hadRunning || hadPaused) {
        this.scheduleBroadcast();
      }
    });

    on('api-session/added', (raw) => {
      const summary = raw as HostSessionSummary | undefined;
      const sid = summary?.sessionId ?? summary?.id;
      if (!sid) return;
      if (summary?.origin === 'subagent') {
        const parentId = summary.parentSession ?? summary.parentSessionId;
        if (parentId) {
          this.childActivityTracker.recordParentLink(sid, parentId);
        }
        return;
      }
      this.captureSessionHistoryById(sid);
      const summaryTitle = extractTitleFromSessionSummary(summary);
      if (summaryTitle) this.recordRealSessionTitle(sid, summaryTitle);
      const summaryPrompt = extractFirstPromptFromSessionSummary(summary);
      if (summaryPrompt) this.recordPromptSummary(sid, summaryPrompt);
      const live = this.ctx.get<HostSessionsService>('sessions')?.get(sid);
      if (live) this.captureLiveSessionTitle(live);
      if (summary?.running) {
        this.runningSessions.add(sid);
        this.rehydrateSessionTimer(sid, true);
      }
      if (summary?.updatedAt) this.sessionUpdatedAt.set(sid, summary.updatedAt);
      if (summary?.createdAt) this.sessionCreatedAt.set(sid, summary.createdAt);
      if (summary?.archived) this.archivedSessions.add(sid);
      else if (summary?.archived === false) this.archivedSessions.delete(sid);
      if (summary?.pinned) this.pinnedSessions.add(sid);
      else if (summary?.pinned === false) this.pinnedSessions.delete(sid);
      if (summary?.blank) this.blankSessions.add(sid);
      else if (summary?.blank === false) this.blankSessions.delete(sid);
      if (!this.sessionTitles.has(sid) && !summary?.blank) {
        this.titleQueryAttempted.delete(sid);
        void this.hydrateMissingSessionTitles([sid]);
      }
      this.scheduleBroadcast();
    });

    on('api-session/removed', (sid) => {
      if (typeof sid !== 'string') return;
      this.cancelPendingSettle(sid);
      this.runningSessions.delete(sid);
      this.pausedSessions.delete(sid);
      this.errorSessions.delete(sid);
      this.retryingSessions.delete(sid);
      this.completedSessions.delete(sid);
      this.sessionTimers.delete(sid);
      this.childActivityTracker.clearSession(sid);
      this.sessionTitles.delete(sid);
      this.currentTaskTitles.delete(sid);
      this.taskTitleAttemptedSeq.delete(sid);
      this.taskTitleInflight.delete(sid);
      this.sessionCreatedAt.delete(sid);
      this.sessionUpdatedAt.delete(sid);
      this.quickQaViewedAt.delete(sid);
      this.lastHumanPrompt.delete(sid);
      this.firstHumanPrompt.delete(sid);
      this.previousHumanPrompt.delete(sid);
      this.titleTailReadAttempted.delete(sid);
      this.titleQueryAttempted.delete(sid);
      this.titleQueryInflight.delete(sid);
      this.sessionWorktreeHistory.delete(sid);
      this.completedTurns.delete(sid);
      this.dshReadStates.delete(sid);
      this.dshSyncRepairAttempted.delete(sid);
      this.archivedSessions.delete(sid);
      this.pinnedSessions.delete(sid);
      this.blankSessions.delete(sid);
      this.reportingSessions.delete(sid);
      this.settledEventsCache.delete(sid);
      this.settledEventsInflight.delete(sid);
      this.contextGovernor.clearSessionObservation(sid);
      const removedTarget = this.resolveTruncationTarget(sid);
      this.truncationGovernor.clearSession(removedTarget?.archiveId, sid);
      this.waitGuard?.unlockSession(sid, 'session_removed');
      this.worktreeOrchestrator.invalidateSessionWorktreeCache(sid);
      this.scheduleBroadcast();
    });

    on('api-session/status', (sid, running) => {
      if (typeof sid !== 'string') return;
      const liveSess = this.ctx.get<HostSessionsService>('sessions')?.get(sid);
      if (liveSess?.header?.origin === 'subagent') {
        if (!running) this.runningSessions.delete(sid);
        return;
      }
      const wasRunning = this.runningSessions.has(sid);
      if (running) {
        this.cancelPendingSettle(sid);
        this.runningSessions.add(sid);
        this.childActivityTracker.onParentTurnStart(sid);
        this.captureSessionHistoryById(sid);
        this.errorSessions.delete(sid);
        this.completedSessions.delete(sid);
        if (!this.pausedSessions.has(sid)) {
          this.sessionTimers.onRunningObserved(sid);
        }
        this.clearReadFlagForSession(sid);
        void this.refreshCurrentTaskTitle(sid);
        this.scheduleBroadcast();
      } else {
        this.handleParentIdleTransition(sid, wasRunning, { allowNotifyWithoutWasRunning: true });
      }
    });

    on('api-session/activity', (sid, updatedAt) => {
      if (typeof sid !== 'string') return;
      const nowMs = typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : Date.now();
      this.sessionUpdatedAt.set(sid, nowMs);
      this.blankSessions.delete(sid);
      this.contextGovernor.recordUserTouch(sid, nowMs);
      const pmMeta = this.store.findMetaByPmSessionId(sid);
      if (pmMeta) {
        this.pmSessionGovernor?.recordUserMessage(pmMeta.archiveId, nowMs);
        this.archiveGovernor.recordUserMessage(pmMeta.archiveId, nowMs);
      } else {
        const archiveId = this.resolveArchiveIdForSession(sid);
        if (archiveId) {
          this.archiveGovernor.recordUserMessage(archiveId, nowMs);
          this.archiveGovernor.recordSessionTouch(archiveId, sid, nowMs);
        }
      }
      this.scheduleActivityBroadcast();
    });

    // Observe DSH compaction summary errors (waterfall: always delegate to next())
    try {
      disposers.push(
        this.ctx.on('compaction/summary-error', (rawPayload: unknown, rawNext: unknown) => {
          const p = rawPayload as { readonly session?: { readonly id?: string } } | undefined;
          const sid = p?.session?.id;
          if (sid) {
            this.contextGovernor.recordCompactionFailure(sid);
            this.pmSessionGovernor?.recordCompactionFailure(sid);
          }
          return typeof rawNext === 'function' ? (rawNext as () => boolean)() : false;
        })
      );
    } catch {
      // Optional event
    }

    // Track workspace archive / unarchive transitions in local sets & register native DSH hooks (G-08)
    on('workspace/session-archived', (rawReq) => {
      const sids = extractRequestSessionIds(rawReq);
      for (const sid of sids) {
        this.archivedSessions.add(sid);
        this.pinnedSessions.delete(sid);
        this.sessionTimers.delete(sid);
        this.childActivityTracker.clearSession(sid);
      }
      if (sids.length > 0) this.scheduleBroadcast();
    });
    on('workspace/session-unarchiving', (rawReq) => {
      const sid = (rawReq as { readonly sessionId?: string } | undefined)?.sessionId;
      if (!sid) return;
      this.archivedSessions.delete(sid);
      this.titleQueryAttempted.delete(sid);
      if (!this.sessionTitles.has(sid)) {
        void this.hydrateMissingSessionTitles([sid]);
      }
      this.scheduleBroadcast();
    });
    disposers.push(this.archiveGovernor.registerNativeHooks(this.createWorkspaceStateProvider()));

    on('api-session/error', (sid, message) => {
      if (typeof sid !== 'string') return;
      const liveSess = this.ctx.get<HostSessionsService>('sessions')?.get(sid);
      if (liveSess?.header?.origin === 'subagent') {
        const errText = typeof message === 'string' && message ? message : '子 Agent 执行出错';
        this.childActivityTracker.onAgentError(sid, errText);
        return;
      }
      this.cancelPendingSettle(sid);
      this.runningSessions.delete(sid);
      this.pausedSessions.delete(sid);
      this.sessionTimers.onError(sid);
      const errText = typeof message === 'string' && message ? message : '执行出错';
      this.errorSessions.set(sid, errText);
      this.noteTaskFailureSignal(sid, errText);
      void this.notifyDispatchedWorkerSettled(sid, errText);
      this.scheduleBroadcast();
    });

    on('agent/paused', (payload) => {
      const p = payload as { agent?: { id?: string } } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      if (this.childActivityTracker.onAgentPaused(sid)) {
        return;
      }
      const liveSess = this.ctx.get<HostSessionsService>('sessions')?.get(sid);
      if (liveSess?.header?.origin === 'subagent') return;
      this.pausedSessions.add(sid);
      this.sessionTimers.onPaused(sid);
      this.scheduleBroadcast();
    });

    on('agent/resumed', (payload) => {
      const p = payload as { agent?: { id?: string } } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      if (this.childActivityTracker.onAgentResumed(sid)) {
        return;
      }
      const liveSess = this.ctx.get<HostSessionsService>('sessions')?.get(sid);
      if (liveSess?.header?.origin === 'subagent') return;
      this.pausedSessions.delete(sid);
      this.sessionTimers.onResumed(sid);
      this.scheduleBroadcast();
    });

    on('agent/created', (payload) => {
      const p = payload as { agent?: { id?: string } } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      const pmMeta = this.store.findMetaByPmSessionId(sid);
      if (!pmMeta) return;
      const liveSel = readLivePmModelSelection(this.ctx, pmMeta);
      this.syncPmModelSelectionToStore(pmMeta, sid, liveSel);
      this.scheduleBroadcast();
    });

    on('agent/status', (payload) => {
      const p = payload as { agent?: { id?: string }; status?: string } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      const liveSess = this.ctx.get<HostSessionsService>('sessions')?.get(sid);
      if (liveSess?.header?.origin === 'subagent') return;
      if (p?.status === 'running') {
        this.cancelPendingSettle(sid);
        const wasRunning = this.runningSessions.has(sid);
        const wasPaused = this.pausedSessions.delete(sid);
        this.runningSessions.add(sid);
        this.childActivityTracker.onParentTurnStart(sid);
        this.captureSessionHistoryById(sid);
        this.errorSessions.delete(sid);
        this.completedSessions.delete(sid);
        if (wasPaused) {
          this.sessionTimers.onResumed(sid);
        } else {
          this.sessionTimers.onRunningObserved(sid);
        }
        this.clearReadFlagForSession(sid);
        if (!wasRunning) {
          void this.refreshCurrentTaskTitle(sid);
        }
        this.scheduleBroadcast();
      } else if (p?.status === 'idle') {
        const wasRunning = this.runningSessions.has(sid);
        this.handleParentIdleTransition(sid, wasRunning, { allowNotifyWithoutWasRunning: false });
      }
    });

    on('agent/error', (payload) => {
      const p = payload as { agent?: { id?: string }; error?: unknown } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      const msg = p?.error instanceof Error ? p.error.message : String(p?.error ?? 'Agent 执行异常');
      const liveSess = this.ctx.get<HostSessionsService>('sessions')?.get(sid);
      if (liveSess?.header?.origin === 'subagent') {
        this.childActivityTracker.onAgentError(sid, msg);
        return;
      }
      this.cancelPendingSettle(sid);
      this.runningSessions.delete(sid);
      this.pausedSessions.delete(sid);
      this.sessionTimers.onError(sid);
      if (this.waitGuard) {
        const pmMeta = this.store.findMetaByPmSessionId(sid);
        if (pmMeta) {
          this.waitGuard.onPmTurnEnd(pmMeta.archiveId, sid, 'agent_error');
          this.pmTurnSettledHandler?.(pmMeta.archiveId, false);
        }
      }
      this.errorSessions.set(sid, msg);
      this.noteTaskFailureSignal(sid, msg);
      void this.notifyDispatchedWorkerSettled(sid, msg);
      this.scheduleBroadcast();
    });

    on('subagent/start', (info) => {
      if (!info || typeof info !== 'object') return;
      this.childActivityTracker.onSubagentStart(info as HostSubagentRunInfo);
    });

    on('subagent/end', (info) => {
      if (!info || typeof info !== 'object') return;
      this.childActivityTracker.onSubagentEnd(info as HostSubagentRunEndInfo);
    });

    on('worktree/session-changed', (payload) => {
      const p = payload as { sessionId?: string; session?: { id?: string } } | string | undefined;
      const sid = typeof p === 'string' ? p : p?.sessionId ?? p?.session?.id;
      this.worktreeOrchestrator.invalidateSessionWorktreeCache(sid);
      if (sid) {
        const live = this.ctx.get<HostSessionsService>('sessions')?.get(sid);
        if (live) this.captureSessionWorktreeHistory(live);
      }
      this.scheduleBroadcast();
    });
    on('worktree/cleanup', () => {
      this.worktreeOrchestrator.invalidateSessionWorktreeCache();
      this.scheduleBroadcast();
    });
    on('workspace/session-archived', (req) => {
      if (this.waitGuard) {
        for (const sid of extractRequestSessionIds(req)) {
          this.waitGuard.unlockSession(sid, 'session_archived');
        }
      }
      this.scheduleBroadcast();
    });
    on('workspace/session-deleted', (req) => {
      for (const sid of extractRequestSessionIds(req)) {
        this.sessionTitles.delete(sid);
        this.firstHumanPrompt.delete(sid);
        this.titleQueryAttempted.delete(sid);
        this.childActivityTracker.clearSession(sid);
        const delTarget = this.resolveTruncationTarget(sid);
        this.truncationGovernor.clearSession(delTarget?.archiveId, sid);
        this.waitGuard?.unlockSession(sid, 'session_deleted');
      }
      this.scheduleBroadcast();
    });
    on('domain/changed', (raw) => {
      const change = raw as
        | {
            readonly domain?: unknown;
            readonly table?: unknown;
            readonly operation?: unknown;
            readonly key?: unknown;
          }
        | undefined;
      if (
        change?.domain === 'workspace' &&
        change.table === 'workspaces' &&
        change.operation === 'deleted' &&
        typeof change.key === 'string'
      ) {
        try {
          this.store.softUnbindWorkspace(change.key);
        } catch {
          // A failed local archive update must never break host durability event delivery.
        }
      }
      this.scheduleBroadcast();
    });
    on('llm/adapters-updated', () => {
      void this.refreshAvailableModels();
    });
    on('llm/models-updated', () => {
      void this.refreshAvailableModels();
    });

    // Subscribe to DSH Host `sessionStatus.follow(signal)` & `workspaceController.follow(signal)`
    // BEFORE initial hydration so already-read desks and DSH authoritative `archivedSessionIds` /
    // `pinnedSessionIds` are reconciled immediately on restart or hot reload.
    const dshReadAbort = new AbortController();
    disposers.push(() => dshReadAbort.abort());
    this.startDshSessionStatusFollow(dshReadAbort.signal);

    const dshWorkspaceAbort = new AbortController();
    disposers.push(() => dshWorkspaceAbort.abort());
    this.startDshWorkspaceFollow(dshWorkspaceAbort.signal);

    // Initial hydration from live sessions & live DSH model catalog
    this.liveHydrationReady = new Promise<void>((resolve) => {
      this.resolveLiveHydration = resolve;
    });
    void this.hydrateLiveSessions();
    void this.refreshAvailableModels();

    // WorktreeGC background lifecycle: delayed startup sweep + low-frequency idle sweep
    this.gcStartupTimer = setTimeout(() => {
      this.gcStartupTimer = null;
      this.scheduleWorktreeGc(false);
    }, 8_000);
    this.gcStartupTimer.unref?.();
    this.gcPeriodicTimer = setInterval(() => {
      this.scheduleWorktreeGc(false);
    }, 5 * 60_000);
    this.gcPeriodicTimer.unref?.();

    return () => {
      this.disposed = true;
      this.markLiveHydrationComplete();
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      if (this.activityEmitTimer) {
        clearTimeout(this.activityEmitTimer);
        this.activityEmitTimer = null;
      }
      if (this.gcStartupTimer) {
        clearTimeout(this.gcStartupTimer);
        this.gcStartupTimer = null;
      }
      if (this.gcPeriodicTimer) {
        clearInterval(this.gcPeriodicTimer);
        this.gcPeriodicTimer = null;
      }
      for (const timer of this.pendingSettleTimers.values()) {
        clearTimeout(timer);
      }
      this.pendingSettleTimers.clear();
      for (const timer of this.turnEndIdleCheckTimers.values()) {
        clearTimeout(timer);
      }
      this.turnEndIdleCheckTimers.clear();
      this.retryingSessions.clear();
      this.sessionTimers.clear();
      this.truncationGovernor.dispose();
      this.childActivityTracker.dispose();
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
    };
  }

  private syncPmModelSelectionToStore(
    pmMeta: PmMeta,
    sessionId: string,
    selection: ResolvedModelSelection | null
  ): boolean {
    if (!selection) return false;
    const nextLabel = formatModelLabel(selection);
    if (pmMeta.pmModelLabel === nextLabel && sameModelSelection(pmMeta.pmModelSelection, selection)) {
      return false;
    }
    try {
      this.store.setPmSessionId(pmMeta.archiveId, sessionId, nextLabel, selection);
      return true;
    } catch {
      return false;
    }
  }

  public async refreshAvailableModels(): Promise<AvailableModelOption[]> {
    if (this.refreshModelsInflight) return this.refreshModelsInflight;
    const job = (async () => {
      try {
        const next = await listAvailableModels(this.ctx);
        const changed = JSON.stringify(next) !== JSON.stringify(this.availableModels);
        this.availableModels = next;
        if (changed) {
          this.scheduleBroadcast();
        }
        return next;
      } catch {
        return this.availableModels;
      } finally {
        this.refreshModelsInflight = null;
      }
    })();
    this.refreshModelsInflight = job;
    return job;
  }

  /**
   * True for sessions PM dispatched (desk / Quick Q&A): their task title is owned by the PM
   * dispatch and must stay stable across engine follow-ups, conflict closure and gate fixups.
   */
  private hasStableTaskTitle(sessionId: string): boolean {
    return this.store.findDispatchedSession(sessionId) !== null;
  }

  private recordRealSessionTitle(
    sessionId: string,
    rawTitle: string | null | undefined,
    options?: { readonly clearTaskTitleIfUserRenameSeq?: number }
  ): boolean {
    const nextTitle = cleanRealSessionTitle(rawTitle);
    if (!nextTitle) return false;
    let changed = this.sessionTitles.get(sessionId) !== nextTitle;
    this.sessionTitles.set(sessionId, nextTitle);
    this.titleQueryAttempted.delete(sessionId);
    if (options?.clearTaskTitleIfUserRenameSeq !== undefined) {
      const curTask = this.currentTaskTitles.get(sessionId);
      if (curTask && options.clearTaskTitleIfUserRenameSeq > curTask.userSeq) {
        this.currentTaskTitles.delete(sessionId);
        changed = true;
      }
    }
    return changed;
  }

  private recordPromptSummary(sessionId: string, rawText: string | null | undefined): boolean {
    const summary = summarizePromptAsTempTitle(rawText);
    if (!summary) return false;
    if (this.firstHumanPrompt.has(sessionId)) return false;
    this.firstHumanPrompt.set(sessionId, summary);
    return true;
  }

  public rememberSessionTitle(sessionId: string, title: string): void {
    if (this.recordRealSessionTitle(sessionId, title)) {
      this.scheduleBroadcast();
    }
  }

  private captureLiveSessionTitle(liveSession: HostSession): boolean {
    let changed = false;
    try {
      const projectionsSvc = this.ctx.get<HostSessionProjectionsService>('sessionProjections');
      const res = projectionsSvc?.getProjections?.(liveSession, ['title', 'titleSnapshot', 'titleInput']);
      if (res && 'values' in res && res.values) {
        const projTitle = extractTitleFromProjectionValues(res.values);
        if (projTitle && this.recordRealSessionTitle(liveSession.id, projTitle)) {
          changed = true;
        }
        const projPrompt = extractFirstPromptFromProjectionValues(res.values);
        if (projPrompt && this.recordPromptSummary(liveSession.id, projPrompt)) {
          changed = true;
        }
      }
    } catch {
      // Optional service
    }
    if (!this.sessionTitles.has(liveSession.id) || !this.firstHumanPrompt.has(liveSession.id)) {
      try {
        const events = liveSession.snapshotEvents?.() ?? [];
        if (!this.sessionTitles.has(liveSession.id)) {
          for (let i = events.length - 1; i >= 0; i -= 1) {
            const ev = events[i];
            if (ev?.type === 'session/title') {
              const t = typeof ev.data?.['title'] === 'string' ? ev.data['title'] : undefined;
              if (this.recordRealSessionTitle(liveSession.id, t)) {
                changed = true;
              }
              break;
            }
          }
        }
        if (!this.firstHumanPrompt.has(liveSession.id)) {
          for (const ev of events) {
            if (ev?.type === 'user/message') {
              const text = extractTextFromUserEvent(ev);
              if (text && this.recordPromptSummary(liveSession.id, text)) {
                changed = true;
                break;
              }
            }
          }
        }
      } catch {
        // Non-fatal
      }
    }
    return changed;
  }

  private async hydrateMissingSessionTitles(sessionIds: readonly string[]): Promise<void> {
    if (this.disposed) return;
    const sessionQuery = this.ctx.get<HostSessionQueryService>('sessionQuery');
    if (!sessionQuery || typeof sessionQuery.readTitleSnapshots !== 'function') return;
    const targets = [
      ...new Set(
        sessionIds.filter(
          (sid): sid is string =>
            Boolean(sid) &&
            !this.sessionTitles.has(sid) &&
            !this.blankSessions.has(sid) &&
            !this.titleQueryAttempted.has(sid) &&
            !this.titleQueryInflight.has(sid)
        )
      )
    ];
    if (targets.length === 0) return;
    for (const sid of targets) {
      this.titleQueryAttempted.add(sid);
      this.titleQueryInflight.add(sid);
    }
    try {
      const ac = new AbortController();
      const snaps = await sessionQuery.readTitleSnapshots(targets, ac.signal);
      if (this.disposed) return;
      let changed = false;
      for (const snap of snaps) {
        const sid = snap.sessionId ?? snap.header?.id;
        const title = snap.title?.title;
        if (sid && title && this.recordRealSessionTitle(sid, title)) {
          changed = true;
        }
      }
      if (changed) {
        this.scheduleBroadcast();
      }
    } catch {
      // Non-fatal
    } finally {
      for (const sid of targets) {
        this.titleQueryInflight.delete(sid);
      }
    }
  }

  public resolveSessionTitle(
    sessionId: string,
    options?: {
      readonly archiveId?: string;
      readonly meta?: PmMeta | null;
      readonly liveSession?: HostSession;
      readonly includeFallback?: boolean;
    }
  ): string {
    if (options?.liveSession && !this.sessionTitles.has(sessionId)) {
      this.captureLiveSessionTitle(options.liveSession);
    }
    const meta =
      options?.meta ??
      (options?.archiveId
        ? this.store.getMetaByArchiveId(options.archiveId)
        : this.store.findDispatchedSession(sessionId)?.meta ?? null);
    const dispatchedTitle =
      meta?.dispatchedSessions?.[sessionId]?.title ??
      (meta ? this.store.getStandingQuickQas(meta).find((q) => q.sessionId === sessionId)?.title : undefined) ??
      (meta?.quickQaSessionId === sessionId ? meta.quickQa?.title : undefined);
    const promptSummary = this.lastHumanPrompt.get(sessionId)?.text ?? this.firstHumanPrompt.get(sessionId);
    const currentTaskTitle = this.currentTaskTitles.get(sessionId)?.title;
    const sessionTitle = this.sessionTitles.get(sessionId);
    if (options?.includeFallback === false) {
      return (
        cleanRealSessionTitle(currentTaskTitle) ??
        cleanRealSessionTitle(sessionTitle) ??
        cleanRealSessionTitle(dispatchedTitle) ??
        summarizePromptAsTempTitle(promptSummary) ??
        ''
      );
    }
    return resolveTaskDisplayTitle({
      sessionId,
      currentTaskTitle,
      sessionTitle,
      dispatchedTitle,
      promptSummary
    });
  }

  private isNonDeskSessionInMeta(meta: PmMeta, sessionId: string): boolean {
    if (sessionId === meta.pmSessionId) return true;
    if (this.store.isQuickQaSession(meta, sessionId)) return true;
    if ((meta.previousPmSessionIds ?? []).includes(sessionId)) return true;
    if ((meta.archivedPmSessions ?? []).includes(sessionId)) return true;
    const live = this.ctx.get<HostSessionsService>('sessions')?.get(sessionId);
    if (
      live?.header?.parentSession ||
      live?.header?.origin === 'subagent' ||
      live?.header?.origin === 'side'
    ) {
      return true;
    }
    return false;
  }

  private reconcileDshReadState(state: HostSessionReadState, isBaseline: boolean): boolean {
    const sid = state.sessionId;
    if (!sid) return false;
    const prevState = this.dshReadStates.get(sid);
    this.dshReadStates.set(sid, state);

    const completedTurn =
      typeof state.completedTurn === 'number' && Number.isFinite(state.completedTurn) && state.completedTurn >= 0
        ? Math.floor(state.completedTurn)
        : 0;
    const readTurn =
      typeof state.readTurn === 'number' && Number.isFinite(state.readTurn) && state.readTurn >= 0
        ? Math.floor(state.readTurn)
        : 0;

    if (completedTurn > 0) {
      this.completedTurns.set(sid, Math.max(this.completedTurns.get(sid) ?? 0, completedTurn));
    }

    const archiveId = this.resolveArchiveIdForSession(sid);
    if (!archiveId) return false;
    const meta = this.store.getMetaByArchiveId(archiveId);
    if (!meta) return false;
    const isQa = this.store.isQuickQaSession(meta, sid);
    if (!isQa && this.isNonDeskSessionInMeta(meta, sid)) return false;

    const isSessionBusy =
      this.runningSessions.has(sid) ||
      this.pausedSessions.has(sid) ||
      this.truncationGovernor.isContinuing(sid);
    if (isSessionBusy) return false;

    const isDshRead = completedTurn > 0 && readTurn >= completedTurn && !state.manualUnread;
    if (isDshRead) {
      const wasCompleted = !isQa && this.completedSessions.delete(sid);
      const wasDshUnread =
        prevState !== undefined && (prevState.completedTurn > prevState.readTurn || prevState.manualUnread);
      const ackTurn = Math.max(completedTurn, readTurn);
      const prevReadTurn = meta.readCompletedSessionTurns?.[sid];
      const alreadyInRead = meta.readCompletedSessionIds.includes(sid);
      let changed = wasCompleted;
      if (!alreadyInRead || prevReadTurn === undefined || prevReadTurn < ackTurn) {
        this.store.markSessionCompletedRead(archiveId, sid, ackTurn);
        changed = true;
      }
      if (this.clearPmFeedbackEventsForSession(archiveId, sid)) {
        changed = true;
      }
      // On live transitions from unread -> read (e.g., user viewed the session in workbench
      // or native DSH), record acknowledgedAt so seated desks stay quietly seated for 20m.
      // Standing Quick QAs use their own idle TTL and never enter desk standby.
      if (!isQa && !isBaseline && (wasCompleted || (wasDshUnread && !alreadyInRead))) {
        this.archiveGovernor.recordSessionAcknowledged(archiveId, sid);
        changed = true;
      }
      return changed;
    }

    const isDshUnread = completedTurn > readTurn || state.manualUnread;
    if (!isDshUnread) return false;

    const inPersistedRead = meta.readCompletedSessionIds.includes(sid);
    const persistedReadTurn = meta.readCompletedSessionTurns?.[sid];
    if (inPersistedRead) {
      if (persistedReadTurn !== undefined && completedTurn > persistedReadTurn) {
        // A genuinely newer turn completed after the acknowledged turn.
        this.store.clearSessionCompletedRead(archiveId, sid);
        if (
          !isQa &&
          !this.errorSessions.has(sid) &&
          !this.archivedSessions.has(sid) &&
          !this.blankSessions.has(sid)
        ) {
          this.completedSessions.add(sid);
        }
        return true;
      }
      // Plugin persisted read is authoritative for this turn (e.g., DSH mark previously failed
      // or baseline lagged). Never resurrect unread; best-effort repair DSH once per turn.
      this.completedSessions.delete(sid);
      const clearedFeedback = this.clearPmFeedbackEventsForSession(archiveId, sid);
      if (completedTurn > 0 && this.dshSyncRepairAttempted.get(sid) !== completedTurn) {
        this.dshSyncRepairAttempted.set(sid, completedTurn);
        const sessionStatus = this.ctx.get<HostSessionStatusService>('sessionStatus');
        if (sessionStatus && typeof sessionStatus.mark === 'function') {
          void sessionStatus
            .mark(sid, { type: 'read', throughTurn: completedTurn })
            .catch(() => undefined);
        }
      }
      return clearedFeedback;
    }

    return false;
  }

  private startDshSessionStatusFollow(signal: AbortSignal): void {
    const sessionStatus = this.ctx.get<HostSessionStatusService>('sessionStatus');
    if (!sessionStatus || typeof sessionStatus.follow !== 'function') {
      this.dshReadBaselineReceived = false;
      this.dshReadBaselineReady = Promise.resolve();
      return;
    }
    this.dshReadBaselineReceived = false;
    let resolveBaseline!: () => void;
    let resolved = false;
    const finishBaseline = (): void => {
      if (resolved) return;
      resolved = true;
      resolveBaseline();
    };
    this.dshReadBaselineReady = new Promise<void>((resolve) => {
      resolveBaseline = resolve;
    });
    const baselineTimeout = setTimeout(finishBaseline, 500);
    baselineTimeout.unref?.();
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(baselineTimeout);
        finishBaseline();
      },
      { once: true }
    );

    void (async () => {
      try {
        for await (const frame of sessionStatus.follow!(signal)) {
          if (this.disposed || signal.aborted) break;
          if (!frame || typeof frame !== 'object') continue;
          if (frame.type === 'baseline') {
            this.dshReadBaselineReceived = true;
            let changed = false;
            for (const item of frame.items ?? []) {
              if (this.reconcileDshReadState(item, true)) {
                changed = true;
              }
            }
            clearTimeout(baselineTimeout);
            finishBaseline();
            if (changed) this.scheduleBroadcast();
          } else if (frame.type === 'changed' && frame.state) {
            if (this.reconcileDshReadState(frame.state, false)) {
              this.scheduleBroadcast();
            }
          }
        }
      } catch {
        // Stream ended or aborted during plugin reload / shutdown.
      } finally {
        clearTimeout(baselineTimeout);
        finishBaseline();
      }
    })();
  }

  private replaceStringSet(target: Set<string>, nextIds: readonly string[] | undefined): boolean {
    if (!Array.isArray(nextIds)) return false;
    let changed = nextIds.length !== target.size;
    if (!changed) {
      for (const id of nextIds) {
        if (!target.has(id)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return false;
    target.clear();
    for (const id of nextIds) {
      if (typeof id === 'string' && id) target.add(id);
    }
    return true;
  }

  private startDshWorkspaceFollow(signal: AbortSignal): void {
    const workspaceController = this.ctx.get<HostWorkspaceControllerService>('workspaceController');
    if (!workspaceController || typeof workspaceController.follow !== 'function') {
      this.dshWorkspaceBaselineReady = Promise.resolve();
      return;
    }
    let resolveBaseline!: () => void;
    let resolved = false;
    const finishBaseline = (): void => {
      if (resolved) return;
      resolved = true;
      resolveBaseline();
    };
    this.dshWorkspaceBaselineReady = new Promise<void>((resolve) => {
      resolveBaseline = resolve;
    });
    const baselineTimeout = setTimeout(finishBaseline, 1_500);
    baselineTimeout.unref?.();
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(baselineTimeout);
        finishBaseline();
      },
      { once: true }
    );

    void (async () => {
      try {
        for await (const frame of workspaceController.follow!(signal)) {
          if (this.disposed || signal.aborted) break;
          if (!frame || typeof frame !== 'object') continue;
          if (frame.type === 'baseline' || frame.type === 'replace') {
            this.dshWorkspaceBaselineReceived = true;
            const val = 'value' in frame ? frame.value : undefined;
            const arcChanged = this.replaceStringSet(this.archivedSessions, val?.archivedSessionIds);
            const pinChanged = this.replaceStringSet(this.pinnedSessions, val?.pinnedSessionIds);
            clearTimeout(baselineTimeout);
            finishBaseline();
            if (arcChanged || pinChanged || frame.type === 'baseline') {
              this.scheduleBroadcast();
            }
          } else if (frame.type === 'archived' && 'archivedSessionIds' in frame) {
            this.dshWorkspaceBaselineReceived = true;
            if (this.replaceStringSet(this.archivedSessions, frame.archivedSessionIds)) {
              this.scheduleBroadcast();
            }
          } else if (frame.type === 'pinned' && 'pinnedSessionIds' in frame) {
            if (this.replaceStringSet(this.pinnedSessions, frame.pinnedSessionIds)) {
              this.scheduleBroadcast();
            }
          }
        }
      } catch {
        // Stream ended or aborted during plugin reload / shutdown.
      } finally {
        clearTimeout(baselineTimeout);
        finishBaseline();
      }
    })();
  }

  private seedArchivedSessionsFromWorkspaceStorageFallback(): void {
    const fallbackIds = this.store.readDshArchivedSessionIdsFallback();
    if (fallbackIds.length === 0) return;
    let added = false;
    for (const sid of fallbackIds) {
      if (!this.archivedSessions.has(sid)) {
        this.archivedSessions.add(sid);
        added = true;
      }
    }
    if (added) {
      this.scheduleBroadcast();
    }
  }

  private markLiveHydrationComplete(): void {
    const resolve = this.resolveLiveHydration;
    this.resolveLiveHydration = null;
    resolve?.();
  }

  public async waitForLiveHydration(timeoutMs = 2_500): Promise<void> {
    if (!this.resolveLiveHydration) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        this.liveHydrationReady,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async hydrateLiveSessions(): Promise<void> {
    // Wait briefly for DSH's authoritative reading & workspace baselines so already-read desks
    // and DSH's authoritative `archivedSessionIds` / `pinnedSessionIds` are reconciled first.
    try {
      await Promise.all([this.dshReadBaselineReady, this.dshWorkspaceBaselineReady]);
      if (this.disposed) return;
      if (!this.dshWorkspaceBaselineReceived) {
        this.seedArchivedSessionsFromWorkspaceStorageFallback();
      }

      // Rebuild worktree ownership & titles from live (in-memory) session logs before any
      // await so the first snapshot after a hot reload already knows about a
      // running session that switched worktrees / edits an older branch or has a live title.
      const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
      for (const liveSession of sessionsSvc?.list() ?? []) {
        this.captureSessionWorktreeHistory(liveSession);
        this.captureLiveSessionTitle(liveSession);
        const livePmMeta = this.store.findMetaByPmSessionId(liveSession.id);
        if (livePmMeta) {
          this.syncPmModelSelectionToStore(livePmMeta, liveSession.id, readLivePmModelSelection(this.ctx, livePmMeta));
        }
      }
      const controller = this.ctx.get<HostSessionControllerService>('sessionController');
      let hydratedSummaries: readonly HostSessionSummary[] = [];

      if (controller) {
        try {
          const ac = new AbortController();
          const raw = await controller.list({}, ac.signal);
          const list: readonly HostSessionSummary[] = Array.isArray(raw)
            ? raw
            : (
                raw as
                  | {
                      readonly items?: readonly HostSessionSummary[];
                      readonly sessions?: readonly HostSessionSummary[];
                    }
                  | undefined
              )?.items ??
              (raw as { readonly sessions?: readonly HostSessionSummary[] } | undefined)?.sessions ??
              [];
          hydratedSummaries = list;
          const summaryById = new Map<string, HostSessionSummary>();
          for (const item of list) {
            const sid = item.sessionId ?? item.id;
            if (!sid) continue;
            summaryById.set(sid, item);
            if (item.origin === 'subagent') {
              const parentId = item.parentSession ?? item.parentSessionId;
              if (parentId) this.childActivityTracker.recordParentLink(sid, parentId);
              continue;
            }
            const itemTitle = extractTitleFromSessionSummary(item);
            if (itemTitle) this.recordRealSessionTitle(sid, itemTitle);
            const itemPrompt = extractFirstPromptFromSessionSummary(item);
            if (itemPrompt) this.recordPromptSummary(sid, itemPrompt);
            const liveAgentForItem = this.ctx.get<HostAgentsService>('agents')?.get(sid);
            if (item.running && liveAgentForItem?.status !== 'idle') {
              this.runningSessions.add(sid);
              this.rehydrateSessionTimer(sid, true);
            }
            if (item.updatedAt) this.sessionUpdatedAt.set(sid, item.updatedAt);
            if (item.createdAt) this.sessionCreatedAt.set(sid, item.createdAt);
            if (item.archived) this.archivedSessions.add(sid);
            if (item.pinned) this.pinnedSessions.add(sid);
            if (item.blank) this.blankSessions.add(sid);
            const itemModelSel = extractModelSelectionFromProjectionValue(item.projections?.values?.['modelSelection']);
            if (itemModelSel) {
              const pmMetaForItem = this.store.findMetaByPmSessionId(sid);
              if (pmMetaForItem) {
                this.syncPmModelSelectionToStore(pmMetaForItem, sid, itemModelSel);
              }
            }
          }
          // Archived session set is now hydrated from DSH; unblock startup archive sweeps immediately.
          this.markLiveHydrationComplete();

          // Hydrate live subagents & background jobs BEFORE deciding which dispatched desks are completed,
          // so hot-reloads or restarts never mis-mark a parent with active children as completed.
          this.childActivityTracker.hydrateFromLiveRuntime(list);

          // Restore unread seated desks from persisted dispatch records so an in-place QA promotion
          // (or any dispatched desk) survives a host/plugin restart even after runtime state is lost.
          const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
          const candidateDescendantRoots: string[] = [];
          if (wsReg) {
            for (const meta of this.store.listAllMetas()) {
              if (!meta.workspaceId || !meta.dispatchedSessions) continue;
              const ws = wsReg.get(meta.workspaceId);
              if (!ws) continue;
              const wsSids = new Set(ws.sessionIds);
              const readSet = new Set(meta.readCompletedSessionIds);
              for (const [sid, record] of Object.entries(meta.dispatchedSessions)) {
                if (!wsSids.has(sid)) continue;
                if (record.awaitingReport) candidateDescendantRoots.push(sid);
                if (record.kind !== 'desk') continue;
                if (
                  this.runningSessions.has(sid) ||
                  this.childActivityTracker.hasBlockingActivity(sid) ||
                  this.truncationGovernor.isTruncated(sid)
                ) {
                  continue;
                }
                const summary = summaryById.get(sid);
                if (!summary || summary.blank || summary.archived) continue;
                const dshState = this.dshReadStates.get(sid);
                const persistedReadTurn = meta.readCompletedSessionTurns?.[sid];
                const isPersistedRead =
                  readSet.has(sid) &&
                  (persistedReadTurn === undefined ||
                    !dshState ||
                    dshState.completedTurn <= persistedReadTurn);
                if (isPersistedRead) continue;
                if (
                  dshState &&
                  dshState.completedTurn > 0 &&
                  dshState.readTurn >= dshState.completedTurn &&
                  !dshState.manualUnread
                ) {
                  // DSH's authoritative reading state already marks this session as read:
                  // persist into plugin meta and never resurrect as unread.
                  this.store.markSessionCompletedRead(
                    meta.archiveId,
                    sid,
                    Math.max(Math.floor(dshState.completedTurn), Math.floor(dshState.readTurn))
                  );
                  this.clearPmFeedbackEventsForSession(meta.archiveId, sid);
                  continue;
                }
                if (this.dshReadBaselineReceived && !dshState) {
                  // Complete DSH baseline has no unread record for this session; never resurrect
                  // already-settled or previously acknowledged desks as unread.
                  if (record.awaitingReport === false || Boolean(meta.sessionLifecycles?.[sid]?.acknowledgedAt)) {
                    continue;
                  }
                }
                this.completedSessions.add(sid);
              }
            }
          }
          // Async non-blocking reconciliation against DSH `subagents.listDescendants` for external children / dead persisted entries
          void this.childActivityTracker.reconcileRootsWithSubagentsService(candidateDescendantRoots);
        } catch {
          // Non-fatal during boot
          this.childActivityTracker.hydrateFromLiveRuntime([]);
        }
      } else {
        this.childActivityTracker.hydrateFromLiveRuntime([]);
        void this.childActivityTracker.reconcileRootsWithSubagentsService([]);
      }
      this.markLiveHydrationComplete();

      // Hydrate titles for historical PM sessions (previousPmSessionIds) and any currently active /
      // seated / dispatched non-archived sessions still missing from sessionTitles (bounded set;
      // never bulk-scans cold archived sessions).
      const allMetas = this.store.listAllMetas();
      const candidateTitleIds: string[] = [];
      for (const meta of allMetas) {
        for (const prevPm of meta.previousPmSessionIds ?? []) {
          if (prevPm) candidateTitleIds.push(prevPm);
        }
        for (const archivedPm of (meta.archivedPmSessions ?? []).slice(-12)) {
          if (archivedPm) candidateTitleIds.push(archivedPm);
        }
        if (meta.unboundAt !== null || meta.mergedIntoArchiveId) continue;
        for (const card of meta.readyWorktrees) {
          if (card.status === 'pending' && card.sourceSessionId) {
            candidateTitleIds.push(card.sourceSessionId);
          }
        }
        for (const [sid, lc] of Object.entries(meta.sessionLifecycles ?? {})) {
          if (!lc.archivedAt) candidateTitleIds.push(sid);
        }
        for (const sid of Object.keys(meta.dispatchedSessions ?? {})) {
          if (!this.archivedSessions.has(sid)) candidateTitleIds.push(sid);
        }
      }
      for (const sid of this.runningSessions) candidateTitleIds.push(sid);
      for (const sid of this.completedSessions) candidateTitleIds.push(sid);
      await this.hydrateMissingSessionTitles(candidateTitleIds);

      if (this.disposed) return;
      await this.reconcileSessionLifecyclesAsync({
        trigger: 'startup',
        controllerList: hydratedSummaries
      }).catch(() => undefined);
      if (this.disposed) return;
      this.waitGuard?.reconcileFromStore((sid) => this.isSessionLiveRunning(sid));
      this.scheduleBroadcast();
    } finally {
      this.markLiveHydrationComplete();
    }
  }

  private clearReadFlagForSession(sessionId: string): void {
    if (this.disposed) return;
    this.dshSyncRepairAttempted.delete(sessionId);
    this.clearPmFeedbackEventsBySessionId(sessionId);
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const ws = wsReg?.resolveBySession(sessionId);
    if (!ws) return;
    const meta = this.store.findMetaByWorkspaceId(ws.id);
    if (meta) {
      this.store.clearSessionCompletedRead(meta.archiveId, sessionId);
    }
  }

  private recordSessionWorktree(sessionId: string, worktreePath?: string, branch?: string): void {
    if (!sessionId || (!worktreePath && !branch)) return;
    let entry = this.sessionWorktreeHistory.get(sessionId);
    if (!entry) {
      entry = { branches: new Set<string>(), paths: new Set<string>() };
      this.sessionWorktreeHistory.set(sessionId, entry);
    }
    const resolvedBranch = branch ?? derivePmBranchFromWorktreePath(worktreePath);
    if (resolvedBranch) entry.branches.add(resolvedBranch);
    if (worktreePath) entry.paths.add(normalizeFsPath(worktreePath));
  }

  private rehydrateSessionTimer(sessionId: string, isActive: boolean, nowMs = Date.now()): void {
    const live = this.ctx.get<HostSessionsService>('sessions')?.get(sessionId);
    let events: readonly HostSessionEvent[] = [];
    if (live && typeof live.snapshotEvents === 'function') {
      try {
        events = live.snapshotEvents();
      } catch {
        events = [];
      }
    }
    const dispatchedAtIso = this.store.findDispatchedSession(sessionId)?.record.dispatchedAt;
    const earliestChildStartMs = isActive
      ? this.childActivityTracker.getEarliestActiveRunStartMs(sessionId)
      : undefined;
    const liveAgentStatus = this.ctx.get<HostAgentsService>('agents')?.get(sessionId)?.status;
    const isPaused = this.pausedSessions.has(sessionId) || liveAgentStatus === 'paused';
    this.sessionTimers.rehydrateFromEvents(sessionId, events, isActive, {
      ...(dispatchedAtIso ? { dispatchedAtIso } : {}),
      ...(earliestChildStartMs !== undefined ? { fallbackStartMs: earliestChildStartMs } : {}),
      isPaused,
      nowMs
    });
  }

  private captureSessionHistoryById(sessionId: string): void {
    const live = this.ctx.get<HostSessionsService>('sessions')?.get(sessionId);
    if (live) this.captureSessionWorktreeHistory(live);
  }

  private captureSessionWorktreeHistory(session: HostSession): void {
    let events: readonly HostSessionEvent[] = [];
    try {
      events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : [];
    } catch {
      return;
    }
    const isActive = this.runningSessions.has(session.id) || this.pausedSessions.has(session.id);
    const dispatchedAtIso = this.store.findDispatchedSession(session.id)?.record.dispatchedAt;
    this.sessionTimers.rehydrateFromEvents(session.id, events, isActive, {
      ...(dispatchedAtIso ? { dispatchedAtIso } : {}),
      isPaused: this.pausedSessions.has(session.id)
    });
    const rehydrateTarget = this.resolveTruncationTarget(session.id);
    let rehydratedTruncBlocked = false;
    if (rehydrateTarget) {
      const prefs = this.store.resolveEffectivePreferences(rehydrateTarget.archiveId);
      const rehydratedTrunc = this.truncationGovernor.reconcileRehydratedSession(
        rehydrateTarget.archiveId,
        session.id,
        events,
        prefs.maxAutoContinuations ?? DEFAULT_MAX_AUTO_CONTINUATIONS
      );
      if (rehydratedTrunc && rehydratedTrunc.phase !== 'continuing' && rehydrateTarget.kind !== 'pm') {
        rehydratedTruncBlocked = true;
        this.completedSessions.delete(session.id);
        this.errorSessions.set(session.id, formatTruncationErrorMessage(rehydratedTrunc));
      }
    }
    if (!rehydratedTruncBlocked) {
      const latestFailure = inspectLatestDurableTurnFailure(events);
      if (isActive || !latestFailure.failed) {
        this.errorSessions.delete(session.id);
      }
    }
    for (const ev of events) {
      if (!ev.type) continue;
      if (ev.type === 'turn/end') {
        const turn = Number(ev.data?.['turn']);
        if (Number.isFinite(turn) && turn >= 0) {
          this.completedTurns.set(session.id, Math.max(this.completedTurns.get(session.id) ?? 0, Math.floor(turn)));
        }
        continue;
      }
      if (!/worktree\/(entered|created)$/.test(ev.type) && ev.type !== 'workspace-root/change') continue;
      const data = ev.data as
        | { readonly path?: unknown; readonly cwd?: unknown; readonly branch?: unknown }
        | undefined;
      const worktreePath =
        typeof data?.path === 'string'
          ? data.path
          : typeof data?.cwd === 'string'
            ? data.cwd
            : undefined;
      const branch = typeof data?.branch === 'string' ? data.branch : undefined;
      this.recordSessionWorktree(session.id, worktreePath, branch);
    }
  }

  private isSessionRunning(sessionId: string): boolean {
    if (
      this.runningSessions.has(sessionId) ||
      this.pausedSessions.has(sessionId) ||
      this.errorSessions.has(sessionId) ||
      this.childActivityTracker.hasBlockingActivity(sessionId)
    ) {
      return true;
    }
    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    const status = agentsSvc?.get(sessionId)?.status;
    return status === 'running' || status === 'confirm' || status === 'paused';
  }

  /**
   * True while the session is genuinely still executing (turn, queued continuation, child work or a
   * live running agent), regardless of any anomaly notice. Used by the redispatch gate so a single
   * anomaly notification is never treated as a failure verdict.
   */
  public isSessionExecuting(sessionId: string): boolean {
    if (
      this.runningSessions.has(sessionId) ||
      this.pausedSessions.has(sessionId) ||
      this.truncationGovernor.isContinuing(sessionId) ||
      this.childActivityTracker.hasBlockingActivity(sessionId)
    ) {
      return true;
    }
    const status = this.ctx.get<HostAgentsService>('agents')?.get(sessionId)?.status;
    return status === 'running' || status === 'confirm' || status === 'paused';
  }

  private collectRunningWorktreeScope(
    wsEntity: { readonly sessionIds?: readonly string[] } | undefined,
    wsPath: string,
    archiveId: string
  ): {
    readonly branches: Set<string>;
    readonly paths: Set<string>;
    readonly sessionIds: Set<string>;
  } {
    const branches = new Set<string>();
    const paths = new Set<string>();
    const sessionIds = new Set<string>();
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    const workingDirectory = this.ctx.get<HostWorkingDirectoryService>('workingDirectory');
    for (const sid of wsEntity?.sessionIds ?? []) {
      const liveAgent = agentsSvc?.get(sid);
      const isRunning =
        this.runningSessions.has(sid) ||
        this.pausedSessions.has(sid) ||
        this.errorSessions.has(sid) ||
        this.childActivityTracker.hasBlockingActivity(sid) ||
        ((liveAgent?.status === 'running' ||
          liveAgent?.status === 'confirm' ||
          liveAgent?.status === 'paused') &&
          !this.completedSessions.has(sid));
      if (!isRunning) continue;
      sessionIds.add(sid);
      const liveSession = sessionsSvc?.get(sid);
      if (!liveSession) continue;
      if (
        liveSession.header?.parentSession ||
        liveSession.header?.origin === 'side' ||
        liveSession.header?.origin === 'subagent'
      ) {
        continue;
      }
      const cwd = workingDirectory?.get?.(liveSession);
      if (cwd) paths.add(normalizeFsPath(cwd));
      const activeWt = this.worktreeOrchestrator.getCachedSessionWorktree(
        liveSession,
        wsPath,
        archiveId,
        () => this.scheduleWorktreeRefreshBroadcast()
      );
      if (activeWt?.branch) branches.add(activeWt.branch);
      if (activeWt?.path) paths.add(normalizeFsPath(activeWt.path));
      const history = this.sessionWorktreeHistory.get(sid);
      if (history) {
        for (const branch of history.branches) branches.add(branch);
        for (const worktreePath of history.paths) paths.add(worktreePath);
      }
    }
    return { branches, paths, sessionIds };
  }

  /** True while a running session directly occupies the branch or its worktree path. */
  public isBranchDirectlyOccupied(workspaceId: string, branch: string): boolean {
    const ws = this.listWorkspaces().find((candidate) => candidate.workspaceId === workspaceId);
    if (!ws) return false;
    const meta = this.store.findMetaByWorkspaceId(workspaceId);
    if (!meta) return false;
    const wsEntity = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry')?.get(workspaceId);
    const scope = this.collectRunningWorktreeScope(wsEntity, ws.path, meta.archiveId);
    if (scope.branches.has(branch)) return true;
    const card = meta.readyWorktrees.find((entry) => entry.branch === branch);
    if (!card) return false;
    return anyPathOccupies(scope.paths, card.worktreePath);
  }

  /** True while a running session owns/occupies the branch or its worktree. */
  public isBranchInProgress(workspaceId: string, branch: string): boolean {
    const ws = this.listWorkspaces().find((candidate) => candidate.workspaceId === workspaceId);
    if (!ws) return false;
    const meta = this.store.findMetaByWorkspaceId(workspaceId);
    if (!meta) return false;
    const wsEntity = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry')?.get(workspaceId);
    const scope = this.collectRunningWorktreeScope(wsEntity, ws.path, meta.archiveId);
    if (scope.branches.has(branch)) return true;
    const card = meta.readyWorktrees.find((entry) => entry.branch === branch);
    if (!card) return false;
    if (anyPathOccupies(scope.paths, card.worktreePath)) return true;
    return card.sourceSessionId !== undefined && scope.sessionIds.has(card.sourceSessionId);
  }

  private cancelTurnEndIdleCheck(sessionId: string): void {
    const timer = this.turnEndIdleCheckTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.turnEndIdleCheckTimers.delete(sessionId);
    }
  }

  /**
   * Safety net after `turn/end`: if host `api-session/status(false)` / `agent/status(idle)` is missed,
   * verify live agent status after a short grace window and drive the idle/settle transition.
   */
  private scheduleTurnEndIdleCheck(sessionId: string, delayMs = 1_200): void {
    this.cancelTurnEndIdleCheck(sessionId);
    const timer = setTimeout(() => {
      this.turnEndIdleCheckTimers.delete(sessionId);
      if (this.disposed) return;
      const isTrackedOrRunning =
        this.runningSessions.has(sessionId) ||
        Boolean(this.store.findDispatchedSession(sessionId)?.record.awaitingReport);
      if (!isTrackedOrRunning) return;
      if (this.truncationGovernor.isContinuing(sessionId) || this.childActivityTracker.hasBlockingActivity(sessionId)) {
        return;
      }
      const liveAgent = this.ctx.get<HostAgentsService>('agents')?.get(sessionId);
      if (liveAgent && (liveAgent.status === 'running' || liveAgent.status === 'paused' || liveAgent.status === 'confirm')) {
        return;
      }
      this.handleParentIdleTransition(sessionId, true, { allowNotifyWithoutWasRunning: true });
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    this.turnEndIdleCheckTimers.set(sessionId, timer);
  }

  private cancelPendingSettle(sessionId: string): void {
    this.cancelTurnEndIdleCheck(sessionId);
    const timer = this.pendingSettleTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.pendingSettleTimers.delete(sessionId);
    }
    if (this.sessionAutoMergeSignaled.delete(sessionId)) {
      this.snapshotDirty = true;
    }
  }

  private scheduleTurnSettled(sessionId: string): void {
    this.cancelPendingSettle(sessionId);
    const timer = setTimeout(() => {
      this.pendingSettleTimers.delete(sessionId);
      if (this.isSessionRunning(sessionId)) {
        if (this.sessionAutoMergeSignaled.delete(sessionId)) {
          this.scheduleBroadcast();
        }
        return;
      }
      this.settlingSessions.add(sessionId);
      void this.onSessionTurnSettled(sessionId);
    }, 350);
    (timer as { unref?: () => void }).unref?.();
    this.pendingSettleTimers.set(sessionId, timer);
  }

  private async onSessionTurnSettled(sessionId: string): Promise<void> {
    this.settlingSessions.add(sessionId);
    try {
      await this.runSessionTurnSettled(sessionId);
    } finally {
      this.settlingSessions.delete(sessionId);
      if (this.sessionAutoMergeSignaled.delete(sessionId)) {
        this.scheduleBroadcast();
      }
    }
  }

  private async runSessionTurnSettled(sessionId: string): Promise<void> {
    if (this.disposed) return;
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const sessions = this.ctx.get<HostSessionsService>('sessions');
    const ws = wsReg?.resolveBySession(sessionId);
    if (!ws) return;
    // Turn settle is not session completion: queued followups can resume the
    // same session immediately. Never register a ready card while it is running or truncated.
    if (this.isSessionRunning(sessionId) || this.truncationGovernor.isTruncated(sessionId)) return;

    const wsPath = this.resolveWorkspacePath(ws.defaultEnvironmentId);
    if (!wsPath) return;
    const bundle = this.store.ensureProjectArchive({
      workspaceId: ws.id,
      name: ws.title,
      path: wsPath
    });
    // PM-stopped sessions stay frozen: never register acceptance cards and never auto-merge.
    if (this.store.isSessionStoppedByPm(bundle.meta, sessionId)) return;
    // A merge closure agent that just settled may have unblocked a manual merge:
    // let the delegate retry the merge before the normal worktree bookkeeping runs.
    const mergeClosureHandled = this.mergeClosureSettledHandler
      ? await this.mergeClosureSettledHandler({
          archiveId: bundle.meta.archiveId,
          sessionId,
          errored: this.errorSessions.has(sessionId)
        })
      : false;
    if (this.disposed || this.isSessionRunning(sessionId)) return;
    const liveSession = sessions?.get(sessionId);
    const title = this.resolveSessionTitle(sessionId, {
      archiveId: bundle.meta.archiveId,
      meta: bundle.meta,
      liveSession
    });

    // 1. If running in a Git Worktree, create/update a Branch Acceptance Card inside PM stream
    const wt = await this.worktreeOrchestrator.inspectSessionWorktreeAsync(
      liveSession,
      wsPath,
      bundle.meta.archiveId
    );
    if (this.disposed || this.isSessionRunning(sessionId)) return;
    if (wt && this.store.isBranchFrozenByPmStop(this.store.getMetaByArchiveId(bundle.meta.archiveId), wt.branch)) {
      return;
    }

    const sessionErrored = this.errorSessions.has(sessionId);
    if (sessionErrored) {
      // Never auto-merge a failed/errored turn; release any conflictResolving loading lock on its card.
      const latestMeta = this.store.getMetaByArchiveId(bundle.meta.archiveId);
      const lockedCard = latestMeta?.readyWorktrees.find(
        (c) =>
          c.status === 'pending' &&
          c.conflictResolving &&
          (c.conflictResolveSessionId === sessionId ||
            c.sourceSessionId === sessionId ||
            (wt !== undefined && c.branch === wt.branch))
      );
      if (lockedCard) {
        this.worktreeOrchestrator.markBranchConflictResolving(bundle.meta.archiveId, lockedCard.branch, null);
        this.scheduleBroadcast();
      }
      return;
    }

    const prefs = this.store.resolveEffectivePreferences(bundle.meta.archiveId);
    const wsDesc: WorkspaceDescriptor = {
      workspaceId: ws.id,
      name: ws.title,
      path: wsPath
    };

    // 1a. Capture verified file-level deliverables from the settled turn (idempotent with worker auto-feedback)
    if (
      liveSession &&
      liveSession.header?.origin !== 'side' &&
      liveSession.header?.origin !== 'subagent' &&
      bundle.meta.pmSessionId !== sessionId
    ) {
      const turnEvents = await this.readSettledSessionTailEvents(sessionId, liveSession);
      if (turnEvents.length > 0 && !this.disposed) {
        const trackedKind = this.store.findDispatchedSession(sessionId)?.record.kind ?? 'desk';
        const captured = extractTurnDeliverables(turnEvents, {
          sessionId,
          title,
          kind: trackedKind,
          workspacePath: wsPath,
          sessionCwd: liveSession.header?.cwd,
          ...(wt?.path ? { extraAllowedRoots: [wt.path] } : {})
        });
        if (captured.length > 0) {
          const res = this.store.upsertDeliverables(bundle.meta.archiveId, captured);
          if (res.changed) this.scheduleBroadcast();
        }
      }
    }
    const cleanCommitted =
      wt !== undefined && (wt.committedFiles ?? 0) > 0 && (wt.dirtyFiles ?? 0) === 0;
    if (wt && cleanCommitted) {
      const branchKey = `${bundle.meta.archiveId}:${wt.branch}`;
      const existingCard = bundle.meta.readyWorktrees.find((c) => c.branch === wt.branch);
      const trackedRec = bundle.meta.dispatchedSessions?.[sessionId];
      const alreadyMergedHead = Boolean(
        existingCard?.status === 'merged' ||
          (existingCard?.headCommit &&
            trackedRec?.lastMergedCommit &&
            existingCard.headCommit === trackedRec.lastMergedCommit)
      );
      const willAutoMerge =
        prefs.mergePolicy === 'auto_green' &&
        Boolean(this.autoMergeBranchHandler) &&
        !alreadyMergedHead &&
        !mergeClosureHandled;
      if (willAutoMerge) {
        this.autoMergeFallbackBranches.delete(branchKey);
        this.autoMergeFallbackCommits.delete(branchKey);
        this.autoMergingBranches.add(branchKey);
      }
      try {
        const card = await this.worktreeOrchestrator.recordBranchReadyForAcceptance(
          bundle.meta.archiveId,
          ws.title,
          wsPath,
          wt,
          title,
          sessionId,
          () => this.isSessionRunning(sessionId) || this.isBranchInProgress(ws.id, wt.branch)
        );
        if (card) {
          this.scheduleBroadcast();
          const cardAlreadyMergedCommit = Boolean(
            card.headCommit &&
              trackedRec?.lastMergedCommit &&
              card.headCommit === trackedRec.lastMergedCommit
          );
          if (willAutoMerge && this.autoMergeBranchHandler && !cardAlreadyMergedCommit) {
            await this.autoMergeBranchHandler({
              kind: 'auto_merge',
              archiveId: bundle.meta.archiveId,
              ws: wsDesc,
              branch: wt.branch,
              worktreePath: wt.path,
              sessionId,
              title
            });
          }
        }
      } finally {
        if (willAutoMerge && this.autoMergingBranches.delete(branchKey)) {
          this.scheduleBroadcast();
        }
      }
    }
    // Uncommitted edits mean the worktree is not accepted yet:
    // under `auto_green`, trigger a real git commit (running any commit-gated tests)
    // before attempting auto-merge; under `confirm`, do not surface a dirty worktree.
    if (wt && (wt.dirtyFiles ?? 0) > 0) {
      if (prefs.mergePolicy === 'auto_green' && this.autoMergeBranchHandler && !mergeClosureHandled) {
        const branchKey = `${bundle.meta.archiveId}:${wt.branch}`;
        this.autoMergeFallbackBranches.delete(branchKey);
        this.autoMergingBranches.add(branchKey);
        this.scheduleBroadcast();
        try {
          await this.autoMergeBranchHandler({
            kind: 'dirty_auto_commit',
            archiveId: bundle.meta.archiveId,
            ws: wsDesc,
            branch: wt.branch,
            worktreePath: wt.path,
            sessionId,
            title
          });
        } finally {
          if (this.autoMergingBranches.delete(branchKey)) {
            this.scheduleBroadcast();
          }
        }
      } else {
        // Release any conflictResolving lock if conflict-resolution turn left edits uncommitted
        const latestMeta = this.store.getMetaByArchiveId(bundle.meta.archiveId);
        const lockedCard = latestMeta?.readyWorktrees.find(
          (c) => c.status === 'pending' && c.conflictResolving && c.branch === wt.branch
        );
        if (lockedCard) {
          this.worktreeOrchestrator.markBranchConflictResolving(bundle.meta.archiveId, lockedCard.branch, null);
          this.scheduleBroadcast();
        }
      }
      return;
    }
    // Release any stale conflictResolving lock on this session if the turn finished without
    // committing and the branch is no longer running.
    if (wt && !cleanCommitted && !this.isBranchInProgress(ws.id, wt.branch)) {
      const latestMeta = this.store.getMetaByArchiveId(bundle.meta.archiveId);
      const lockedCard = latestMeta?.readyWorktrees.find(
        (c) => c.status === 'pending' && c.conflictResolving && c.branch === wt.branch
      );
      if (lockedCard) {
        this.worktreeOrchestrator.markBranchConflictResolving(bundle.meta.archiveId, lockedCard.branch, null);
        this.scheduleBroadcast();
      }
    }
    // Also reconcile any cleanly committed pm/* worktrees in this repo whose session binding was lost across restarts
    const scope = this.collectRunningWorktreeScope(ws, wsPath, bundle.meta.archiveId);
    const reconciled = await this.worktreeOrchestrator.reconcileCommittedPmWorktreesAsync(
      bundle.meta.archiveId,
      ws.title,
      wsPath,
      {
        force: true,
        excludeBranches: scope.branches,
        excludePaths: scope.paths,
        isStillBusy: (branch) => this.isBranchInProgress(ws.id, branch)
      }
    );
    if (this.disposed) return;
    if (reconciled > 0) {
      this.scheduleBroadcast();
    }

    // 2. Run silent background context governance (75% / 80% / 90%)
    void this.contextGovernor.inspectSessionSilently(
      sessionId,
      bundle.meta.archiveId,
      ws.id,
      ws.title,
      wsPath,
      title
    );
  }

  private async resolveAuxiliaryFallbackRoute(): Promise<HostAuxiliaryRoute | undefined> {
    const defaults = this.ctx.get<HostAgentDefaultModelService>('agentDefaultModel')?.currentSelection();
    if (defaults?.provider && defaults?.model && !isExternalAgentBridgeProviderInContext(this.ctx, defaults.provider)) {
      return { provider: defaults.provider, model: defaults.model };
    }
    const llm = this.ctx.get<HostLlmService>('llm');
    if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
      try {
        const providers = llm.listProviders().filter((p) => !isExternalAgentBridgeProvider(p));
        providers.sort((a, b) => {
          const rank = (id: string) => (id === 'deepseek-official' ? 0 : id.includes('deepseek') ? 1 : 2);
          return rank(a.id) - rank(b.id);
        });
        for (const p of providers) {
          const models = await llm.listModels(p.id).catch(() => []);
          if (!models || models.length === 0) continue;
          const preferred =
            models.find((m) => /flash|chat/i.test(m.id)) ??
            models.find((m) => !/reasoner|r1/i.test(m.id)) ??
            models[0];
          if (preferred) {
            return { provider: p.id, model: preferred.id };
          }
        }
      } catch {
        // ignore discovery error
      }
    }
    if (defaults?.provider && defaults?.model) {
      return { provider: defaults.provider, model: defaults.model };
    }
    return undefined;
  }

  private async refreshCurrentTaskTitle(sessionId: string): Promise<void> {
    if (this.disposed) return;
    if (this.hasStableTaskTitle(sessionId)) return;
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const liveSession = sessionsSvc?.get(sessionId);
    if (!liveSession) return;
    if (
      liveSession.header?.origin === 'side' ||
      liveSession.header?.origin === 'subagent' ||
      liveSession.header?.parentSession
    ) {
      return;
    }
    if (this.store.findMetaByPmSessionId(sessionId) || this.store.findMetaByQuickQaSessionId(sessionId)) {
      return;
    }
    const known = this.lastHumanPrompt.get(sessionId);
    if (known) {
      await this.generateTaskTitleFromPrompt(
        sessionId,
        known.text,
        known.seq,
        this.previousHumanPrompt.get(sessionId)
      );
      return;
    }

    // Fallback for sessions resumed before this plugin attached. Read only a
    // bounded tail instead of the entire (possibly multi-megabyte) event log,
    // and never repeat that scan for the same session turn.
    if (this.titleTailReadAttempted.has(sessionId) || this.taskTitleAttemptedSeq.has(sessionId)) return;
    this.titleTailReadAttempted.add(sessionId);
    let events: readonly HostSessionEvent[] = [];
    try {
      if (typeof liveSession.readEvents === 'function') {
        const seq = typeof liveSession.seq === 'number' ? liveSession.seq : undefined;
        const fromSeq = seq === undefined ? undefined : Math.max(0, seq - TITLE_TAIL_READ_EVENTS);
        events = await liveSession.readEvents(fromSeq, seq);
      } else if (typeof liveSession.snapshotEvents === 'function') {
        events = liveSession.snapshotEvents();
      }
    } catch {
      return;
    }

    const recent = extractRecentHumanPrompts(events);
    if (!recent) return;
    this.lastHumanPrompt.set(sessionId, { text: recent.latestText, seq: recent.userSeq });
    this.recordPromptSummary(sessionId, recent.latestText);
    if (recent.previousText !== undefined) {
      this.previousHumanPrompt.set(sessionId, recent.previousText);
    }
    if (!this.sessionTitles.has(sessionId) && !this.currentTaskTitles.has(sessionId)) {
      this.scheduleBroadcast();
    }
    await this.generateTaskTitleFromPrompt(
      sessionId,
      recent.latestText,
      recent.userSeq,
      recent.previousText
    );
  }

  private async generateTaskTitleFromPrompt(
    sessionId: string,
    latestText: string,
    userSeq: number,
    previousText?: string
  ): Promise<void> {
    if (this.hasStableTaskTitle(sessionId)) {
      if (this.currentTaskTitles.delete(sessionId)) {
        this.scheduleBroadcast();
      }
      return;
    }
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const liveSession = sessionsSvc?.get(sessionId);
    if (!liveSession) return;
    if (
      liveSession.header?.origin === 'side' ||
      liveSession.header?.origin === 'subagent' ||
      liveSession.header?.parentSession
    ) {
      return;
    }
    const cached = this.currentTaskTitles.get(sessionId);
    if (cached && cached.userSeq === userSeq) return;
    if (this.taskTitleAttemptedSeq.get(sessionId) === userSeq) return;
    if (this.taskTitleInflight.get(sessionId) === userSeq) return;
    if (this.store.findMetaByPmSessionId(sessionId) || this.store.findMetaByQuickQaSessionId(sessionId)) {
      return;
    }

    const llm = this.ctx.get<HostLlmService>('llm');
    if (!llm) return;

    this.taskTitleAttemptedSeq.set(sessionId, userSeq);
    this.taskTitleInflight.set(sessionId, userSeq);
    try {
      await this.withTitleLlmSlot(async () => {
        if (this.disposed) return;
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 12_000);
        try {
          const system = loadManagedPrompt('task-title');
          const latestClipped = latestText.slice(0, 600);
          const userInput =
            latestText.length < 24 && previousText
              ? `上一条上下文：${previousText.slice(0, 300)}\n当前最新任务输入：${latestClipped}`
              : `当前最新任务输入：${latestClipped}`;

          let route: HostAuxiliaryRoute | undefined;
          let configure: ((controls: Record<string, unknown>, info: unknown) => Record<string, unknown>) | undefined;
          if (this.auxTaskTitleSlot) {
            try {
              const selection = await this.auxTaskTitleSlot.resolve(
                () => this.resolveAuxiliaryFallbackRoute(),
                ac.signal
              );
              route = selection.route;
              configure = selection.configure;
            } catch {
              route = await this.resolveAuxiliaryFallbackRoute();
            }
          } else {
            route = await this.resolveAuxiliaryFallbackRoute();
          }
          if (!route || this.disposed) return;

          let acc = '';
          if (typeof llm.prepareCall === 'function') {
            const prepared = await llm.prepareCall(
              { provider: route.provider, model: route.model, maxTokens: 48 },
              ac.signal,
              configure
            );
            const stream = prepared.stream({
              ...prepared.config,
              system,
              messages: [{ role: 'user', content: [{ type: 'text', text: userInput }] }],
              sessionId,
              signal: ac.signal
            });
            for await (const chunk of stream) {
              if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
                acc += chunk.text;
              } else if (!chunk.type) {
                acc += chunk.text ?? chunk.delta ?? chunk.content ?? '';
              }
            }
          } else if (typeof llm.stream === 'function') {
            const stream = llm.stream({
              provider: route.provider,
              model: route.model,
              system,
              messages: [{ role: 'user', content: [{ type: 'text', text: userInput }] }],
              maxTokens: 48,
              signal: ac.signal
            });
            for await (const chunk of stream) {
              if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
                acc += chunk.text;
              } else if (!chunk.type) {
                acc += chunk.text ?? chunk.delta ?? chunk.content ?? '';
              }
            }
          }

          const generated = sanitizeTaskTitle(acc);
          if (generated) {
            this.currentTaskTitles.set(sessionId, { title: generated, userSeq });
            this.scheduleBroadcast();
          }
        } catch {
          // Non-fatal: hover card gracefully keeps session title fallback
        } finally {
          clearTimeout(timer);
        }
      });
    } finally {
      if (this.taskTitleInflight.get(sessionId) === userSeq) {
        this.taskTitleInflight.delete(sessionId);
      }
    }
  }

  private async notifyDispatchedWorkerSettled(
    sessionId: string,
    errorMsg?: string,
    options?: {
      readonly truncation?: OutputTruncationState;
      readonly childActivitySummary?: string;
    }
  ): Promise<boolean> {
    if (this.disposed) return false;
    if (this.reportingSessions.has(sessionId)) return false;
    if (!options?.truncation && this.truncationGovernor.isContinuing(sessionId)) return false;
    if (!errorMsg && !options?.truncation && this.childActivityTracker.hasBlockingActivity(sessionId)) return false;
    const tracked = this.store.findDispatchedSession(sessionId);
    if (!tracked || !tracked.record.awaitingReport) return false;
    const { meta, record } = tracked;
    if (!meta.workspaceId) return false;

    this.reportingSessions.add(sessionId);
    const feedbackEpoch = this.sessionFeedbackEpoch.get(sessionId) ?? 0;
    try {
      let outputText = '';
      let latestSeq: number | undefined;
      let latestHumanUserSeq: number | undefined;
      let sessionEvents: readonly HostSessionEvent[] = [];
      let contextRatio: number | undefined;
      const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
      const liveSession = sessionsSvc?.get(sessionId);
      if (liveSession) {
        sessionEvents = await this.readSettledSessionTailEvents(sessionId, liveSession);
        const extracted = extractLatestAssistantTurnOutput(sessionEvents);
        outputText = extracted.text;
        latestSeq = extracted.seq;
        latestHumanUserSeq = extractRecentHumanPrompts(sessionEvents)?.userSeq;
        const pressure = this.contextGovernor.readContextPressure(liveSession);
        if (pressure.ratio > 0) contextRatio = pressure.ratio;
      }

      // Secondary safety check: if an out-of-order status event reached settle before turn/end
      // was processed, inspect structured events (or strict text fallback only when no events exist)
      // so a truncated half-answer is NEVER misreported as a normal completion.
      let effectiveTruncation = options?.truncation;
      let effectiveErrorMsg = errorMsg;
      if (!effectiveErrorMsg && !effectiveTruncation) {
        const detected =
          sessionEvents.length > 0
            ? detectTruncationFromSessionEvents(sessionEvents)
            : detectTruncationFromTextFallback(outputText);
        if (detected) {
          const prefs = this.store.resolveEffectivePreferences(meta.archiveId);
          const maxContinuations = prefs.maxAutoContinuations ?? DEFAULT_MAX_AUTO_CONTINUATIONS;
          const syntheticTurnEnd: HostSessionEvent = {
            type: 'turn/end',
            ...(detected.turnEndSeq !== undefined ? { seq: detected.turnEndSeq } : {}),
            time: Date.now(),
            data: {
              ...(detected.turn !== undefined ? { turn: detected.turn } : {}),
              reason: {
                kind: 'max-tokens',
                ...(detected.maxOutputTokens !== undefined ? { maxTokens: detected.maxOutputTokens } : {})
              }
            }
          };
          const outcome = this.truncationGovernor.handleTurnEnd({
            archiveId: meta.archiveId,
            sessionId,
            kind: record.kind,
            ev: syntheticTurnEnd,
            events: sessionEvents,
            maxContinuations,
            contextRatio,
            isSessionRunning: () => this.ctx.get<HostAgentsService>('agents')?.get(sessionId)?.status === 'running',
            deliverContinuation: (delivery) => this.deliverContinuationPrompt(delivery),
            onStateChanged: () => this.scheduleBroadcast()
          });
          if (outcome.action === 'continuing') {
            this.runningSessions.add(sessionId);
            this.completedSessions.delete(sessionId);
            this.scheduleBroadcast();
            return false;
          }
          if (outcome.action === 'exhausted' || outcome.action === 'paused') {
            effectiveTruncation = outcome.state;
            effectiveErrorMsg = formatTruncationErrorMessage(outcome.state);
            this.completedSessions.delete(sessionId);
            this.errorSessions.set(sessionId, effectiveErrorMsg);
          } else if (outcome.action === 'duplicate_ignored') {
            if (outcome.state.phase === 'continuing') return false;
            effectiveTruncation = outcome.state;
            effectiveErrorMsg = formatTruncationErrorMessage(outcome.state);
          }
        }
      }

      // A promoted QA session may still be finishing the pre-promotion research turn when the new
      // coding prompt is queued. Never mistake that older turn's output/error for desk completion.
      if (record.reportAfterUserSeq !== undefined) {
        if (latestHumanUserSeq === undefined || latestHumanUserSeq <= record.reportAfterUserSeq) {
          return false;
        }
      }

      // If no error and no assistant text yet, the worker hasn't finished its turn yet (e.g. initial creation idle).
      if (!effectiveErrorMsg && !outputText) {
        return false;
      }
      if (!effectiveErrorMsg && latestSeq !== undefined && record.lastReportedSeq === latestSeq) {
        this.store.markDispatchedSessionReported(meta.archiveId, sessionId, latestSeq);
        this.waitGuard?.unlockSession(sessionId, 'worker_already_reported', {
          archiveId: meta.archiveId,
          clearPersisted: false
        });
        return false;
      }

      this.store.markDispatchedSessionReported(meta.archiveId, sessionId, latestSeq);
      this.waitGuard?.unlockSession(
        sessionId,
        effectiveTruncation ? 'worker_truncated' : effectiveErrorMsg ? 'worker_error' : 'worker_completed',
        {
          archiveId: meta.archiveId,
          clearPersisted: false
        }
      );

      // Update standing Quick Q&A status & summary logs for hover card and visual badge (supports multiple concurrent QAs)
      if (record.kind === 'qa') {
        const latestMeta = this.store.getMetaByArchiveId(meta.archiveId) ?? meta;
        const standingList = this.store.getStandingQuickQas(latestMeta);
        const existingQa = standingList.find((q) => q.sessionId === sessionId);
        const now = new Date().toISOString();
        if (existingQa) {
          const clipped = (effectiveErrorMsg ? `执行异常：${effectiveErrorMsg}` : outputText).slice(0, 600);
          this.store.upsertQuickQa(meta.archiveId, sessionId, {
            sessionId,
            title: existingQa.title,
            updatedAt: now,
            status: effectiveErrorMsg ? 'error' : 'done',
            ...(effectiveTruncation ? { truncation: effectiveTruncation } : {}),
            logs: [
              ...existingQa.logs.slice(-6),
              { role: effectiveErrorMsg ? 'err' : 'ai', text: clipped, timestamp: now }
            ]
          });
          this.scheduleBroadcast();
        }
      }

      let worktreeBranch: string | undefined;
      let worktreeChangedFiles: number | undefined;
      let worktreePath: string | undefined;
      if (record.kind === 'desk' && liveSession && meta.lastPath) {
        const wt = await this.worktreeOrchestrator.inspectSessionWorktreeAsync(
          liveSession,
          meta.lastPath,
          meta.archiveId
        );
        if (wt) {
          worktreeBranch = wt.branch;
          worktreeChangedFiles = wt.changedFiles;
          worktreePath = wt.path;
        } else if (!effectiveErrorMsg && !effectiveTruncation) {
          await this.worktreeOrchestrator
            .detectSettledExternalMergeAsync(liveSession, meta.lastPath, meta.archiveId)
            .catch(() => undefined);
        }
      }

      let capturedDeliverables: PmDeliverableItem[] = [];
      if (!effectiveErrorMsg && sessionEvents.length > 0 && meta.lastPath) {
        capturedDeliverables = extractTurnDeliverables(sessionEvents, {
          sessionId,
          title: record.title,
          kind: record.kind,
          workspacePath: meta.lastPath,
          sessionCwd: liveSession?.header?.cwd,
          ...(worktreePath ? { extraAllowedRoots: [worktreePath] } : {}),
          ...(record.reportAfterUserSeq !== undefined ? { afterUserSeq: record.reportAfterUserSeq } : {})
        });
        if (capturedDeliverables.length > 0) {
          const saved = this.store.upsertDeliverables(meta.archiveId, capturedDeliverables);
          if (saved.changed) {
            this.scheduleBroadcast();
          }
        }
      }

      let delivered = false;
      this.taskLedger?.recordAttemptSettled({
        archiveId: meta.archiveId,
        sessionId,
        produced: Boolean(outputText) || capturedDeliverables.length > 0 || (worktreeChangedFiles ?? 0) > 0,
        errored: Boolean(effectiveErrorMsg),
        stillRunning: this.isSessionExecuting(sessionId),
        ...(worktreeBranch ? { branch: worktreeBranch } : {}),
        ...(capturedDeliverables.length > 0
          ? { artifactPaths: capturedDeliverables.map((item) => item.displayPath) }
          : {})
      });
      if (this.workerSettledHandler) {
        const isPersistedUserDirect =
          record.lastUserDirectSeq !== undefined &&
          latestHumanUserSeq !== undefined &&
          latestHumanUserSeq === record.lastUserDirectSeq;
        const settledOrigin: PmMessageOrigin =
          this.userDirectSessions.has(sessionId) || isPersistedUserDirect
            ? 'user_direct'
            : 'pm_dispatched';
        this.userDirectSessions.delete(sessionId);
        const resolvedReportTitle =
          cleanRealSessionTitle(record.title) ??
          this.resolveSessionTitle(sessionId, { archiveId: meta.archiveId, meta, liveSession });
        await this.workerSettledHandler({
          archiveId: meta.archiveId,
          workspaceId: meta.workspaceId,
          workspaceName: meta.workspaceName,
          sessionId,
          kind: record.kind,
          origin: settledOrigin,
          title: resolvedReportTitle,
          outputText,
          ...(effectiveErrorMsg ? { errorMsg: effectiveErrorMsg } : {}),
          ...(effectiveTruncation ? { truncation: effectiveTruncation } : {}),
          ...(contextRatio !== undefined ? { contextRatio } : {}),
          ...(worktreeBranch ? { worktreeBranch, worktreeChangedFiles } : {}),
          ...(capturedDeliverables.length > 0 ? { deliverables: capturedDeliverables } : {}),
          ...(options?.childActivitySummary ? { childActivitySummary: options.childActivitySummary } : {}),
          feedbackEpoch
        });
        delivered = true;
        // Rule 1 · Acknowledgment: once PM receives the completion report (and no error/truncation),
        // the result counts as delivered/acknowledged so desks enter the 20m standby window
        // and completed QA assistants enter WorkspaceArchiveGovernor's mission-ended (qa_done) path.
        if (!effectiveErrorMsg && !effectiveTruncation && record.kind === 'desk') {
          this.archiveGovernor.recordSessionAcknowledged(meta.archiveId, sessionId);
          this.scheduleBroadcast();
        } else if (!errorMsg && record.kind === 'qa') {
          this.archiveGovernor.markMissionEnded(meta.archiveId, sessionId, 'qa_done');
          this.scheduleBroadcast();
        }
      }
      return delivered;
    } finally {
      this.reportingSessions.delete(sessionId);
    }
  }

  private getWorkspaceRegistry(): WorkspaceRegistryService | null {
    if (this.disposed) return null;
    try {
      return this.ctx.get<WorkspaceRegistryService>('workspaceRegistry') ?? null;
    } catch {
      return null;
    }
  }

  private resolveWorkspacePath(envId: string): string | null {
    const wsReg = this.getWorkspaceRegistry();
    if (!wsReg) return null;
    try {
      const resolved = wsReg.environments.mainDirectory(envId);
      return typeof resolved === 'string' && resolved.length > 0 ? resolved : null;
    } catch {
      return null;
    }
  }

  private readWorkspaceProjection(): WorkspaceProjection {
    const wsReg = this.getWorkspaceRegistry();
    if (!wsReg) {
      return { available: false, complete: false, registry: null, workspaces: [] };
    }
    let entities: ReturnType<WorkspaceRegistryService['list']>;
    try {
      entities = wsReg.list();
    } catch {
      return { available: false, complete: false, registry: null, workspaces: [] };
    }
    if (!Array.isArray(entities)) {
      return { available: false, complete: false, registry: null, workspaces: [] };
    }
    const workspaces: WorkspaceDescriptor[] = [];
    let complete = true;
    for (const entity of entities) {
      const workspacePath = this.resolveWorkspacePath(entity.defaultEnvironmentId);
      if (!workspacePath) {
        complete = false;
        continue;
      }
      workspaces.push({
        workspaceId: entity.id,
        name: entity.title || entity.id,
        path: workspacePath
      });
    }
    return { available: true, complete, registry: wsReg, workspaces };
  }

  public listWorkspaces(): WorkspaceDescriptor[] {
    return this.readWorkspaceProjection().workspaces;
  }

  private reconcileAuthoritativeBindings(
    wsReg: WorkspaceRegistryService,
    activeWorkspaceIds: ReadonlySet<string>
  ): void {
    const protectedIds = new Set(activeWorkspaceIds);
    for (const meta of this.store.listAllMetas()) {
      const workspaceId = meta.workspaceId;
      if (!workspaceId || meta.unboundAt !== null || activeWorkspaceIds.has(workspaceId)) continue;
      let stillRegistered = false;
      if (typeof wsReg.get === 'function') {
        try {
          stillRegistered = wsReg.get(workspaceId) !== undefined;
        } catch {
          stillRegistered = true;
        }
      }
      if (stillRegistered) protectedIds.add(workspaceId);
    }
    this.store.syncSoftUnbinds(protectedIds);
  }

  /**
   * Record that the user is actively viewing a session (pane open/visible, scrolling, focus or any
   * real interaction). Viewing counts as activity:
   * - read-only Quick Q&A sessions refresh the viewing clock used by the idle card sweep and the
   *   mission-ended archival;
   * - PM-dispatched desks record a real session touch, so a desk being read stays seated on the
   *   canvas and is never swept by per-session completion expiry, mission-ended archival or the
   *   new-round sweep.
   * PM sessions, subagents, non-dispatched (manual) sessions and archived sessions are ignored, and
   * viewing never writes `acknowledgedAt` nor changes read state.
   */
  public reportSessionViewing(rawSessionId: string, nowMs = Date.now()): boolean {
    if (this.disposed) return false;
    const sessionId = rawSessionId.trim();
    if (!sessionId) return false;
    const archiveId = this.resolveArchiveIdForSession(sessionId);
    if (!archiveId) return false;
    const meta = this.store.getMetaByArchiveId(archiveId);
    if (!meta || meta.pmSessionId === sessionId) return false;
    if (meta.sessionLifecycles?.[sessionId]?.archivedAt) return false;
    if (this.store.isQuickQaSession(meta, sessionId)) {
      this.quickQaViewedAt.set(sessionId, nowMs);
      return true;
    }
    if (!this.store.isSessionDispatchedByPm(meta, sessionId)) return false;
    this.archiveGovernor.recordSessionTouch(archiveId, sessionId, nowMs);
    return true;
  }

  /**
   * Re-create a standing Quick Q&A card that was auto-dismissed while the user keeps talking to the
   * session. Idempotent: the store never duplicates a card and never resurrects user-closed or
   * archived sessions.
   */
  private restoreQuickQaCardIfNeeded(archiveId: string, sessionId: string): boolean {
    if (this.disposed) return false;
    if (this.archivedSessions.has(sessionId)) return false;
    const meta = this.store.getMetaByArchiveId(archiveId);
    if (!meta) return false;
    const restored = this.store.restoreQuickQaCard(archiveId, sessionId, {
      title: this.resolveSessionTitle(sessionId, { archiveId, meta }),
      updatedAt: new Date().toISOString(),
      status: 'running'
    });
    if (!restored.restored) return false;
    this.scheduleBroadcast();
    return true;
  }

  public sweepIdleQuickQa(nowMs = Date.now(), broadcastOnChange = true): boolean {
    if (this.disposed) return false;
    const idleMs = resolveQuickQaIdleDismissMs();
    let changed = false;
    for (const meta of this.store.listAllMetas()) {
      const standing = this.store.getStandingQuickQas(meta);
      if (standing.length === 0 && !meta.quickQa && !meta.quickQaSessionId) continue;

      if (standing.length > 0) {
        for (const item of standing) {
          const qaSid = item.sessionId ?? null;
          if (
            qaSid &&
            (this.runningSessions.has(qaSid) || this.childActivityTracker.hasBlockingActivity(qaSid))
          ) {
            continue;
          }
          const updatedTs = item.updatedAt ? Date.parse(item.updatedAt) : 0;
          const activityTs = qaSid ? (this.sessionUpdatedAt.get(qaSid) ?? 0) : 0;
          const viewedTs = qaSid ? (this.quickQaViewedAt.get(qaSid) ?? 0) : 0;
          const lastActiveMs = Math.max(Number.isFinite(updatedTs) ? updatedTs : 0, activityTs, viewedTs);
          if (lastActiveMs > 0 && nowMs - lastActiveMs < idleMs) continue;

          if (qaSid) {
            void this.markSessionReadInternal(meta.archiveId, qaSid, { retired: true });
            this.completedSessions.delete(qaSid);
            this.sessionTimers.delete(qaSid);
            this.waitGuard?.unlockSession(qaSid, 'manual_close', {
              archiveId: meta.archiveId,
              clearPersisted: true
            });
          }
          this.store.removeQuickQa(meta.archiveId, qaSid ?? undefined);
          changed = true;
        }
        continue;
      }

      // Legacy fallback: orphaned quickQaSessionId without standing card
      const qaSid = meta.quickQaSessionId ?? null;
      if (
        qaSid &&
        (this.runningSessions.has(qaSid) || this.childActivityTracker.hasBlockingActivity(qaSid))
      ) {
        continue;
      }
      const activityTs = qaSid ? (this.sessionUpdatedAt.get(qaSid) ?? 0) : 0;
      const viewedTs = qaSid ? (this.quickQaViewedAt.get(qaSid) ?? 0) : 0;
      const lastActiveMs = Math.max(activityTs, viewedTs);
      if (lastActiveMs > 0 && nowMs - lastActiveMs < idleMs) continue;
      if (qaSid) {
        void this.markSessionReadInternal(meta.archiveId, qaSid, { retired: true });
        this.completedSessions.delete(qaSid);
        this.sessionTimers.delete(qaSid);
        this.waitGuard?.unlockSession(qaSid, 'manual_close', {
          archiveId: meta.archiveId,
          clearPersisted: true
        });
      }
      this.store.removeQuickQa(meta.archiveId, qaSid ?? undefined);
      changed = true;
    }
    if (changed && broadcastOnChange) {
      this.scheduleBroadcast();
    }
    return changed;
  }

  private async triggerAutoMergeForCard(
    archiveId: string,
    ws: WorkspaceDescriptor,
    card: WorktreeAcceptanceCard
  ): Promise<boolean> {
    if (this.disposed || !this.autoMergeBranchHandler) return false;
    const branchKey = `${archiveId}:${card.branch}`;
    if (this.autoMergingBranches.has(branchKey)) return false;
    if (this.isBranchInProgress(ws.workspaceId, card.branch)) return false;
    const latestMeta = this.store.getMetaByArchiveId(archiveId);
    const liveCard = latestMeta?.readyWorktrees.find((c) => c.branch === card.branch);
    if (!liveCard || liveCard.status !== 'pending' || liveCard.conflictResolving) return false;
    if (this.store.isBranchFrozenByPmStop(latestMeta, card.branch)) return false;
    const sourceSid = liveCard.sourceSessionId ?? '';
    if (sourceSid) {
      if (this.errorSessions.has(sourceSid) || this.truncationGovernor.isTruncated(sourceSid)) {
        return false;
      }
      const rec = latestMeta?.dispatchedSessions?.[sourceSid];
      if (liveCard.headCommit && rec?.lastMergedCommit === liveCard.headCommit) {
        return false;
      }
    }
    if (this.autoMergeFallbackBranches.has(branchKey)) {
      const failedCommit = this.autoMergeFallbackCommits.get(branchKey);
      if (!liveCard.headCommit || !failedCommit || failedCommit === liveCard.headCommit) {
        return false;
      }
      this.autoMergeFallbackBranches.delete(branchKey);
      this.autoMergeFallbackCommits.delete(branchKey);
    }
    this.autoMergingBranches.add(branchKey);
    this.scheduleBroadcast();
    try {
      await this.autoMergeBranchHandler({
        kind: 'auto_merge',
        archiveId,
        ws,
        branch: liveCard.branch,
        worktreePath: liveCard.worktreePath,
        sessionId: sourceSid,
        title: liveCard.titles[0] ?? liveCard.branch
      });
      return true;
    } finally {
      if (this.autoMergingBranches.delete(branchKey)) {
        this.scheduleBroadcast();
      }
    }
  }

  /**
   * Startup and periodic lifecycle reconciliation:
   * - Audits persisted/in-memory `running` desks, standing Quick QAs, and `awaitingReport` records against live DSH host state.
   * - Converges finished zombie `running` sessions to `done`/`error` and stops canvas timers.
   * - Idempotently back-fills missed PM completion feedback and `auto_green` worktree auto-merges.
   */
  public async reconcileSessionLifecyclesAsync(options?: {
    readonly trigger?: 'startup' | 'periodic';
    readonly controllerList?: readonly HostSessionSummary[];
  }): Promise<{ readonly converged: number; readonly reported: number; readonly autoMerged: number }> {
    if (this.disposed) return { converged: 0, reported: 0, autoMerged: 0 };
    if (this.lifecycleReconcileInflight) {
      return this.lifecycleReconcileInflight;
    }

    const job = (async (): Promise<{
      readonly converged: number;
      readonly reported: number;
      readonly autoMerged: number;
    }> => {
      let converged = 0;
      let reported = 0;
      let autoMerged = 0;

      await this.childActivityTracker.reconcileStaleRuns().catch(() => 0);
      if (this.disposed) return { converged, reported, autoMerged };

      const agentsSvc = this.ctx.get<HostAgentsService>('agents');
      const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
      const worktreesSvc = this.ctx.get<HostWorktreesService>('worktrees');
      const wsReg = this.getWorkspaceRegistry();
      const summaryById = new Map<string, HostSessionSummary>();

      if (options?.controllerList) {
        for (const item of options.controllerList) {
          const sid = item.sessionId ?? item.id;
          if (sid) summaryById.set(sid, item);
        }
      } else {
        const controller = this.ctx.get<HostSessionControllerService>('sessionController');
        if (controller) {
          try {
            const ac = new AbortController();
            const raw = await controller.list({}, ac.signal);
            const list: readonly HostSessionSummary[] = Array.isArray(raw)
              ? raw
              : (
                  raw as
                    | {
                        readonly items?: readonly HostSessionSummary[];
                        readonly sessions?: readonly HostSessionSummary[];
                      }
                    | undefined
                )?.items ??
                (raw as { readonly sessions?: readonly HostSessionSummary[] } | undefined)?.sessions ??
                [];
            for (const item of list) {
              const sid = item.sessionId ?? item.id;
              if (sid) summaryById.set(sid, item);
            }
          } catch {
            // Non-fatal: fall back to live agents/sessions state
          }
        }
      }

      if (this.disposed) return { converged, reported, autoMerged };

      const nowMs = Date.now();
      const trigger = options?.trigger ?? 'periodic';
      const activeMetas = this.store
        .listAllMetas()
        .filter((m) => m.unboundAt === null && !m.mergedIntoArchiveId && Boolean(m.workspaceId));

      for (const meta of activeMetas) {
        if (this.disposed) break;
        const workspaceId = meta.workspaceId!;
        const wsEntity = wsReg?.get(workspaceId);
        const wsPath = (wsEntity ? this.resolveWorkspacePath(wsEntity.defaultEnvironmentId) : null) ?? meta.lastPath;
        const prefs = this.store.resolveEffectivePreferences(meta.archiveId);

        // 1. Reconcile PM session if stuck in runningSessions after an idle transition was missed
        if (meta.pmSessionId && this.runningSessions.has(meta.pmSessionId)) {
          const pmAgent = agentsSvc?.get(meta.pmSessionId);
          const pmSummary = summaryById.get(meta.pmSessionId);
          const pmActive =
            pmAgent?.status === 'running' ||
            pmAgent?.status === 'paused' ||
            pmAgent?.status === 'confirm' ||
            (pmAgent?.status !== 'idle' && pmSummary?.running === true);
          if (!pmActive && !this.truncationGovernor.isContinuing(meta.pmSessionId)) {
            this.runningSessions.delete(meta.pmSessionId);
            this.pausedSessions.delete(meta.pmSessionId);
            this.sessionTimers.onTurnEnd(meta.pmSessionId);
            this.waitGuard?.onPmTurnEnd(meta.archiveId, meta.pmSessionId, 'agent_idle');
            this.pmTurnSettledHandler?.(meta.archiveId, true);
            converged += 1;
          }
        }

        // 2. Gather candidate worker desks and standing Quick QAs for this archive
        const candidateIds = new Set<string>();
        for (const [sid, rec] of Object.entries(meta.dispatchedSessions ?? {})) {
          if (rec.awaitingReport) candidateIds.add(sid);
        }
        for (const qa of this.store.getStandingQuickQas(meta)) {
          if (qa.sessionId && qa.status === 'running') {
            candidateIds.add(qa.sessionId);
          }
        }
        for (const sid of wsEntity?.sessionIds ?? []) {
          if (this.runningSessions.has(sid) || this.pausedSessions.has(sid)) {
            candidateIds.add(sid);
          }
        }
        for (const sid of [...this.runningSessions, ...this.pausedSessions]) {
          if (this.resolveArchiveIdForSession(sid) === meta.archiveId) {
            candidateIds.add(sid);
          }
        }

        for (const sid of candidateIds) {
          if (this.disposed) break;
          if (!sid || sid === meta.pmSessionId) continue;
          const liveSession = sessionsSvc?.get(sid);
          if (liveSession?.header?.origin === 'subagent') continue;

          const latestMeta = this.store.getMetaByArchiveId(meta.archiveId) ?? meta;
          const record = latestMeta.dispatchedSessions?.[sid];
          const isQa = this.store.isQuickQaSession(latestMeta, sid) || record?.kind === 'qa';
          const liveAgent = agentsSvc?.get(sid);
          const summary = summaryById.get(sid);
          const agentStatus = liveAgent?.status;
          const hostAgentActive =
            agentStatus === 'running' || agentStatus === 'paused' || agentStatus === 'confirm';
          const hostAgentExplicitlyIdle = agentStatus === 'idle';
          const summaryRunning = summary?.running === true;
          const isHostParentRunning = hostAgentActive || (!hostAgentExplicitlyIdle && summaryRunning);
          const wtState = liveSession ? worktreesSvc?.sessionState?.(liveSession) : undefined;
          const isWtCreating = Boolean(!wtState?.failure && (wtState?.creation || wtState?.waiting === 'creation'));

          if (
            isHostParentRunning ||
            this.retryingSessions.has(sid) ||
            this.childActivityTracker.hasBlockingActivity(sid) ||
            this.truncationGovernor.isContinuing(sid) ||
            isWtCreating
          ) {
            continue;
          }

          // Never converge a session that was JUST dispatched/retried in this live process within the last 5s
          // unless a newer durable `turn/end` has already landed after the dispatch timestamp.
          const liveTimer = this.sessionTimers.get(sid);
          const recentlyStartedInProcess =
            liveTimer?.source === 'dispatch' && nowMs - liveTimer.startedAtMs < 5_000;
          if (recentlyStartedInProcess && !liveSession) {
            continue;
          }

          if (trigger === 'periodic' && record?.awaitingReport && !hostAgentExplicitlyIdle) {
            const dispatchedMs = Date.parse(record.dispatchedAt);
            if (Number.isFinite(dispatchedMs) && nowMs - dispatchedMs < 3_000) {
              continue;
            }
          }

          let failedErrMsg: string | undefined;
          let latestTurnEndTimeMs = 0;
          if (liveSession) {
            const events = await this.readSettledSessionTailEvents(sid, liveSession);
            for (const ev of events) {
              if (ev?.type === 'turn/end') {
                const turn = Number(ev.data?.['turn']);
                if (Number.isFinite(turn) && turn >= 0) {
                  this.completedTurns.set(sid, Math.max(this.completedTurns.get(sid) ?? 0, Math.floor(turn)));
                }
                if (typeof ev.time === 'number' && Number.isFinite(ev.time)) {
                  latestTurnEndTimeMs = Math.max(latestTurnEndTimeMs, ev.time);
                }
              }
            }
            if (recentlyStartedInProcess && latestTurnEndTimeMs <= liveTimer.startedAtMs) {
              continue;
            }
            const failure = inspectLatestDurableTurnFailure(events);
            if (failure.failed) {
              failedErrMsg = failure.message || '任务执行异常结束';
            }
          }

          let didConverge = false;
          if (this.runningSessions.delete(sid)) didConverge = true;
          if (this.pausedSessions.delete(sid)) didConverge = true;
          this.cancelTurnEndIdleCheck(sid);
          this.userDirectClearHandler?.({ archiveId: meta.archiveId, sessionId: sid });

          if (didConverge || this.sessionTimers.get(sid)?.runningSinceMs !== undefined) {
            if (failedErrMsg) {
              this.sessionTimers.onError(sid);
            } else {
              this.sessionTimers.onTurnEnd(sid);
            }
          }

          if (isQa) {
            const existingQa = this.store.getStandingQuickQas(latestMeta).find((q) => q.sessionId === sid);
            if (existingQa && existingQa.status === 'running') {
              didConverge = true;
              const nowIso = new Date().toISOString();
              this.store.upsertQuickQa(meta.archiveId, sid, {
                ...existingQa,
                sessionId: sid,
                updatedAt: nowIso,
                status: failedErrMsg ? 'error' : 'done'
              });
            }
          } else {
            if (failedErrMsg) {
              this.completedSessions.delete(sid);
              this.errorSessions.set(sid, failedErrMsg);
              this.noteTaskFailureSignal(sid, failedErrMsg);
            } else if (
              !this.errorSessions.has(sid) &&
              !this.truncationGovernor.isBlockedByTruncation(sid) &&
              !this.blankSessions.has(sid) &&
              !this.archivedSessions.has(sid)
            ) {
              const readTurn = latestMeta.readCompletedSessionTurns?.[sid];
              const latestTurn = this.completedTurns.get(sid);
              const isPersistedRead =
                latestMeta.readCompletedSessionIds.includes(sid) &&
                (readTurn === undefined || latestTurn === undefined || latestTurn <= readTurn);
              if (!isPersistedRead && !this.completedSessions.has(sid)) {
                this.completedSessions.add(sid);
              }
            }
          }
          if (didConverge) {
            converged += 1;
          }

          // Back-fill missed PM completion feedback BEFORE waitGuard unlocks awaitingReport
          const freshRecord = this.store.getMetaByArchiveId(meta.archiveId)?.dispatchedSessions?.[sid];
          if (freshRecord?.awaitingReport) {
            const didReport = await this.notifyDispatchedWorkerSettled(sid, failedErrMsg);
            if (didReport) {
              reported += 1;
            }
          }

          // Back-fill missed auto_green merge for settled coding desks with committed/dirty worktrees
          if (
            !isQa &&
            !this.errorSessions.has(sid) &&
            !this.truncationGovernor.isTruncated(sid) &&
            prefs.mergePolicy === 'auto_green' &&
            this.autoMergeBranchHandler &&
            wsPath
          ) {
            const wt = await this.worktreeOrchestrator.inspectSessionWorktreeAsync(
              liveSession,
              wsPath,
              meta.archiveId
            );
            if (wt && ((wt.committedFiles ?? 0) > 0 || (wt.dirtyFiles ?? 0) > 0)) {
              const branchKey = `${meta.archiveId}:${wt.branch}`;
              const metaNow = this.store.getMetaByArchiveId(meta.archiveId);
              const existingCard = metaNow?.readyWorktrees.find((c) => c.branch === wt.branch);
              const recNow = metaNow?.dispatchedSessions?.[sid];
              const alreadyMergedHead = Boolean(
                existingCard?.status === 'merged' ||
                  existingCard?.status === 'kept' ||
                  (existingCard?.headCommit &&
                    recNow?.lastMergedCommit &&
                    existingCard.headCommit === recNow.lastMergedCommit)
              );
              const blockedOnSameFallback = Boolean(
                this.autoMergeFallbackBranches.has(branchKey) &&
                  (!existingCard?.headCommit ||
                    !this.autoMergeFallbackCommits.get(branchKey) ||
                    this.autoMergeFallbackCommits.get(branchKey) === existingCard.headCommit)
              );
              if (!alreadyMergedHead && !blockedOnSameFallback && !this.autoMergingBranches.has(branchKey)) {
                await this.onSessionTurnSettled(sid);
                autoMerged += 1;
              }
            }
          }
        }
      }

      if (converged > 0 || reported > 0 || autoMerged > 0) {
        this.scheduleBroadcast();
      }
      return { converged, reported, autoMerged };
    })();

    this.lifecycleReconcileInflight = job;
    try {
      return await job;
    } finally {
      if (this.lifecycleReconcileInflight === job) {
        this.lifecycleReconcileInflight = null;
      }
    }
  }

  public async reconcileCommittedWorktreesAsync(force = false): Promise<number> {
    if (this.disposed) return 0;
    const workspaces = this.listWorkspaces();
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    let total = 0;

    for (const ws of workspaces) {
      const bundle = this.store.ensureProjectArchive(ws);
      const wsEntity = wsReg?.get(ws.workspaceId);
      const scope = this.collectRunningWorktreeScope(wsEntity, ws.path, bundle.meta.archiveId);
      total += await this.worktreeOrchestrator.reconcileCommittedPmWorktreesAsync(
        bundle.meta.archiveId,
        ws.name,
        ws.path,
        {
          force,
          excludeBranches: scope.branches,
          excludePaths: scope.paths,
          isStillBusy: (branch) => this.isBranchInProgress(ws.workspaceId, branch)
        }
      );

      // Under auto_green, idempotently back-fill auto-merge for cleanly committed pending cards
      // (covers branches discovered after restart/reload or external commits).
      const prefs = this.store.resolveEffectivePreferences(bundle.meta.archiveId);
      if (prefs.mergePolicy === 'auto_green' && this.autoMergeBranchHandler) {
        const latestMeta = this.store.getMetaByArchiveId(bundle.meta.archiveId);
        const pendingCards = (latestMeta?.readyWorktrees ?? []).filter((c) => c.status === 'pending');
        for (const card of pendingCards) {
          void this.triggerAutoMergeForCard(bundle.meta.archiveId, ws, card).catch(() => undefined);
        }
      }
    }
    return total;
  }

  /**
   * Kick a non-blocking worktree reconciliation pass. TTL/inflight guards live
   * in the orchestrator, so repeated panel loads do not spawn a git storm.
   */
  public scheduleReconcileCommittedWorktrees(force = false): void {
    void this.reconcileCommittedWorktreesAsync(force)
      .then((count) => {
        if (count > 0) this.scheduleBroadcast();
      })
      .catch(() => undefined);
    this.scheduleWorktreeGc(false);
  }

  public async runWorktreeGcAsync(force = false): Promise<number> {
    if (this.disposed) return 0;
    const workspaces = this.listWorkspaces();
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    let changed = 0;

    for (const ws of workspaces) {
      const bundle = this.store.ensureProjectArchive(ws);
      const wsEntity = wsReg?.get(ws.workspaceId);
      const scope = this.collectRunningWorktreeScope(wsEntity, ws.path, bundle.meta.archiveId);
      const report = await this.worktreeOrchestrator.runWorktreeGcAsync(
        bundle.meta.archiveId,
        ws.name,
        ws.path,
        {
          force,
          excludeBranches: scope.branches,
          excludePaths: scope.paths
        }
      );
      changed +=
        report.cleanedMerged.length +
        report.cleanedEmpty.length +
        report.cleanedOrphans.length +
        report.retried.length +
        report.syncedExternalMerges.length +
        (report.prunedStalePending?.length ?? 0);
    }
    return changed;
  }

  public scheduleWorktreeGc(force = false): void {
    void this.runWorktreeGcAsync(force)
      .then((changed) => {
        if (changed > 0) this.scheduleBroadcast();
      })
      .catch(() => undefined);
  }

  public resolveArchiveIdForSession(sessionId: string): string | null {
    const wsReg = this.getWorkspaceRegistry();
    const ws = wsReg?.resolveBySession(sessionId);
    if (ws) {
      const meta = this.store.findMetaByWorkspaceId(ws.id);
      if (meta) return meta.archiveId;
    }
    const dispatched = this.store.findDispatchedSession(sessionId);
    if (dispatched) return dispatched.meta.archiveId;
    for (const meta of this.store.listAllMetas()) {
      if (meta.unboundAt !== null || meta.mergedIntoArchiveId) continue;
      if (meta.sessionLifecycles?.[sessionId] || meta.dispatchedSessionIds?.includes(sessionId)) {
        return meta.archiveId;
      }
    }
    return null;
  }

  public createWorkspaceStateProvider(): WorkspaceRuntimeStateProvider {
    const buildView = (archiveId: string, sid: string): WorkspaceSessionRuntimeView | null => {
      const meta = this.store.getMetaByArchiveId(archiveId);
      if (!meta) return null;
      const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
      const agentsSvc = this.ctx.get<HostAgentsService>('agents');
      const worktreesSvc = this.ctx.get<HostWorktreesService>('worktrees');
      const liveSession = sessionsSvc?.get(sid);
      if (
        liveSession?.header?.parentSession ||
        liveSession?.header?.origin === 'subagent' ||
        liveSession?.header?.origin === 'side'
      ) {
        return null;
      }
      const liveAgent = agentsSvc?.get(sid);
      const wtState = liveSession ? worktreesSvc?.sessionState?.(liveSession) : undefined;
      const wtFailure = Boolean(wtState?.failure);
      const isWtCreating = Boolean(!wtFailure && (wtState?.creation || wtState?.waiting === 'creation'));
      const confirm = this.pausedSessions.has(sid);
      const hasBlockingChild = this.childActivityTracker.hasBlockingActivity(sid);
      const running =
        this.runningSessions.has(sid) ||
        this.retryingSessions.has(sid) ||
        hasBlockingChild ||
        this.truncationGovernor.isContinuing(sid) ||
        (liveAgent?.status === 'running' && !this.completedSessions.has(sid)) ||
        isWtCreating;
      const error = !running && !confirm && (this.errorSessions.has(sid) || wtFailure);
      const completed =
        !running &&
        (this.completedSessions.has(sid) ||
          Boolean(meta.sessionLifecycles?.[sid]?.acknowledgedAt) ||
          meta.readCompletedSessionIds.includes(sid));

      const wt = meta.lastPath
        ? this.worktreeOrchestrator.getCachedSessionWorktree(liveSession, meta.lastPath, archiveId)
        : undefined;
      const hasUnmergedOrDirtyWorktree = Boolean(
        (wt && ((wt.committedFiles ?? 0) > 0 || (wt.dirtyFiles ?? 0) > 0)) ||
          meta.readyWorktrees.some((card) => card.status === 'pending' && card.sourceSessionId === sid)
      );
      const title = this.resolveSessionTitle(sid, { archiveId, meta, liveSession });
      const createdAtMs = this.sessionCreatedAt.get(sid);

      return {
        sessionId: sid,
        title,
        blank: this.blankSessions.has(sid),
        ...(createdAtMs !== undefined ? { createdAtMs } : {}),
        archived: this.archivedSessions.has(sid) || Boolean(meta.sessionLifecycles?.[sid]?.archivedAt),
        pinned: this.pinnedSessions.has(sid),
        running,
        confirm,
        error,
        completed,
        hasUnmergedOrDirtyWorktree
      };
    };

    return {
      resolveSessionArchiveId: (sid) => this.resolveArchiveIdForSession(sid),
      getSessionRuntimeView: (archiveId, sid) => buildView(archiveId, sid),
      getSessionLastViewedAtMs: (sid) => this.quickQaViewedAt.get(sid) ?? 0,
      listWorkspaceSessions: (archiveId) => {
        const meta = this.store.getMetaByArchiveId(archiveId);
        if (!meta?.workspaceId) return [];
        const wsReg = this.getWorkspaceRegistry();
        const wsEntity = wsReg?.get(meta.workspaceId);
        if (!wsEntity) return [];
        const out: WorkspaceSessionRuntimeView[] = [];
        for (const sid of wsEntity.sessionIds) {
          const view = buildView(archiveId, sid);
          if (view) out.push(view);
        }
        return out;
      },
      onDigestOrArchiveChanged: () => {
        this.scheduleBroadcast();
      }
    };
  }

  private projectArchiveDigestForSnapshot(
    meta: PmMeta,
    wsSessionIds?: ReadonlySet<string>
  ): ArchiveDigest | null | undefined {
    const digest = meta.archiveDigest;
    if (digest === undefined || digest === null) return digest;
    if (digest.dismissedAt) return digest;

    const suppressAutoArchiveReceipt = this.store.isAutoArchiveDigestSuppressed(meta.archiveId);
    const isArchivedOrMissing = (sid: string): boolean => {
      if (this.archivedSessions.has(sid)) return true;
      if (meta.sessionLifecycles?.[sid]?.archivedAt) return true;
      if (wsSessionIds && !wsSessionIds.has(sid)) return true;
      return false;
    };
    const isVisibleArchived = (sid: string): boolean => {
      if (suppressAutoArchiveReceipt) return false;
      const lc = meta.sessionLifecycles?.[sid];
      if (lc && lc.archivedAt === null && !this.archivedSessions.has(sid)) return false;
      return true;
    };
    const isStillSuggestible = (sid: string): boolean => {
      if (isArchivedOrMissing(sid)) return false;
      if (this.store.isArchiveSuggestionDismissed(meta, sid)) return false;
      return true;
    };
    const isStillDebt = (sid: string): boolean => !isArchivedOrMissing(sid);

    const archivedSessionIds = digest.archivedSessionIds.filter(isVisibleArchived);
    const archivedItems =
      digest.archivedItems !== undefined
        ? digest.archivedItems.filter((item) => isVisibleArchived(item.sessionId))
        : undefined;
    const suggestedSessionIds = digest.suggestedSessionIds.filter(isStillSuggestible);
    const suggestedItems =
      digest.suggestedItems !== undefined
        ? digest.suggestedItems.filter((item) => isStillSuggestible(item.sessionId))
        : undefined;
    const debtSessionIds = digest.debtSessionIds.filter(isStillDebt);
    const debtItems =
      digest.debtItems !== undefined
        ? digest.debtItems.filter((item) => isStillDebt(item.sessionId))
        : undefined;

    const hasVisibleItems =
      (archivedItems !== undefined ? archivedItems.length > 0 : archivedSessionIds.length > 0) ||
      (suggestedItems !== undefined ? suggestedItems.length > 0 : suggestedSessionIds.length > 0) ||
      (debtItems !== undefined ? debtItems.length > 0 : debtSessionIds.length > 0);

    return {
      ...digest,
      archivedSessionIds,
      suggestedSessionIds,
      debtSessionIds,
      ...(archivedItems !== undefined ? { archivedItems } : {}),
      ...(suggestedItems !== undefined ? { suggestedItems } : {}),
      ...(debtItems !== undefined ? { debtItems } : {}),
      dismissedAt: hasVisibleItems ? (digest.dismissedAt ?? null) : digest.createdAt
    };
  }

  private buildPmSessionHistory(meta: PmMeta): PmSessionHistoryOption[] {
    const sessionIds: string[] = [];
    const seen = new Set<string>();
    for (const sessionId of [
      meta.pmSessionId,
      ...(meta.previousPmSessionIds ?? []),
      ...(meta.archivedPmSessions ?? [])
    ]) {
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);
      sessionIds.push(sessionId);
    }
    return sessionIds.map((sessionId) => {
      const title = this.sessionTitles.get(sessionId);
      const updatedAtMs = this.sessionUpdatedAt.get(sessionId);
      return {
        sessionId,
        ...(title ? { title } : {}),
        ...(updatedAtMs ? { updatedAt: new Date(updatedAtMs).toISOString() } : {}),
        current: sessionId === meta.pmSessionId
      };
    });
  }

  public buildSnapshot(opts?: { readonly forceReconcile?: boolean }): StudioSnapshot {
    if (opts?.forceReconcile) {
      this.scheduleReconcileCommittedWorktrees(true);
    }
    const projection: WorkspaceProjection = this.disposed
      ? { available: false, complete: false, registry: null, workspaces: [] }
      : this.readWorkspaceProjection();
    if ((!projection.available || !projection.complete) && this.lastSnapshot) {
      const staleSnapshot: StudioSnapshot = { ...this.lastSnapshot, revision: this.revision };
      this.lastSnapshot = staleSnapshot;
      return staleSnapshot;
    }
    if (projection.available && projection.complete) {
      this.sweepIdleQuickQa(Date.now(), false);
      this.reconcileAuthoritativeBindings(
        projection.registry!,
        new Set(projection.workspaces.map((w) => w.workspaceId))
      );
    }
    const workspaces = projection.workspaces;
    const wsReg = projection.registry;
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    const worktreesSvc = this.ctx.get<HostWorktreesService>('worktrees');
    const profileCtx = this.ctx.get<HostProfileContextService>('profileContext');

    const leaders: PmLeader[] = [];
    const tasks: OfficeTask[] = [];

    for (const ws of workspaces) {
      const bundle = this.store.ensureProjectArchive(ws);
      const wsEntity = wsReg?.get(ws.workspaceId);
      const qaHiddenSids = new Set<string>(this.store.collectQuickQaSessionIds(bundle.meta));
      const hiddenPmSids = new Set<string>(
        [
          bundle.meta.pmSessionId,
          ...(bundle.meta.previousPmSessionIds ?? []),
          ...(bundle.meta.archivedPmSessions ?? [])
        ].filter((id): id is string => Boolean(id))
      );
      const wsSessionIds = new Set(wsEntity?.sessionIds ?? []);
      const readCompletedSessionIds = bundle.meta.readCompletedSessionIds.filter((sid) => {
        if (!wsSessionIds.has(sid)) return false;
        // If a newer turn completed after the acknowledged turn, keep the
        // read id out of the snapshot so clients can show the new result.
        const readTurn = bundle.meta.readCompletedSessionTurns?.[sid];
        const latestTurn = this.completedTurns.get(sid);
        return readTurn === undefined || latestTurn === undefined || latestTurn <= readTurn;
      });
      const runningScope = this.collectRunningWorktreeScope(wsEntity, ws.path, bundle.meta.archiveId);
      const wsEffectivePrefs = this.store.resolveEffectivePreferences(bundle.meta.archiveId);
      const isAutoGreen = wsEffectivePrefs.mergePolicy === 'auto_green';
      const nowForCards = Date.now();
      const latestReadyWorktrees = bundle.meta.readyWorktrees.map((card) => {
        if (card.status !== 'pending') return card;
        const resolveSid = card.conflictResolveSessionId ?? undefined;
        const resolveStartedMs = card.conflictResolveStartedAt
          ? Date.parse(card.conflictResolveStartedAt)
          : NaN;
        const withinStartupGrace =
          Boolean(card.conflictResolving) &&
          Number.isFinite(resolveStartedMs) &&
          nowForCards - resolveStartedMs < 15_000;
        const inProgress =
          (card.sourceSessionId !== undefined && runningScope.sessionIds.has(card.sourceSessionId)) ||
          (resolveSid !== undefined && runningScope.sessionIds.has(resolveSid)) ||
          runningScope.branches.has(card.branch) ||
          anyPathOccupies(runningScope.paths, card.worktreePath);
        const conflictResolving = Boolean(card.conflictResolving) && (inProgress || withinStartupGrace);
        const branchKey = `${bundle.meta.archiveId}:${card.branch}`;
        const autoMerging =
          isAutoGreen &&
          !inProgress &&
          !conflictResolving &&
          (this.autoMergingBranches.has(branchKey) ||
            (card.sourceSessionId !== undefined &&
              (this.pendingSettleTimers.has(card.sourceSessionId) ||
                this.settlingSessions.has(card.sourceSessionId))));
        const autoMergeFallback = this.autoMergeFallbackBranches.has(branchKey);
        return {
          ...card,
          ...(inProgress ? { inProgress: true } : {}),
          ...(autoMerging ? { autoMerging: true } : {}),
          ...(autoMergeFallback ? { autoMergeFallback: true } : {}),
          ...(conflictResolving ? { conflictResolving: true } : { conflictResolving: false })
        };
      });

      const pal = LEADER_PALETTES[hashIndex(ws.workspaceId, LEADER_PALETTES.length)] ?? LEADER_PALETTES[0]!;
      const pmId = `pm-${ws.workspaceId}`;
      const readSet = new Set(readCompletedSessionIds);
      const wsSessionIdsList = wsEntity?.sessionIds ?? [];
      const existingSeatMap = bundle.meta.deskSeatOrder ?? {};
      const unassignedCandidates: { readonly sid: string; readonly firstSeenMs: number; readonly wsIdx: number }[] = [];
      wsSessionIdsList.forEach((sid, wsIdx) => {
        if (hiddenPmSids.has(sid) || qaHiddenSids.has(sid) || this.archivedSessions.has(sid)) return;
        if (sid in existingSeatMap) return;
        const liveSession = sessionsSvc?.get(sid);
        if (
          liveSession?.header?.parentSession ||
          liveSession?.header?.origin === 'subagent' ||
          liveSession?.header?.origin === 'side'
        ) {
          return;
        }
        const liveAgent = agentsSvc?.get(sid);
        const isActiveNow =
          this.errorSessions.has(sid) ||
          this.pausedSessions.has(sid) ||
          this.runningSessions.has(sid) ||
          liveAgent?.status === 'running' ||
          this.completedSessions.has(sid);
        if (!isActiveNow && readSet.has(sid)) return;
        const dispatchedAtRaw = bundle.meta.dispatchedSessions?.[sid]?.dispatchedAt;
        const dispatchedMs = dispatchedAtRaw ? Date.parse(dispatchedAtRaw) : NaN;
        const createdMs = this.sessionCreatedAt.get(sid);
        const firstSeenMs = Number.isFinite(dispatchedMs)
          ? dispatchedMs
          : typeof createdMs === 'number' && Number.isFinite(createdMs)
            ? createdMs
            : Number.MAX_SAFE_INTEGER;
        unassignedCandidates.push({ sid, firstSeenMs, wsIdx });
      });
      unassignedCandidates.sort((a, b) => {
        if (a.firstSeenMs !== b.firstSeenMs) return a.firstSeenMs - b.firstSeenMs;
        if (a.wsIdx !== b.wsIdx) return a.wsIdx - b.wsIdx;
        return a.sid.localeCompare(b.sid);
      });
      const seatOrderMap =
        unassignedCandidates.length > 0
          ? this.store.ensureDeskSeatOrders(
              bundle.meta.archiveId,
              unassignedCandidates.map((c) => c.sid),
              wsSessionIds
            ).deskSeatOrder
          : existingSeatMap;
      const gitCapability = this.worktreeOrchestrator.getCachedWorkspaceGitCapability(ws.path, () => {
        this.scheduleBroadcast();
      });
      const snapshotNowMs = Date.now();
      const liveStandingQuickQas = this.store.getStandingQuickQas(bundle.meta).map((qa) => {
        const qaSid = qa.sessionId;
        const liveTrunc = qaSid ? this.truncationGovernor.getState(qaSid) : undefined;
        const qaChild = qaSid ? this.childActivityTracker.getState(qaSid) : undefined;
        const qaHasChild = Boolean(
          qaSid && this.childActivityTracker.hasBlockingActivity(qaSid)
        );
        const qaSubagents = qaSid
          ? Math.min(32, this.childActivityTracker.getActiveSubagentCount(qaSid))
          : 0;
        const isQaRunning = Boolean(
          qaSid &&
            (this.runningSessions.has(qaSid) ||
              this.retryingSessions.has(qaSid) ||
              qaHasChild ||
              liveTrunc?.phase === 'continuing')
        );
        const isQaConfirm = Boolean(!isQaRunning && qaSid && this.pausedSessions.has(qaSid));
        const isQaError = Boolean(
          !isQaRunning &&
            !isQaConfirm &&
            qaSid &&
            (this.errorSessions.has(qaSid) ||
              liveTrunc?.phase === 'exhausted' ||
              liveTrunc?.phase === 'paused')
        );
        const qaStatus = isQaRunning
          ? ('running' as const)
          : isQaConfirm
            ? ('confirm' as const)
            : isQaError
              ? ('error' as const)
              : (qa.status ?? ('done' as const));
        if (qaSid && qaStatus === 'running' && !this.sessionTimers.get(qaSid)) {
          this.rehydrateSessionTimer(qaSid, true, snapshotNowMs);
        }
        const qaTimer = qaSid ? this.sessionTimers.get(qaSid) : undefined;
        const effectiveQaTrunc =
          qaStatus === 'running' && liveTrunc?.phase !== 'continuing'
            ? undefined
            : (liveTrunc ?? (qaStatus === 'error' ? qa.truncation : undefined));
        const dshQaState = qaSid ? this.dshReadStates.get(qaSid) : undefined;
        const qaReadTurn = qaSid ? bundle.meta.readCompletedSessionTurns?.[qaSid] : undefined;
        const qaLatestTurn = qaSid ? this.completedTurns.get(qaSid) : undefined;
        const qaPersistedReadValid = Boolean(
          qaSid &&
            bundle.meta.readCompletedSessionIds.includes(qaSid) &&
            (qaReadTurn === undefined || qaLatestTurn === undefined || qaLatestTurn <= qaReadTurn)
        );
        const isQaDshRead = Boolean(
          dshQaState &&
            dshQaState.completedTurn > 0 &&
            dshQaState.readTurn >= dshQaState.completedTurn &&
            !dshQaState.manualUnread
        );
        const isQaRead =
          qaStatus === 'done' && (qa.read === true || qaPersistedReadValid || isQaDshRead);
        return {
          ...qa,
          status: qaStatus,
          ...(isQaRead ? { read: true } : {}),
          ...(qaSubagents > 0 ? { subagents: qaSubagents } : {}),
          ...(qaChild ? { childActivity: qaChild } : {}),
          ...(qaTimer ? { timer: qaTimer } : {}),
          ...(effectiveQaTrunc ? { truncation: effectiveQaTrunc } : {})
        };
      });
      const latestStandingQuickQa = liveStandingQuickQas[liveStandingQuickQas.length - 1] ?? null;
      const pmSid = bundle.meta.pmSessionId;
      const pmLiveAgentStatus = pmSid ? agentsSvc?.get(pmSid)?.status : undefined;
      const pmLivePaused = Boolean(
        pmSid &&
          (this.pausedSessions.has(pmSid) ||
            pmLiveAgentStatus === 'paused' ||
            pmLiveAgentStatus === 'confirm')
      );
      const pmLiveRunning = Boolean(
        pmSid &&
          (this.runningSessions.has(pmSid) ||
            this.retryingSessions.has(pmSid) ||
            pmLiveAgentStatus === 'running')
      );
      const pmSelfRunning = pmLiveRunning && !pmLivePaused;
      const rawPmTruncation = pmSid ? (this.truncationGovernor.getState(pmSid) ?? null) : null;
      const pmTruncation =
        rawPmTruncation && pmLiveRunning && rawPmTruncation.phase !== 'continuing' ? null : rawPmTruncation;
      leaders.push({
        id: pmId,
        workspaceId: ws.workspaceId,
        workspacePath: ws.path,
        ...(gitCapability ? { gitCapability } : {}),
        archiveId: bundle.meta.archiveId,
        name: ws.name,
        short: shortenName(ws.name),
        accent: pal.accent,
        shirt: pal.shirt,
        hair: pal.hair,
        skin: pal.skin,
        quickQa: latestStandingQuickQa,
        ...(liveStandingQuickQas.length > 0 ? { quickQas: liveStandingQuickQas } : {}),
        timeline: projectTimelineForSnapshot(bundle.timeline),
        projectFile: bundle.projectMd,
        memoryFile: bundle.memoryMd,
        pendingNotes: bundle.meta.pendingNotes,
        repoSources: bundle.repoSources,
        prefOverrides: bundle.prefOverrides,
        readyWorktrees: latestReadyWorktrees,
        ...(bundle.meta.deliverables && bundle.meta.deliverables.length > 0
          ? { deliverables: bundle.meta.deliverables }
          : {}),
        ...(() => {
          const events = this.pmFeedbackEvents.get(bundle.meta.archiveId);
          if (!events || events.length === 0) return {};
          const unreadEvents = events.filter((e) => {
            if (!e.sessionId) return true;
            if (readSet.has(e.sessionId) || this.isSessionCurrentlyMarkedRead(bundle.meta, e.sessionId)) {
              return false;
            }
            if (
              e.kind === 'qa_done' &&
              !this.store.isQuickQaSession(bundle.meta, e.sessionId) &&
              bundle.meta.dispatchedSessions?.[e.sessionId]?.kind === 'desk'
            ) {
              return false;
            }
            return true;
          });
          return unreadEvents.length > 0 ? { recentFeedbackEvents: unreadEvents } : {};
        })(),
        ...(() => {
          const proj = this.leaderKernelProjectionProvider?.(bundle.meta.archiveId);
          if (!proj) return {};
          return {
            ...(proj.recentMessageEnvelopes && proj.recentMessageEnvelopes.length > 0
              ? { recentMessageEnvelopes: [...proj.recentMessageEnvelopes] }
              : {}),
            ...(proj.contractRev !== undefined ? { contractRev: proj.contractRev } : {}),
            ...(proj.resourceSummary ? { resourceSummary: proj.resourceSummary } : {})
          };
        })(),
        // Expose only ids still present in this workspace so clients can mask
        // stale DSH unread reminders after remount/reconnect without growing
        // every snapshot with old archive history.
        readCompletedSessionIds,
        suggestedRecovery: bundle.suggestedRecovery,
        pmSessionId: bundle.meta.pmSessionId ?? null,
        ...(pmSelfRunning ? { pmRunning: true } : {}),
        ...(pmTruncation ? { pmTruncation } : {}),
        pmSessionHistory: this.buildPmSessionHistory(bundle.meta),
        ...(() => {
          const livePmModelSelection = readLivePmModelSelection(this.ctx, bundle.meta);
          return {
            pmModelLabel: livePmModelSelection
              ? `${livePmModelSelection.provider} / ${livePmModelSelection.model}`
              : (bundle.meta.pmModelLabel ?? null),
            pmModelSelection: livePmModelSelection
          };
        })(),
        quickQaSessionId: bundle.meta.quickQaSessionId ?? null,
        quickQaSessionIds: [...qaHiddenSids],
        deskSeatOrder: { ...seatOrderMap },
        awaitingDispatches: this.waitGuard ? this.waitGuard.listAwaiting(bundle.meta.archiveId) : [],
        ...(bundle.meta.archivedPmSessions && bundle.meta.archivedPmSessions.length > 0
          ? { archivedPmSessions: [...bundle.meta.archivedPmSessions] }
          : {}),
        ...(() => {
          const projectedDigest = this.projectArchiveDigestForSnapshot(
            bundle.meta,
            wsEntity ? wsSessionIds : undefined
          );
          return projectedDigest !== undefined ? { archiveDigest: projectedDigest } : {};
        })(),
        ...(bundle.meta.autoArchiveDigestDismissedAt !== undefined
          ? { autoArchiveDigestDismissedAt: bundle.meta.autoArchiveDigestDismissedAt }
          : {}),
        ...(() => {
          const rawRecent =
            bundle.meta.recentAutoArchivedItems !== undefined
              ? bundle.meta.recentAutoArchivedItems
              : (bundle.meta.archiveDigest?.archivedItems ?? []).filter((item) => item.kind !== 'pm');
          const filtered = rawRecent.filter((item) => {
            const lc = bundle.meta.sessionLifecycles?.[item.sessionId];
            return !(lc && lc.archivedAt === null && !this.archivedSessions.has(item.sessionId));
          });
          return filtered.length > 0 ? { recentAutoArchivedItems: filtered } : {};
        })(),
        ...(bundle.meta.workRound !== undefined ? { workRound: bundle.meta.workRound } : {}),
        ...(bundle.meta.pmGovernance !== undefined ? { pmGovernance: bundle.meta.pmGovernance } : {}),
        ...(bundle.meta.sessionLifecycles ? { sessionLifecycles: bundle.meta.sessionLifecycles } : {}),
        ...(bundle.meta.legacyMigrationBackupId !== undefined
          ? { legacyMigrationBackupId: bundle.meta.legacyMigrationBackupId }
          : {})
      });

      const effectivePrefs = this.store.resolveEffectivePreferences(bundle.meta.archiveId);
      const deskIdleOffMs = (effectivePrefs.deskIdleOffMinutes ?? 20) * 60_000;
      const nowMs = Date.now();
      const wsTasks: OfficeTask[] = [];
      for (const sid of wsSessionIdsList) {
        if (hiddenPmSids.has(sid) || qaHiddenSids.has(sid) || this.archivedSessions.has(sid)) {
          continue;
        }
        const liveSession = sessionsSvc?.get(sid);
        // Only surface top-level workspace development sessions (skip subagents/side sessions)
        if (
          liveSession?.header?.parentSession ||
          liveSession?.header?.origin === 'subagent' ||
          liveSession?.header?.origin === 'side'
        ) {
          continue;
        }

        const liveAgent = agentsSvc?.get(sid);
        const wtState = liveSession ? worktreesSvc?.sessionState?.(liveSession) : undefined;
        const wtFailureMsg =
          wtState?.failure?.message?.trim() || (wtState?.failure ? 'Worktree 创建失败，等待处理' : '');
        const isWtCreating = Boolean(!wtFailureMsg && (wtState?.creation || wtState?.waiting === 'creation'));
        const truncState = this.truncationGovernor.getState(sid);
        const isTruncContinuing = Boolean(truncState?.truncated && truncState.phase === 'continuing');
        const isTruncBlocked = Boolean(
          truncState?.truncated && (truncState.phase === 'exhausted' || truncState.phase === 'paused')
        );
        const childState = this.childActivityTracker.getState(sid);
        const hasBlockingChild = this.childActivityTracker.hasBlockingActivity(sid);
        const activeSubagentCount = Math.min(32, this.childActivityTracker.getActiveSubagentCount(sid));

        const isParentRunning =
          this.runningSessions.has(sid) ||
          this.retryingSessions.has(sid) ||
          (liveAgent?.status === 'running' && !this.completedSessions.has(sid));
        const isRunning =
          isParentRunning || hasBlockingChild || isTruncContinuing || isWtCreating;
        const isConfirm = this.pausedSessions.has(sid);
        const isError =
          !isRunning &&
          !isConfirm &&
          (this.errorSessions.has(sid) || Boolean(wtFailureMsg) || isTruncBlocked);
        const lifecycle = bundle.meta.sessionLifecycles?.[sid];
        const isDoneUnread = !isError && !isRunning && this.completedSessions.has(sid) && !readSet.has(sid);
        const isAckStandby =
          !isError &&
          !isConfirm &&
          !isRunning &&
          !isDoneUnread &&
          isAcknowledgedDeskStillSeated(lifecycle, nowMs, deskIdleOffMs);

        if (!isError && !isConfirm && !isRunning && !isDoneUnread && !isAckStandby) {
          continue;
        }

        let status: TaskStatus = 'running';
        let progress = '执行中';
        const resolvedErrorMsg =
          this.errorSessions.get(sid) ??
          (isTruncBlocked && truncState ? formatTruncationErrorMessage(truncState) : undefined) ??
          (wtFailureMsg ? `Worktree 创建失败：${wtFailureMsg}` : undefined);
        if (isError) {
          status = 'error';
          progress = resolvedErrorMsg ?? '执行中断';
        } else if (isConfirm) {
          status = 'confirm';
          progress = '等待人工确认后继续';
        } else if (isTruncContinuing && truncState) {
          status = 'running';
          progress = formatTruncationProgressMessage(truncState);
        } else if (hasBlockingChild && !isParentRunning) {
          status = 'running';
          progress = formatChildActivityProgress(childState) ?? '子 Agent 运行中...';
        } else if (isDoneUnread) {
          status = 'done';
          progress = '已完成，待你查阅';
        } else if (isAckStandby) {
          status = 'done';
          progress = '已读，在工位安静待命';
        } else if (isWtCreating && !this.runningSessions.has(sid) && liveAgent?.status !== 'running') {
          progress = '正在创建独立 Worktree';
        }

        const wt = this.worktreeOrchestrator.getCachedSessionWorktree(
          liveSession,
          ws.path,
          bundle.meta.archiveId,
          () => this.scheduleWorktreeRefreshBroadcast()
        );
        const wtBranchKey = wt ? `${bundle.meta.archiveId}:${wt.branch}` : undefined;
        const matchingCard = wt
          ? latestReadyWorktrees.find((rw) => rw.branch === wt.branch)
          : undefined;
        const hasPendingMerge = Boolean(
          wt &&
            matchingCard &&
            matchingCard.status === 'pending' &&
            matchingCard.inProgress !== true
        );
        const isTaskAutoMerging = Boolean(
          wt &&
            wtBranchKey &&
            isAutoGreen &&
            status === 'done' &&
            !isAckStandby &&
            !isError &&
            matchingCard?.status !== 'merged' &&
            matchingCard?.status !== 'kept' &&
            matchingCard?.conflictResolving !== true &&
            (this.autoMergingBranches.has(wtBranchKey) ||
              this.pendingSettleTimers.has(sid) ||
              this.settlingSessions.has(sid))
        );
        if (isTaskAutoMerging) {
          this.sessionAutoMergeSignaled.add(sid);
        }
        const isTaskAutoMergeFallback = Boolean(
          wt &&
            wtBranchKey &&
            matchingCard?.status !== 'merged' &&
            matchingCard?.status !== 'kept' &&
            (this.autoMergeFallbackBranches.has(wtBranchKey) ||
              Boolean(matchingCard?.autoMergeFallback))
        );
        const enrichedWt = wt
          ? {
              ...wt,
              waitingMerge: hasPendingMerge,
              ...(isTaskAutoMerging ? { autoMerging: true } : {}),
              ...(isTaskAutoMergeFallback ? { autoMergeFallback: true } : {})
            }
          : undefined;

        const generatedTaskTitle = cleanRealSessionTitle(this.currentTaskTitles.get(sid)?.title);
        const title = this.resolveSessionTitle(sid, {
          archiveId: bundle.meta.archiveId,
          meta: bundle.meta,
          liveSession
        });
        if (!this.sessionTitles.has(sid) && !this.blankSessions.has(sid)) {
          void this.hydrateMissingSessionTitles([sid]);
        }
        const updatedTs = this.sessionUpdatedAt.get(sid);
        const seatOrder = seatOrderMap[sid];
        const ctxObs = this.contextGovernor.getSessionObservation(sid);
        if (status === 'running' && !this.sessionTimers.get(sid)) {
          if (isWtCreating && !this.runningSessions.has(sid) && liveAgent?.status !== 'running') {
            this.sessionTimers.markDispatched(sid, nowMs);
          } else {
            this.rehydrateSessionTimer(sid, true, nowMs);
          }
        }
        const taskTimer = this.sessionTimers.get(sid);

        wsTasks.push({
          id: sid,
          pmId,
          sessionId: sid,
          status,
          ...(isAckStandby ? { read: true } : {}),
          ...(lifecycle?.acknowledgedAt ? { acknowledgedAt: lifecycle.acknowledgedAt } : {}),
          ...(ctxObs?.handoffSuggested ? { handoffSuggested: true } : {}),
          ...(ctxObs ? { contextRatio: Math.min(2, Math.max(0, ctxObs.ratio)), compactionCount: ctxObs.compactionCount } : {}),
          subagents: activeSubagentCount,
          title: title.slice(0, 120),
          ...(generatedTaskTitle ? { taskTitle: generatedTaskTitle } : {}),
          ...(seatOrder !== undefined ? { seatOrder } : {}),
          progress,
          updatedAt: updatedTs ? new Date(updatedTs).toISOString() : undefined,
          errorMsg: isError ? resolvedErrorMsg : undefined,
          question: isConfirm ? '该工位正在等待你的审批或回复，点击进入会话处理。' : undefined,
          worktree: enrichedWt,
          ...(taskTimer ? { timer: taskTimer } : {}),
          ...(truncState?.truncated ? { truncation: truncState } : {}),
          ...(childState ? { childActivity: childState } : {}),
          logs: []
        });
      }

      const lifecyclesMap = bundle.meta.sessionLifecycles
        ? new Map([[pmId, bundle.meta.sessionLifecycles]])
        : new Map();
      const collapsedWsTasks = collapseHandoffTaskChains(wsTasks, lifecyclesMap);
      collapsedWsTasks.sort((a, b) => {
        const sa = a.seatOrder ?? Number.MAX_SAFE_INTEGER;
        const sb = b.seatOrder ?? Number.MAX_SAFE_INTEGER;
        return sa !== sb ? sa - sb : a.id.localeCompare(b.id);
      });
      tasks.push(...collapsedWsTasks);
      const queuedForWs = this.leaderKernelProjectionProvider?.(bundle.meta.archiveId)?.queuedTasks;
      if (queuedForWs && queuedForWs.length > 0) {
        tasks.push(...queuedForWs);
      }
    }

    const snapshot: StudioSnapshot = assertValidContract(
      StudioSnapshotSchema,
      {
        revision: this.revision,
        hostInstanceId: this.hostInstanceId,
        serverTimeMs: Date.now(),
        dshVersion: profileCtx?.runtimeVersion ?? '0.4.0-rc.1',
        globalPreferences: this.store.getGlobalPreferences(),
        availableModels: this.availableModels,
        leaders,
        tasks,
        unboundArchives: this.store.listUnboundArchives()
      },
      'StudioSnapshot'
    );

    this.lastSnapshot = snapshot;
    this.snapshotDirty = false;
    return snapshot;
  }

  private async readSettledSessionTailEvents(
    sessionId: string,
    liveSession: HostSession,
    tailWindow = 240
  ): Promise<readonly HostSessionEvent[]> {
    const seq = typeof liveSession.seq === 'number' && Number.isFinite(liveSession.seq) ? liveSession.seq : -1;
    const canCacheBySeq = seq > 0;
    const now = Date.now();
    if (canCacheBySeq) {
      const cached = this.settledEventsCache.get(sessionId);
      if (cached && cached.seq === seq && now - cached.at < 2_500) {
        return cached.events;
      }
    }
    const inflightKey = canCacheBySeq ? `${sessionId}:${seq}` : null;
    if (inflightKey) {
      const inflight = this.settledEventsInflight.get(inflightKey);
      if (inflight) return inflight;
    }

    const job = (async (): Promise<readonly HostSessionEvent[]> => {
      let events: readonly HostSessionEvent[] = [];
      try {
        if (typeof liveSession.readEvents === 'function') {
          if (seq > tailWindow) {
            const tail = await liveSession.readEvents(Math.max(0, seq - tailWindow), seq);
            events = tail.length > 0 ? tail : await liveSession.readEvents();
          } else {
            events = await liveSession.readEvents();
          }
        } else if (typeof liveSession.snapshotEvents === 'function') {
          events = liveSession.snapshotEvents();
        }
      } catch {
        events = [];
      }
      if (canCacheBySeq && events.length > 0) {
        if (this.settledEventsCache.size >= 64) {
          const oldestKey = this.settledEventsCache.keys().next().value;
          if (oldestKey !== undefined) this.settledEventsCache.delete(oldestKey);
        }
        this.settledEventsCache.set(sessionId, { seq, at: Date.now(), events });
      }
      return events;
    })();
    if (inflightKey) {
      this.settledEventsInflight.set(inflightKey, job);
    }
    try {
      return await job;
    } finally {
      if (inflightKey && this.settledEventsInflight.get(inflightKey) === job) {
        this.settledEventsInflight.delete(inflightKey);
      }
    }
  }

  private async withTitleLlmSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeTitleLlmCount >= 3) {
      await new Promise<void>((resolve) => {
        this.titleLlmWaiters.push(resolve);
      });
    }
    this.activeTitleLlmCount += 1;
    try {
      return await fn();
    } finally {
      this.activeTitleLlmCount = Math.max(0, this.activeTitleLlmCount - 1);
      const next = this.titleLlmWaiters.shift();
      if (next) next();
    }
  }

  public getSnapshot(): StudioSnapshot {
    if (this.lastSnapshot && !this.snapshotDirty) return this.lastSnapshot;
    return this.buildSnapshot();
  }

  public listWorkspaceActiveTasks(pmId: string): readonly OfficeTask[] {
    const snap = this.lastSnapshot ?? this.buildSnapshot();
    return snap.tasks.filter((t) => t.pmId === pmId);
  }

  public notifyChanged(): StudioSnapshot {
    if (this.disposed) {
      return this.lastSnapshot ?? this.buildSnapshot();
    }
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    if (this.activityEmitTimer) {
      clearTimeout(this.activityEmitTimer);
      this.activityEmitTimer = null;
    }
    this.lastBroadcastAt = Date.now();
    this.revision += 1;
    const snap = this.buildSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // ignore closed listener
      }
    }
    return snap;
  }

  public scheduleBroadcast(): void {
    if (this.disposed) return;
    this.snapshotDirty = true;
    if (this.activityEmitTimer) {
      clearTimeout(this.activityEmitTimer);
      this.activityEmitTimer = null;
    }
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.notifyChanged();
    }, 120);
  }

  private scheduleActivityBroadcast(): void {
    if (this.disposed) return;
    this.snapshotDirty = true;
    if (this.emitTimer || this.activityEmitTimer) return;
    const elapsed = Date.now() - this.lastBroadcastAt;
    const delayMs = elapsed >= 1500 ? 1500 : Math.max(1500 - elapsed, 120);
    this.activityEmitTimer = setTimeout(() => {
      this.activityEmitTimer = null;
      this.notifyChanged();
    }, delayMs);
  }

  /**
   * Background worktree-cache refreshes are low priority: while an activity
   * burst is already throttled, let the scheduled activity frame carry their
   * result instead of upgrading it to an immediate broadcast.
   */
  private scheduleWorktreeRefreshBroadcast(): void {
    if (this.activityEmitTimer) return;
    this.scheduleBroadcast();
  }

  public subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async resolveObservedCompletedTurn(sessionId: string): Promise<number | undefined> {
    let best = this.completedTurns.get(sessionId);
    const dshTurn = this.dshReadStates.get(sessionId)?.completedTurn;
    if (typeof dshTurn === 'number' && Number.isFinite(dshTurn) && dshTurn > 0) {
      const floored = Math.floor(dshTurn);
      best = best === undefined ? floored : Math.max(best, floored);
    }
    if (best === undefined) {
      const liveSession = this.ctx.get<HostSessionsService>('sessions')?.get(sessionId);
      if (liveSession) {
        let events: readonly HostSessionEvent[] = [];
        try {
          if (typeof liveSession.snapshotEvents === 'function') {
            events = liveSession.snapshotEvents();
          }
          if (events.length === 0 && typeof liveSession.readEvents === 'function') {
            events = await this.readSettledSessionTailEvents(sessionId, liveSession);
          }
        } catch {
          events = [];
        }
        for (const ev of events) {
          if (ev?.type === 'turn/end') {
            const turn = Number(ev.data?.['turn']);
            if (Number.isFinite(turn) && turn >= 0) {
              const floored = Math.floor(turn);
              best = best === undefined ? floored : Math.max(best, floored);
            }
          }
        }
      }
    }
    if (best !== undefined) {
      this.completedTurns.set(sessionId, Math.max(this.completedTurns.get(sessionId) ?? 0, best));
    }
    return best;
  }

  private async markSessionReadInternal(
    archiveId: string,
    sessionId: string,
    opts?: { readonly retired?: boolean }
  ): Promise<void> {
    const knownTurn = await this.resolveObservedCompletedTurn(sessionId);
    // Persist the genuinely observed turn when known. Never fabricate a bogus `0`
    // turn when the session's turn count could not be observed (e.g. dormant session
    // after restart), otherwise later historical `turn/end` hydration (turn > 0) would
    // compare `latestTurn <= 0` and falsely evict the user's explicit read mark.
    this.store.markSessionCompletedRead(archiveId, sessionId, knownTurn);
    this.clearPmFeedbackEventsForSession(archiveId, sessionId);
    // The Host also owns DSH's shared reading records. A live task only clears
    // through the latest turn this plugin actually observed; otherwise a turn
    // that completed concurrently could be swallowed. Retiring a Quick Q&A
    // session (closed/superseded) may clear its latest completion outright.
    const sessionStatus = this.ctx.get<HostSessionStatusService>('sessionStatus');
    if (sessionStatus && typeof sessionStatus.mark === 'function') {
      const throughTurn = opts?.retired ? Number.MAX_SAFE_INTEGER : (knownTurn ?? 0);
      await sessionStatus
        .mark(sessionId, { type: 'read', throughTurn })
        .catch(() => undefined);
    }
  }

  /** Public for Quick Q&A close; callers decide whether the session is retired. */
  public async markSessionReadForArchive(
    archiveId: string,
    sessionId: string,
    opts?: { readonly retired?: boolean }
  ): Promise<void> {
    await this.markSessionReadInternal(archiveId, sessionId, opts);
  }

  private resolveReadTargetArchive(
    rawPmId: string,
    rawSessionId: string
  ):
    | {
        readonly ok: true;
        readonly pmId: string;
        readonly sessionId: string;
        readonly wsEntity: ReturnType<WorkspaceRegistryService['get']>;
        readonly meta: PmMeta;
      }
    | {
        readonly ok: false;
        readonly statusCode: 400 | 404;
        readonly taskId: string;
        readonly error: string;
        readonly snapshot: StudioSnapshot;
      } {
    const pmId = rawPmId.trim();
    const sessionId = rawSessionId.trim();
    if (!pmId || !sessionId) {
      return {
        ok: false,
        statusCode: 400,
        taskId: sessionId,
        error: 'pmId 和 taskId 不能为空',
        snapshot: this.getSnapshot()
      };
    }

    const wsId = pmId.replace(/^pm-/, '');
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const wsEntity = wsReg?.get(wsId);
    let meta = this.store.findMetaByWorkspaceId(wsId);
    if (!meta && wsEntity) {
      const wsPath = this.resolveWorkspacePath(wsEntity.defaultEnvironmentId);
      if (wsPath) {
        meta = this.store.ensureProjectArchive({
          workspaceId: wsEntity.id,
          name: wsEntity.title,
          path: wsPath
        }).meta;
      }
    }
    if (!meta) {
      return {
        ok: false,
        statusCode: 404,
        taskId: sessionId,
        error: '未找到对应项目工作区或档案',
        snapshot: this.getSnapshot()
      };
    }
    return { ok: true, pmId, sessionId, wsEntity, meta };
  }

  private checkSessionReadyToMarkRead(sessionId: string): string | null {
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    const worktreesSvc = this.ctx.get<HostWorktreesService>('worktrees');
    const liveSession = sessionsSvc?.get(sessionId);
    if (
      liveSession?.header?.parentSession ||
      liveSession?.header?.origin === 'subagent' ||
      liveSession?.header?.origin === 'side'
    ) {
      return '非一级工位任务会话不支持任务已读归档';
    }

    const liveAgent = agentsSvc?.get(sessionId);
    const wtState = liveSession ? worktreesSvc?.sessionState?.(liveSession) : undefined;
    const wtFailureMsg =
      wtState?.failure?.message?.trim() || (wtState?.failure ? 'Worktree 创建失败，等待处理' : '');
    const isWtCreating = Boolean(!wtFailureMsg && (wtState?.creation || wtState?.waiting === 'creation'));

    const isConfirm = this.pausedSessions.has(sessionId);
    const isTruncated = this.truncationGovernor.isTruncated(sessionId);
    const hasBlockingChild = this.childActivityTracker.hasBlockingActivity(sessionId);
    const isRunning =
      this.runningSessions.has(sessionId) ||
      this.retryingSessions.has(sessionId) ||
      hasBlockingChild ||
      (liveAgent?.status === 'running' && !this.completedSessions.has(sessionId)) ||
      isWtCreating;
    const isError = !isRunning && !isConfirm && (this.errorSessions.has(sessionId) || Boolean(wtFailureMsg));

    if (isTruncated) return '输出被截断未完成的任务不能标记已读，请先继续输出或确认处理';
    if (isError) return '报错中的任务不能标记已读，请先重试或排障';
    if (isConfirm) return '待确认任务不能标记已读，请先进入会话确认处理';
    if (hasBlockingChild) return '该会话仍有子 Agent 或后台任务运行中，不能标记已读，请等待全部完成后再处理';
    if (isRunning) return '运行中的任务不能标记已读，请等待任务完成';
    return null;
  }

  public async markQuickQaRead(
    rawPmId: string,
    rawSessionId: string
  ): Promise<{
    readonly ok: boolean;
    readonly statusCode: 200 | 400 | 404 | 409;
    readonly taskId: string;
    readonly alreadyRead?: boolean;
    readonly error?: string;
    readonly snapshot: StudioSnapshot;
  }> {
    const resolved = this.resolveReadTargetArchive(rawPmId, rawSessionId);
    if (!resolved.ok) return resolved;
    const { sessionId, meta } = resolved;

    if (!this.store.isQuickQaSession(meta, sessionId)) {
      return {
        ok: false,
        statusCode: 404,
        taskId: sessionId,
        error: '未找到对应的只读调研助手会话',
        snapshot: this.getSnapshot()
      };
    }

    const standingQa = this.store.getStandingQuickQas(meta).find((q) => q.sessionId === sessionId);
    if (standingQa?.status === 'error') {
      return {
        ok: false,
        statusCode: 409,
        taskId: sessionId,
        error: '报错中的任务不能标记已读，请先重试或排障',
        snapshot: this.getSnapshot()
      };
    }
    const blocker = this.checkSessionReadyToMarkRead(sessionId);
    if (blocker) {
      return {
        ok: false,
        statusCode: 409,
        taskId: sessionId,
        error: blocker,
        snapshot: this.getSnapshot()
      };
    }

    const alreadyRead =
      meta.readCompletedSessionIds.includes(sessionId) && !this.completedSessions.has(sessionId);
    await this.markSessionReadInternal(meta.archiveId, sessionId);
    this.completedSessions.delete(sessionId);
    const snapshot = this.notifyChanged();
    return {
      ok: true,
      statusCode: 200,
      taskId: sessionId,
      alreadyRead,
      snapshot
    };
  }

  public async markTaskRead(
    rawPmId: string,
    rawSessionId: string
  ): Promise<{
    readonly ok: boolean;
    readonly statusCode: 200 | 400 | 404 | 409;
    readonly taskId: string;
    readonly alreadyRead?: boolean;
    readonly error?: string;
    readonly snapshot: StudioSnapshot;
  }> {
    const resolved = this.resolveReadTargetArchive(rawPmId, rawSessionId);
    if (!resolved.ok) return resolved;
    const { sessionId, wsEntity, meta } = resolved;

    if (sessionId === meta.pmSessionId || this.store.isQuickQaSession(meta, sessionId)) {
      return {
        ok: false,
        statusCode: 409,
        taskId: sessionId,
        error: 'PM 对话或简单问答会话不支持任务已读归档',
        snapshot: this.getSnapshot()
      };
    }

    const inWorkspace = Boolean(wsEntity?.sessionIds.includes(sessionId));
    const knownCompleted =
      this.completedSessions.has(sessionId) || meta.readCompletedSessionIds.includes(sessionId);
    if (wsEntity && !inWorkspace && !knownCompleted) {
      return {
        ok: false,
        statusCode: 404,
        taskId: sessionId,
        error: '未在当前项目工作区找到对应任务会话',
        snapshot: this.getSnapshot()
      };
    }

    const blocker = this.checkSessionReadyToMarkRead(sessionId);
    if (blocker) {
      return {
        ok: false,
        statusCode: 409,
        taskId: sessionId,
        error: blocker,
        snapshot: this.getSnapshot()
      };
    }

    const alreadyRead =
      meta.readCompletedSessionIds.includes(sessionId) && !this.completedSessions.has(sessionId);
    await this.markSessionReadInternal(meta.archiveId, sessionId);
    this.completedSessions.delete(sessionId);
    // Rule 1 · Acknowledgment: marking read clears the green check ONLY and records
    // `acknowledgedAt` so the desk stays quietly seated for 20 minutes before leaving the canvas.
    this.archiveGovernor.recordSessionAcknowledged(meta.archiveId, sessionId);
    const snapshot = this.notifyChanged();
    return {
      ok: true,
      statusCode: 200,
      taskId: sessionId,
      alreadyRead,
      snapshot
    };
  }

  public markPromotedSessionRunning(sessionId: string): void {
    // The atomic role transition already cleared the read flag; seed the running state so the
    // freshly seated desk is visible immediately while DSH emits its next status event.
    this.errorSessions.delete(sessionId);
    this.completedSessions.delete(sessionId);
    this.pausedSessions.delete(sessionId);
    this.runningSessions.add(sessionId);
    this.sessionTimers.markDispatched(sessionId);
    this.clearReadFlagForSession(sessionId);
  }

  public markPromotedSessionStandby(sessionId: string): void {
    if (!sessionId) return;
    // Any pre-promotion QA completion feedback for this session is now superseded by promotion.
    this.clearPmFeedbackEventsBySessionId(sessionId);
    // Pure promotion sends no prompt and starts no new turn: keep genuinely running pre-existing
    // turns untouched, otherwise clear stale QA completion/error/timer markers without seeding running.
    if (this.runningSessions.has(sessionId)) return;
    this.errorSessions.delete(sessionId);
    this.completedSessions.delete(sessionId);
    this.pausedSessions.delete(sessionId);
    this.sessionTimers.delete(sessionId);
  }

  public markDispatchedSessionStarting(sessionId: string): void {
    if (!sessionId) return;
    this.clearPmFeedbackEventsBySessionId(sessionId);
    this.userDirectSessions.delete(sessionId);
    this.pmDispatchedPendingEcho.set(sessionId, Date.now() + 12_000);
    this.sessionTimers.markDispatched(sessionId);
  }

  public clearSessionTimer(sessionId: string): void {
    if (!sessionId) return;
    this.sessionTimers.delete(sessionId);
  }

  public async continueTruncatedSession(
    sessionId: string,
    explicitKind?: TruncationSessionKind
  ): Promise<StudioSnapshot> {
    const cleanSid = sessionId.trim();
    if (!cleanSid) return this.getSnapshot();
    if (this.retryingSessions.has(cleanSid)) return this.getSnapshot();
    const target = this.resolveTruncationTarget(cleanSid);
    const kind = explicitKind ?? target?.kind ?? 'desk';
    const archiveId = target?.archiveId;
    const liveAgent = this.ctx.get<HostAgentsService>('agents')?.get(cleanSid);
    const alreadyRunning =
      this.runningSessions.has(cleanSid) ||
      liveAgent?.status === 'running' ||
      this.childActivityTracker.hasBlockingActivity(cleanSid) ||
      this.truncationGovernor.isContinuing(cleanSid);
    if (alreadyRunning) {
      const curTrunc = this.truncationGovernor.getState(cleanSid);
      if (curTrunc && curTrunc.phase !== 'continuing') {
        this.truncationGovernor.clearSession(archiveId, cleanSid);
      }
      this.errorSessions.delete(cleanSid);
      return this.notifyChanged();
    }

    const prevTrunc = this.truncationGovernor.getState(cleanSid);
    this.retryingSessions.add(cleanSid);
    this.truncationGovernor.clearSession(archiveId, cleanSid);
    this.errorSessions.delete(cleanSid);
    this.pausedSessions.delete(cleanSid);
    this.completedSessions.delete(cleanSid);
    if (kind !== 'pm') {
      this.sessionTimers.markDispatched(cleanSid);
    }

    const liveSession = this.ctx.get<HostSessionsService>('sessions')?.get(cleanSid);
    const pressure = liveSession ? this.contextGovernor.readContextPressure(liveSession) : undefined;
    const promptText = buildAutoContinuationPrompt({
      kind,
      attempt: 1,
      maxContinuations: prevTrunc?.maxContinuations ?? DEFAULT_MAX_AUTO_CONTINUATIONS,
      ...(pressure && pressure.ratio > 0 ? { contextRatio: pressure.ratio } : {}),
      isManualResume: true
    });

    try {
      await this.deliverContinuationPrompt({
        archiveId: archiveId ?? '',
        sessionId: cleanSid,
        kind,
        promptText,
        summary: '人工继续输出被截断内容',
        state: prevTrunc ?? {
          truncated: true,
          stopReason: 'max-tokens',
          source: 'turn_end_max_tokens',
          phase: 'paused',
          continuationCount: 0,
          maxContinuations: DEFAULT_MAX_AUTO_CONTINUATIONS,
          updatedAt: new Date().toISOString()
        }
      });
    } finally {
      this.retryingSessions.delete(cleanSid);
    }
    return this.notifyChanged();
  }

  private async isSessionEligibleForManualRetry(sessionId: string): Promise<boolean> {
    const liveSession = this.ctx.get<HostSessionsService>('sessions')?.get(sessionId);
    let events: readonly HostSessionEvent[] | null = null;
    if (liveSession) {
      if (typeof liveSession.snapshotEvents === 'function') {
        try {
          events = liveSession.snapshotEvents();
        } catch {
          events = null;
        }
      }
      if ((!events || events.length === 0) && typeof liveSession.readEvents === 'function') {
        try {
          events = await liveSession.readEvents();
        } catch {
          events = null;
        }
      }
    }
    if (events && events.length > 0) {
      // Authoritative durable log check: only allow retry when the latest turn ended in failure
      // with no subsequent `turn/start` or `user/message`.
      return inspectLatestDurableTurnFailure(events).failed;
    }
    return this.errorSessions.has(sessionId) || this.dshReadStates.get(sessionId)?.failed === true;
  }

  public async retryErrorTask(sessionId: string): Promise<StudioSnapshot> {
    const cleanSid = sessionId.trim();
    if (!cleanSid) return this.getSnapshot();
    if (this.retryingSessions.has(cleanSid)) {
      return this.getSnapshot();
    }
    if (this.truncationGovernor.isTruncated(cleanSid)) {
      return this.continueTruncatedSession(cleanSid);
    }

    const liveAgent = this.ctx.get<HostAgentsService>('agents')?.get(cleanSid);
    if (
      this.runningSessions.has(cleanSid) ||
      liveAgent?.status === 'running' ||
      this.childActivityTracker.hasBlockingActivity(cleanSid)
    ) {
      // Already running (e.g. user manually continued before a stale retry click arrived):
      // drop any stale error flag and never enqueue a duplicate retry prompt.
      this.errorSessions.delete(cleanSid);
      return this.notifyChanged();
    }

    const eligible = await this.isSessionEligibleForManualRetry(cleanSid);
    if (!eligible) {
      this.errorSessions.delete(cleanSid);
      return this.notifyChanged();
    }
    // Re-check after async durable read in case another turn or retry raced in.
    if (
      this.retryingSessions.has(cleanSid) ||
      this.runningSessions.has(cleanSid) ||
      this.ctx.get<HostAgentsService>('agents')?.get(cleanSid)?.status === 'running' ||
      this.childActivityTracker.hasBlockingActivity(cleanSid)
    ) {
      this.errorSessions.delete(cleanSid);
      return this.notifyChanged();
    }

    const prevErrorMsg = this.errorSessions.get(cleanSid);
    const controller = this.ctx.get<HostSessionControllerService>('sessionController');
    this.retryingSessions.add(cleanSid);
    this.errorSessions.delete(cleanSid);
    this.pausedSessions.delete(cleanSid);
    this.completedSessions.delete(cleanSid);
    this.runningSessions.add(cleanSid);
    this.sessionTimers.markDispatched(cleanSid);
    this.clearReadFlagForSession(cleanSid);
    this.scheduleBroadcast();
    try {
      if (controller) {
        const ac = new AbortController();
        await controller.prompt(
          {
            requestId: randomUUID(),
            sessionId: cleanSid,
            content: [{ type: 'text', text: '请从上次中断处重试并继续完成当前任务。' }],
            mode: 'queue'
          },
          ac.signal
        );
      }
    } catch (err) {
      this.runningSessions.delete(cleanSid);
      const fallbackErr =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : (prevErrorMsg ?? '重试请求发送失败');
      this.errorSessions.set(cleanSid, fallbackErr);
    } finally {
      this.retryingSessions.delete(cleanSid);
    }
    return this.notifyChanged();
  }
}
