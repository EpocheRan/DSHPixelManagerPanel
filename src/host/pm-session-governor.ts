import type { ModelSelection, PmMeta, PmPreferences } from '../contracts/office-panel.schema.js';
import type { PmStore, WorkspaceDescriptor } from '../storage/pm-store.js';
import { extractLatestHumanAttachmentBatch } from './attachment-forwarder.js';
import {
  inspectSessionLogMetrics,
  SESSION_GOVERNANCE_DEFAULTS
} from './context-governor.js';
import {
  isWithinScheduledWorkHours,
  resolveWorkSchedule
} from './workspace-archive-governor.js';
import type {
  HostAgentsService,
  HostContext,
  HostSessionEvent,
  HostSessionsService,
  HostTokenMeterService
} from './dsh-types.js';
import { extractPmConversationMessages } from './pm-history-snapshot.js';

export type PmRotationReason = 'offwork' | 'compacted_high' | 'stuck';

export interface PmRotationSignalInput {
  readonly ratio: number;
  readonly compactionCount: number;
  readonly compactionFailedOrStuck: boolean;
  readonly idleSinceLastUserMs: number;
  readonly effectiveTurns: number;
  readonly pmRollover: PmPreferences['pmRollover'];
  readonly offworkGapMs?: number;
  /** True when local time is outside scheduled work hours / on a rest day and user has been idle >= 1h. */
  readonly scheduleOffworkReady?: boolean;
}

export interface PmRotationDecision {
  readonly shouldRotate: boolean;
  readonly reason: PmRotationReason | null;
  readonly summary: string;
}

/**
 * Pure v4 PM rotation decision:
 * - DSH handles all compaction inside a PM segment; plugin NEVER calls `compactNow`.
 * - Plugin rotates PM into a fresh hidden segment ONLY on 3 conditions:
 *   C. `stuck`: ratio >= 90% AND latest compaction failed or failed to reduce pressure.
 *   B. `compacted_high`: DSH already compacted >= 1 time AND ratio >= 80%.
 *   A. `offwork`: pmRollover === 'day_and_ctx' AND >= 5h since last user message AND >= 4 turns.
 */
export function evaluatePmRotation(input: PmRotationSignalInput): PmRotationDecision {
  if (
    input.ratio >= SESSION_GOVERNANCE_DEFAULTS.pmStuckRatioThreshold &&
    input.compactionFailedOrStuck
  ) {
    return {
      shouldRotate: true,
      reason: 'stuck',
      summary: `PM 水位达 ${Math.round(input.ratio * 100)}% 且压缩未能生效，紧急切换新隐藏段`
    };
  }

  if (
    input.compactionCount >= 1 &&
    input.ratio >= SESSION_GOVERNANCE_DEFAULTS.handoffRatioThreshold
  ) {
    return {
      shouldRotate: true,
      reason: 'compacted_high',
      summary: `DSH 已压缩 ${input.compactionCount} 次且水位仍在 ${Math.round(input.ratio * 100)}%，空闲换新段`
    };
  }

  const offworkGapMs = input.offworkGapMs ?? SESSION_GOVERNANCE_DEFAULTS.workRoundGapMs;
  if (
    input.pmRollover === 'day_and_ctx' &&
    input.effectiveTurns >= SESSION_GOVERNANCE_DEFAULTS.pmMinTurnsForOffwork &&
    (input.idleSinceLastUserMs >= offworkGapMs || input.scheduleOffworkReady === true)
  ) {
    return {
      shouldRotate: true,
      reason: 'offwork',
      summary: input.scheduleOffworkReady
        ? '已过收工时间且持续静默，后台换新段以便次日开工零等待'
        : `距离你上次发消息已满 ${Math.round(offworkGapMs / 3_600_000)} 小时，收工后台换新段以便次日零等待`
    };
  }

  return {
    shouldRotate: false,
    reason: null,
    summary: '无需换段'
  };
}

export interface PmRotationExecutionResult {
  readonly status: 'noop' | 'backoff' | 'busy' | 'cas_aborted' | 'rotated' | 'failed';
  readonly reason?: PmRotationReason;
  readonly oldSessionId?: string;
  readonly newSessionId?: string;
  readonly error?: string;
}

export interface PmRotationRuntimeHooks {
  readonly isPmBusy: (sessionId: string) => boolean;
  readonly createHiddenPmSession: (params: {
    readonly ws: WorkspaceDescriptor;
    readonly archiveId: string;
    readonly handoffBrief: string;
  }) => Promise<{
    readonly sessionId: string;
    readonly modelLabel?: string | null;
    readonly modelSelection?: ModelSelection | null;
    readonly dispose: () => Promise<void>;
  }>;
  readonly disposeOldPmHandle: (sessionId: string) => Promise<void>;
  readonly onRotated?: (archiveId: string, oldSessionId: string, newSessionId: string) => void;
}

