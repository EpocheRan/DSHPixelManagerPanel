import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  MarkTaskReadResponseSchema,
  PM_STUDIO_ACTIONS,
  type PendingNoteTarget,
  type PmAutoFeedbackEventKind,
  type PmPreferenceOverrides,
  type PmPreferences,
  PmRevokeDeskInputSchema,
  PmStopSessionInputSchema,
  type TaskMutationClass
} from '../contracts/office-panel.schema.js';
import { stripDuplicateLeaderChat } from '../contracts/snapshot-delta.js';
import { assertValidContract } from '../contracts/validator.js';
import {
  cleanRealSessionTitle,
  formatFallbackSessionTitle,
  summarizePromptAsTempTitle
} from '../contracts/session-title.js';
import { loadManagedPrompt, verifyAllManagedPrompts } from '../prompts/loader.js';
import { arePrefValuesEqual, PmStore } from '../storage/pm-store.js';
import { ContextGovernor } from './context-governor.js';
import { ContractRegistry } from './contract-registry.js';
import { DispatchDedupGovernor } from './dispatch-dedup-governor.js';
import { openDeliverableWithOsApp, readDeliverablePreview } from './deliverable-engine.js';
import type {
  HostAgentsService,
  HostContext,
  HostDesktopFilesService,
  HostSessionControllerService,
  HostSessionEvent,
  HostSessionQueryService,
  HostSessionsService,
  HostSystemPromptService,
  HostToolsService,
  HostWebServerService
} from './dsh-types.js';
import { LegacySessionMigrator } from './legacy-migration.js';
import { MessageEngine } from './message-engine.js';
import {
  isAgentClosableMergeBlocker,
  MergeClosureDelegate,
  type MergeClosureNeedsHumanNotice
} from './merge-closure-delegate.js';
import {
  ensureLiveAgentModelSelection,
  formatModelLabel,
  isExternalAgentBridgeProviderInContext,
  resolvePmOrQaAgentOptions,
  sameModelSelection,
  type ResolvedModelSelection
} from './model-catalog.js';
import {
  PM_BRIDGE_CONTEXT_SOURCE_KIND,
  PmBridgeGuardTracker
} from './pm-bridge-guard.js';
import { PmDispatchWaitGuard } from './pm-dispatch-wait-guard.js';
import {
  type CodingDispatchResult,
  type DispatchDedupOptions,
  type IsolationOverride,
  type QuickQaGuardHooks,
  PmEngine
} from './pm-engine.js';
import { PmSessionGovernor } from './pm-session-governor.js';
import { PmSessionControl } from './pm-session-control.js';
import {
  buildAutoMergeOutcomeFeedback,
  buildWorkerSettledFeedbackPayload,
  runPostMergeDistRefresh
} from './post-merge-closing.js';
import { type DispatchPriority, ResourceGovernor } from './resource-governor.js';
import { RuntimeHub } from './runtime-hub.js';
import { extractLatestAssistantTurnOutput } from './session-event-utils.js';
import { SseBroker } from './sse-broker.js';
import { projectQueuedTasks } from './task-facade.js';
import { resolvePmAgentToolPolicy, resolveQuickQaToolPolicy } from './tool-policy.js';
import { WorkspaceArchiveGovernor } from './workspace-archive-governor.js';
import { WorktreeOrchestrator } from './worktree-orchestrator.js';

export const name = 'dsh-pixel-manager-panel';
export const inject = ['webServer', 'workspaceRegistry'];

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function toLosslessJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : toLosslessJsonValue(item)));
  }
  if (typeof value === 'object') {
    if (value instanceof Date) {
      return value.toISOString();
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
        continue;
      }
      out[key] = toLosslessJsonValue(entry);
    }
    return out;
  }
  return null;
}

function stripUndefinedFields(obj: Record<string, unknown>): Record<string, unknown> {
  return toLosslessJsonValue(obj) as Record<string, unknown>;
}

export function apply(ctx: HostContext): void {
  // Validate controlled system prompts against budget on plugin boot
  verifyAllManagedPrompts();

  const store = new PmStore();
  const waitGuard = new PmDispatchWaitGuard(store);
  const bridgeGuard = new PmBridgeGuardTracker();
  const worktreeOrchestrator = new WorktreeOrchestrator(ctx, store);
  const contextGovernor = new ContextGovernor(ctx, store);
  const pmSessionGovernor = new PmSessionGovernor(ctx, store);
  const archiveGovernor = new WorkspaceArchiveGovernor(ctx, store, contextGovernor);
  worktreeOrchestrator.setExternalMergeHandler((archiveId, sessionId) => {
    const currentMeta = store.getMetaByArchiveId(archiveId);
    if (!currentMeta || !store.isSessionDispatchedByPm(currentMeta, sessionId)) return;
    const existingLc = currentMeta.sessionLifecycles?.[sessionId];
    if (existingLc?.missionEnded === 'merged' || existingLc?.archivedAt) return;
    archiveGovernor.markMissionEnded(archiveId, sessionId, 'merged');
  });
  const legacyMigrator = new LegacySessionMigrator(ctx, store, archiveGovernor);
  const runtimeHub = new RuntimeHub(
    ctx,
    store,
    worktreeOrchestrator,
    contextGovernor,
    waitGuard,
    archiveGovernor,
    pmSessionGovernor
  );
  const resourceGovernor = new ResourceGovernor();
  // Engine-level dispatch dedup / redispatch gate (never rely on PM self-discipline).
  const dispatchGovernor = new DispatchDedupGovernor(store, worktreeOrchestrator, {
    isSessionLiveRunning: (sessionId) => runtimeHub.isSessionExecuting(sessionId),
    listPendingQueuedFingerprints: (archiveId) =>
      resourceGovernor
        .listPendingDispatches<QueuedDeskDispatchRequest>(archiveId)
        .map((item) => item.payload.taskFingerprint)
        .filter((key): key is string => Boolean(key))
  });
  runtimeHub.setTaskDispatchLedger(dispatchGovernor);
  const pmEngine = new PmEngine(ctx, store, worktreeOrchestrator, contextGovernor, (sid) => {
    runtimeHub.markDispatchedSessionStarting(sid);
    const tracked = store.findDispatchedSession(sid);
    if (tracked) {
      resourceGovernor.clearUserDirectActive(tracked.meta.archiveId, sid);
    }
  }, dispatchGovernor);
  const contractRegistry = new ContractRegistry(store, resourceGovernor);
  // Blocked manual merges are handed to a closure agent instead of a human button press:
  // the delegate dispatches the agent, retries the merge once it settles, and escalates only
  // when the agent asks for a human decision or the closure attempts are exhausted.
  const mergeClosureNeedsHumanRef: {
    send: ((notice: MergeClosureNeedsHumanNotice) => void) | null;
  } = { send: null };
  const mergeClosureDelegate = new MergeClosureDelegate({
    store,
    worktreeOrchestrator,
    dispatchClosureAgent: (request) => pmEngine.dispatchMergeClosureAgent(request),
    readAgentReport: async (sessionId) => {
      const sessions = ctx.get<HostSessionsService>('sessions');
      const agents = ctx.get<HostAgentsService>('agents');
      const liveSession = sessions?.get(sessionId) ?? agents?.get(sessionId)?.session;
      if (!liveSession) return '';
      let events: readonly HostSessionEvent[] = [];
      try {
        if (typeof liveSession.readEvents === 'function') {
          events = await liveSession.readEvents();
        } else if (typeof liveSession.snapshotEvents === 'function') {
          events = liveSession.snapshotEvents();
        }
      } catch {
        return '';
      }
      return extractLatestAssistantTurnOutput(events).text;
    },
    isSessionRunning: (sessionId) => runtimeHub.isSessionLiveRunning(sessionId),
    notifyChanged: () => {
      runtimeHub.notifyChanged();
    },
    getActiveTasks: (workspaceId) =>
      runtimeHub.getSnapshot().tasks.filter((task) => task.pmId === `pm-${workspaceId}`),
    refreshDistAfterMerge: (repoPath) => runPostMergeDistRefresh(repoPath),
    onNeedsHuman: (notice) => mergeClosureNeedsHumanRef.send?.(notice)
  });
  runtimeHub.setMergeClosureSettledHandler((payload) => mergeClosureDelegate.onAgentSettled(payload));
  const pmFollowupDeliveryRef: {
    send: ((params: {
      readonly archiveId: string;
      readonly workspaceId: string;
      readonly summary: string;
      readonly messageText: string;
    }) => Promise<boolean>) | null;
  } = { send: null };
  const messageEngine = new MessageEngine({
    resourceGovernor,
    coalesceMode: 'burst',
    hasOtherActiveWorkers: (archiveId) => waitGuard.listAwaiting(archiveId).length > 0,
    persistConsumedRev: (archiveId, rev) => {
      store.updateLastConsumedMessageRev(archiveId, rev);
    },
    persistPendingEnvelopes: (archiveId, envelopes) => {
      store.savePendingMessageEnvelopes(archiveId, envelopes);
    },
    onWakePm: async (batch) => {
      if (!pmFollowupDeliveryRef.send) return false;
      return pmFollowupDeliveryRef.send({
        archiveId: batch.archiveId,
        workspaceId: batch.workspaceId,
        summary: batch.summary,
        messageText: batch.messageText
      });
    },
    onChanged: () => {
      runtimeHub.scheduleBroadcast();
    }
  });
  for (const meta of store.listAllMetas()) {
    if (meta.lastConsumedMessageRev) {
      messageEngine.hydrateConsumedRev(meta.archiveId, meta.lastConsumedMessageRev, meta.workspaceId ?? '');
    }
    if (meta.pendingMessageEnvelopes && meta.pendingMessageEnvelopes.length > 0) {
      messageEngine.hydratePendingEnvelopes(
        meta.archiveId,
        meta.pendingMessageEnvelopes,
        meta.workspaceId ?? ''
      );
    }
  }
  const autoMergeInflightRef: { has: (branchKey: string) => boolean } = { has: () => false };
  const sessionControl = new PmSessionControl(ctx, store, worktreeOrchestrator, resourceGovernor, {
    isSessionLiveRunning: (sessionId) => runtimeHub.isSessionLiveRunning(sessionId),
    suppressPendingAutoReturn: (archiveId, sessionId) => {
      const removed = waitGuard.unlockSession(sessionId, 'pm_stop_session', { archiveId });
      waitGuard.releaseSealIfNoAwaiting(archiveId);
      const envelopesDropped = messageEngine.dropSessionEnvelopes(archiveId, sessionId);
      return { awaitingCleared: removed || !waitGuard.hasAwaitingSession(sessionId), envelopesDropped };
    },
    markSessionStopped: (archiveId, sessionId) => runtimeHub.markSessionStoppedByPm(archiveId, sessionId),
    forgetRevoked: (archiveId, sessionId, branch) => runtimeHub.forgetRevokedSession(archiveId, sessionId, branch),
    countFeedbackEvents: (sessionId) => runtimeHub.countPmFeedbackEventsForSession(sessionId),
    isBranchAutoMerging: (archiveId, branch) =>
      runtimeHub.isBranchAutoMerging(archiveId, branch) || autoMergeInflightRef.has(`${archiveId}:${branch}`),
    clearUserDirectActive: (archiveId, sessionId) => resourceGovernor.clearUserDirectActive(archiveId, sessionId),
    onSessionRevoked: (archiveId, sessionId) => dispatchGovernor.recordAttemptRevoked(archiveId, sessionId)
  });
  runtimeHub.setUserDirectOverrideHandler(({ archiveId, sessionId }) => {
    resourceGovernor.markUserDirectActive(archiveId, sessionId);
  });
  runtimeHub.setUserDirectClearHandler(({ archiveId, sessionId }) => {
    resourceGovernor.clearUserDirectActive(archiveId, sessionId);
  });
  runtimeHub.setPmTurnSettledHandler((archiveId, succeeded) => {
    messageEngine.onPmTurnSettled(archiveId, succeeded);
  });
  runtimeHub.setLeaderKernelProjectionProvider((archiveId) => {
    const meta = store.getMetaByArchiveId(archiveId);
    const pmId = meta?.workspaceId ? `pm-${meta.workspaceId}` : '';
    const prefs = store.resolveEffectivePreferences(archiveId);
    const envelopes = messageEngine.listEnvelopes(archiveId, 20);
    const queuedItems = resourceGovernor.listPendingDispatches<QueuedDeskDispatchRequest>(archiveId);
    const queuedTasks = pmId && queuedItems.length > 0 ? projectQueuedTasks(pmId, queuedItems) : [];
    return {
      ...(envelopes.length > 0 ? { recentMessageEnvelopes: envelopes } : {}),
      contractRev: contractRegistry.getContractRev(archiveId),
      resourceSummary: resourceGovernor.getResourceSummary(archiveId, {
        maxConcurrentDesks: prefs.maxConcurrentDesks,
        pendingMessages: messageEngine.countPending(archiveId)
      }),
      ...(queuedTasks.length > 0 ? { queuedTasks } : {})
    };
  });

  const sseBroker = new SseBroker();
  const pmAgentHandles = new Map<string, { dispose(): Promise<void> }>();
  const agentPromptBindings = new Map<
    string,
    {
      readonly ctx: HostContext;
      readonly archiveId: string;
      readonly kind: 'pm' | 'qa';
      readonly dispose: () => void;
    }
  >();
  const workerPromptBindings = new Map<
    string,
    {
      readonly ctx: HostContext;
      readonly dispose: () => void;
    }
  >();

  const buildWorkerBatchOutputText = (sessionId: string, readOnlyQa = false): string => {
    const base = loadManagedPrompt('worker-batch-output');
    const liveSession = ctx.get<HostSessionsService>('sessions')?.get(sessionId);
    const pressure = liveSession ? contextGovernor.readContextPressure(liveSession) : undefined;
    const highCtxLine =
      pressure && pressure.ratio >= 0.75
        ? `\n\n[实时上下文水位提醒] 当前会话上下文水位已达 ${Math.round(pressure.ratio * 100)}%，请优先分批收敛当前阶段成果、保持回复极简，必要时将剩余工作拆分为下一轮或交由 PM 拆分子任务。`
        : '';
    const qaLine = readOnlyQa
      ? '\n\n[只读调研适配] 当前为只读调研会话（禁止写文件），超长分析请分段输出并优先给出结论与文件路径索引。'
      : '';
    const dispatchedInfo = !readOnlyQa ? store.findDispatchedSession(sessionId) : null;
    const contractPack =
      !readOnlyQa && dispatchedInfo?.meta.archiveId
        ? `\n\n${contractRegistry.buildWorkerContractPack(dispatchedInfo.meta.archiveId, dispatchedInfo.record.title)}`
        : '';
    return `${base}${qaLine}${highCtxLine}${contractPack}`;
  };

  interface QueuedDeskDispatchRequest {
    readonly archiveId: string;
    readonly pmId: string;
    readonly pmSessionId?: string;
    readonly isPmAgentCaller: boolean;
    readonly ws: { readonly workspaceId: string; readonly name: string; readonly path: string };
    readonly title: string;
    readonly promptText: string;
    readonly isolationOverride?: IsolationOverride;
    readonly mutationClass?: TaskMutationClass;
    readonly forwardPmAttachments: boolean;
    readonly rawArgs: Record<string, unknown>;
    /** Engine-level dedup / redispatch gate inputs. */
    readonly dedup?: DispatchDedupOptions;
    /** Task fingerprint computed by the gate preflight (used to dedup background queue entries). */
    readonly taskFingerprint?: string;
  }

  const executeCodingDeskDispatch = async (
    req: QueuedDeskDispatchRequest
  ): Promise<{
    readonly dispatched: CodingDispatchResult;
    readonly awaitingSessions: ReturnType<PmDispatchWaitGuard['recordDispatchSuccess']>;
  }> => {
    const getLatestWorkspaceTasks = () => runtimeHub.getSnapshot().tasks.filter((t) => t.pmId === req.pmId);
    const dispatched: CodingDispatchResult = await pmEngine.dispatchCodingSession(
      req.ws,
      req.archiveId,
      req.title,
      req.promptText,
      getLatestWorkspaceTasks,
      {
        isolationOverride: req.isolationOverride,
        mutationClass: req.mutationClass,
        forwardPmAttachments: req.forwardPmAttachments,
        ...(req.dedup ? { ...req.dedup } : {})
      }
    );
    if (!dispatched.ok) {
      runtimeHub.notifyChanged();
      return { dispatched, awaitingSessions: waitGuard.listAwaiting(req.archiveId) };
    }
    runtimeHub.rememberSessionTitle(dispatched.sessionId, req.title);
    const awaitingSessions = waitGuard.recordDispatchSuccess({
      archiveId: req.archiveId,
      pmId: req.pmId,
      ...(req.pmSessionId ? { pmSessionId: req.pmSessionId } : {}),
      sessionId: dispatched.sessionId,
      kind: 'desk',
      action: 'dispatch_desk',
      title: req.title,
      args: req.rawArgs,
      sealTurn: req.isPmAgentCaller
    });
    runtimeHub.markDispatchedSessionStarting(dispatched.sessionId);
    runtimeHub.notifyChanged();
    return { dispatched, awaitingSessions };
  };

  const drainingDeskQueues = new Set<string>();
  const drainPendingDeskQueue = async (archiveId: string): Promise<void> => {
    if (drainingDeskQueues.has(archiveId)) return;
    if (resourceGovernor.getPendingDispatchCount(archiveId) === 0) return;
    drainingDeskQueues.add(archiveId);
    try {
      const meta = store.getMetaByArchiveId(archiveId);
      if (!meta?.workspaceId) return;
      const pmId = `pm-${meta.workspaceId}`;
      const prefs = store.resolveEffectivePreferences(archiveId);
      const maxConcurrent = prefs.maxConcurrentDesks ?? 6;
      let launched = 0;
      while (resourceGovernor.getPendingDispatchCount(archiveId) > 0) {
        const runningNow = runtimeHub
          .listWorkspaceActiveTasks(pmId)
          .filter((t) => t.status === 'running').length;
        if (runningNow + launched >= maxConcurrent) break;
        const nextItem = resourceGovernor.dequeueNextPendingDispatch<QueuedDeskDispatchRequest>(archiveId);
        if (!nextItem) break;
        const { dispatched } = await executeCodingDeskDispatch({
          ...nextItem.payload,
          // Drained asynchronously outside the original PM turn; do not retroactively seal a new PM turn.
          isPmAgentCaller: false
        });
        if (!dispatched.ok) {
          messageEngine.ingest({
            archiveId,
            workspaceId: meta.workspaceId,
            topic: 'worker_error',
            origin: 'system',
            title: nextItem.payload.title,
            summary: `排队任务「${nextItem.payload.title}」自动拉起失败：${dispatched.error}`,
            errorMsg: dispatched.error
          });
        } else {
          launched += 1;
        }
      }
      if (launched > 0) {
        runtimeHub.notifyChanged();
      }
    } finally {
      drainingDeskQueues.delete(archiveId);
    }
  };

  const attachWorkerBatchOutputPrompt = (agentCtx: HostContext, agentId: string): void => {
    const existing = workerPromptBindings.get(agentId);
    if (existing) {
      if (existing.ctx === agentCtx) return;
      existing.dispose();
      workerPromptBindings.delete(agentId);
    }
    const disposeWorker = agentCtx.effect(() => {
      const sp = agentCtx.get<HostSystemPromptService>('systemPrompt');
      if (!sp || typeof sp.section !== 'function') return;
      const off = sp.section({
        name: 'pixel-pm-worker-batch-output',
        order: 60,
        complete: false,
        interpolate: false,
        text: () => buildWorkerBatchOutputText(agentId, false)
      });
      return () => {
        try {
          off();
        } catch {
          // ignore
        }
      };
    }, 'pixel-pm-worker-batch-output');
    workerPromptBindings.set(agentId, { ctx: agentCtx, dispose: disposeWorker });
  };

  const findWorkspaceAndLeader = (pmId: string) => {
    const snap = runtimeHub.getSnapshot();
    const leader = snap.leaders.find((l) => l.id === pmId);
    if (!leader || !leader.workspaceId || !leader.workspacePath || !leader.archiveId) {
      throw new Error(`未找到对应 PM 工作区：${pmId}`);
    }
    const ws = {
      workspaceId: leader.workspaceId,
      name: leader.name,
      path: leader.workspacePath
    };
    const tasks = snap.tasks.filter((t) => t.pmId === pmId);
    return { snap, leader, ws, archiveId: leader.archiveId, tasks };
  };

  const attachPmPromptToAgent = (
    agentCtx: HostContext,
    agentId: string,
    archiveId: string,
    kind: 'pm' | 'qa'
  ) => {
    const existingBinding = agentPromptBindings.get(agentId);
    if (existingBinding) {
      if (existingBinding.ctx === agentCtx) return;
      existingBinding.dispose();
      agentPromptBindings.delete(agentId);
    }
    const isPm = kind === 'pm';
    const disposePrompt = agentCtx.effect(() => {
      const disposers: (() => void)[] = [];

      // 1. Plugin-layer tool policy:
      //    - PM defaults to `full_access` (ZERO plugin-level restrict/guard; inherits full DSH platform tools & sandbox).
      //      Restrictions are applied ONLY when the user explicitly opts into `pmToolPolicy: 'dispatcher_only'`.
      //    - Quick Q&A keeps the read-only boundary authorized by ADR-0003 §3 & OpenSpec, lifted on `promoteQuickQaToDesk`.
      const agentTools = agentCtx.get<HostToolsService>('tools');
      if (isPm) {
        const pmPolicy = resolvePmAgentToolPolicy(store.resolveEffectivePreferences(archiveId).pmToolPolicy);
        if (pmPolicy.restrict && agentTools && typeof agentTools.restrict === 'function') {
          try {
            disposers.push(agentTools.restrict(pmPolicy.restrict));
          } catch {
            // ignore if scope does not support restrict
          }
        }
        if (agentTools && typeof agentTools.guard === 'function') {
          try {
            disposers.push(
              agentTools.guard((execution) => {
                // 1. Optional user-authorized PM tool policy (default full_access -> pmPolicy.guard === null)
                const policyDenial = pmPolicy.guard?.(execution);
                if (policyDenial) {
                  return policyDenial;
                }
                // 2. Authorized post-dispatch anti-polling wait guard (seals dispatch turn & blocks snapshot/read_file polling while awaiting auto-return)
                const rawArgs =
                  execution.arguments && typeof execution.arguments === 'object'
                    ? (execution.arguments as Record<string, unknown>)
                    : undefined;
                const action = typeof rawArgs?.['action'] === 'string' ? rawArgs['action'] : undefined;
                const meta = store.getMetaByArchiveId(archiveId);
                const pmId = meta?.workspaceId ? `pm-${meta.workspaceId}` : undefined;
                const decision = waitGuard.evaluateToolCall({
                  archiveId,
                  ...(pmId ? { pmId } : {}),
                  pmSessionId: agentId,
                  toolName: execution.name,
                  ...(action ? { action } : {}),
                  ...(rawArgs ? { args: rawArgs } : {}),
                  isPmAgentCaller: true,
                  isSessionLiveRunning: (sid) => runtimeHub.isSessionLiveRunning(sid)
                });
                if (!decision.allowed) {
                  return {
                    reason: decision.reason,
                    info: {
                      name: 'PmDispatchWaitGuardError',
                      code: decision.code,
                      reason: decision.reason
                    }
                  };
                }
                return undefined;
              })
            );
          } catch {
            // ignore if scope does not support guard
          }
        }
      } else {
        const qaPolicy = resolveQuickQaToolPolicy();
        if (agentTools && typeof agentTools.restrict === 'function') {
          try {
            disposers.push(agentTools.restrict(qaPolicy.restrict));
          } catch {
            // ignore if scope does not support restrict
          }
        }
      }

      // Runaway-loop safety fuse + external agent bridge anti-amnesia fallback via DSH's agent/pre-step waterfall.
      if (isPm && typeof agentCtx.on === 'function') {
        try {
          disposers.push(
            agentCtx.on('agent/pre-step', async (rawPayload, rawNext) => {
              const payload = rawPayload as
                | {
                    readonly turn?: number;
                    readonly step?: number;
                    readonly messages?: readonly Record<string, unknown>[];
                    readonly modelSelection?: { readonly provider?: string; readonly model?: string };
                  }
                | undefined;
              const next = typeof rawNext === 'function' ? (rawNext as () => Promise<unknown>) : undefined;
              let trigger: 'user' | 'auto_return' | 'unknown' = 'unknown';
              if (payload?.step === 1) {
                for (const msg of payload.messages ?? []) {
                  const src = msg['source'] as { readonly kind?: unknown } | undefined;
                  if (src?.kind === PM_BRIDGE_CONTEXT_SOURCE_KIND) {
                    continue;
                  }
                  if (src?.kind === 'pixel-pm-worker-settled') {
                    trigger = 'auto_return';
                    break;
                  }
                  if (src?.kind === 'user') {
                    trigger = 'user';
                  }
                }
                waitGuard.onPmTurnStart(archiveId, agentId, {
                  ...(typeof payload.turn === 'number' ? { turnId: payload.turn } : {}),
                  trigger
                });
              } else if (payload && typeof payload.step === 'number' && payload.step > 1) {
                if (waitGuard.shouldAbortRunawaySealedTurn(archiveId)) {
                  return { kind: 'reject' };
                }
              }

              const decision = next ? await next() : undefined;
              if (payload?.step !== 1 || !decision || typeof decision !== 'object') {
                return decision;
              }
              const entered = decision as {
                readonly kind?: unknown;
                readonly messages?: readonly Record<string, unknown>[];
                readonly startsRequestSeries?: true;
              };
              if (entered.kind !== 'enter' || !Array.isArray(entered.messages) || entered.messages.length === 0) {
                return decision;
              }

              const liveAgent = ctx.get<HostAgentsService>('agents')?.get(agentId);
              const activeProvider =
                payload.modelSelection?.provider ??
                liveAgent?.model?.current?.()?.provider ??
                liveAgent?.options?.provider;
              if (!isExternalAgentBridgeProviderInContext(ctx, activeProvider)) {
                return decision;
              }

              const alreadyHasBridgeMsg = entered.messages.some((msg) => {
                const src = msg?.['source'] as { readonly kind?: unknown } | undefined;
                return src?.kind === PM_BRIDGE_CONTEXT_SOURCE_KIND;
              });
              if (alreadyHasBridgeMsg) {
                return decision;
              }

              const meta = store.getMetaByArchiveId(archiveId);
              const wsName = meta?.workspaceName ?? archiveId;
              const wsId = meta?.workspaceId ?? '';
              const pmId = `pm-${wsId}`;
              const effectiveToolPolicy = store.resolveEffectivePreferences(archiveId).pmToolPolicy;
              const activeDesks = runtimeHub
                .listWorkspaceActiveTasks(pmId)
                .map((t) => `[${t.status}] sessionId=${t.sessionId ?? t.id} ${t.title}`);
              const awaitingDispatches = waitGuard
                .listAwaiting(archiveId)
                .map((a) => `sessionId=${a.sessionId} ${a.title}`);
              const handoffBrief = meta?.pmGovernance?.handoffBrief?.trim();
              const unconsumedDigest = messageEngine.buildUnconsumedDigest(archiveId);
              const bridgeContract = contractRegistry.buildIncrementalPromptBlock(
                archiveId,
                `bridge:${agentId}`
              );
              const liveSession = ctx.get<HostSessionsService>('sessions')?.get(agentId) ?? liveAgent?.session;

              const guardResult = bridgeGuard.prepareStepMessage({
                sessionId: agentId,
                provider: activeProvider ?? '',
                workspaceName: wsName,
                pmId,
                toolPolicy: effectiveToolPolicy,
                activeDesks,
                awaitingDispatches,
                ...(handoffBrief ? { handoffBrief } : {}),
                ...(unconsumedDigest ? { unconsumedDigest } : {}),
                contractRev: bridgeContract.rev,
                ...(bridgeContract.changed ? { contractDelta: bridgeContract.text } : {}),
                ...(liveSession ? { session: liveSession } : {}),
                trigger
              });
              if (!guardResult.message) {
                return decision;
              }
              return {
                ...entered,
                messages: [guardResult.message, ...entered.messages]
              };
            })
          );
        } catch {
          // Optional event in mock/minimal harnesses
        }
      }

      // 2. Exclusive PM system prompt (complete: true replaces DSH's default coding-agent prompt!)
      const sp = agentCtx.get<HostSystemPromptService>('systemPrompt');
      if (sp) {
        disposers.push(
          sp.section({
            name: isPm ? 'pixel-pm-leader' : 'pixel-pm-quick-qa',
            order: 50,
            complete: isPm,
            interpolate: false,
            text: () => {
              const meta = store.getMetaByArchiveId(archiveId);
              const wsName = meta?.workspaceName ?? archiveId;
              const wsId = meta?.workspaceId ?? '';
              const pmId = `pm-${wsId}`;
              const basePrompt = loadManagedPrompt('pm-leader');
              const activeDesks = runtimeHub
                .listWorkspaceActiveTasks(pmId)
                .map((t) => `- [${t.status}] sessionId=${t.sessionId ?? t.id} | ${t.title}（${t.progress}）`)
                .join('\n');
              const effectiveToolPolicy = store.resolveEffectivePreferences(archiveId).pmToolPolicy;
              const toolPolicyLine =
                effectiveToolPolicy === 'dispatcher_only'
                  ? '当前 PM 工具权限：仅调度模式（用户已显式开启，仅调用 pixel_pm_studio）'
                  : '当前 PM 工具权限：完全权限（默认，无插件层工具拦截，可直接调用完整 DSH 工具）';
              const awaitingDispatches = waitGuard.listAwaiting(archiveId);
              const awaitingBlock =
                awaitingDispatches.length > 0
                  ? `当前等待自动回传（严禁调 snapshot/read_file 轮询，仅基于以下事实作答）：\n${awaitingDispatches
                      .map(
                        (a) =>
                          `- [等待自动回传] sessionId=${a.sessionId} | ${a.title}（${a.action}，派发于 ${a.dispatchedAt}）`
                      )
                      .join('\n')}`
                  : '';
              const handoffBrief = store.getMetaByArchiveId(archiveId)?.pmGovernance?.handoffBrief?.trim() ?? '';
              const unconsumedDigest = isPm ? messageEngine.buildUnconsumedDigest(archiveId) : '';
              const ctxBlock = isPm
                ? [
                    `当前工作区：${wsName}`,
                    `pmId：${pmId}`,
                    toolPolicyLine,
                    `当前活跃工位：\n${activeDesks || '- 暂无活跃工位'}`,
                    ...(awaitingBlock ? [awaitingBlock] : []),
                    ...(unconsumedDigest ? [unconsumedDigest] : []),
                    ...(handoffBrief ? [handoffBrief] : [])
                  ].join('\n')
                : `当前工作区：${wsName}（只读调研模式：可查阅源码与文档并给出清晰结论，严禁修改或写入任何文件）`;
              if (isPm) {
                const contractBlock = contractRegistry.buildIncrementalPromptBlock(
                  archiveId,
                  `pm:${agentId}`
                );
                return [basePrompt, ctxBlock, contractBlock.text].join('\n\n');
              }
              return [
                ctxBlock,
                buildWorkerBatchOutputText(agentId, true),
                contractRegistry.buildWorkerContractPack(archiveId)
              ].join('\n\n');
            }
          })
        );
      }

      return () => {
        for (const d of disposers) {
          try {
            d();
          } catch {
            // ignore
          }
        }
      };
    }, 'pixel-pm-agent-prompt');

    agentPromptBindings.set(agentId, { ctx: agentCtx, archiveId, kind, dispose: disposePrompt });
  };

  const rebindLivePmAgents = (targetArchiveId?: string) => {
    const agents = ctx.get<HostAgentsService>('agents');
    if (!agents) return;
    const metas = targetArchiveId
      ? (() => {
          const matched = store.getMetaByArchiveId(targetArchiveId);
          return matched ? [matched] : [];
        })()
      : store.listAllMetas();
    for (const meta of metas) {
      const pmSessionId = meta.pmSessionId;
      if (!pmSessionId) continue;
      const liveAgent = agents.get(pmSessionId);
      if (!liveAgent?.ctx) continue;
      agentPromptBindings.get(pmSessionId)?.dispose();
      agentPromptBindings.delete(pmSessionId);
      bridgeGuard.clearSession(pmSessionId);
      attachPmPromptToAgent(liveAgent.ctx, pmSessionId, meta.archiveId, 'pm');
    }
  };

  const isKnownDshSession = async (sessionId: string): Promise<boolean> => {
    const liveSessions = ctx.get<HostSessionsService>('sessions');
    if (liveSessions?.get(sessionId)) return true;

    const controller = ctx.get<HostSessionControllerService>('sessionController');
    if (controller) {
      try {
        const ac = new AbortController();
        const raw = await controller.list({}, ac.signal);
        const list = Array.isArray(raw)
          ? raw
          : (
              raw as
                | {
                    readonly items?: readonly { readonly sessionId?: string; readonly id?: string }[];
                    readonly sessions?: readonly { readonly sessionId?: string; readonly id?: string }[];
                  }
                | undefined
            )?.items ??
            (raw as { readonly sessions?: readonly { readonly sessionId?: string; readonly id?: string }[] } | undefined)
              ?.sessions ??
            [];
        if (list.some((item) => (item.sessionId ?? item.id) === sessionId)) {
          return true;
        }
      } catch {
        // fall through to recreate
      }
    }
    const sessionQuery = ctx.get<HostSessionQueryService>('sessionQuery');
    if (sessionQuery) {
      try {
        const ac = new AbortController();
        const snaps = await sessionQuery.readTitleSnapshots([sessionId], ac.signal);
        if (snaps.some((snap) => (snap.sessionId ?? snap.header?.id) === sessionId)) {
          return true;
        }
      } catch {
        // Fall through to false: unknown or unreadable session.
      }
    }
    return false;
  };

  const attachQuickQaGuardForSession = (sessionId: string, archiveId: string): boolean => {
    const liveAgent = ctx.get<HostAgentsService>('agents')?.get(sessionId);
    if (!liveAgent?.ctx) return false;
    const existing = agentPromptBindings.get(sessionId);
    if (!existing || existing.ctx !== liveAgent.ctx) {
      attachPmPromptToAgent(liveAgent.ctx, sessionId, archiveId, 'qa');
    }
    return true;
  };

  // Promotion must reuse the persisted research session. Resume it in place if it is not live,
  // and never fall back to agents.create/sessionController.create (which would lose its context).
  const ensureQaSessionLiveForPromotion = async (sessionId: string, archiveId: string): Promise<boolean> => {
    const agents = ctx.get<HostAgentsService>('agents');
    if (!agents) return false;
    const existingLive = agents.get(sessionId);
    if (existingLive) {
      attachQuickQaGuardForSession(sessionId, archiveId);
      const cur = existingLive.model?.current?.();
      if (!cur?.provider || !cur?.model) {
        const { resolvedModel } = await resolvePmOrQaAgentOptions(ctx, {
          kind: 'qa',
          meta: store.getMetaByArchiveId(archiveId)
        });
        ensureLiveAgentModelSelection(existingLive, resolvedModel);
      }
      return true;
    }
    const sessions = ctx.get<HostSessionsService>('sessions');
    if (!sessions?.get(sessionId) && !(await isKnownDshSession(sessionId))) {
      return false;
    }
    if (typeof agents.resume !== 'function') return false;
    const { agentOptions, resolvedModel } = await resolvePmOrQaAgentOptions(ctx, {
      kind: 'qa',
      meta: store.getMetaByArchiveId(archiveId)
    });
    try {
      const resumed = await agents.resume({
        resumeSessionId: sessionId,
        ...(agentOptions ? { agentOptions } : {}),
        setup: (agentCtx, agent) => {
          attachPmPromptToAgent(agentCtx, agent.id, archiveId, 'qa');
        }
      });
      ensureLiveAgentModelSelection(resumed.agent, resolvedModel);
      pmAgentHandles.set(resumed.agent.id, resumed);
      return true;
    } catch {
      const raced = agents.get(sessionId);
      if (!raced?.ctx) return false;
      attachQuickQaGuardForSession(sessionId, archiveId);
      ensureLiveAgentModelSelection(raced, resolvedModel);
      return true;
    }
  };

  const makeQuickQaGuardHooks = (archiveId: string): QuickQaGuardHooks => ({
    ensureReadOnlySessionLive: (sessionId) => ensureQaSessionLiveForPromotion(sessionId, archiveId),
    liftReadOnlyGuard: (sessionId) => {
      const binding = agentPromptBindings.get(sessionId);
      if (!binding) return undefined;
      binding.dispose();
      agentPromptBindings.delete(sessionId);
      attachWorkerBatchOutputPrompt(binding.ctx, sessionId);
      return () => {
        workerPromptBindings.get(sessionId)?.dispose();
        workerPromptBindings.delete(sessionId);
        if (!agentPromptBindings.has(sessionId)) {
          attachPmPromptToAgent(binding.ctx, sessionId, binding.archiveId, binding.kind);
        }
      };
    }
  });

  const ensureSessionInflight = new Map<string, Promise<{ readonly sessionId: string; readonly created: boolean }>>();

  const ensureHiddenNativeSession = (
    pmId: string,
    kind: 'pm' | 'qa',
    forceRecreate = false,
    requestedSessionId?: string
  ): Promise<{ readonly sessionId: string; readonly created: boolean }> => {
    const cleanRequestedId = requestedSessionId?.trim() || undefined;
    const inflightKey = cleanRequestedId ? `${pmId}:${kind}:${cleanRequestedId}` : `${pmId}:${kind}`;
    const existingPromise = ensureSessionInflight.get(inflightKey);
    if (existingPromise) return existingPromise;

    const run = (async (): Promise<{ readonly sessionId: string; readonly created: boolean }> => {
      const { ws, archiveId } = findWorkspaceAndLeader(pmId);
      const meta = store.getMetaByArchiveId(archiveId);
      const existingId =
        kind === 'pm'
          ? meta?.pmSessionId
          : (cleanRequestedId ?? meta?.quickQaSessionId);

      const agents = ctx.get<HostAgentsService>('agents');
      if (!agents) {
        throw new Error('agents 服务不可用，无法创建原生 PM 会话');
      }

      const readAgentModelSelection = (
        agent?: {
          readonly model?: {
            current?(): {
              readonly provider?: string;
              readonly model?: string;
              readonly reasoningEffort?: string;
            } | undefined;
          };
        } | null
      ): ResolvedModelSelection | null => {
        const cur = agent?.model?.current?.();
        const provider = cur?.provider?.trim();
        const model = cur?.model?.trim();
        if (!provider || !model) return null;
        const reasoningEffort =
          typeof cur?.reasoningEffort === 'string' && cur.reasoningEffort.trim()
            ? cur.reasoningEffort.trim()
            : undefined;
        return {
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {})
        };
      };

      // Fast path: already live, attached to our controlled PM prompt + resolved tool policy, and has a valid model.
      if (existingId && !forceRecreate) {
        const fastAgent = agents.get(existingId);
        const fastCur = readAgentModelSelection(fastAgent);
        if (
          fastAgent &&
          agentPromptBindings.get(existingId)?.ctx === fastAgent.ctx &&
          (!fastAgent.model || fastCur !== null)
        ) {
          if (kind === 'pm') {
            ensureLiveAgentModelSelection(fastAgent, undefined, ctx);
            const liveSel = readAgentModelSelection(fastAgent);
            const liveLabel = formatModelLabel(liveSel);
            if (
              liveSel &&
              (meta?.pmModelLabel !== liveLabel || !sameModelSelection(meta?.pmModelSelection, liveSel))
            ) {
              store.setPmSessionId(archiveId, existingId, liveLabel, liveSel);
              runtimeHub.notifyChanged();
            }
          }
          return { sessionId: existingId, created: false };
        }
      }

      const { agentOptions, resolvedModel, modelLabel } = await resolvePmOrQaAgentOptions(ctx, {
        kind,
        meta,
        inheritFromMeta: kind === 'pm' && !forceRecreate
      });

      const adoptLiveAgent = (liveAgent: NonNullable<ReturnType<HostAgentsService['get']>>) => {
        if (liveAgent.ctx) {
          attachPmPromptToAgent(liveAgent.ctx, liveAgent.id, archiveId, kind);
        }
        ensureLiveAgentModelSelection(liveAgent, resolvedModel, kind === 'pm' ? ctx : undefined);
        // Respect the existing PM session's live model (governed by DSH's native bottom composer);
        // never forcibly override it back to an initial default on adopt/reload.
        const liveSel = readAgentModelSelection(liveAgent);
        const liveLabel = formatModelLabel(liveSel);
        if (
          kind === 'pm' &&
          liveSel &&
          (meta?.pmModelLabel !== liveLabel || !sameModelSelection(meta?.pmModelSelection, liveSel))
        ) {
          store.setPmSessionId(archiveId, liveAgent.id, liveLabel, liveSel);
          runtimeHub.notifyChanged();
        }
      };

      // If DSH already resumed the existing persisted session (e.g. via webController.promote or auto-resume),
      // NEVER overwrite or discard the conversation — adopt the live agent in place with our prompt + resolved policy!
      if (existingId && !forceRecreate) {
        const existingLive = agents.get(existingId);
        if (existingLive) {
          adoptLiveAgent(existingLive);
          return { sessionId: existingId, created: false };
        }

        // If the persisted PM/QA session exists on disk and has no live agent (e.g. after DSH restart or plugin reload),
        // resume it OURSELVES with controlled PM setup so history and the user's chosen model are preserved 100%.
        if (await isKnownDshSession(existingId)) {
          if (typeof agents.resume === 'function') {
            try {
              const resumed = await agents.resume({
                resumeSessionId: existingId,
                ...(agentOptions ? { agentOptions } : {}),
                setup: (agentCtx, agent) => {
                  attachPmPromptToAgent(agentCtx, agent.id, archiveId, kind);
                }
              });
              ensureLiveAgentModelSelection(resumed.agent, resolvedModel, kind === 'pm' ? ctx : undefined);
              pmAgentHandles.set(resumed.agent.id, resumed);
              if (kind === 'pm') {
                const resumedSel = readAgentModelSelection(resumed.agent);
                const resumedLabel = formatModelLabel(resumedSel);
                store.setPmSessionId(archiveId, resumed.agent.id, resumedLabel ?? undefined, resumedSel ?? undefined);
              } else if (!cleanRequestedId) {
                store.setQuickQaSessionId(archiveId, resumed.agent.id);
              }
              runtimeHub.notifyChanged();
              return { sessionId: resumed.agent.id, created: false };
            } catch (resumeErr) {
              // A concurrent DSH auto-resume may have just brought existingId live — adopt it instead of failing/overwriting!
              const racedLive = agents.get(existingId);
              if (racedLive) {
                adoptLiveAgent(racedLive);
                return { sessionId: existingId, created: false };
              }
              const detail = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
              throw new Error(`历史会话 ${existingId} 恢复失败（已保护历史对话不被覆盖）：${detail}`);
            }
          }
          return { sessionId: existingId, created: false };
        }
      }

      const handle = await agents.create({
        ...(agentOptions ? { agentOptions } : {}),
        meta: {
          cwd: ws.path,
          origin: 'side'
        },
        setup: (agentCtx, agent) => {
          attachPmPromptToAgent(agentCtx, agent.id, archiveId, kind);
        }
      });
      // Record durable `model/selection` on newly created PM sessions so DSH's native bottom composer
      // immediately reflects the active PM route instead of falling back to global `agentDefaultModel`.
      if (kind === 'pm' && resolvedModel && typeof handle.agent.model?.select === 'function') {
        try {
          handle.agent.model.select({
            provider: resolvedModel.provider,
            model: resolvedModel.model,
            ...(resolvedModel.reasoningEffort ? { reasoningEffort: resolvedModel.reasoningEffort } : {})
          });
        } catch {
          // agentOptions still covers this live agent if recording model/selection fails
        }
      }
      const sessionId = handle.agent.id;
      pmAgentHandles.set(sessionId, handle);

      if (kind === 'pm') {
        const createdSel = readAgentModelSelection(handle.agent) ?? resolvedModel;
        const createdLabel = formatModelLabel(createdSel) ?? modelLabel;
        store.setPmSessionId(archiveId, sessionId, createdLabel, createdSel ?? undefined);
      } else {
        store.upsertQuickQa(archiveId, sessionId, {
          sessionId,
          title: `${ws.name} 简单问答`,
          updatedAt: new Date().toISOString(),
          logs: []
        });
      }
      runtimeHub.notifyChanged();
      return { sessionId, created: true };
    })();

    ensureSessionInflight.set(inflightKey, run);
    return run.finally(() => {
      ensureSessionInflight.delete(inflightKey);
    });
  };

  const createHiddenPmSessionForRotation = async (params: {
    readonly ws: { readonly workspaceId: string; readonly name: string; readonly path: string };
    readonly archiveId: string;
  }): Promise<{
    readonly sessionId: string;
    readonly modelLabel?: string | null;
    readonly modelSelection?: ResolvedModelSelection | null;
    readonly dispose: () => Promise<void>;
  }> => {
    const agents = ctx.get<HostAgentsService>('agents');
    if (!agents) {
      throw new Error('agents 服务不可用，无法创建新 PM 分段');
    }
    const meta = store.getMetaByArchiveId(params.archiveId);
    const { agentOptions, resolvedModel, modelLabel: fallbackLabel } = await resolvePmOrQaAgentOptions(ctx, {
      kind: 'pm',
      meta,
      inheritFromMeta: true
    });
    const handle = await agents.create({
      ...(agentOptions ? { agentOptions } : {}),
      meta: {
        cwd: params.ws.path,
        origin: 'side'
      },
      setup: (agentCtx, agent) => {
        attachPmPromptToAgent(agentCtx, agent.id, params.archiveId, 'pm');
      }
    });
    if (resolvedModel && typeof handle.agent.model?.select === 'function') {
      try {
        handle.agent.model.select({
          provider: resolvedModel.provider,
          model: resolvedModel.model,
          ...(resolvedModel.reasoningEffort ? { reasoningEffort: resolvedModel.reasoningEffort } : {})
        });
      } catch {
        // agentOptions still covers this live agent if recording model/selection fails
      }
    }
    pmAgentHandles.set(handle.agent.id, handle);
    const curModel = handle.agent.model?.current?.();
    const curSelection: ResolvedModelSelection | null =
      curModel?.provider?.trim() && curModel?.model?.trim()
        ? {
            provider: curModel.provider.trim(),
            model: curModel.model.trim(),
            ...(typeof curModel.reasoningEffort === 'string' && curModel.reasoningEffort.trim()
              ? { reasoningEffort: curModel.reasoningEffort.trim() }
              : {})
          }
        : resolvedModel;
    const modelLabel = formatModelLabel(curSelection) ?? fallbackLabel;
    return {
      sessionId: handle.agent.id,
      ...(modelLabel ? { modelLabel } : {}),
      ...(curSelection ? { modelSelection: curSelection } : {}),
      dispose: async () => {
        pmAgentHandles.delete(handle.agent.id);
        agentPromptBindings.get(handle.agent.id)?.dispose();
        agentPromptBindings.delete(handle.agent.id);
        await handle.dispose().catch(() => undefined);
      }
    };
  };

  const disposeOldPmHandle = async (sessionId: string): Promise<void> => {
    agentPromptBindings.get(sessionId)?.dispose();
    agentPromptBindings.delete(sessionId);
    const handle = pmAgentHandles.get(sessionId);
    if (handle) {
      pmAgentHandles.delete(sessionId);
      await handle.dispose().catch(() => undefined);
    }
  };

  // Attach controlled PM/QuickQA prompt & resolved tool policy on any DSH auto-resumed PM/QA agent, and clean up on disposal
  ctx.effect(() => {
    type LiveAgentBindingCandidate = {
      readonly id?: string;
      readonly ctx?: HostContext;
      readonly session?: { readonly id: string; readonly header?: { readonly id: string; readonly origin?: string; readonly parentSession?: string } };
      readonly model?: {
        current?(): { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | undefined;
        select?(selection: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }): void;
      };
    };

    const healAgentModelIfMissing = (
      agent: LiveAgentBindingCandidate,
      archiveId: string,
      kind: 'pm' | 'qa'
    ): void => {
      if (!agent.id || !agent.model || typeof agent.model.select !== 'function') return;
      const cur = agent.model.current?.();
      if (cur?.provider && cur?.model) {
        if (kind === 'pm') {
          ensureLiveAgentModelSelection(agent, undefined, ctx);
          const curSel: ResolvedModelSelection = {
            provider: cur.provider.trim(),
            model: cur.model.trim(),
            ...(typeof cur.reasoningEffort === 'string' && cur.reasoningEffort.trim()
              ? { reasoningEffort: cur.reasoningEffort.trim() }
              : {})
          };
          const curLabel = formatModelLabel(curSel);
          const existingMeta = store.getMetaByArchiveId(archiveId);
          if (
            existingMeta &&
            (existingMeta.pmModelLabel !== curLabel || !sameModelSelection(existingMeta.pmModelSelection, curSel))
          ) {
            store.setPmSessionId(archiveId, agent.id, curLabel, curSel);
            runtimeHub.scheduleBroadcast();
          }
        }
        return;
      }
      const targetId = agent.id;
      void resolvePmOrQaAgentOptions(ctx, {
        kind,
        meta: store.getMetaByArchiveId(archiveId),
        inheritFromMeta: kind === 'pm'
      })
        .then(({ resolvedModel }) => {
          const currentAgent = ctx.get<HostAgentsService>('agents')?.get(targetId);
          if (!currentAgent) return;
          if (ensureLiveAgentModelSelection(currentAgent, resolvedModel, kind === 'pm' ? ctx : undefined) && kind === 'pm') {
            runtimeHub.scheduleBroadcast();
          }
        })
        .catch(() => undefined);
    };

    const bindLiveAgentPrompt = (agent: LiveAgentBindingCandidate): void => {
      if (!agent.id || !agent.ctx) return;
      // Shield 1 (防重启复活): never attach or resurrect an archived PM session.
      if (store.isArchivedPmSession(agent.id)) return;
      const pmMeta = store.findMetaByPmSessionId(agent.id);
      if (pmMeta) {
        attachPmPromptToAgent(agent.ctx, agent.id, pmMeta.archiveId, 'pm');
        healAgentModelIfMissing(agent, pmMeta.archiveId, 'pm');
        return;
      }
      const qaMeta = store.findMetaByQuickQaSessionId(agent.id);
      if (qaMeta) {
        attachPmPromptToAgent(agent.ctx, agent.id, qaMeta.archiveId, 'qa');
        healAgentModelIfMissing(agent, qaMeta.archiveId, 'qa');
        return;
      }
      // Top-level workspace coding desks receive cross-provider batch-output & anti-truncation guidance
      // via non-overwriting systemPrompt.section (complete: false).
      const liveSession = agent.session ?? ctx.get<HostSessionsService>('sessions')?.get(agent.id);
      const origin = liveSession?.header?.origin;
      if (origin === 'side' || origin === 'subagent' || liveSession?.header?.parentSession) {
        return;
      }
      attachWorkerBatchOutputPrompt(agent.ctx, agent.id);
    };

    const offCreated = ctx.on('agent/created', (payload) => {
      const p = payload as {
        agent?: LiveAgentBindingCandidate;
      } | undefined;
      if (p?.agent) bindLiveAgentPrompt(p.agent);
    });

    // Also attach to already-live agents after plugin hot-reload.
    for (const liveAgent of ctx.get<HostAgentsService>('agents')?.list?.() ?? []) {
      bindLiveAgentPrompt(liveAgent);
    }

    const offDisposed = ctx.on('agent/disposed', (payload) => {
      const p = payload as { agent?: { id?: string } } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      agentPromptBindings.get(sid)?.dispose();
      agentPromptBindings.delete(sid);
      workerPromptBindings.get(sid)?.dispose();
      workerPromptBindings.delete(sid);
      bridgeGuard.clearSession(sid);
      pmAgentHandles.delete(sid);
    });

    const PM_AUTO_FEEDBACK_SOURCE_KIND = 'pixel-pm-worker-settled';

    const deliverPmAutoFeedbackNotice = async (params: {
      readonly archiveId: string;
      readonly workspaceId: string;
      readonly summary: string;
      readonly messageText: string;
      readonly eventKind?: PmAutoFeedbackEventKind;
      readonly sourceSessionId?: string;
      readonly sourceTitle?: string;
      readonly worktreeBranch?: string;
      readonly deliverableCount?: number;
      readonly topic?: 'branch_merged' | 'branch_blocked' | 'worker_done';
    }): Promise<void> => {
      // 1. Always publish to the structured UI event channel first so the user sees clean
      //    worker/merge updates independent of the chat message stream.
      const cleanSummary = params.summary.trim().slice(0, 140) || '后台任务状态更新';
      const cleanTitle = (params.sourceTitle?.trim() || cleanSummary).slice(0, 60);
      runtimeHub.recordPmFeedbackEvent(params.archiveId, {
        id: randomUUID(),
        kind: params.eventKind ?? 'desk_done',
        ...(params.sourceSessionId ? { sessionId: params.sourceSessionId } : {}),
        title: cleanTitle,
        summary: cleanSummary,
        ...(params.worktreeBranch ? { worktreeBranch: params.worktreeBranch } : {}),
        ...(params.deliverableCount && params.deliverableCount > 0
          ? { deliverableCount: params.deliverableCount }
          : {}),
        createdAt: new Date().toISOString()
      });

      const inferredTopic =
        params.topic ??
        (params.eventKind === 'auto_merge'
          ? params.summary.includes('受阻') || params.summary.includes('冲突') || params.summary.includes('人工')
            ? 'branch_blocked'
            : 'branch_merged'
          : 'worker_done');
      messageEngine.ingest({
        archiveId: params.archiveId,
        workspaceId: params.workspaceId,
        topic: inferredTopic,
        origin: 'system',
        ...(params.sourceSessionId ? { sessionId: params.sourceSessionId } : {}),
        title: cleanTitle,
        summary: cleanSummary,
        detailText: params.messageText,
        ...(params.worktreeBranch ? { worktreeBranch: params.worktreeBranch } : {})
      });
    };

    const sendPmFollowupNotice = async (params: {
      readonly archiveId: string;
      readonly workspaceId: string;
      readonly summary: string;
      readonly messageText: string;
    }): Promise<boolean> => {
      const controller = ctx.get<HostSessionControllerService>('sessionController');
      const agents = ctx.get<HostAgentsService>('agents');
      const sessions = ctx.get<HostSessionsService>('sessions');
      if (!controller && !agents) return false;
      const pmId = `pm-${params.workspaceId}`;
      try {
        // Wait for any in-flight PM segment rotation so auto-feedback always delivers to the newest PM segment.
        const ensured = await pmSessionGovernor.withArchiveRotationLock(params.archiveId, () =>
          ensureHiddenNativeSession(pmId, 'pm', false)
        );
        // Strictly use DSH native Agent.followup with a structured non-'user' notice source so the PM Agent
        // receives completion facts without creating a human user bubble, polluting turnOutline, or falling
        // back to raw `controller.prompt({ mode: 'queue' })` human queue pollution.
        let liveAgent = agents?.get(ensured.sessionId);
        if (!liveAgent && controller && typeof controller.resolveAgent === 'function') {
          const resolved = await controller.resolveAgent(ensured.sessionId).catch(() => undefined);
          if (resolved && 'agent' in resolved && resolved.agent) {
            liveAgent = resolved.agent;
          }
        }
        if (!liveAgent && agents && typeof agents.resume === 'function') {
          const { agentOptions, resolvedModel } = await resolvePmOrQaAgentOptions(ctx, {
            kind: 'pm',
            meta: store.getMetaByArchiveId(params.archiveId),
            inheritFromMeta: true
          });
          const resumed = await agents
            .resume({
              resumeSessionId: ensured.sessionId,
              ...(agentOptions ? { agentOptions } : {}),
              setup: (agentCtx, agent) => {
                attachPmPromptToAgent(agentCtx, agent.id, params.archiveId, 'pm');
              }
            })
            .catch(() => undefined);
          if (resumed?.agent) {
            ensureLiveAgentModelSelection(resumed.agent, resolvedModel);
            pmAgentHandles.set(resumed.agent.id, resumed);
            liveAgent = resumed.agent;
          }
        }
        if (liveAgent && typeof liveAgent.followup === 'function') {
          const curModel = liveAgent.model?.current?.();
          if (!curModel?.provider || !curModel?.model) {
            const { resolvedModel } = await resolvePmOrQaAgentOptions(ctx, {
              kind: 'pm',
              meta: store.getMetaByArchiveId(params.archiveId),
              inheritFromMeta: true
            });
            ensureLiveAgentModelSelection(liveAgent, resolvedModel);
          }
          const noticeMessage = Object.freeze({
            id: randomUUID(),
            role: 'user' as const,
            content: Object.freeze([Object.freeze({ type: 'text' as const, text: params.messageText })]),
            source: Object.freeze({
              kind: PM_AUTO_FEEDBACK_SOURCE_KIND,
              form: 'notice' as const,
              summary: params.summary.slice(0, 120)
            })
          });
          liveAgent.followup(noticeMessage);
          if (liveAgent.session && typeof sessions?.flush === 'function') {
            await sessions.flush(liveAgent.session).catch(() => undefined);
          }
          return true;
        }
        return false;
      } catch {
        return false;
      }
    };

    pmFollowupDeliveryRef.send = sendPmFollowupNotice;

    const runPmRotationCheckForArchive = async (archiveId: string): Promise<void> => {
      const meta = store.getMetaByArchiveId(archiveId);
      if (!meta?.workspaceId || !meta.lastPath || !meta.pmSessionId) return;
      const ws = {
        workspaceId: meta.workspaceId,
        name: meta.workspaceName,
        path: meta.lastPath
      };
      await pmSessionGovernor.evaluateAndRotateIfNeeded({
        ws,
        archiveId,
        hooks: {
          isPmBusy: (sid) => runtimeHub.isSessionLiveRunning(sid) || pmSessionGovernor.isAgentLiveRunning(sid),
          createHiddenPmSession: createHiddenPmSessionForRotation,
          disposeOldPmHandle,
          onRotated: () => {
            runtimeHub.notifyChanged();
          }
        }
      });
    };

    runtimeHub.setPmRotationCheckHandler((archiveId) => runPmRotationCheckForArchive(archiveId));

    mergeClosureNeedsHumanRef.send = (notice) => {
      runtimeHub.setBranchAutoMergeFallback(notice.archiveId, notice.branch, true);
      void deliverPmAutoFeedbackNotice({
        archiveId: notice.archiveId,
        workspaceId: notice.workspaceId,
        summary: `分支 ${notice.branch} 合并收口需人工决策`,
        messageText: `[系统自动回传·合并收口需人工决策] ${notice.message}\n\n请简洁告知用户阻断原因与需要其决策的点（严禁 PM 亲自改代码或执行 git 操作）。`,
        eventKind: 'auto_merge',
        topic: 'branch_blocked',
        worktreeBranch: notice.branch
      });
    };

    const autoMergeInflight = new Set<string>();
    autoMergeInflightRef.has = (branchKey) => autoMergeInflight.has(branchKey);
    const autoMergeConflictRetries = new Map<string, number>();
    const autoCommitFixupRetries = new Map<string, number>();
    const postMergeDistRefreshInflight = new Map<
      string,
      Promise<Awaited<ReturnType<typeof runPostMergeDistRefresh>>>
    >();
    const MAX_AUTO_CONFLICT_RETRIES = 2;
    const MAX_AUTO_COMMIT_FIXUP_RETRIES = 1;

    const runDedupedPostMergeDistRefresh = (repoPath: string) => {
      const key = repoPath.trim().toLowerCase();
      const existing = postMergeDistRefreshInflight.get(key);
      if (existing) return existing;
      const job = runPostMergeDistRefresh(repoPath).finally(() => {
        if (postMergeDistRefreshInflight.get(key) === job) {
          postMergeDistRefreshInflight.delete(key);
        }
      });
      postMergeDistRefreshInflight.set(key, job);
      return job;
    };

    runtimeHub.setAutoMergeBranchHandler(async (ev) => {
      const branchKey = `${ev.archiveId}:${ev.branch}`;
      if (autoMergeInflight.has(branchKey)) return;
      autoMergeInflight.add(branchKey);
      runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, true);
      const pmId = `pm-${ev.ws.workspaceId}`;
      const getLatestWorkspaceTasks = () => runtimeHub.getSnapshot().tasks.filter((t) => t.pmId === pmId);
      const prefs = store.resolveEffectivePreferences(ev.archiveId);
      let postMergeRefreshInfo: { readonly baseBranch: string; readonly alreadyMerged: boolean } | null = null;
      try {
        await resourceGovernor.withBranchMergeLock(ev.archiveId, async () => {
          if (resourceGovernor.isUserDirectActive(ev.archiveId, ev.sessionId)) {
            if (ev.sessionId && runtimeHub.isSessionLiveRunning(ev.sessionId)) {
              return;
            }
            // Direct-chat turn is already idle: clear the stale running brake and continue auto-merge.
            resourceGovernor.clearUserDirectActive(ev.archiveId, ev.sessionId);
          }
          if (ev.kind === 'dirty_auto_commit') {
            const commitRes = await worktreeOrchestrator.commitWorktreeForAutoMergeAsync(
              ev.worktreePath,
              ev.title
            );
            if (!commitRes.ok) {
              const fixupTries = autoCommitFixupRetries.get(branchKey) ?? 0;
              if (fixupTries < MAX_AUTO_COMMIT_FIXUP_RETRIES) {
                autoCommitFixupRetries.set(branchKey, fixupTries + 1);
                const fixup = await pmEngine.dispatchCommitGateFixup(
                  ev.ws,
                  ev.archiveId,
                  ev.branch,
                  ev.sessionId,
                  commitRes.error ?? 'git commit 门禁校验失败',
                  getLatestWorkspaceTasks
                );
                store.appendPmMessage(
                  ev.archiveId,
                  ev.ws.name,
                  {
                    role: 'sys',
                    text: fixup.ok
                      ? `分支 \`${ev.branch}\` 自动提交触发测试门禁未通过，已回派工位 \`${fixup.sessionId.slice(0, 8)}\` 修复后重新提交。`
                      : `分支 \`${ev.branch}\` 自动提交门禁未通过，已中止自动合并：${(commitRes.error ?? '').slice(0, 200)}`
                  },
                  prefs.pmRollover
                );
                if (!fixup.ok) {
                  runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, true);
                  const notice = buildAutoMergeOutcomeFeedback({
                    outcome: 'manual_fallback',
                    branch: ev.branch,
                    baseBranch: 'main',
                    title: ev.title,
                    reason: `自动提交门禁未通过且回派修复失败：${commitRes.error ?? 'git commit 门禁校验失败'}`
                  });
                  void deliverPmAutoFeedbackNotice({
                    archiveId: ev.archiveId,
                    workspaceId: ev.ws.workspaceId,
                    summary: notice.summary,
                    messageText: notice.messageText,
                    ...(ev.sessionId ? { sourceSessionId: ev.sessionId } : {}),
                    eventKind: 'auto_merge',
                    topic: 'branch_blocked',
                    sourceTitle: ev.title,
                    worktreeBranch: ev.branch
                  });
                }
              } else {
                runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, true);
                store.appendPmMessage(
                  ev.archiveId,
                  ev.ws.name,
                  {
                    role: 'sys',
                    text: `分支 \`${ev.branch}\` 提交门禁仍未通过，已暂停自动合并，请检查并人工处理：${(commitRes.error ?? '').slice(0, 240)}`
                  },
                  prefs.pmRollover
                );
                const notice = buildAutoMergeOutcomeFeedback({
                  outcome: 'manual_fallback',
                  branch: ev.branch,
                  baseBranch: 'main',
                  title: ev.title,
                  reason: `提交门禁仍未通过，已暂停自动合并：${(commitRes.error ?? '').slice(0, 240)}`
                });
                void deliverPmAutoFeedbackNotice({
                  archiveId: ev.archiveId,
                  workspaceId: ev.ws.workspaceId,
                  summary: notice.summary,
                  messageText: notice.messageText,
                  ...(ev.sessionId ? { sourceSessionId: ev.sessionId } : {}),
                  eventKind: 'auto_merge',
                  topic: 'branch_blocked',
                  sourceTitle: ev.title,
                  worktreeBranch: ev.branch
                });
              }
              runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, false);
              runtimeHub.notifyChanged();
              return;
            }
            autoCommitFixupRetries.delete(branchKey);
            const sessions = ctx.get<HostSessionsService>('sessions');
            const refreshedWt = await worktreeOrchestrator.inspectSessionWorktreeAsync(
              sessions?.get(ev.sessionId),
              ev.ws.path,
              ev.archiveId
            );
            if (!refreshedWt || (refreshedWt.committedFiles ?? 0) <= 0 || (refreshedWt.dirtyFiles ?? 0) > 0) {
              const remainingDirty = refreshedWt?.dirtyFiles ?? 0;
              if (remainingDirty > 0) {
                const reason = `工位分支存在 ${remainingDirty} 处未提交脏改动，无法自动合并，已转为人工确认`;
                runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, true);
                store.appendPmMessage(
                  ev.archiveId,
                  ev.ws.name,
                  { role: 'sys', text: `分支 \`${ev.branch}\` ${reason}。` },
                  prefs.pmRollover
                );
                const notice = buildAutoMergeOutcomeFeedback({
                  outcome: 'manual_fallback',
                  branch: ev.branch,
                  baseBranch: refreshedWt?.baseBranch ?? 'main',
                  title: ev.title,
                  reason
                });
                void deliverPmAutoFeedbackNotice({
                  archiveId: ev.archiveId,
                  workspaceId: ev.ws.workspaceId,
                  summary: notice.summary,
                  messageText: notice.messageText,
                  ...(ev.sessionId ? { sourceSessionId: ev.sessionId } : {}),
                  eventKind: 'auto_merge',
                  topic: 'branch_blocked',
                  sourceTitle: ev.title,
                  worktreeBranch: ev.branch
                });
              }
              runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, false);
              runtimeHub.notifyChanged();
              return;
            }
            const card = await worktreeOrchestrator.recordBranchReadyForAcceptance(
              ev.archiveId,
              ev.ws.name,
              ev.ws.path,
              refreshedWt,
              ev.title,
              ev.sessionId,
              () => runtimeHub.isBranchInProgress(ev.ws.workspaceId, refreshedWt.branch)
            );
            if (!card) {
              runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, false);
              runtimeHub.notifyChanged();
              return;
            }
          }

          // Proceed to automatic merge under `mergePolicy === 'auto_green'`
          if (runtimeHub.isBranchInProgress(ev.ws.workspaceId, ev.branch)) return;
          const mergeRes = await worktreeOrchestrator.mergeApprovedBranch(
            ev.archiveId,
            ev.ws.name,
            ev.ws.path,
            ev.branch
          );
          if (mergeRes.ok) {
            autoMergeConflictRetries.delete(branchKey);
            autoCommitFixupRetries.delete(branchKey);
            const mergedSessionId = mergeRes.card?.sourceSessionId || ev.sessionId;
            if (mergedSessionId) {
              archiveGovernor.markMissionEnded(ev.archiveId, mergedSessionId, 'merged');
              if (mergeRes.card?.headCommit) {
                store.recordDispatchedSessionMergedCommit(
                  ev.archiveId,
                  mergedSessionId,
                  mergeRes.card.headCommit
                );
              }
            }
            postMergeRefreshInfo = {
              baseBranch: mergeRes.card?.baseBranch ?? 'main',
              alreadyMerged: Boolean(mergeRes.alreadyMerged)
            };
            runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, false);
            runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, false);
            runtimeHub.notifyChanged();
            return;
          }
          if (mergeRes.hasConflicts) {
            const tries = autoMergeConflictRetries.get(branchKey) ?? 0;
            if (tries < MAX_AUTO_CONFLICT_RETRIES) {
              autoMergeConflictRetries.set(branchKey, tries + 1);
              const dispatched = await pmEngine.dispatchConflictResolution(
                ev.ws,
                ev.archiveId,
                ev.branch,
                getLatestWorkspaceTasks
              );
              store.appendPmMessage(
                ev.archiveId,
                ev.ws.name,
                {
                  role: 'sys',
                  text: dispatched.ok
                    ? `分支 \`${ev.branch}\` 自动合并遇到冲突，已自动派发工位 \`${dispatched.sessionId.slice(0, 8)}\` 解决冲突（第 ${tries + 1}/${MAX_AUTO_CONFLICT_RETRIES} 次），完成后将继续自动合并。`
                    : `分支 \`${ev.branch}\` 自动合并遇冲突且派发解冲突失败：${dispatched.error}`
                },
                prefs.pmRollover
              );
              if (!dispatched.ok) {
                runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, true, mergeRes.card?.headCommit);
                const notice = buildAutoMergeOutcomeFeedback({
                  outcome: 'manual_fallback',
                  branch: ev.branch,
                  baseBranch: mergeRes.card?.baseBranch ?? 'main',
                  title: ev.title,
                  reason: `自动合并遇冲突且派发解冲突失败：${dispatched.error}`
                });
                void deliverPmAutoFeedbackNotice({
                  archiveId: ev.archiveId,
                  workspaceId: ev.ws.workspaceId,
                  summary: notice.summary,
                  messageText: notice.messageText,
                  ...(ev.sessionId ? { sourceSessionId: ev.sessionId } : {}),
                  eventKind: 'auto_merge',
                  topic: 'branch_blocked',
                  sourceTitle: ev.title,
                  worktreeBranch: ev.branch
                });
              }
            } else {
              runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, true, mergeRes.card?.headCommit);
              worktreeOrchestrator.markBranchConflictResolving(ev.archiveId, ev.branch, null);
              store.appendPmMessage(
                ev.archiveId,
                ev.ws.name,
                {
                  role: 'sys',
                  text: `分支 \`${ev.branch}\` 连续 ${MAX_AUTO_CONFLICT_RETRIES} 次自动解冲突后仍有冲突，已转为人工确认处理。`
                },
                prefs.pmRollover
              );
              const notice = buildAutoMergeOutcomeFeedback({
                outcome: 'manual_fallback',
                branch: ev.branch,
                baseBranch: mergeRes.card?.baseBranch ?? 'main',
                title: ev.title,
                reason: `连续 ${MAX_AUTO_CONFLICT_RETRIES} 次自动解冲突后仍有冲突`
              });
              void deliverPmAutoFeedbackNotice({
                archiveId: ev.archiveId,
                workspaceId: ev.ws.workspaceId,
                summary: notice.summary,
                messageText: notice.messageText,
                ...(ev.sessionId ? { sourceSessionId: ev.sessionId } : {}),
                eventKind: 'auto_merge',
                topic: 'branch_blocked',
                sourceTitle: ev.title,
                worktreeBranch: ev.branch
              });
            }
            runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, false);
            runtimeHub.notifyChanged();
            return;
          }
          if (mergeRes.cardRemoved) {
            runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, false);
            runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, false);
            runtimeHub.notifyChanged();
            return;
          }
          if (mergeRes.dirtyMain) {
            runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, true, mergeRes.card?.headCommit);
            store.appendPmMessage(
              ev.archiveId,
              ev.ws.name,
              {
                role: 'sys',
                text: `分支 \`${ev.branch}\` 已就绪，但因主工作区有阻断改动暂缓自动合并：${mergeRes.message}`
              },
              prefs.pmRollover
            );
            const notice = buildAutoMergeOutcomeFeedback({
              outcome: 'manual_fallback',
              branch: ev.branch,
              baseBranch: mergeRes.card?.baseBranch ?? 'main',
              title: ev.title,
              reason: `主工作区有阻断改动暂缓自动合并：${mergeRes.message}`
            });
            void deliverPmAutoFeedbackNotice({
              archiveId: ev.archiveId,
              workspaceId: ev.ws.workspaceId,
              summary: notice.summary,
              messageText: notice.messageText,
              ...(ev.sessionId ? { sourceSessionId: ev.sessionId } : {}),
              eventKind: 'auto_merge',
              topic: 'branch_blocked',
              sourceTitle: ev.title,
              worktreeBranch: ev.branch
            });
            runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, false);
            runtimeHub.notifyChanged();
            return;
          }
          // Any other unexpected merge failure must surface clearly instead of hanging silently.
          const fallbackReason = mergeRes.message || '自动合并未能完成，已转为人工确认';
          runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, true, mergeRes.card?.headCommit);
          store.appendPmMessage(
            ev.archiveId,
            ev.ws.name,
            { role: 'sys', text: `分支 \`${ev.branch}\` 自动合并受阻，已转为人工确认：${fallbackReason}` },
            prefs.pmRollover
          );
          const fallbackNotice = buildAutoMergeOutcomeFeedback({
            outcome: 'manual_fallback',
            branch: ev.branch,
            baseBranch: mergeRes.card?.baseBranch ?? 'main',
            title: ev.title,
            reason: fallbackReason
          });
          void deliverPmAutoFeedbackNotice({
            archiveId: ev.archiveId,
            workspaceId: ev.ws.workspaceId,
            summary: fallbackNotice.summary,
            messageText: fallbackNotice.messageText,
            ...(ev.sessionId ? { sourceSessionId: ev.sessionId } : {}),
            eventKind: 'auto_merge',
            topic: 'branch_blocked',
            sourceTitle: ev.title,
            worktreeBranch: ev.branch
          });
          runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, false);
          runtimeHub.notifyChanged();
        });

        // Run slow dist rebuild OUTSIDE the serial git merge lock so concurrent branches
        // can immediately acquire `withBranchMergeLock` without waiting for builds.
        if (postMergeRefreshInfo !== null) {
          const { baseBranch, alreadyMerged } = postMergeRefreshInfo as {
            readonly baseBranch: string;
            readonly alreadyMerged: boolean;
          };
          const distRefresh = !alreadyMerged
            ? await runDedupedPostMergeDistRefresh(ev.ws.path)
            : undefined;
          if (distRefresh?.status === 'rebuilt') {
            store.appendPmMessage(
              ev.archiveId,
              ev.ws.name,
              {
                role: 'sys',
                text: `自动合入 \`${baseBranch}\` 后已同步重建主目录 \`dist\`（${distRefresh.durationMs ?? 0}ms）${distRefresh.isDshPlugin ? '；本仓库为 DSH 插件，如需生效请在插件管理重载或通过原工位收尾。' : '。'}`
              },
              prefs.pmRollover
            );
          } else if (distRefresh?.status === 'failed') {
            store.appendPmMessage(
              ev.archiveId,
              ev.ws.name,
              {
                role: 'sys',
                text: `分支 \`${ev.branch}\` 已合入 \`${baseBranch}\`，但主目录 \`dist\` 自动重建失败：${distRefresh.error ?? '构建失败'}`
              },
              prefs.pmRollover
            );
          }
          if (!alreadyMerged) {
            const notice = buildAutoMergeOutcomeFeedback({
              outcome: 'merged',
              branch: ev.branch,
              baseBranch,
              title: ev.title,
              ...(distRefresh ? { distRefresh } : {})
            });
            void deliverPmAutoFeedbackNotice({
              archiveId: ev.archiveId,
              workspaceId: ev.ws.workspaceId,
              summary: notice.summary,
              messageText: notice.messageText,
              ...(ev.sessionId ? { sourceSessionId: ev.sessionId } : {}),
              eventKind: 'auto_merge',
              sourceTitle: ev.title,
              worktreeBranch: ev.branch
            });
          }
          runtimeHub.scheduleReconcileCommittedWorktrees(true);
          runtimeHub.scheduleWorktreeGc(true);
          runtimeHub.notifyChanged();
        }
      } catch (err) {
        const errDetail = err instanceof Error ? err.message : String(err ?? '未知自动合并异常');
        runtimeHub.setBranchAutoMergeFallback(ev.archiveId, ev.branch, true);
        store.appendPmMessage(
          ev.archiveId,
          ev.ws.name,
          { role: 'sys', text: `分支 \`${ev.branch}\` 自动合并异常中止，已转为人工确认：${errDetail.slice(0, 220)}` },
          prefs.pmRollover
        );
        const notice = buildAutoMergeOutcomeFeedback({
          outcome: 'manual_fallback',
          branch: ev.branch,
          baseBranch: 'main',
          title: ev.title,
          reason: `自动合并异常中止：${errDetail.slice(0, 220)}`
        });
        void deliverPmAutoFeedbackNotice({
          archiveId: ev.archiveId,
          workspaceId: ev.ws.workspaceId,
          summary: notice.summary,
          messageText: notice.messageText,
          ...(ev.sessionId ? { sourceSessionId: ev.sessionId } : {}),
          eventKind: 'auto_merge',
          topic: 'branch_blocked',
          sourceTitle: ev.title,
          worktreeBranch: ev.branch
        });
        runtimeHub.notifyChanged();
      } finally {
        runtimeHub.setBranchAutoMerging(ev.archiveId, ev.branch, false);
        autoMergeInflight.delete(branchKey);
      }
    });

    runtimeHub.setWorkerSettledHandler(async (report) => {
      resourceGovernor.clearUserDirectActive(report.archiveId, report.sessionId);
      const prefs = store.resolveEffectivePreferences(report.archiveId);
      const meta = store.getMetaByArchiveId(report.archiveId);
      const worktreeAlreadyMerged = Boolean(
        report.worktreeBranch &&
          meta?.readyWorktrees.some((c) => c.branch === report.worktreeBranch && c.status === 'merged')
      );
      const feedback = buildWorkerSettledFeedbackPayload({
        kind: report.kind,
        sessionId: report.sessionId,
        title: report.title,
        outputText: report.outputText,
        mergePolicy: prefs.mergePolicy,
        worktreeAlreadyMerged,
        ...(report.errorMsg ? { errorMsg: report.errorMsg } : {}),
        ...(report.truncation ? { truncation: report.truncation } : {}),
        ...(report.contextRatio !== undefined ? { contextRatio: report.contextRatio } : {}),
        ...(report.worktreeBranch ? { worktreeBranch: report.worktreeBranch } : {}),
        ...(report.worktreeChangedFiles !== undefined
          ? { worktreeChangedFiles: report.worktreeChangedFiles }
          : {}),
        ...(report.deliverables ? { deliverables: report.deliverables } : {}),
        ...(report.childActivitySummary ? { childActivitySummary: report.childActivitySummary } : {})
      });
      const eventKind: PmAutoFeedbackEventKind = report.truncation?.truncated
        ? 'truncated'
        : report.errorMsg
          ? 'error'
          : report.kind === 'qa'
            ? 'qa_done'
            : 'desk_done';
      const cleanSummary = feedback.summary.trim().slice(0, 140) || '后台任务状态更新';
      const cleanTitle = (report.title.trim() || cleanSummary).slice(0, 60);
      runtimeHub.recordPmFeedbackEvent(
        report.archiveId,
        {
          id: randomUUID(),
          kind: eventKind,
          sessionId: report.sessionId,
          title: cleanTitle,
          summary: cleanSummary,
          ...(report.worktreeBranch ? { worktreeBranch: report.worktreeBranch } : {}),
          ...(report.deliverables && report.deliverables.length > 0
            ? { deliverableCount: report.deliverables.length }
            : {}),
          createdAt: new Date().toISOString()
        },
        report.feedbackEpoch !== undefined ? { expectedEpoch: report.feedbackEpoch } : undefined
      );

      const origin = report.origin ?? 'pm_dispatched';
      const topic = report.truncation?.truncated
        ? 'worker_truncated'
        : report.errorMsg
          ? 'worker_error'
          : origin === 'user_direct'
            ? 'direct_override_done'
            : report.kind === 'qa'
              ? 'qa_done'
              : 'worker_done';
      const deliverableNames = (report.deliverables ?? []).map((d) => d.fileName);
      const compactOutputLead = report.outputText.replace(/\s+/g, ' ').trim().slice(0, 96);
      const conciseSummary = report.errorMsg
        ? `${cleanSummary}：${report.errorMsg.slice(0, 80)}`
        : compactOutputLead || cleanSummary;
      messageEngine.ingest({
        archiveId: report.archiveId,
        workspaceId: report.workspaceId,
        topic,
        origin,
        directOverrideNotify: prefs.directOverrideNotify ?? 'cc_only',
        sessionId: report.sessionId,
        title: cleanTitle,
        summary: conciseSummary,
        detailText: report.outputText || feedback.messageText,
        ...(topic === 'worker_truncated' ? { urgentNoticeText: feedback.messageText } : {}),
        ...(report.worktreeBranch ? { worktreeBranch: report.worktreeBranch } : {}),
        ...(deliverableNames.length > 0 ? { deliverableNames } : {}),
        ...(report.errorMsg ? { errorMsg: report.errorMsg } : {})
      });
      // A worker slot just freed up: automatically drain the highest-priority queued desk if any.
      void drainPendingDeskQueue(report.archiveId);
    });

    return () => {
      messageEngine.dispose();
      offCreated();
      offDisposed();
      for (const binding of agentPromptBindings.values()) {
        try {
          binding.dispose();
        } catch {
          // ignore
        }
      }
      agentPromptBindings.clear();
      for (const binding of workerPromptBindings.values()) {
        try {
          binding.dispose();
        } catch {
          // ignore
        }
      }
      workerPromptBindings.clear();
      for (const handle of pmAgentHandles.values()) {
        void handle.dispose().catch(() => undefined);
      }
      pmAgentHandles.clear();
    };
  }, 'dsh-pixel-manager-panel-agent-prompts');

  ctx.effect(() => {
    const detachEvents = runtimeHub.attachHostEvents();
    const unsubscribeSse = runtimeHub.subscribe((rawSnapshot) => {
      if (sseBroker.clientCount === 0) return;
      sseBroker.broadcast(stripDuplicateLeaderChat(rawSnapshot));
    });

    let legacyMigrationBooted = false;
    const runBackgroundGovernanceSweep = async (): Promise<void> => {
      await runtimeHub.waitForLiveHydration();
      const provider = runtimeHub.createWorkspaceStateProvider();
      const workspaces = runtimeHub.listWorkspaces();
      for (const ws of workspaces) {
        const meta = store.findMetaByWorkspaceId(ws.workspaceId);
        if (!meta) continue;
        if (!meta.legacyMigrationCompletedAt) {
          await legacyMigrator
            .runMigration({
              archiveId: meta.archiveId,
              workspaceName: ws.name,
              provider,
              disposeOldPmHandle: async (sid) => {
                agentPromptBindings.get(sid)?.dispose();
                agentPromptBindings.delete(sid);
                const h = pmAgentHandles.get(sid);
                if (h) {
                  pmAgentHandles.delete(sid);
                  await h.dispose().catch(() => undefined);
                }
              }
            })
            .catch(() => undefined);
        }
        await archiveGovernor.sweepArchive(meta.archiveId, provider).catch(() => undefined);
        if (meta.pmSessionId) {
          await pmSessionGovernor
            .evaluateAndRotateIfNeeded({
              ws,
              archiveId: meta.archiveId,
              hooks: {
                isPmBusy: (sid) =>
                  runtimeHub.isSessionLiveRunning(sid) || pmSessionGovernor.isAgentLiveRunning(sid),
                createHiddenPmSession: createHiddenPmSessionForRotation,
                disposeOldPmHandle,
                onRotated: () => {
                  runtimeHub.notifyChanged();
                }
              }
            })
            .catch(() => undefined);
        }
      }
    };

    const warmupTimer = setTimeout(() => {
      try {
        runtimeHub.getSnapshot();
        // Reconcile pending acceptance cards & clean externally merged worktrees on startup/reload.
        runtimeHub.scheduleReconcileCommittedWorktrees(true);
        void runtimeHub.waitForLiveHydration().then(() => {
          messageEngine.replayPendingWakeups();
        });
        if (!legacyMigrationBooted) {
          legacyMigrationBooted = true;
          void runBackgroundGovernanceSweep();
        }
      } catch {
        // non-fatal warmup
      }
    }, 800);
    warmupTimer.unref?.();

    const keepAliveTimer = setInterval(() => {
      void (async () => {
        try {
          runtimeHub.sweepIdleQuickQa();
          await runtimeHub.reconcileSessionLifecyclesAsync({ trigger: 'periodic' });
          const expiredAwaiting = waitGuard.sweepExpiredAndStale((sid) => runtimeHub.isSessionLiveRunning(sid));
          if (expiredAwaiting.length > 0) {
            runtimeHub.notifyChanged();
          }
        } catch {
          // non-fatal idle cleanup
        }
      })();
    }, 20_000);
    keepAliveTimer.unref?.();

    const governanceSweepTimer = setInterval(() => {
      try {
        void runBackgroundGovernanceSweep();
      } catch {
        // non-fatal governance sweep
      }
    }, 60_000);
    governanceSweepTimer.unref?.();

    return () => {
      clearTimeout(warmupTimer);
      clearInterval(keepAliveTimer);
      clearInterval(governanceSweepTimer);
      store.flushDeferredWrites();
      pmSessionGovernor.dispose();
      sseBroker.dispose();
      unsubscribeSse();
      detachEvents();
    };
  }, 'dsh-pixel-manager-panel-runtime');

  ctx.effect(() => {
    const webServer = ctx.get<HostWebServerService>('webServer');
    if (!webServer) return;
    const unregisterHttp = webServer.register({
      kind: 'prefix',
      path: '/api/pixel-office-pm',
      auth: 'required',
      handler: async (req, res) => {
        const url = new URL(req.url ?? '/api/pixel-office-pm', 'http://localhost');
        const subPath = url.pathname.replace(/^\/api\/pixel-office-pm/, '') || '/';
        const method = (req.method ?? 'GET').toUpperCase();

        try {
          if (method === 'GET' && subPath === '/snapshot') {
            // Never block the panel's first snapshot on git worktree scans:
            // reconcile runs in the background (TTL/inflight guarded) and
            // broadcasts a fresh snapshot if it discovers committed branches.
            runtimeHub.scheduleReconcileCommittedWorktrees();
            sendJson(res, 200, stripDuplicateLeaderChat(runtimeHub.getSnapshot()));
            return;
          }

          if (method === 'GET' && subPath === '/models') {
            const models = await runtimeHub.refreshAvailableModels();
            sendJson(res, 200, { ok: true, models, snapshot: runtimeHub.getSnapshot() });
            return;
          }

          if (method === 'GET' && subPath === '/guard/status') {
            const pmIdParam = url.searchParams.get('pmId') ?? '';
            const snap = runtimeHub.getSnapshot();
            if (pmIdParam) {
              const leader = snap.leaders.find((l) => l.id === pmIdParam);
              if (!leader || !leader.archiveId) {
                sendJson(res, 404, { ok: false, error: `未找到 pmId=${pmIdParam}` });
                return;
              }
              sendJson(res, 200, {
                ok: true,
                pmId: leader.id,
                archiveId: leader.archiveId,
                awaitingDispatches: waitGuard.listAwaiting(leader.archiveId),
                recentLogs: waitGuard.getRecentLogs(leader.archiveId)
              });
              return;
            }
            const awaitingByPm = Object.fromEntries(
              snap.leaders
                .filter((l) => Boolean(l.archiveId))
                .map((l) => [l.id, waitGuard.listAwaiting(l.archiveId!)])
            );
            sendJson(res, 200, {
              ok: true,
              awaitingByPm,
              recentLogs: waitGuard.getRecentLogs()
            });
            return;
          }

          if (method === 'GET' && subPath === '/messages') {
            const pmIdParam = url.searchParams.get('pmId') ?? '';
            const { archiveId } = findWorkspaceAndLeader(pmIdParam);
            sendJson(res, 200, {
              ok: true,
              archiveId,
              lastConsumedRev: messageEngine.getLastConsumedRev(archiveId),
              envelopes: messageEngine.listEnvelopes(archiveId, 40)
            });
            return;
          }

          if (method === 'GET' && subPath === '/contracts') {
            const pmIdParam = url.searchParams.get('pmId') ?? '';
            const { archiveId } = findWorkspaceAndLeader(pmIdParam);
            sendJson(res, 200, {
              ok: true,
              archiveId,
              contract: contractRegistry.syncAndGetSnapshot(archiveId)
            });
            return;
          }

          if (method === 'POST' && subPath === '/contracts/whiteboard') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const content = String(body['content'] ?? '');
            const contract = await contractRegistry.updateWhiteboard(archiveId, content);
            sendJson(res, 200, { ok: true, contract, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'GET' && subPath === '/resources') {
            const pmIdParam = url.searchParams.get('pmId') ?? '';
            const { archiveId } = findWorkspaceAndLeader(pmIdParam);
            const prefs = store.resolveEffectivePreferences(archiveId);
            const queuedItems = resourceGovernor
              .listPendingDispatches<QueuedDeskDispatchRequest>(archiveId)
              .map((q) => ({
                queueId: q.queueId,
                priority: q.priority,
                title: q.payload.title,
                queuedAt: q.queuedAt
              }));
            sendJson(res, 200, {
              ok: true,
              archiveId,
              resources: resourceGovernor.getResourceSummary(archiveId, {
                maxConcurrentDesks: prefs.maxConcurrentDesks,
                pendingMessages: messageEngine.countPending(archiveId)
              }),
              queuedItems
            });
            return;
          }

          if (method === 'GET' && subPath === '/leader-cold') {
            const pmIdParam = url.searchParams.get('pmId') ?? '';
            const { leader, archiveId } = findWorkspaceAndLeader(pmIdParam);
            const meta = store.getMetaByArchiveId(archiveId);
            sendJson(res, 200, {
              ok: true,
              pmId: leader.id,
              projectFile: store.readManagedFile(archiveId, 'project.md'),
              memoryFile: store.readManagedFile(archiveId, 'memory.md'),
              timeline: leader.timeline ?? [],
              recentAutoArchivedItems: meta?.recentAutoArchivedItems ?? [],
              archiveDigest: leader.archiveDigest ?? null
            });
            return;
          }

          if (method === 'GET' && subPath === '/events') {
            const wantsDelta = url.searchParams.get('delta') === '1';
            const initialSnapshot = stripDuplicateLeaderChat(runtimeHub.getSnapshot());
            sseBroker.connect(req, res, initialSnapshot, { delta: wantsDelta });
            return;
          }

          if (method === 'POST' && subPath === '/pm/switch-session') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const sessionId = String(body['sessionId'] ?? '').trim();
            if (!pmId || !sessionId) {
              sendJson(res, 400, { error: 'pmId 和 sessionId 不能为空' });
              return;
            }
            const inflightEnsure = ensureSessionInflight.get(`${pmId}:pm`);
            if (inflightEnsure) {
              try {
                await inflightEnsure;
              } catch {
                // A failed previous ensure must not block an explicit session switch.
              }
            }
            const { archiveId } = findWorkspaceAndLeader(pmId);
            const before = store.getMetaByArchiveId(archiveId);
            if (!before?.pmSessionId) {
              sendJson(res, 409, { error: '当前档案没有可切换的 PM 会话' });
              return;
            }
            if (before.pmSessionId === sessionId) {
              sendJson(res, 200, { ok: true, sessionId, snapshot: runtimeHub.getSnapshot() });
              return;
            }
            const knownSessionIds = new Set(
              [
                before.pmSessionId,
                ...(before.previousPmSessionIds ?? []),
                ...(before.archivedPmSessions ?? [])
              ].filter(Boolean)
            );
            if (!knownSessionIds.has(sessionId)) {
              sendJson(res, 400, { error: '目标会话不属于当前 PM 档案的历史会话' });
              return;
            }
            if (!(await isKnownDshSession(sessionId))) {
              sendJson(res, 404, { error: '历史 PM 会话不存在或无法恢复' });
              return;
            }
            const previousSessionId = before.pmSessionId;
            store.switchPmSession(archiveId, sessionId);
            let ensured: { readonly sessionId: string; readonly created: boolean };
            try {
              ensured = await ensureHiddenNativeSession(pmId, 'pm', false);
              if (ensured.sessionId !== sessionId) {
                throw new Error(`历史 PM 会话恢复后身份不一致（期望 ${sessionId}，实际 ${ensured.sessionId}）`);
              }
              const liveAgent = ctx.get<HostAgentsService>('agents')?.get(sessionId);
              if (liveAgent?.ctx) {
                // A live PM agent adopted from a merged archive may still carry the old archive-bound
                // prompt section. Rebind it so project.md/memory.md and tool policy read the current archive.
                agentPromptBindings.get(sessionId)?.dispose();
                agentPromptBindings.delete(sessionId);
                attachPmPromptToAgent(liveAgent.ctx, sessionId, archiveId, 'pm');
              }
            } catch (err) {
              try {
                store.switchPmSession(archiveId, previousSessionId);
              } catch {
                // Best-effort rollback; preserve the original error.
              }
              runtimeHub.notifyChanged();
              throw err;
            }
            waitGuard.onPmTurnEnd(archiveId, previousSessionId, 'pm_session_switched');
            sendJson(res, 200, {
              ok: true,
              sessionId,
              ...(ensured.created ? { created: true } : {}),
              snapshot: runtimeHub.notifyChanged()
            });
            return;
          }

          if (method === 'POST' && subPath === '/pm/ensure-session') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const forceRecreate = body['forceRecreate'] === true;
            if (!pmId) {
              sendJson(res, 400, { error: 'pmId 不能为空' });
              return;
            }
            const ensured = await ensureHiddenNativeSession(pmId, 'pm', forceRecreate);
            sendJson(res, 200, { ok: true, ...ensured, snapshot: runtimeHub.getSnapshot() });
            return;
          }

          if (method === 'POST' && subPath === '/quick-qa/ensure-session') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const forceRecreate = body['forceRecreate'] === true;
            const targetSessionId = typeof body['sessionId'] === 'string' ? body['sessionId'].trim() : undefined;
            if (!pmId) {
              sendJson(res, 400, { error: 'pmId 不能为空' });
              return;
            }
            const ensured = await ensureHiddenNativeSession(pmId, 'qa', forceRecreate, targetSessionId);
            sendJson(res, 200, { ok: true, ...ensured, snapshot: runtimeHub.getSnapshot() });
            return;
          }

          if (method === 'POST' && subPath === '/pm/message') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const text = String(body['text'] ?? '').trim();
            if (!pmId || !text) {
              sendJson(res, 400, { error: 'pmId 和 text 不能为空' });
              return;
            }
            const { leader, ws, tasks } = findWorkspaceAndLeader(pmId);
            const result = await pmEngine.handlePmMessage(ws, leader, tasks, text);
            const snapshot = runtimeHub.notifyChanged();
            sendJson(res, 200, { ok: true, result, snapshot });
            return;
          }

          if (method === 'POST' && subPath === '/quick-qa/message') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const text = String(body['text'] ?? '').trim();
            if (!pmId || !text) {
              sendJson(res, 400, { error: 'pmId 和 text 不能为空' });
              return;
            }
            const { ws, archiveId } = findWorkspaceAndLeader(pmId);
            const answer = await pmEngine.answerQuickQa(ws, archiveId, text);
            const snapshot = runtimeHub.notifyChanged();
            sendJson(res, 200, { ok: true, answer, snapshot });
            return;
          }

          if (method === 'POST' && subPath === '/quick-qa/close') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const requestedSessionId = typeof body['sessionId'] === 'string' ? body['sessionId'].trim() : undefined;
            const { removedSessionId } = store.removeQuickQa(archiveId, requestedSessionId);
            if (removedSessionId) {
              waitGuard.unlockSession(removedSessionId, 'manual_close', {
                archiveId,
                clearPersisted: true
              });
              runtimeHub.clearSessionTimer(removedSessionId);
              await runtimeHub.markSessionReadForArchive(archiveId, removedSessionId, { retired: true });
            }
            sendJson(res, 200, { ok: true, sessionId: removedSessionId, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/quick-qa/promote') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const { ws, archiveId } = findWorkspaceAndLeader(pmId);
            const targetSessionId = typeof body['sessionId'] === 'string' ? body['sessionId'].trim() : '';
            const instruction = typeof body['text'] === 'string' ? body['text'].trim() : '';
            const title = typeof body['title'] === 'string' ? body['title'].trim() : '';
            const promoted = await pmEngine.promoteQuickQaToDesk(
              ws,
              archiveId,
              () => runtimeHub.getSnapshot().tasks.filter((t) => t.pmId === pmId),
              {
                ...(targetSessionId ? { sessionId: targetSessionId } : {}),
                ...(instruction ? { text: instruction } : {}),
                ...(title ? { title } : {}),
                ...makeQuickQaGuardHooks(archiveId)
              }
            );
            if (!promoted.ok) {
              sendJson(res, promoted.needsConfirmation ? 409 : 422, {
                ok: false,
                code: promoted.code,
                error: promoted.hint ? `${promoted.error} ${promoted.hint}` : promoted.error,
                hint: promoted.hint,
                needsConfirmation: Boolean(promoted.needsConfirmation),
                snapshot: runtimeHub.notifyChanged()
              });
              return;
            }
            runtimeHub.clearPmFeedbackEventsForSession(archiveId, promoted.sessionId);
            if (promoted.title && (promoted.promptSent || Boolean(title))) {
              runtimeHub.rememberSessionTitle(promoted.sessionId, promoted.title);
            }
            if (promoted.promptSent) {
              runtimeHub.markPromotedSessionRunning(promoted.sessionId);
            } else if (!promoted.alreadyDesk) {
              runtimeHub.markPromotedSessionStandby(promoted.sessionId);
            }
            sendJson(res, 200, {
              ok: true,
              promoted: {
                sessionId: promoted.sessionId,
                title: promoted.title ?? '',
                usedWorktree: promoted.usedWorktree,
                worktreeBranch: promoted.worktreeBranch ?? null,
                promptSent: Boolean(promoted.promptSent),
                ...(promoted.alreadyDesk ? { alreadyDesk: true } : {})
              },
              snapshot: runtimeHub.notifyChanged()
            });
            return;
          }

          if (method === 'POST' && subPath === '/quick-qa/mark-read') {
            const body = await readJsonBody(req);
            const result = await runtimeHub.markQuickQaRead(
              String(body['pmId'] ?? ''),
              String(body['sessionId'] ?? body['taskId'] ?? '')
            );
            const payload = assertValidContract(
              MarkTaskReadResponseSchema,
              {
                ok: result.ok,
                taskId: result.taskId,
                ...(result.alreadyRead !== undefined ? { alreadyRead: result.alreadyRead } : {}),
                ...(result.error ? { error: result.error } : {}),
                snapshot: result.snapshot
              },
              'MarkQuickQaReadResponse'
            );
            sendJson(res, result.statusCode, payload);
            return;
          }

          if (method === 'POST' && subPath === '/task/mark-read') {
            const body = await readJsonBody(req);
            const result = await runtimeHub.markTaskRead(String(body['pmId'] ?? ''), String(body['taskId'] ?? ''));
            const payload = assertValidContract(
              MarkTaskReadResponseSchema,
              {
                ok: result.ok,
                taskId: result.taskId,
                ...(result.alreadyRead !== undefined ? { alreadyRead: result.alreadyRead } : {}),
                ...(result.error ? { error: result.error } : {}),
                snapshot: result.snapshot
              },
              'MarkTaskReadResponse'
            );
            sendJson(res, result.statusCode, payload);
            return;
          }

          if (method === 'POST' && subPath === '/task/retry') {
            const body = await readJsonBody(req);
            const snapshot = await runtimeHub.retryErrorTask(String(body['taskId'] ?? ''));
            sendJson(res, 200, { ok: true, snapshot });
            return;
          }

          if (method === 'POST' && subPath === '/session/continue') {
            const body = await readJsonBody(req);
            const sessionId = String(body['sessionId'] ?? body['taskId'] ?? '').trim();
            if (!sessionId) {
              sendJson(res, 400, { error: 'sessionId 不能为空' });
              return;
            }
            const rawKind = body['kind'];
            const kind = rawKind === 'pm' || rawKind === 'qa' || rawKind === 'desk' ? rawKind : undefined;
            const snapshot = await runtimeHub.continueTruncatedSession(sessionId, kind);
            sendJson(res, 200, { ok: true, snapshot });
            return;
          }

          if (method === 'POST' && subPath === '/deliverable/open') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const deliverableId = String(body['deliverableId'] ?? '').trim();
            const action = body['action'] === 'reveal' ? 'reveal' : 'open';
            const { ws, archiveId } = findWorkspaceAndLeader(pmId);
            const meta = store.getMetaByArchiveId(archiveId);
            const item = deliverableId ? store.getDeliverableById(archiveId, deliverableId) : undefined;
            const extraAllowedRoots = (meta?.readyWorktrees ?? []).map((w) => w.worktreePath);
            const result = await openDeliverableWithOsApp({
              item,
              workspacePath: ws.path,
              extraAllowedRoots,
              action,
              desktopFiles: ctx.get<HostDesktopFilesService>('desktopFiles') ?? null
            });
            const status = result.ok
              ? 200
              : result.code === 'OUTSIDE_WORKSPACE'
                ? 403
                : result.code === 'NOT_FOUND' || result.code === 'FILE_MISSING'
                  ? 404
                  : 500;
            sendJson(res, status, result);
            return;
          }

          if (method === 'POST' && subPath === '/deliverable/preview') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const deliverableId = String(body['deliverableId'] ?? '').trim();
            const { ws, archiveId } = findWorkspaceAndLeader(pmId);
            const meta = store.getMetaByArchiveId(archiveId);
            const item = deliverableId ? store.getDeliverableById(archiveId, deliverableId) : undefined;
            const extraAllowedRoots = (meta?.readyWorktrees ?? []).map((w) => w.worktreePath);
            const result = readDeliverablePreview({
              item,
              workspacePath: ws.path,
              extraAllowedRoots
            });
            const status = result.ok
              ? 200
              : result.code === 'OUTSIDE_WORKSPACE'
                ? 403
                : result.code === 'NOT_FOUND' || result.code === 'FILE_MISSING'
                  ? 404
                  : 500;
            sendJson(res, status, result);
            return;
          }

          if (method === 'POST' && subPath === '/deliverable/dismiss') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const deliverableId = String(body['deliverableId'] ?? '').trim();
            const { archiveId } = findWorkspaceAndLeader(pmId);
            if (deliverableId) {
              store.dismissDeliverable(archiveId, deliverableId);
            }
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/feedback-events/clear') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const sessionId = typeof body['sessionId'] === 'string' ? body['sessionId'].trim() : '';
            if (sessionId) {
              runtimeHub.clearPmFeedbackEventsForSession(archiveId, sessionId);
            } else {
              runtimeHub.clearPmFeedbackEvents(archiveId);
            }
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/file/save') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const fileName = body['fileName'] === 'project.md' ? 'project.md' : 'memory.md';
            const content = String(body['content'] ?? '');
            await resourceGovernor.withContractWriteLock(archiveId, async () => {
              store.writeManagedFile(archiveId, fileName, content);
              contractRegistry.syncAndGetSnapshot(archiveId);
            });
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/file/clear-memory') {
            const body = await readJsonBody(req);
            const { ws, archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            await resourceGovernor.withContractWriteLock(archiveId, async () => {
              store.writeManagedFile(archiveId, 'memory.md', `# ${ws.name} Memory\n\n## 协作口径与长期习惯\n`);
              contractRegistry.syncAndGetSnapshot(archiveId);
            });
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/pending-note/add') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const text = String(body['text'] ?? '').trim();
            const target = (body['target'] as PendingNoteTarget | undefined) ?? 'memory.md';
            if (!text) {
              sendJson(res, 400, { error: 'text 不能为空' });
              return;
            }
            const note = store.addPendingNote(archiveId, text, '手动记录', target);
            sendJson(res, 200, { ok: true, note, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/pending-note/target') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            store.updatePendingNoteTarget(
              archiveId,
              String(body['noteId'] ?? ''),
              body['target'] as PendingNoteTarget
            );
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/pending-note/commit') {
            const body = await readJsonBody(req);
            const { ws, archiveId, tasks } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const committed = await pmEngine.commitPendingNote(
              ws,
              archiveId,
              String(body['noteId'] ?? ''),
              body['target'] as PendingNoteTarget | undefined,
              tasks
            );
            sendJson(res, 200, { ok: true, committed, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/pending-note/dismiss') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            store.removePendingNote(archiveId, String(body['noteId'] ?? ''));
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/repo-source/add') {
            const body = await readJsonBody(req);
            const { ws, archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            store.addRepoSource(archiveId, ws.path, String(body['relPath'] ?? ''));
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/repo-source/remove') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            store.removeRepoSource(archiveId, String(body['relPath'] ?? ''));
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/prefs/set') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const current = store.readPrefOverrides(archiveId);
            const rawPatch = (body['overrides'] ?? {}) as Record<string, unknown>;
            const preserveExplicit = body['preserveExplicit'] === true;
            const globalPrefs = store.getGlobalPreferences();
            const merged: Record<string, unknown> = { ...current };
            for (const [key, val] of Object.entries(rawPatch)) {
              if (val === null || val === undefined) {
                delete merged[key];
              } else {
                merged[key] = val;
              }
            }
            if (!preserveExplicit) {
              for (const key of Object.keys(merged) as (keyof PmPreferences)[]) {
                if (arePrefValuesEqual(merged[key], globalPrefs[key])) {
                  delete merged[key];
                }
              }
            }
            store.writePrefOverrides(archiveId, merged as PmPreferenceOverrides);
            rebindLivePmAgents(archiveId);
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/prefs/global') {
            const body = await readJsonBody(req);
            const pmId = typeof body['pmId'] === 'string' ? body['pmId'].trim() : '';
            const clearProjectOverrides = body['clearProjectOverrides'] === true;
            const currentGlobal = store.getGlobalPreferences();
            let nextGlobal: PmPreferences;
            if (body['preferences'] && typeof body['preferences'] === 'object') {
              nextGlobal = store.saveGlobalPreferences({
                ...currentGlobal,
                ...(body['preferences'] as Partial<PmPreferences>)
              });
            } else if (pmId) {
              const { archiveId } = findWorkspaceAndLeader(pmId);
              const effective = store.resolveEffectivePreferences(archiveId);
              nextGlobal = store.saveGlobalPreferences(effective);
              store.writePrefOverrides(archiveId, {});
            } else {
              nextGlobal = currentGlobal;
            }
            if (clearProjectOverrides) {
              for (const meta of store.listAllMetas()) {
                const existing = store.readPrefOverrides(meta.archiveId);
                const preserved: PmPreferenceOverrides = existing.taskModel
                  ? { taskModel: existing.taskModel }
                  : {};
                store.writePrefOverrides(meta.archiveId, preserved);
              }
            }
            rebindLivePmAgents();
            sendJson(res, 200, { ok: true, globalPreferences: nextGlobal, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/prefs/reset') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            store.writePrefOverrides(archiveId, {});
            rebindLivePmAgents(archiveId);
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/archive/rebind') {
            const body = await readJsonBody(req);
            const { ws } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            store.rebindArchive(ws, String(body['archiveId'] ?? ''));
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/archive/restore') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const sessionId = String(body['sessionId'] ?? '').trim();
            if (!sessionId) {
              sendJson(res, 400, { error: 'sessionId 不能为空' });
              return;
            }
            try {
              const restored = await archiveGovernor.restoreArchivedSession(archiveId, sessionId);
              sendJson(res, 200, {
                ok: true,
                handoffSuggested: restored.handoffSuggested,
                ...(restored.handoffSuggested
                  ? { message: '会话已恢复；该会话之前已压过且水位较高，建议点「开（续）」衔接。' }
                  : { message: '会话已从归档区无损恢复到侧栏。' }),
                snapshot: runtimeHub.notifyChanged()
              });
            } catch (err: unknown) {
              const errorMsg = err instanceof Error ? err.message : '恢复归档会话失败，请稍后重试。';
              sendJson(res, 409, {
                ok: false,
                error: errorMsg,
                message: errorMsg,
                snapshot: runtimeHub.notifyChanged()
              });
            }
            return;
          }

          if (method === 'POST' && subPath === '/archive/apply-suggested') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const sessionId = String(body['sessionId'] ?? '').trim();
            if (!sessionId) {
              sendJson(res, 400, { error: 'sessionId 不能为空' });
              return;
            }
            const result = await archiveGovernor.archiveSuggestedSession(
              archiveId,
              sessionId,
              runtimeHub.createWorkspaceStateProvider()
            );
            const successMsg = result.alreadyArchived
              ? '该会话已在归档区，已从建议列表移除。'
              : '已将所选会话软归档，随时可在归档区恢复。';
            const errorMsg = result.reason || '无法归档该会话，请检查是否仍有未完成操作。';
            sendJson(res, result.ok ? 200 : 409, {
              ok: result.ok,
              remainingSuggestedCount: result.remainingSuggestedCount,
              ...(result.ok
                ? { message: successMsg }
                : { error: errorMsg, message: errorMsg }),
              snapshot: runtimeHub.notifyChanged()
            });
            return;
          }

          if (method === 'POST' && subPath === '/archive/apply-all-suggested') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const result = await archiveGovernor.archiveAllSuggestedSessions(
              archiveId,
              runtimeHub.createWorkspaceStateProvider()
            );
            const totalDone = result.archivedCount + result.alreadyArchivedCount;
            const successMsg =
              result.archivedCount > 0
                ? `已将全部 ${result.archivedCount} 个旧会话软归档，随时可在归档区恢复。`
                : totalDone > 0
                  ? '相关旧会话均已在归档区，已清空建议列表。'
                  : '当前没有待归档的旧会话。';
            const errorMsg = result.reason || '部分旧会话未能归档，请检查会话状态后重试。';
            sendJson(res, result.ok ? 200 : 409, {
              ok: result.ok,
              totalCount: result.totalCount,
              archivedCount: result.archivedCount,
              alreadyArchivedCount: result.alreadyArchivedCount,
              blockedCount: result.blockedCount,
              failedCount: result.failedCount,
              remainingSuggestedCount: result.remainingSuggestedCount,
              ...(result.ok
                ? { message: successMsg }
                : { error: errorMsg, message: errorMsg }),
              snapshot: runtimeHub.notifyChanged()
            });
            return;
          }

          if (method === 'POST' && subPath === '/archive/dismiss-digest') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            await archiveGovernor.dismissArchiveDigest(archiveId);
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/archive/rollback-migration') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const backupId = typeof body['backupId'] === 'string' ? body['backupId'].trim() : undefined;
            const rolled = await legacyMigrator.rollbackMigration(archiveId, backupId);
            sendJson(res, 200, {
              ok: true,
              backupId: rolled.backupId,
              unarchivedCount: rolled.unarchivedSessionIds.length,
              message: `已一键回滚迁移（恢复 ${rolled.unarchivedSessionIds.length} 个会话与原档案状态）。`,
              snapshot: runtimeHub.notifyChanged()
            });
            return;
          }

          if (method === 'POST' && subPath === '/task/handoff') {
            const body = await readJsonBody(req);
            const { ws, archiveId, tasks } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const sessionId = String(body['sessionId'] ?? '').trim();
            if (!sessionId) {
              sendJson(res, 400, { error: 'sessionId 不能为空' });
              return;
            }
            const matched = tasks.find((t) => (t.sessionId ?? t.id) === sessionId);
            const title =
              cleanRealSessionTitle(typeof body['title'] === 'string' ? body['title'] : undefined) ??
              cleanRealSessionTitle(runtimeHub.resolveSessionTitle(sessionId, { archiveId, includeFallback: false })) ??
              cleanRealSessionTitle(matched?.title) ??
              formatFallbackSessionTitle(sessionId);
            const followupPrompt =
              typeof body['text'] === 'string' && body['text'].trim() ? body['text'].trim() : undefined;
            const handoff = await contextGovernor.executeWorkerHandoff({
              ws,
              archiveId,
              sourceSessionId: sessionId,
              title,
              followupPrompt,
              worktreeOrchestrator
            });
            if (handoff.ok && handoff.newSessionId && handoff.title) {
              runtimeHub.rememberSessionTitle(handoff.newSessionId, handoff.title);
            }
            sendJson(res, handoff.ok ? 200 : 422, {
              ok: handoff.ok,
              ...(handoff.newSessionId ? { sessionId: handoff.newSessionId } : {}),
              ...(handoff.title ? { title: handoff.title } : {}),
              ...(handoff.worktreeBranch ? { worktreeBranch: handoff.worktreeBranch } : {}),
              ...(handoff.error ? { error: handoff.error } : { message: `已创建「${handoff.title}」接棒续跑。` }),
              snapshot: runtimeHub.notifyChanged()
            });
            return;
          }

          if (method === 'POST' && subPath === '/task/touch') {
            const body = await readJsonBody(req);
            const { archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const sessionId = String(body['sessionId'] ?? '').trim();
            if (!sessionId) {
              sendJson(res, 400, { error: 'sessionId 不能为空' });
              return;
            }
            archiveGovernor.recordSessionTouch(archiveId, sessionId);
            sendJson(res, 200, { ok: true, snapshot: runtimeHub.notifyChanged() });
            return;
          }

          if (method === 'POST' && subPath === '/worktree/merge') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const { ws, archiveId } = findWorkspaceAndLeader(pmId);
            const branch = String(body['branch'] ?? '');
            const existingCard = store
              .getMetaByArchiveId(archiveId)
              ?.readyWorktrees.find((w) => w.branch === branch);
            if (existingCard?.status !== 'merged' && runtimeHub.isBranchDirectlyOccupied(ws.workspaceId, branch)) {
              sendJson(res, 409, {
                ok: false,
                message: `分支 ${branch} 对应的工位仍在运行，请等待验收完成后再合并`,
                snapshot: runtimeHub.getSnapshot()
              });
              return;
            }
            const result = await worktreeOrchestrator.mergeApprovedBranch(archiveId, ws.name, ws.path, branch, {
              isOwnerSessionRunning: () => runtimeHub.isBranchInProgress(ws.workspaceId, branch)
            });
            if (result.ok) {
              // Exception 2: a merged branch ends the source session's mission (30m untouched -> archive).
              if (result.card?.sourceSessionId) {
                archiveGovernor.markMissionEnded(archiveId, result.card.sourceSessionId, 'merged');
              }
              // A merge advances the base branch; re-check every other pending
              // card so a previously zero-conflict snapshot cannot stay stale,
              // and kick WorktreeGC to drain any deferred cleanup entries.
              runtimeHub.setBranchAutoMergeFallback(archiveId, branch, false);
              runtimeHub.scheduleReconcileCommittedWorktrees(true);
              runtimeHub.scheduleWorktreeGc(true);
              sendJson(res, 200, { ...result, snapshot: runtimeHub.notifyChanged() });
              return;
            }

            // Blocked manual merge: hand the closure to an agent that resolves it autonomously
            // (commit / restore / conflict fix / gate fix); the host retries the merge once it settles.
            if (isAgentClosableMergeBlocker(result.blocker)) {
              const delegated = await mergeClosureDelegate.delegate({
                ws,
                archiveId,
                branch,
                blocker: {
                  blocker: result.blocker,
                  message: result.message,
                  ...(result.conflictFiles ? { conflictFiles: result.conflictFiles } : {}),
                  ...(result.dirtyBlockers ? { dirtyBlockers: result.dirtyBlockers } : {})
                },
                activeTasks: runtimeHub.getSnapshot().tasks.filter((t) => t.pmId === pmId)
              });
              const latestCard = store.getMetaByArchiveId(archiveId)?.readyWorktrees.find((w) => w.branch === branch);
              sendJson(res, delegated.ok ? 200 : 409, {
                ok: delegated.ok,
                blocker: result.blocker,
                ...(delegated.ok
                  ? {}
                  : { hasConflicts: result.hasConflicts, dirtyMain: result.dirtyMain }),
                mergeClosureDispatched: delegated.ok,
                ...(result.blocker === 'conflict' ? { conflictResolutionDispatched: delegated.ok } : {}),
                ...(delegated.sessionId ? { sessionId: delegated.sessionId } : {}),
                message: delegated.message,
                ...(latestCard ? { card: latestCard } : {}),
                snapshot: runtimeHub.notifyChanged()
              });
              return;
            }

            // Broadcast if the card was updated (e.g. conflict refresh) or removed (stale missing/zero-diff card).
            const snapshot =
              result.card || result.cardRemoved ? runtimeHub.notifyChanged() : runtimeHub.getSnapshot();
            sendJson(res, 409, { ...result, snapshot });
            return;
          }

          if (method === 'POST' && subPath === '/worktree/keep') {
            const body = await readJsonBody(req);
            const { ws, archiveId } = findWorkspaceAndLeader(String(body['pmId'] ?? ''));
            const branch = String(body['branch'] ?? '');
            if (runtimeHub.isBranchInProgress(ws.workspaceId, branch)) {
              sendJson(res, 409, {
                ok: false,
                message: `分支 ${branch} 对应的工位仍在运行，请等待验收完成后再决定是否保留`,
                snapshot: runtimeHub.getSnapshot()
              });
              return;
            }
            const result = worktreeOrchestrator.keepBranchUnmerged(archiveId, ws.name, branch);
            if (result.ok) {
              runtimeHub.setBranchAutoMergeFallback(archiveId, branch, false);
            }
            const snapshot = result.ok ? runtimeHub.notifyChanged() : runtimeHub.getSnapshot();
            sendJson(res, result.ok ? 200 : 404, { ...result, snapshot });
            return;
          }

          if (method === 'POST' && subPath === '/worktree/resolve-conflict') {
            const body = await readJsonBody(req);
            const pmId = String(body['pmId'] ?? '');
            const { ws, archiveId } = findWorkspaceAndLeader(pmId);
            const branch = String(body['branch'] ?? '');
            if (runtimeHub.isBranchInProgress(ws.workspaceId, branch)) {
              sendJson(res, 409, {
                ok: false,
                message: `分支 ${branch} 对应的工位仍在运行，请等待当前轮次结束再发起解冲突`,
                snapshot: runtimeHub.getSnapshot()
              });
              return;
            }
            const getLatestWorkspaceTasks = () => runtimeHub.getSnapshot().tasks.filter((t) => t.pmId === pmId);
            const dispatched = await pmEngine.dispatchConflictResolution(
              ws,
              archiveId,
              branch,
              getLatestWorkspaceTasks
            );
            const snapshot = dispatched.ok ? runtimeHub.notifyChanged() : runtimeHub.getSnapshot();
            sendJson(res, dispatched.ok ? 200 : 409, {
              ok: dispatched.ok,
              message: dispatched.ok
                ? `已回派工位 \`${dispatched.sessionId.slice(0, 8)}\` 同步基线并解决分支 ${branch} 冲突`
                : `${dispatched.error} ${dispatched.hint}`,
              ...(dispatched.ok ? { sessionId: dispatched.sessionId } : { code: dispatched.code }),
              snapshot
            });
            return;
          }

          sendJson(res, 404, { error: `Unknown endpoint: ${method} ${subPath}` });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 500, { error: message });
        }
      }
    });
    return () => {
      sseBroker.dispose();
      unregisterHttp?.();
    };
  }, 'dsh-pixel-manager-panel-http');

  // Expose non-authority application operations as an Agent tool (user-only merge stays UI-only!)
  ctx.effect(() => {
    const tools = ctx.get<HostToolsService>('tools');
    if (!tools) return;
    return tools.register({
      name: 'pixel_pm_studio',
      description:
        'Virtual Studio PM dispatcher tool. Use start_quick_qa to spawn a standing read-only Q&A assistant, promote_quick_qa to convert that same research session in place into a seated coding desk (optionally continuing with text), dispatch_desk to open a new coding desk session (the engine dedups by task fingerprint: a same-fingerprint desk that is running/queued/unsettled/already delivered, or an existing artifactPath/branch, is hard-blocked; a self-healable last failure, an unknown last failure or the redispatch limit needs confirmRedispatch after the user explicitly agreed), followup_desk to send follow-up instructions to an existing desk (or auto-promote a read-only research session in place), stop_session to stop a running desk/QA turn, its background jobs and running subagents while keeping the session, Worktree, branch and commits (idempotent for already-ended sessions; followup_desk can continue later), revoke_desk to cancel a dispatched desk and reclaim its Worktree and local branch (hard-blocked by uncommitted changes; unmerged commits require confirmUnmerged after the user explicitly agreed), add_pending_note to record uncertain decisions, or read/write project.md & memory.md.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [...PM_STUDIO_ACTIONS]
          },
          pmId: { type: 'string' },
          scope: { type: 'string', enum: ['workspace', 'all'] },
          sessionId: { type: 'string' },
          messageId: { type: 'string' },
          fileName: { type: 'string', enum: ['project.md', 'memory.md'] },
          content: { type: 'string' },
          text: { type: 'string' },
          title: { type: 'string' },
          acceptance: { type: 'string' },
          priority: { type: 'string', enum: ['p0_rescue', 'p1_task', 'p2_background'] },
          target: { type: 'string', enum: ['memory.md', 'project.md', 'change_task'] },
          archiveId: { type: 'string' },
          isolationMode: { type: 'string', enum: ['auto', 'worktree', 'shared'] },
          mutationClass: { type: 'string', enum: ['readonly', 'independent_artifact', 'repo_mutation'] },
          taskKey: {
            type: 'string',
            description:
              'dispatch_desk only. Explicit task identity for the engine-level dedup gate; authoritative on its own. Without it the fingerprint is derived from title + mutationClass + artifactPath/branch.'
          },
          artifactPath: {
            type: 'string',
            description:
              'dispatch_desk only. Expected artifact path (workspace-relative); a dispatch is hard-blocked when this artifact already exists.'
          },
          branch: {
            type: 'string',
            description:
              'dispatch_desk only. Target branch; a dispatch is hard-blocked when this branch already exists.'
          },
          confirmRedispatch: {
            type: 'boolean',
            description:
              'dispatch_desk only. Set true ONLY after the user explicitly approved re-dispatching a task the gate blocked (self-healable last failure, unknown last failure, or redispatch limit reached).'
          },
          confirmUnmerged: {
            type: 'boolean',
            description:
              'revoke_desk only. Set true ONLY after the user explicitly approved discarding commits on the branch that are not merged into the base branch. Uncommitted changes always hard-block and are never discarded.'
          },
          forwardAttachments: {
            type: 'boolean',
            description:
              'Defaults to true. Automatically forwards images/files from the current user turn, or falls back to the latest user-uploaded attachment batch in this PM conversation when the current turn has none. Pass false to send text-only.'
          }
        },
        required: ['action'],
        additionalProperties: false
      },
      output: {
        schema: { type: 'object' },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
        }
      },
      isConcurrencySafe: () => false,
      execute: async (args, exec) => {
        const action = String(args['action'] ?? '');
        const pmId = String(args['pmId'] ?? '');
        const scope = args['scope'] === 'all' ? 'all' : 'workspace';
        const execAgentId = (exec as { readonly agent?: { readonly id?: string } } | undefined)?.agent?.id;
        const callingAgentId = execAgentId ?? ctx.get<HostAgentsService>('agents')?.currentInitiator?.()?.id;
        const callerPmMeta = callingAgentId ? store.findMetaByPmSessionId(callingAgentId) : null;
        const isPmAgentCaller = Boolean(callerPmMeta);
        const targetArchiveId =
          callerPmMeta?.archiveId ??
          (pmId ? runtimeHub.getSnapshot().leaders.find((l) => l.id === pmId)?.archiveId : undefined);
        const resolvedPmIdForGuard =
          pmId || (callerPmMeta?.workspaceId ? `pm-${callerPmMeta.workspaceId}` : '');

        if (
          targetArchiveId &&
          (isPmAgentCaller || action === 'snapshot' || action === 'read_file' || action === 'read_message_detail')
        ) {
          const decision = waitGuard.evaluateToolCall({
            archiveId: targetArchiveId,
            ...(resolvedPmIdForGuard ? { pmId: resolvedPmIdForGuard } : {}),
            ...(callingAgentId ? { pmSessionId: callingAgentId } : {}),
            toolName: 'pixel_pm_studio',
            action,
            args,
            isPmAgentCaller,
            isSessionLiveRunning: (sid) => runtimeHub.isSessionLiveRunning(sid),
            isSettledMessageId: (archId, msgId) => messageEngine.hasSettledMessage(archId, msgId)
          });
          if (!decision.allowed) {
            return stripUndefinedFields({
              ok: false,
              blocked: true,
              async: false,
              action,
              code: decision.code,
              error: decision.reason,
              awaitingReturn: decision.awaitingSessionIds.length > 0,
              awaitingSessionIds: decision.awaitingSessionIds,
              awaitingSessions: decision.awaitingSessions,
              blockedCount: decision.blockedCount,
              nextStep: decision.reason
            });
          }
        }

        if (action === 'snapshot') {
          const full = runtimeHub.getSnapshot();
          if (pmId && scope !== 'all') {
            const leader = full.leaders.find((l) => l.id === pmId);
            if (!leader) {
              return { ok: false, error: `未找到 pmId=${pmId}` };
            }
            const scopedTasks = full.tasks
              .filter((t) => t.pmId === pmId)
              .map((t) => ({
                id: t.id,
                sessionId: t.sessionId ?? t.id,
                title: t.title,
                status: t.status,
                progress: t.progress,
                worktree: t.worktree?.branch ?? null
              }));
            return stripUndefinedFields({
              scope: 'workspace',
              pmId: leader.id,
              workspaceId: leader.workspaceId,
              workspaceName: leader.name,
              workspacePath: leader.workspacePath,
              tasks: scopedTasks,
              quickQa: leader.quickQa
                ? {
                    sessionId: leader.quickQa.sessionId ?? leader.quickQaSessionId ?? null,
                    title: leader.quickQa.title,
                    status: leader.quickQa.status ?? 'done',
                    updatedAt: leader.quickQa.updatedAt,
                    lastAnswer:
                      [...leader.quickQa.logs].reverse().find((m) => m.role === 'ai' || m.role === 'err')?.text ?? null
                  }
                : null,
              quickQas: (leader.quickQas ?? []).map((qa) => ({
                sessionId: qa.sessionId ?? null,
                title: qa.title,
                status: qa.status ?? 'done',
                updatedAt: qa.updatedAt,
                lastAnswer:
                  [...qa.logs].reverse().find((m) => m.role === 'ai' || m.role === 'err')?.text ?? null
              })),
              pendingNotes: (leader.pendingNotes ?? []).map((n) => ({ id: n.id, text: n.text })),
              readyWorktrees: (leader.readyWorktrees ?? []).map((w) => ({
                branch: w.branch,
                status: w.status,
                titles: w.titles
              }))
            });
          }
          return stripUndefinedFields(stripDuplicateLeaderChat(full) as unknown as Record<string, unknown>);
        }
        const { ws, archiveId, tasks } = findWorkspaceAndLeader(pmId);
        const isolationOverride: IsolationOverride | undefined =
          args['isolationMode'] === 'auto' ||
          args['isolationMode'] === 'worktree' ||
          args['isolationMode'] === 'shared'
            ? args['isolationMode']
            : undefined;
        const mutationClass: TaskMutationClass | undefined =
          args['mutationClass'] === 'readonly' ||
          args['mutationClass'] === 'independent_artifact' ||
          args['mutationClass'] === 'repo_mutation'
            ? args['mutationClass']
            : undefined;
        const forwardPmAttachments = args['forwardAttachments'] !== false;
        const getLatestWorkspaceTasks = () => runtimeHub.getSnapshot().tasks.filter((t) => t.pmId === pmId);
        if (action === 'dispatch_desk') {
          const promptText = String(args['text'] ?? args['title'] ?? '开发任务');
          const title = (
            cleanRealSessionTitle(typeof args['title'] === 'string' ? args['title'] : undefined) ??
            summarizePromptAsTempTitle(promptText, 48) ??
            '开发任务'
          ).slice(0, 60);
          const acceptanceCriteria =
            typeof args['acceptance'] === 'string' ? args['acceptance'].trim() : '';
          if (acceptanceCriteria) {
            await contractRegistry.setTaskAcceptance(archiveId, title, acceptanceCriteria);
          }
          const priority: DispatchPriority =
            args['priority'] === 'p0_rescue' || args['priority'] === 'p2_background'
              ? args['priority']
              : 'p1_task';
          const taskKey = typeof args['taskKey'] === 'string' ? args['taskKey'].trim() : '';
          const artifactPath = typeof args['artifactPath'] === 'string' ? args['artifactPath'].trim() : '';
          const targetBranch = typeof args['branch'] === 'string' ? args['branch'].trim() : '';
          const dedup: DispatchDedupOptions = {
            ...(taskKey ? { taskKey } : {}),
            ...(artifactPath ? { artifactPath } : {}),
            ...(targetBranch ? { branch: targetBranch } : {}),
            ...(args['confirmRedispatch'] === true ? { confirmRedispatch: true } : {})
          };
          const gate = await pmEngine.preflightDispatchGate(ws, archiveId, title, promptText, {
            ...(mutationClass ? { mutationClass } : {}),
            ...dedup
          });
          if (gate && !gate.allowed) {
            runtimeHub.notifyChanged();
            return stripUndefinedFields({
              ok: false,
              async: false,
              action: 'dispatch_desk',
              workspaceName: ws.name,
              title,
              sessionId: null,
              code: gate.code,
              error: gate.error,
              hint: gate.hint,
              needsConfirmation: Boolean(gate.needsConfirmation),
              taskFingerprint: gate.fingerprint.key,
              ...(gate.duplicateOf ? { duplicateOf: gate.duplicateOf } : {}),
              nextStep: gate.needsConfirmation
                ? '引擎已按防重规则阻断：必须先向用户说明原因并取得明确同意后，重调 dispatch_desk 并传 confirmRedispatch=true；禁止绕过门禁自行重派。'
                : '引擎已按防重规则硬拦截，未启动任何工位；请将 error 与 hint 如实告知用户，按提示改用 followup_desk 或先 stop_session / revoke_desk 处理旧工位。'
            });
          }
          const reqPayload: QueuedDeskDispatchRequest = {
            archiveId,
            pmId,
            ...(callerPmMeta?.pmSessionId ? { pmSessionId: callerPmMeta.pmSessionId } : {}),
            isPmAgentCaller,
            ws,
            title,
            promptText,
            isolationOverride,
            mutationClass,
            forwardPmAttachments,
            rawArgs: args,
            dedup,
            ...(gate?.allowed ? { taskFingerprint: gate.fingerprint.key } : {})
          };
          const prefs = store.resolveEffectivePreferences(archiveId);
          const maxConcurrent = prefs.maxConcurrentDesks ?? 6;
          const runningDesks = runtimeHub
            .listWorkspaceActiveTasks(pmId)
            .filter((t) => t.status === 'running').length;
          if (runningDesks >= maxConcurrent) {
            const queued = resourceGovernor.enqueuePendingDispatch(archiveId, priority, reqPayload);
            runtimeHub.notifyChanged();
            return stripUndefinedFields({
              ok: true,
              async: true,
              queued: true,
              queueId: queued.queueId,
              queuePosition: queued.position,
              runningDesks,
              maxConcurrentDesks: maxConcurrent,
              action: 'dispatch_desk',
              workspaceName: ws.name,
              title,
              sessionId: null,
              ...(reqPayload.taskFingerprint ? { taskFingerprint: reqPayload.taskFingerprint } : {}),
              nextStep: `当前项目在跑工位已达并发上限（${runningDesks}/${maxConcurrent}），任务「${title}」已进入后台优先级调度队列（第 ${queued.position} 位），有工位完工腾出空席后将自动拉起执行并自动回传；请用 1~2 句告知用户已入队排队即可结束本轮。`
            });
          }

          const { dispatched, awaitingSessions } = await executeCodingDeskDispatch(reqPayload);
          if (!dispatched.ok) {
            return stripUndefinedFields({
              ok: false,
              async: false,
              action: 'dispatch_desk',
              workspaceName: ws.name,
              title,
              sessionId: null,
              code: dispatched.code,
              error: dispatched.error,
              hint: dispatched.hint,
              needsConfirmation: Boolean(dispatched.needsConfirmation),
              ...(dispatched.duplicateOf ? { duplicateOf: dispatched.duplicateOf } : {}),
              ...(dispatched.taskFingerprint ? { taskFingerprint: dispatched.taskFingerprint } : {}),
              ...(dispatched.redispatchCount !== undefined ? { redispatchCount: dispatched.redispatchCount } : {}),
              nextStep: dispatched.needsConfirmation
                ? dispatched.code === 'ISOLATION_CONFIRMATION_REQUIRED'
                  ? '当前工作区并行策略为「询问（ask）」且存在其他在岗/待查阅工位，未启动主工作区任务；请先向用户确认采用独立 Worktree 隔离（重调传 isolationMode="worktree"）或显式共享主工作区（重调传 isolationMode="shared"）。'
                  : '引擎已按防重规则阻断：必须先向用户说明原因并取得明确同意后，重调 dispatch_desk 并传 confirmRedispatch=true；禁止绕过门禁自行重派。'
                : dispatched.duplicateOf
                  ? '引擎已按防重规则硬拦截，未启动任何工位；请将 error 与 hint 如实告知用户，按提示改用 followup_desk 或先 stop_session / revoke_desk 处理旧工位。'
                  : '并行 Worktree 隔离申请失败，已按安全策略中止派发且未在主工作区启动任务；请直接将 error 与 hint 如实告知用户，不要假装工位已启动。'
            });
          }
          const notices: string[] = [];
          if (dispatched.modelWarning) notices.push(dispatched.modelWarning);
          if (dispatched.forwardedAttachments?.warning) notices.push(dispatched.forwardedAttachments.warning);
          return stripUndefinedFields({
            ok: true,
            async: true,
            action: 'dispatch_desk',
            workspaceName: ws.name,
            title,
            sessionId: dispatched.sessionId,
            turnSealed: isPmAgentCaller,
            awaitingReturn: true,
            awaitingSessionId: dispatched.sessionId,
            awaitingSessions,
            usedWorktree: dispatched.usedWorktree,
            worktreeBranch: dispatched.worktreeBranch ?? null,
            ...(dispatched.taskFingerprint ? { taskFingerprint: dispatched.taskFingerprint } : {}),
            ...(dispatched.isRedispatch ? { isRedispatch: true } : {}),
            ...(dispatched.redispatchCount !== undefined ? { redispatchCount: dispatched.redispatchCount } : {}),
            ...(dispatched.gitCapability ? { gitCapability: dispatched.gitCapability } : {}),
            ...(dispatched.mutationClass ? { mutationClass: dispatched.mutationClass } : {}),
            appliedModel: dispatched.appliedModel ?? null,
            modelSource: dispatched.modelSource ?? null,
            ...(dispatched.modelWarning ? { modelWarning: dispatched.modelWarning } : {}),
            ...(dispatched.forwardedAttachments ? { forwardedAttachments: dispatched.forwardedAttachments } : {}),
            nextStep:
              notices.length > 0
                ? `工位已异步启动但触发以下提醒（${notices.join('；')}）；本轮派发已收尾，请用 1~2 句告知用户派发结果与提醒，禁止轮询 snapshot。`
                : '工位已异步启动，完成后系统会自动将结果回传给你；本轮派发已收尾，禁止再调用工具或轮询 snapshot，立刻用 1~2 句告知用户即可结束本轮。'
          });
        }
        if (action === 'followup_desk') {
          const targetSessionId = String(args['sessionId'] ?? '').trim();
          const promptText = String(args['text'] ?? '').trim();
          if (!targetSessionId || !promptText) {
            return { ok: false, async: false, error: 'sessionId 和 text 不能为空' };
          }
          if (store.isSessionRevoked(store.getMetaByArchiveId(archiveId), targetSessionId)) {
            return stripUndefinedFields({
              ok: false,
              async: false,
              action: 'followup_desk',
              workspaceName: ws.name,
              sessionId: targetSessionId,
              code: 'DESK_REVOKED',
              error: `工位 ${targetSessionId.slice(0, 8)} 已被撤销（revoke_desk），不能继续追加指令。`,
              hint: '请改用 dispatch_desk 重新派发新工位。',
              nextStep: '请如实告知用户该工位已撤销、需重新派发；不要假装指令已派发。'
            });
          }
          const matchedTask = tasks.find((t) => (t.sessionId ?? t.id) === targetSessionId);
          const explicitTitle = cleanRealSessionTitle(typeof args['title'] === 'string' ? args['title'] : undefined);
          const existingTitle = cleanRealSessionTitle(
            runtimeHub.resolveSessionTitle(targetSessionId, { archiveId, includeFallback: false })
          );
          const taskTitle =
            explicitTitle ??
            existingTitle ??
            cleanRealSessionTitle(matchedTask?.title) ??
            summarizePromptAsTempTitle(promptText, 28) ??
            '开发任务';
          const followed: CodingDispatchResult = await pmEngine.followupCodingSession(
            ws,
            archiveId,
            targetSessionId,
            promptText,
            getLatestWorkspaceTasks,
            {
              title: explicitTitle ?? existingTitle ?? cleanRealSessionTitle(matchedTask?.title),
              isolationOverride,
              mutationClass,
              forwardPmAttachments,
              quickQaHooks: makeQuickQaGuardHooks(archiveId)
            }
          );
          if (followed.ok && followed.promotedFromQa) {
            if (followed.title) runtimeHub.rememberSessionTitle(followed.sessionId, followed.title);
            runtimeHub.markPromotedSessionRunning(followed.sessionId);
          } else if (followed.ok && followed.handedOffToContinuation && followed.title) {
            runtimeHub.rememberSessionTitle(followed.sessionId, followed.title);
          }
          if (!followed.ok) {
            runtimeHub.notifyChanged();
            return stripUndefinedFields({
              ok: false,
              async: false,
              action: 'followup_desk',
              workspaceName: ws.name,
              sessionId: targetSessionId,
              code: followed.code,
              error: followed.error,
              hint: followed.hint,
              needsConfirmation: Boolean(followed.needsConfirmation),
              nextStep: followed.needsConfirmation
                ? '当前工作区并行策略为「询问（ask）」且存在其他在岗/待查阅工位，未向主工作区追加指令；请先向用户确认补建独立 Worktree（重调传 isolationMode="worktree"）或显式共享主工作区（重调传 isolationMode="shared"）。'
                : followed.code.startsWith('WORKTREE_') || followed.code === 'ISOLATION_CONFIRMATION_REQUIRED'
                  ? '并行 Worktree 隔离补建失败，已按安全策略中止续接且未向主工作区追加指令；请直接将 error 与 hint 如实告知用户，不要假装指令已派发。'
                  : `未向目标会话发送指令，已按安全策略中止；请直接将 error 与 hint 如实告知用户（${followed.code}），不要假装指令已派发。`
            });
          }
          const effectiveSessionId = followed.sessionId;
          resourceGovernor.clearUserDirectActive(archiveId, effectiveSessionId);
          runtimeHub.markDispatchedSessionStarting(effectiveSessionId);
          const awaitingSessions = waitGuard.recordDispatchSuccess({
            archiveId,
            pmId,
            ...(callerPmMeta?.pmSessionId ? { pmSessionId: callerPmMeta.pmSessionId } : {}),
            sessionId: effectiveSessionId,
            kind: 'desk',
            action: 'followup_desk',
            title: followed.title ?? taskTitle,
            args,
            sealTurn: isPmAgentCaller
          });
          runtimeHub.notifyChanged();
          const followupAttachmentWarning = followed.forwardedAttachments?.warning;
          return stripUndefinedFields({
            ok: true,
            async: true,
            action: 'followup_desk',
            workspaceName: ws.name,
            sessionId: effectiveSessionId,
            requestedSessionId: targetSessionId,
            promotedFromQa: Boolean(followed.promotedFromQa),
            ...(followed.handoffRedirected ? { handoffRedirected: true } : {}),
            ...(followed.handedOffToContinuation ? { handedOffToContinuation: true } : {}),
            ...(followed.unarchived ? { unarchived: true } : {}),
            turnSealed: isPmAgentCaller,
            awaitingReturn: true,
            awaitingSessionId: effectiveSessionId,
            awaitingSessions,
            usedWorktree: followed.usedWorktree,
            worktreeReused: Boolean(followed.worktreeReused),
            worktreeBranch: followed.worktreeBranch ?? null,
            ...(followed.gitCapability ? { gitCapability: followed.gitCapability } : {}),
            ...(followed.mutationClass ? { mutationClass: followed.mutationClass } : {}),
            ...(followed.forwardedAttachments ? { forwardedAttachments: followed.forwardedAttachments } : {}),
            nextStep: followupAttachmentWarning
              ? `指令已异步追加至工位（${effectiveSessionId}）但触发附件提醒（${followupAttachmentWarning}）；完成后会自动回传，请用 1~2 句告知用户续接结果与提醒，禁止轮询 snapshot。`
              : followed.promotedFromQa
                ? `原只读调研会话（${effectiveSessionId}）已原位转正为工位并继续执行该指令，上下文保持不变；禁止轮询 snapshot，若还有其他独立任务可同轮并行派发，否则用 1~2 句告知用户即可结束本轮。`
                : followed.handedOffToContinuation
                  ? `原工位已压过且水位较高，已自动开新会话「${followed.title ?? taskTitle}」（${effectiveSessionId}）接棒续跑；禁止轮询 snapshot，请用 1~2 句告知用户即可结束本轮。`
                  : followed.handoffRedirected
                    ? `原会话已交棒，指令已自动改投至接班工位（${effectiveSessionId}）；禁止轮询 snapshot，请用 1~2 句告知用户即可结束本轮。`
                    : `指令已异步追加至工位（${effectiveSessionId}），完成后系统会自动回传；禁止轮询 snapshot，若还有其他独立任务可同轮并行派发，否则用 1~2 句告知用户即可结束本轮。`
          });
        }
        if (action === 'promote_quick_qa') {
          const targetSessionId = String(args['sessionId'] ?? '').trim();
          const instruction = String(args['text'] ?? '').trim();
          const requestedTitle = String(args['title'] ?? '').trim();
          const promoted: CodingDispatchResult = await pmEngine.promoteQuickQaToDesk(
            ws,
            archiveId,
            getLatestWorkspaceTasks,
            {
              ...(targetSessionId ? { sessionId: targetSessionId } : {}),
              ...(instruction ? { text: instruction } : {}),
              ...(requestedTitle ? { title: requestedTitle } : {}),
              isolationOverride,
              mutationClass,
              forwardPmAttachments,
              ...makeQuickQaGuardHooks(archiveId)
            }
          );
          if (!promoted.ok) {
            runtimeHub.notifyChanged();
            return stripUndefinedFields({
              ok: false,
              async: false,
              action: 'promote_quick_qa',
              workspaceName: ws.name,
              title: requestedTitle || instruction || null,
              sessionId: targetSessionId || null,
              code: promoted.code,
              error: promoted.error,
              hint: promoted.hint,
              needsConfirmation: Boolean(promoted.needsConfirmation),
              nextStep: promoted.needsConfirmation
                ? '当前工作区并行策略为「询问（ask）」且存在其他在岗/待查阅工位，调研会话仍保持只读；请先向用户确认采用独立 Worktree 隔离（重调传 isolationMode="worktree"）或显式共享主工作区（重调传 isolationMode="shared"）。'
                : `未执行转正，原只读调研保持不变；请直接将 error 与 hint 如实告知用户（${promoted.code}），不要假装已转正。`
            });
          }
          runtimeHub.clearPmFeedbackEventsForSession(archiveId, promoted.sessionId);
          if (promoted.promptSent) {
            runtimeHub.markPromotedSessionRunning(promoted.sessionId);
            if (promoted.title) {
              runtimeHub.rememberSessionTitle(promoted.sessionId, promoted.title);
            }
            const awaitingSessions = waitGuard.recordDispatchSuccess({
              archiveId,
              pmId,
              ...(callerPmMeta?.pmSessionId ? { pmSessionId: callerPmMeta.pmSessionId } : {}),
              sessionId: promoted.sessionId,
              kind: 'desk',
              action: 'promote_quick_qa',
              title: promoted.title ?? requestedTitle ?? '开发任务',
              args,
              sealTurn: isPmAgentCaller
            });
            runtimeHub.notifyChanged();
            const promoteAttachmentWarning = promoted.forwardedAttachments?.warning;
            return stripUndefinedFields({
              ok: true,
              async: true,
              action: 'promote_quick_qa',
              promotedFromQa: true,
              promptSent: true,
              workspaceName: ws.name,
              title: promoted.title ?? requestedTitle,
              sessionId: promoted.sessionId,
              turnSealed: isPmAgentCaller,
              awaitingReturn: true,
              awaitingSessionId: promoted.sessionId,
              awaitingSessions,
              usedWorktree: promoted.usedWorktree,
              worktreeReused: Boolean(promoted.worktreeReused),
              worktreeBranch: promoted.worktreeBranch ?? null,
              ...(promoted.forwardedAttachments ? { forwardedAttachments: promoted.forwardedAttachments } : {}),
              nextStep: promoteAttachmentWarning
                ? `原只读调研会话已原位转正并继续执行，但触发附件提醒（${promoteAttachmentWarning}）；本轮派发已收尾，请用 1~2 句告知用户转正结果与提醒，禁止轮询 snapshot。`
                : '原只读调研会话已原位转正为工位，同一会话与上下文继续执行；本轮派发已收尾，禁止再调用工具或轮询 snapshot，立刻用 1~2 句告知用户即可结束本轮。'
            });
          }
          if (!promoted.alreadyDesk) {
            runtimeHub.markPromotedSessionStandby(promoted.sessionId);
          }
          if (promoted.title && Boolean(requestedTitle)) {
            runtimeHub.rememberSessionTitle(promoted.sessionId, promoted.title);
          }
          runtimeHub.notifyChanged();
          return stripUndefinedFields({
            ok: true,
            async: false,
            action: 'promote_quick_qa',
            promotedFromQa: true,
            promptSent: false,
            ...(promoted.alreadyDesk ? { alreadyDesk: true } : {}),
            workspaceName: ws.name,
            title: promoted.title ?? requestedTitle,
            sessionId: promoted.sessionId,
            turnSealed: false,
            awaitingReturn: false,
            usedWorktree: promoted.usedWorktree,
            worktreeReused: Boolean(promoted.worktreeReused),
            worktreeBranch: promoted.worktreeBranch ?? null,
            nextStep: promoted.alreadyDesk
              ? '目标会话已是正式开发工位，未重复创建且未发送提示词；如需追加指令请调用 followup_desk。'
              : '原只读调研会话已原位转为正式开发工位（未自动发送提示词，当前在工位安静待命）；等待用户输入或调用 followup_desk 下发明确指令。'
          });
        }
        if (action === 'start_quick_qa') {
          const question = String(args['text'] ?? args['title'] ?? '').trim();
          if (!question) {
            return { ok: false, error: 'text 不能为空' };
          }
          const qaTitle = String(args['title'] ?? question).trim().slice(0, 28) || '只读调研';
          const research = await pmEngine.dispatchReadOnlyResearchSession(ws, archiveId, qaTitle, question, {
            forwardPmAttachments,
            onSessionCreated: (sid) => {
              attachQuickQaGuardForSession(sid, archiveId);
            }
          });
          if (!research) {
            return { ok: false, error: 'sessionController 不可用，无法创建只读调研会话' };
          }
          attachQuickQaGuardForSession(research.sessionId, archiveId);
          runtimeHub.markDispatchedSessionStarting(research.sessionId);
          const awaitingSessions = waitGuard.recordDispatchSuccess({
            archiveId,
            pmId,
            ...(callerPmMeta?.pmSessionId ? { pmSessionId: callerPmMeta.pmSessionId } : {}),
            sessionId: research.sessionId,
            kind: 'qa',
            action: 'start_quick_qa',
            title: research.title,
            args,
            sealTurn: isPmAgentCaller
          });
          runtimeHub.notifyChanged();
          const qaAttachmentWarning = research.forwardedAttachments?.warning;
          return stripUndefinedFields({
            ok: true,
            async: true,
            action: 'start_quick_qa',
            workspaceName: ws.name,
            title: research.title,
            sessionId: research.sessionId,
            turnSealed: isPmAgentCaller,
            awaitingReturn: true,
            awaitingSessionId: research.sessionId,
            awaitingSessions,
            ...(research.forwardedAttachments ? { forwardedAttachments: research.forwardedAttachments } : {}),
            nextStep: qaAttachmentWarning
              ? `已新建独立只读调研会话并异步启动，但触发附件提醒（${qaAttachmentWarning}）；本轮派发已收尾，请用 1~2 句告知用户并结束本轮，禁止轮询 snapshot。`
              : '已新建独立只读调研会话并异步启动，完成后系统会自动将结论回传给你；本轮派发已收尾，禁止再调用工具或轮询 snapshot，立刻用 1 句话告知用户即可结束本轮。'
          });
        }
        if (action === 'stop_session') {
          const sessionId = String(args['sessionId'] ?? '').trim();
          const input = sessionId
            ? assertValidContract(PmStopSessionInputSchema, { action, pmId, sessionId }, 'PmStopSessionInput')
            : { sessionId: '' };
          const result = await sessionControl.stopSession({ ws, archiveId, sessionId: input.sessionId });
          runtimeHub.notifyChanged();
          return stripUndefinedFields(result as unknown as Record<string, unknown>);
        }
        if (action === 'revoke_desk') {
          const sessionId = String(args['sessionId'] ?? '').trim();
          const input = sessionId
            ? assertValidContract(
                PmRevokeDeskInputSchema,
                {
                  action,
                  pmId,
                  sessionId,
                  ...(args['confirmUnmerged'] === true ? { confirmUnmerged: true } : {})
                },
                'PmRevokeDeskInput'
              )
            : { sessionId: '', confirmUnmerged: false };
          const result = await sessionControl.revokeDesk({
            ws,
            archiveId,
            sessionId: input.sessionId,
            confirmUnmerged: input.confirmUnmerged === true
          });
          runtimeHub.notifyChanged();
          return stripUndefinedFields(result as unknown as Record<string, unknown>);
        }
        if (action === 'read_file') {
          const fileName = args['fileName'] === 'project.md' ? 'project.md' : 'memory.md';
          return { fileName, content: store.readManagedFile(archiveId, fileName) };
        }
        if (action === 'write_file') {
          const fileName = args['fileName'] === 'project.md' ? 'project.md' : 'memory.md';
          const content = String(args['content'] ?? '');
          await resourceGovernor.withContractWriteLock(archiveId, async () => {
            store.writeManagedFile(archiveId, fileName, content);
            contractRegistry.syncAndGetSnapshot(archiveId);
          });
          runtimeHub.notifyChanged();
          return { ok: true, fileName, contractRev: contractRegistry.getContractRev(archiveId) };
        }
        if (action === 'read_message_detail') {
          const messageId = String(args['messageId'] ?? '').trim();
          const turnKey = `${callingAgentId ?? 'pm'}:${messageEngine.getLastConsumedRev(archiveId)}`;
          const resDetail = messageEngine.readMessageDetail(archiveId, messageId, turnKey);
          return stripUndefinedFields({
            ok: resDetail.ok,
            code: resDetail.code,
            error: resDetail.error,
            messageId,
            envelope: resDetail.envelope,
            detailText: resDetail.detailText
          });
        }
        if (action === 'read_contract') {
          const contract = contractRegistry.syncAndGetSnapshot(archiveId);
          return stripUndefinedFields({
            ok: true,
            rev: contract.rev,
            updatedAt: contract.updatedAt,
            whiteboard: contract.whiteboard,
            projectMd: contract.projectMd,
            memoryMd: contract.memoryMd,
            acceptanceByTask: contract.acceptanceByTask
          });
        }
        if (action === 'update_whiteboard') {
          const content = String(args['content'] ?? args['text'] ?? '');
          const taskKey = typeof args['title'] === 'string' ? args['title'].trim() : '';
          const acceptance = typeof args['acceptance'] === 'string' ? args['acceptance'].trim() : '';
          let contract = await contractRegistry.updateWhiteboard(archiveId, content);
          if (taskKey && acceptance) {
            contract = await contractRegistry.setTaskAcceptance(archiveId, taskKey, acceptance);
          }
          runtimeHub.notifyChanged();
          return stripUndefinedFields({
            ok: true,
            rev: contract.rev,
            whiteboard: contract.whiteboard
          });
        }
        if (action === 'add_pending_note') {
          const note = store.addPendingNote(
            archiveId,
            String(args['text'] ?? ''),
            'Agent 上报',
            (args['target'] as PendingNoteTarget | undefined) ?? 'memory.md'
          );
          runtimeHub.notifyChanged();
          return stripUndefinedFields({ ok: true, note });
        }
        if (action === 'rebind_archive') {
          const targetArchiveId = String(args['archiveId'] ?? '');
          store.rebindArchive(ws, targetArchiveId);
          runtimeHub.notifyChanged();
          return { ok: true, archiveId: targetArchiveId };
        }
        throw new Error(`Unsupported action: ${action}`);
      }
    });
  }, 'dsh-pixel-manager-panel-tool');
}