export class PmSessionGovernor {
  private readonly archiveLocks = new Map<string, Promise<void>>();
  private readonly lastUserMessageAtByArchive = new Map<string, number>();
  private readonly compactionFailedSessions = new Set<string>();
  private readonly postCompactionNoShrinkSessions = new Set<string>();
  private readonly lastRatioBySession = new Map<string, number>();
  private readonly disposeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly options?: { readonly disposeDelayMs?: number }
  ) {}

  public recordUserMessage(archiveId: string, nowMs = Date.now()): void {
    this.lastUserMessageAtByArchive.set(archiveId, nowMs);
  }

  public getLastUserMessageAt(archiveId: string, meta?: PmMeta | null): number {
    const inMem = this.lastUserMessageAtByArchive.get(archiveId);
    if (inMem !== undefined) return inMem;
    const fromRound = meta?.workRound?.lastUserMessageAt ? Date.parse(meta.workRound.lastUserMessageAt) : NaN;
    if (Number.isFinite(fromRound)) return fromRound;
    return 0;
  }

  public recordCompactionFailure(sessionId: string): void {
    this.compactionFailedSessions.add(sessionId);
  }

  public observeCompactionEnd(sessionId: string, failed: boolean, ratioAfter?: number): void {
    if (failed) {
      this.compactionFailedSessions.add(sessionId);
      return;
    }
    this.compactionFailedSessions.delete(sessionId);
    const prevRatio = this.lastRatioBySession.get(sessionId);
    if (
      typeof ratioAfter === 'number' &&
      ratioAfter >= SESSION_GOVERNANCE_DEFAULTS.pmStuckRatioThreshold &&
      (prevRatio === undefined || prevRatio - ratioAfter < 0.05)
    ) {
      this.postCompactionNoShrinkSessions.add(sessionId);
    } else {
      this.postCompactionNoShrinkSessions.delete(sessionId);
    }
  }

  /**
   * Serializes PM rotation and in-flight worker auto-feedback per archive so a
   * worker settling mid-rotation always delivers its report to the newly committed PM segment.
   */
  public async withArchiveRotationLock<T>(archiveId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.archiveLocks.get(archiveId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.archiveLocks.set(archiveId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.archiveLocks.get(archiveId) === chained) {
        this.archiveLocks.delete(archiveId);
      }
    }
  }

  public buildPmHandoffBrief(
    archiveId: string,
    workspaceName: string,
    recentConclusions: readonly string[],
    reason: PmRotationReason
  ): string {
    const projectMd = this.store.readManagedFile(archiveId, 'project.md').trim().slice(0, 420);
    const meta = this.store.getMetaByArchiveId(archiveId);
    const pendingWt = (meta?.readyWorktrees ?? [])
      .filter((w) => w.status === 'pending')
      .slice(0, 4)
      .map((w) => `${w.branch}（${w.titles[0] ?? '待验收'}）`);
    const lines = [
      `[上一段 PM 交接简报 · ${workspaceName}]`,
      `换段原因：${reason === 'offwork' ? '收工 5 小时后台轻装衔接' : reason === 'stuck' ? '高水位压缩受阻紧急衔接' : '压过仍高空闲换新段'}`,
      ...(projectMd ? ['当前项目概况：', projectMd] : []),
      ...(recentConclusions.length > 0
        ? ['上段最近结论：', ...recentConclusions.map((c) => `- ${c.slice(0, 140)}`)]
        : []),
      ...(pendingWt.length > 0 ? [`待验收分支：${pendingWt.join('、')}`] : [])
    ];
    const full = lines.join('\n');
    return full.length > 1200 ? `${full.slice(0, 1185)}\n...(已截断)` : full;
  }

  public async evaluateAndRotateIfNeeded(params: {
    readonly ws: WorkspaceDescriptor;
    readonly archiveId: string;
    readonly hooks: PmRotationRuntimeHooks;
    readonly nowMs?: number;
  }): Promise<PmRotationExecutionResult> {
    const nowMs = params.nowMs ?? Date.now();
    return this.withArchiveRotationLock(params.archiveId, async () => {
      const meta = this.store.getMetaByArchiveId(params.archiveId);
      if (!meta || !meta.pmSessionId) {
        return { status: 'noop' };
      }
      const oldSessionId = meta.pmSessionId;
      const prefs = this.store.resolveEffectivePreferences(params.archiveId);

      // Respect failure backoff (2m / 10m / 30m)
      const nextRetryAtMs = meta.pmGovernance?.nextRetryAt ? Date.parse(meta.pmGovernance.nextRetryAt) : NaN;
      if (Number.isFinite(nextRetryAtMs) && nowMs < nextRetryAtMs) {
        return { status: 'backoff' };
      }

      // Never rotate while PM is actively running
      if (params.hooks.isPmBusy(oldSessionId)) {
        return { status: 'busy' };
      }

      const sessions = this.ctx.get<HostSessionsService>('sessions');
      const tokenMeter = this.ctx.get<HostTokenMeterService>('tokenMeter');
      const liveSession = sessions?.get(oldSessionId);
      const pressure = liveSession ? tokenMeter?.contextPressure?.(liveSession) : undefined;
      const pressureTokens = typeof pressure?.pressureTokens === 'number' ? pressure.pressureTokens : 0;
      const contextWindow = typeof pressure?.contextWindow === 'number' ? pressure.contextWindow : 0;
      const ratio = contextWindow > 0 ? pressureTokens / contextWindow : 0;
      this.lastRatioBySession.set(oldSessionId, ratio);

      const metrics = await inspectSessionLogMetrics(
        liveSession,
        this.compactionFailedSessions.has(oldSessionId)
      );
      const lastUserAt = this.getLastUserMessageAt(params.archiveId, meta);
      const idleSinceLastUserMs = lastUserAt > 0 ? Math.max(0, nowMs - lastUserAt) : 0;
      const compactionFailedOrStuck =
        metrics.lastCompactionFailed || this.postCompactionNoShrinkSessions.has(oldSessionId);

      const schedule = resolveWorkSchedule(prefs);
      const scheduleOffworkReady =
        lastUserAt > 0 &&
        !isWithinScheduledWorkHours(nowMs, schedule) &&
        idleSinceLastUserMs >= 60 * 60_000;

      const decision = evaluatePmRotation({
        ratio,
        compactionCount: metrics.compactionCount,
        compactionFailedOrStuck,
        idleSinceLastUserMs,
        effectiveTurns: metrics.effectiveTurns,
        pmRollover: prefs.pmRollover,
        ...(prefs.workRoundGapHours !== undefined
          ? { offworkGapMs: prefs.workRoundGapHours * 60 * 60_000 }
          : {}),
        scheduleOffworkReady
      });

      if (!decision.shouldRotate || !decision.reason) {
        return { status: 'noop' };
      }

      // Snapshot CAS guard values BEFORE PREPARING / CREATING_NEXT
      const baseUserSeq = metrics.latestUserSeq;
      const baseLastUserAt = this.getLastUserMessageAt(params.archiveId, meta);

      // 1. PREPARING: build compact handoff brief (<= 1200 chars)
      const handoffBrief = this.buildPmHandoffBrief(
        params.archiveId,
        params.ws.name,
        metrics.recentConclusions,
        decision.reason
      );

      // 2. CREATING_NEXT: create fresh hidden PM session (`origin: 'side'`)
      let created: {
        readonly sessionId: string;
        readonly modelLabel?: string | null;
        readonly modelSelection?: ModelSelection | null;
        readonly dispose: () => Promise<void>;
      };
      try {
        created = await params.hooks.createHiddenPmSession({
          ws: params.ws,
          archiveId: params.archiveId,
          handoffBrief
        });
      } catch (err) {
        const failures = (meta.pmGovernance?.consecutiveFailures ?? 0) + 1;
        const backoffIndex = Math.min(failures - 1, SESSION_GOVERNANCE_DEFAULTS.pmBackoffMs.length - 1);
        const backoffMs = SESSION_GOVERNANCE_DEFAULTS.pmBackoffMs[backoffIndex] ?? 30 * 60_000;
        this.store.updatePmGovernance(params.archiveId, {
          consecutiveFailures: failures,
          nextRetryAt: new Date(nowMs + backoffMs).toISOString(),
          inflightTargetSessionId: null
        });
        return {
          status: 'failed',
          reason: decision.reason,
          oldSessionId,
          error: err instanceof Error ? err.message : String(err)
        };
      }

      this.store.updatePmGovernance(params.archiveId, {
        inflightTargetSessionId: created.sessionId
      });

      // 3. VERIFYING_CAS: verify old PM is still active, still idle, and received zero new user messages
      const latestMeta = this.store.getMetaByArchiveId(params.archiveId);
      const latestMetrics = await inspectSessionLogMetrics(
        sessions?.get(oldSessionId),
        this.compactionFailedSessions.has(oldSessionId)
      );
      const latestLastUserAt = this.getLastUserMessageAt(params.archiveId, latestMeta);
      const casFailed =
        !latestMeta ||
        latestMeta.pmSessionId !== oldSessionId ||
        params.hooks.isPmBusy(oldSessionId) ||
        latestMetrics.latestUserSeq !== baseUserSeq ||
        latestLastUserAt !== baseLastUserAt;

      if (casFailed) {
        await created.dispose().catch(() => undefined);
        this.store.updatePmGovernance(params.archiveId, {
          inflightTargetSessionId: null
        });
        return {
          status: 'cas_aborted',
          reason: decision.reason,
          oldSessionId
        };
      }

      // 4. COMMITTING: atomically persist new PM + archive old PM + seal timeline segment
      const segmentSummary =
        metrics.recentConclusions.length > 0
          ? metrics.recentConclusions.join('；').slice(0, 260)
          : decision.summary;
      const rolloverReasonText =
        decision.reason === 'offwork'
          ? '收工 5 小时后台轻装衔接'
          : decision.reason === 'stuck'
            ? '高水位压缩受阻紧急换段'
            : '压过仍高空闲自动换段';

      // One read of the outgoing session's full event log feeds both attachment inheritance and
      // the static conversation snapshot persisted for the sealed segment.
      let oldEvents: readonly HostSessionEvent[] = [];
      try {
        const oldLive = sessions?.get(oldSessionId);
        oldEvents =
          typeof oldLive?.readEvents === 'function'
            ? await oldLive.readEvents()
            : typeof oldLive?.snapshotEvents === 'function'
              ? oldLive.snapshotEvents()
              : [];
      } catch {
        // Best-effort read; attachment fallback remains on rotationParents lookup
      }
      let inheritedAttachmentBatch = latestMeta?.pmAttachmentBatches?.[oldSessionId] ?? null;
      if (!inheritedAttachmentBatch && oldEvents.length > 0) {
        inheritedAttachmentBatch = extractLatestHumanAttachmentBatch(oldEvents, oldSessionId);
      }
      const nowIso = new Date(nowMs).toISOString();
      const snapshotMessages = extractPmConversationMessages(oldEvents, nowIso);

      this.store.commitPmRotation(params.archiveId, {
        workspaceName: params.ws.name,
        oldSessionId,
        newSessionId: created.sessionId,
        ...(created.modelLabel !== undefined ? { modelLabel: created.modelLabel } : {}),
        ...(created.modelSelection !== undefined ? { modelSelection: created.modelSelection } : {}),
        reason: decision.reason,
        handoffBrief,
        segmentSummary,
        rolloverReasonText,
        ...(snapshotMessages.length > 0 ? { snapshotMessages } : {}),
        ...(inheritedAttachmentBatch ? { inheritedAttachmentBatch } : {}),
        nowIso
      });

      this.compactionFailedSessions.delete(oldSessionId);
      this.postCompactionNoShrinkSessions.delete(oldSessionId);
      this.lastRatioBySession.delete(oldSessionId);

      // Notify runtime/frontend immediately, then schedule 30s delayed disposal of old live PM handle
      params.hooks.onRotated?.(params.archiveId, oldSessionId, created.sessionId);

      const delayMs = this.options?.disposeDelayMs ?? SESSION_GOVERNANCE_DEFAULTS.pmDisposeDelayMs;
      const existingTimer = this.disposeTimers.get(oldSessionId);
      if (existingTimer) clearTimeout(existingTimer);
      if (delayMs <= 0) {
        await params.hooks.disposeOldPmHandle(oldSessionId).catch(() => undefined);
      } else {
        const timer = setTimeout(() => {
          this.disposeTimers.delete(oldSessionId);
          void params.hooks.disposeOldPmHandle(oldSessionId).catch(() => undefined);
        }, delayMs);
        (timer as { unref?: () => void }).unref?.();
        this.disposeTimers.set(oldSessionId, timer);
      }

      return {
        status: 'rotated',
        reason: decision.reason,
        oldSessionId,
        newSessionId: created.sessionId
      };
    });
  }

  public dispose(): void {
    for (const timer of this.disposeTimers.values()) {
      clearTimeout(timer);
    }
    this.disposeTimers.clear();
  }

  public isAgentLiveRunning(sessionId: string): boolean {
    const agents = this.ctx.get<HostAgentsService>('agents');
    return agents?.get(sessionId)?.status === 'running';
  }
}
