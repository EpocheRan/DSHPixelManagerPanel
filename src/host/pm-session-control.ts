import type {
  PmMeta,
  PmRevokeCleanup,
  PmRevokeDeskResult,
  PmRevokeDeskStatus,
  PmRevokeWorktreeOutcome,
  PmSessionStopSummary,
  PmStopSessionResult,
  PmStopSessionStatus
} from '../contracts/office-panel.schema.js';
import type { PmStore, WorkspaceDescriptor } from '../storage/pm-store.js';
import type {
  HostAgentsService,
  HostContext,
  HostJobView,
  HostJobsService,
  HostSession,
  HostSessionControllerService,
  HostSessionState,
  HostSessionsService,
  HostSubagentsService,
  WorkspaceRegistryService
} from './dsh-types.js';
import type { ResourceGovernor } from './resource-governor.js';
import type { WorktreeOrchestrator } from './worktree-orchestrator.js';

const DEFAULT_STOP_WAIT_MS = 6_000;
const DEFAULT_POLL_INTERVAL_MS = 150;
const STATE_READ_TIMEOUT_MS = 4_000;
const MAX_HANDOFF_HOPS = 10;

export interface PmSessionControlHooks {
  /** True while the host still observes the session as executing (turn, queued continuation or child activity). */
  isSessionLiveRunning(sessionId: string): boolean;
  /**
   * Suppress any pending auto-return of this session before it is cancelled: unlock the wait guard
   * (and lift an idle same-turn seal) and drop its unconsumed message envelopes.
   */
  suppressPendingAutoReturn(archiveId: string, sessionId: string): {
    readonly awaitingCleared: boolean;
    readonly envelopesDropped: number;
  };
  /** Force the host projection into the frozen PM-stopped state. */
  markSessionStopped(archiveId: string, sessionId: string): void;
  /** Drop every in-memory trace of a revoked desk. */
  forgetRevoked(archiveId: string, sessionId: string, branch: string | null): void;
  /** Structured feedback events currently retained for the session. */
  countFeedbackEvents(sessionId: string): number;
  /** True while an automatic merge of this branch is in flight. */
  isBranchAutoMerging(archiveId: string, branch: string): boolean;
  clearUserDirectActive(archiveId: string, sessionId: string): void;
  /** Optional ledger hook: a revoked attempt is an explicit human decision (never self-healable). */
  onSessionRevoked?(archiveId: string, sessionId: string): void;
}

export interface PmSessionControlOptions {
  readonly stopWaitMs?: number;
  readonly pollIntervalMs?: number;
}

function emptyStopSummary(): PmSessionStopSummary {
  return {
    turnCancelled: false,
    killedJobs: 0,
    jobsStillStopping: 0,
    interruptedSubagents: 0,
    droppedQueuedPrompts: 0
  };
}

function emptyWorktreeOutcome(): PmRevokeWorktreeOutcome {
  return {
    hadWorktree: false,
    branch: null,
    worktreeRemoved: false,
    branchDeleted: false,
    aheadCommits: 0,
    dirtyFiles: 0
  };
}

function emptyCleanup(): PmRevokeCleanup {
  return {
    sessionArchived: false,
    canvasCleared: false,
    readStateCleared: false,
    awaitingCleared: false,
    feedbackEventsCleared: 0,
    messageEnvelopesCleared: 0,
    cardsRemoved: 0
  };
}

function shortId(sessionId: string): string {
  return sessionId.replace(/^session-/, '').slice(0, 8);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPmOwnSession(meta: PmMeta, sessionId: string): boolean {
  return (
    meta.pmSessionId === sessionId ||
    (meta.previousPmSessionIds ?? []).includes(sessionId) ||
    (meta.archivedPmSessions ?? []).includes(sessionId)
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * PM stop-loss controls behind `pixel_pm_studio(action="stop_session" | "revoke_desk")`.
 *
 * - `stop_session`: stop the executing turn + background jobs + running subagents, keep the
 *   session / Worktree / branch / commits, and freeze the desk until the next dispatch.
 * - `revoke_desk`: stop, reclaim the Worktree + local branch (hard-blocked by uncommitted
 *   changes, confirmation-gated for unmerged commits), then archive the session and purge every
 *   residual trace.
 */
export class PmSessionControl {
  private readonly stopWaitMs: number;
  private readonly pollIntervalMs: number;

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly worktreeOrchestrator: WorktreeOrchestrator,
    private readonly resourceGovernor: ResourceGovernor,
    private readonly hooks: PmSessionControlHooks,
    options?: PmSessionControlOptions
  ) {
    this.stopWaitMs = options?.stopWaitMs ?? DEFAULT_STOP_WAIT_MS;
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  public async stopSession(params: {
    readonly ws: WorkspaceDescriptor;
    readonly archiveId: string;
    readonly sessionId: string;
  }): Promise<PmStopSessionResult> {
    const { ws, archiveId } = params;
    const requestedSessionId = params.sessionId.trim();
    const stop = emptyStopSummary();
    const fail = (
      status: PmStopSessionStatus,
      code: string,
      error: string,
      nextStep: string
    ): PmStopSessionResult => ({
      ok: false,
      async: false,
      action: 'stop_session',
      status,
      sessionId: requestedSessionId,
      workspaceName: ws.name,
      stop,
      code,
      error,
      nextStep
    });

    if (!requestedSessionId) {
      return fail(
        'not_found',
        'SESSION_ID_REQUIRED',
        'sessionId 不能为空',
        '请传入要停止的工位或只读调研会话 sessionId 后重试。'
      );
    }
    const meta = this.store.getMetaByArchiveId(archiveId);
    if (!meta) {
      return fail(
        'not_found',
        'ARCHIVE_NOT_FOUND',
        `未找到 PM 项目档案（${archiveId}）`,
        '请确认 pmId 后重试。'
      );
    }
    if (isPmOwnSession(meta, requestedSessionId)) {
      return fail(
        'not_found',
        'SESSION_NOT_MANAGED',
        '不能停止 PM 自身的会话',
        '请传入工位或只读调研会话的 sessionId。'
      );
    }
    if (this.store.isSessionRevoked(meta, requestedSessionId)) {
      return {
        ok: true,
        async: false,
        action: 'stop_session',
        status: 'already_ended',
        sessionId: requestedSessionId,
        requestedSessionId,
        workspaceName: ws.name,
        stop,
        code: 'SESSION_REVOKED',
        nextStep: '该会话所属工位已撤销，无需再停止；用 1~2 句告知用户即可结束本轮。'
      };
    }
    const managed = this.resolveManagedSession(meta, requestedSessionId);
    if (!managed) {
      return fail(
        'not_found',
        'SESSION_NOT_FOUND',
        `未找到由本项目 PM 派发的会话 ${shortId(requestedSessionId)}`,
        '请确认 sessionId 后重试；本工具只能停止 PM 派发的工位或只读调研会话。'
      );
    }

    const sessionId = this.resolveHandoffChain(meta, requestedSessionId).latest;
    const controller = this.ctx.get<HostSessionControllerService>('sessionController');
    const jobsSvc = this.ctx.get<HostJobsService>('jobs');
    const state = await this.readSessionState(controller, sessionId);
    const running = state ? state.running : this.hooks.isSessionLiveRunning(sessionId);
    const liveJobs = this.listOwnedLiveJobs(jobsSvc, sessionId);
    const runningChildren = await this.listRunningDescendants(sessionId);

    if (!running && liveJobs.length === 0 && runningChildren.length === 0) {
      return {
        ok: true,
        async: false,
        action: 'stop_session',
        status: 'already_ended',
        sessionId,
        requestedSessionId,
        workspaceName: ws.name,
        kind: managed.kind,
        ...(managed.title ? { title: managed.title } : {}),
        stop,
        nextStep: '该会话本已结束，未做任何改动；用 1~2 句告知用户即可结束本轮。'
      };
    }
    if (!controller || typeof controller.cancel !== 'function') {
      return fail(
        'stop_failed',
        'SESSION_CONTROLLER_UNAVAILABLE',
        'DSH sessionController 不支持取消回合，无法停止该会话',
        '请稍后重试或重新加载插件；不要谎报已停止。'
      );
    }

    // Suppress the pending auto-return BEFORE cancelling so the aborted turn never wakes the PM again.
    this.hooks.suppressPendingAutoReturn(archiveId, sessionId);

    let turnCancelled = false;
    if (running) {
      try {
        await controller.cancel({ sessionId });
        turnCancelled = true;
      } catch (err) {
        return fail(
          'stop_failed',
          'CANCEL_REJECTED',
          `取消会话 ${shortId(sessionId)} 的回合失败：${errorText(err)}`,
          '请稍后重试；不要谎报已停止。'
        );
      }
    }

    // A still-pending queued prompt would immediately start a new turn after the cancel: drop it so the stop holds.
    let droppedQueuedPrompts = 0;
    if (typeof controller.updateQueue === 'function') {
      const afterCancel = await this.readSessionState(controller, sessionId);
      const queued = (afterCancel?.queue ?? []).filter((item) => item.placement === 'queued');
      for (const item of queued) {
        try {
          await controller.updateQueue({ sessionId, itemId: item.id, action: { kind: 'remove' } });
          droppedQueuedPrompts += 1;
        } catch {
          // Already claimed or gone: nothing to drop.
        }
      }
    }

    let interruptedSubagents = 0;
    if (runningChildren.length > 0) {
      const agent = this.ctx.get<HostAgentsService>('agents')?.get(sessionId);
      const subagents = this.ctx.get<HostSubagentsService>('subagents');
      if (agent && typeof subagents?.interrupt === 'function') {
        for (const child of runningChildren) {
          try {
            subagents.interrupt(child.id, { kind: 'ancestor', agent });
            interruptedSubagents += 1;
          } catch {
            // Child already settled or is not owned by this ancestor.
          }
        }
      }
    }

    let killedJobs = 0;
    if (typeof jobsSvc?.kill === 'function') {
      for (const job of liveJobs) {
        try {
          if (jobsSvc.kill(job.id, sessionId, 'PM stop_session') === 'requested') {
            killedJobs += 1;
          }
        } catch {
          // Job already settled or is not owned by this session.
        }
      }
    }

    const quiescent = await this.waitForQuiescence(controller, jobsSvc, sessionId);
    const jobsStillRunning = this.listOwnedLiveJobs(jobsSvc, sessionId).filter((job) => job.status === 'running');
    const jobsStillStopping = this.listOwnedLiveJobs(jobsSvc, sessionId).filter(
      (job) => job.status === 'stopping'
    ).length;
    if (!quiescent || jobsStillRunning.length > 0) {
      return {
        ok: false,
        async: false,
        action: 'stop_session',
        status: 'stop_failed',
        sessionId,
        requestedSessionId,
        workspaceName: ws.name,
        kind: managed.kind,
        ...(managed.title ? { title: managed.title } : {}),
        stop: { turnCancelled, killedJobs, jobsStillStopping, interruptedSubagents, droppedQueuedPrompts },
        code: quiescent ? 'BACKGROUND_JOBS_STILL_RUNNING' : 'STOP_TIMEOUT',
        error: quiescent
          ? `已请求终止 ${jobsStillRunning.length} 个后台作业，但在 ${this.stopWaitMs}ms 内仍未停止`
          : `已请求取消，但会话 ${shortId(sessionId)} 在 ${this.stopWaitMs}ms 内仍未停止`,
        nextStep: '请如实告知用户停止未完全生效并稍后重试；不要谎报已停止。'
      };
    }

    const branch = await this.resolveWorktreeBranch(ws, archiveId, sessionId);
    this.store.markSessionStoppedByPm(archiveId, sessionId, branch);
    this.hooks.markSessionStopped(archiveId, sessionId);
    this.hooks.clearUserDirectActive(archiveId, sessionId);

    return {
      ok: true,
      async: false,
      action: 'stop_session',
      status: 'stopped',
      sessionId,
      requestedSessionId,
      workspaceName: ws.name,
      kind: managed.kind,
      ...(managed.title ? { title: managed.title } : {}),
      stop: { turnCancelled, killedJobs, jobsStillStopping, interruptedSubagents, droppedQueuedPrompts },
      worktreeBranch: branch,
      nextStep:
        '会话已停止：会话、Worktree、分支与已提交内容均保留；该工位在下次 followup_desk 前不会自动合并或自动回传。请用 1~2 句告知用户停止结果，需要继续时用 followup_desk 续跑。'
    };
  }

  public async revokeDesk(params: {
    readonly ws: WorkspaceDescriptor;
    readonly archiveId: string;
    readonly sessionId: string;
    readonly confirmUnmerged: boolean;
  }): Promise<PmRevokeDeskResult> {
    const { ws, archiveId, confirmUnmerged } = params;
    const requestedSessionId = params.sessionId.trim();
    const stop = emptyStopSummary();
    const worktree = emptyWorktreeOutcome();
    const cleanup = emptyCleanup();
    const build = (
      ok: boolean,
      status: PmRevokeDeskStatus,
      nextStep: string,
      extra?: {
        readonly title?: string;
        readonly code?: string;
        readonly error?: string;
        readonly blocked?: boolean;
        readonly needsConfirmation?: boolean;
        readonly dirtyPaths?: readonly string[];
      }
    ): PmRevokeDeskResult => ({
      ok,
      async: false,
      action: 'revoke_desk',
      status,
      sessionId: requestedSessionId,
      ...(requestedSessionId ? { requestedSessionId } : {}),
      workspaceName: ws.name,
      stop,
      worktree,
      cleanup,
      nextStep,
      ...(extra?.title ? { title: extra.title } : {}),
      ...(extra?.code ? { code: extra.code } : {}),
      ...(extra?.error ? { error: extra.error } : {}),
      ...(extra?.blocked ? { blocked: true } : {}),
      ...(extra?.needsConfirmation ? { needsConfirmation: true } : {}),
      ...(extra?.dirtyPaths && extra.dirtyPaths.length > 0 ? { dirtyPaths: [...extra.dirtyPaths] } : {})
    });

    if (!requestedSessionId) {
      return build(false, 'not_found', '请传入要撤销的工位 sessionId 后重试。', {
        code: 'SESSION_ID_REQUIRED',
        error: 'sessionId 不能为空'
      });
    }
    const meta = this.store.getMetaByArchiveId(archiveId);
    if (!meta) {
      return build(false, 'not_found', '请确认 pmId 后重试。', {
        code: 'ARCHIVE_NOT_FOUND',
        error: `未找到 PM 项目档案（${archiveId}）`
      });
    }
    if (isPmOwnSession(meta, requestedSessionId)) {
      return build(false, 'not_found', '请传入工位 sessionId。', {
        code: 'SESSION_NOT_MANAGED',
        error: '不能撤销 PM 自身的会话'
      });
    }
    if (this.store.isSessionRevoked(meta, requestedSessionId)) {
      return build(true, 'already_revoked', '该工位此前已撤销，无需重复操作；用 1~2 句告知用户即可。', {
        code: 'DESK_ALREADY_REVOKED'
      });
    }
    const managed = this.resolveManagedSession(meta, requestedSessionId);
    if (!managed) {
      return build(false, 'not_found', '请确认 sessionId 后重试；本工具只能撤销 PM 派发的工位。', {
        code: 'SESSION_NOT_FOUND',
        error: `未找到由本项目 PM 派发的工位 ${shortId(requestedSessionId)}`
      });
    }
    if (managed.kind === 'qa') {
      return build(false, 'failed', '如需停止只读调研会话请改用 stop_session。', {
        ...(managed.title ? { title: managed.title } : {}),
        code: 'TARGET_NOT_DESK',
        error: `会话 ${shortId(requestedSessionId)} 是只读调研会话，不是工位`
      });
    }

    const chain = this.resolveHandoffChain(meta, requestedSessionId);
    const sessionId = chain.latest;
    const titleOpt = managed.title ? { title: managed.title } : {};
    if (this.store.isSessionRevoked(meta, sessionId)) {
      return {
        ...build(true, 'already_revoked', '该工位此前已撤销，无需重复操作；用 1~2 句告知用户即可。', {
          code: 'DESK_ALREADY_REVOKED'
        }),
        sessionId
      };
    }

    // 1. Always stop first: a revoked desk must never keep executing while we inspect or block.
    const stopped = await this.stopSession({ ws, archiveId, sessionId });
    const stopSummary = stopped.stop;
    if (stopped.status === 'not_found' || stopped.status === 'stop_failed') {
      return {
        ...build(false, 'failed', '停止工位未成功，撤销已中止；请稍后重试，不要谎报已撤销。', {
          ...titleOpt,
          code: stopped.code ?? 'STOP_FAILED',
          error: stopped.error ?? '停止工位失败'
        }),
        sessionId,
        stop: stopSummary
      };
    }

    // 2. Inspect & reclaim under the branch merge lock so an in-flight merge can never race.
    const live = this.resolveLiveSession(sessionId);
    const inspectedBranch = (
      await this.worktreeOrchestrator.inspectSessionWorktreeAsync(live, ws.path, archiveId).catch(() => undefined)
    )?.branch;
    if (
      inspectedBranch &&
      (this.hooks.isBranchAutoMerging(archiveId, inspectedBranch) ||
        this.worktreeOrchestrator.isBranchMergeInflight(archiveId, inspectedBranch))
    ) {
      return {
        ...build(false, 'blocked', '分支正在自动合并中，请稍后重试 revoke_desk。', {
          ...titleOpt,
          blocked: true,
          code: 'AUTO_MERGE_IN_FLIGHT',
          error: `分支 \`${inspectedBranch}\` 正在自动合并中，已阻断撤销以避免与合并竞争`
        }),
        sessionId,
        stop: stopSummary
      };
    }

    const outcome = await this.resourceGovernor.withBranchMergeLock(archiveId, () =>
      this.worktreeOrchestrator.reclaimSessionWorktreeForRevokeAsync({
        archiveId,
        repoRoot: ws.path,
        session: live,
        sessionId,
        confirmUnmerged
      })
    );
    const worktreeOutcome: PmRevokeWorktreeOutcome = {
      hadWorktree: outcome.hadWorktree,
      branch: outcome.branch,
      worktreeRemoved: outcome.worktreeRemoved,
      branchDeleted: outcome.branchDeleted,
      aheadCommits: outcome.aheadCommits,
      dirtyFiles: outcome.dirtyFiles
    };
    const withOutcome = (base: PmRevokeDeskResult): PmRevokeDeskResult => ({
      ...base,
      sessionId,
      stop: stopSummary,
      worktree: worktreeOutcome
    });

    if (
      outcome.status === 'blocked_dirty' ||
      outcome.status === 'blocked_unmerged' ||
      outcome.status === 'blocked_occupied'
    ) {
      return withOutcome(
        build(false, 'blocked', outcome.hint ?? '请等待人工决策后重试。', {
          ...titleOpt,
          blocked: true,
          ...(outcome.status === 'blocked_unmerged' ? { needsConfirmation: true } : {}),
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.reason ? { error: outcome.reason } : {}),
          ...(outcome.dirtyPaths ? { dirtyPaths: outcome.dirtyPaths } : {})
        })
      );
    }
    if (outcome.status === 'failed') {
      return withOutcome(
        build(false, 'failed', outcome.hint ?? '请排查后重试。', {
          ...titleOpt,
          code: outcome.code ?? 'WORKTREE_RECLAIM_FAILED',
          error: outcome.reason ?? 'Worktree 或分支回收失败'
        })
      );
    }

    // 3. Archive the session so it leaves the canvas, then purge every residual trace.
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    let sessionArchived = false;
    if (wsReg && typeof wsReg.archiveSession === 'function') {
      try {
        await wsReg.archiveSession(sessionId, { stopActivity: true });
        sessionArchived = true;
      } catch {
        sessionArchived = false;
      }
    }
    if (!sessionArchived) {
      return withOutcome(
        build(false, 'failed', 'Worktree 已回收但会话归档失败，工位仍留在画布；请稍后重试 revoke_desk。', {
          ...titleOpt,
          code: 'SESSION_ARCHIVE_FAILED',
          error: `会话 ${shortId(sessionId)} 归档失败`
        })
      );
    }

    const feedbackEventsCleared = this.hooks.countFeedbackEvents(sessionId);
    const suppressed = this.hooks.suppressPendingAutoReturn(archiveId, sessionId);
    this.hooks.forgetRevoked(archiveId, sessionId, outcome.branch);
    let messageEnvelopesCleared = suppressed.envelopesDropped;
    for (const ancestorId of chain.ancestors) {
      this.hooks.forgetRevoked(archiveId, ancestorId, null);
      messageEnvelopesCleared += this.hooks.suppressPendingAutoReturn(archiveId, ancestorId).envelopesDropped;
    }
    this.hooks.clearUserDirectActive(archiveId, sessionId);
    this.hooks.onSessionRevoked?.(archiveId, sessionId);
    for (const ancestorId of chain.ancestors) {
      this.hooks.onSessionRevoked?.(archiveId, ancestorId);
    }
    const { cardsRemoved } = this.store.revokeDispatchedSession(archiveId, sessionId, {
      branch: outcome.branch,
      ...(managed.title ? { title: managed.title } : {}),
      alsoForgetSessionIds: chain.ancestors
    });
    const prefs = this.store.resolveEffectivePreferences(archiveId);
    this.store.appendPmMessage(
      archiveId,
      ws.name,
      {
        role: 'sys',
        text: `已撤销工位 \`${shortId(sessionId)}\`${managed.title ? `「${managed.title}」` : ''}${
          outcome.branch ? `，并回收 Worktree 与分支 \`${outcome.branch}\`` : ''
        }。`
      },
      prefs.pmRollover
    );

    const mergedByLifecycle =
      meta.sessionLifecycles?.[sessionId]?.missionEnded === 'merged' ||
      Boolean(meta.dispatchedSessions?.[sessionId]?.lastMergedCommit);
    const status: PmRevokeDeskStatus =
      outcome.status === 'already_merged' || mergedByLifecycle
        ? 'already_merged'
        : outcome.status === 'already_cleaned'
          ? 'already_cleaned'
          : 'revoked';
    const cleanupResult: PmRevokeCleanup = {
      sessionArchived: true,
      canvasCleared: true,
      readStateCleared: true,
      awaitingCleared: suppressed.awaitingCleared,
      feedbackEventsCleared,
      messageEnvelopesCleared,
      cardsRemoved
    };
    return {
      ...build(
        true,
        status,
        status === 'already_merged'
          ? '该工位分支已合入基线，已完成残留清理；用 1~2 句告知用户即可结束本轮。'
          : '工位已撤销：任务已取消，Worktree 与本地分支已回收，画布/任务面板/已读/回传动态均已清理，且不会再触发自动合并；用 1~2 句告知用户即可结束本轮。',
        titleOpt
      ),
      sessionId,
      stop: stopSummary,
      worktree: worktreeOutcome,
      cleanup: cleanupResult
    };
  }

  private resolveManagedSession(
    meta: PmMeta,
    sessionId: string
  ): { readonly kind: 'desk' | 'qa'; readonly title?: string } | null {
    const record = meta.dispatchedSessions?.[sessionId];
    if (record) {
      return { kind: record.kind, title: record.title };
    }
    if (this.store.isQuickQaSession(meta, sessionId)) {
      const qa = this.store.getStandingQuickQas(meta).find((item) => item.sessionId === sessionId);
      return { kind: 'qa', ...(qa?.title ? { title: qa.title } : {}) };
    }
    const lifecycle = meta.sessionLifecycles?.[sessionId];
    if (lifecycle?.dispatchedByPm) {
      return { kind: lifecycle.role ?? 'desk' };
    }
    if ((meta.dispatchedSessionIds ?? []).includes(sessionId)) {
      return { kind: 'desk' };
    }
    return null;
  }

  private resolveHandoffChain(
    meta: PmMeta,
    sessionId: string
  ): { readonly latest: string; readonly ancestors: readonly string[] } {
    const ancestors: string[] = [];
    const visited = new Set<string>([sessionId]);
    let current = sessionId;
    for (let hop = 0; hop < MAX_HANDOFF_HOPS; hop += 1) {
      const child = meta.sessionLifecycles?.[current]?.handoffChildSessionId;
      if (!child || visited.has(child)) break;
      visited.add(child);
      ancestors.push(current);
      current = child;
    }
    return { latest: current, ancestors };
  }

  private resolveLiveSession(sessionId: string): HostSession | undefined {
    const sessions = this.ctx.get<HostSessionsService>('sessions');
    const agents = this.ctx.get<HostAgentsService>('agents');
    return sessions?.get(sessionId) ?? agents?.get(sessionId)?.session;
  }

  private async readSessionState(
    controller: HostSessionControllerService | undefined,
    sessionId: string
  ): Promise<HostSessionState | null> {
    if (!controller || typeof controller.state !== 'function') return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), STATE_READ_TIMEOUT_MS);
    try {
      return await controller.state({ sessionId }, ac.signal);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private listOwnedLiveJobs(jobs: HostJobsService | undefined, sessionId: string): HostJobView[] {
    if (!jobs || typeof jobs.list !== 'function') return [];
    try {
      return (jobs.list(sessionId) ?? []).filter(
        (job) => job.owner === sessionId && (job.status === 'running' || job.status === 'stopping')
      );
    } catch {
      return [];
    }
  }

  private async listRunningDescendants(sessionId: string): Promise<readonly { readonly id: string }[]> {
    const subagents = this.ctx.get<HostSubagentsService>('subagents');
    if (!subagents || typeof subagents.listDescendants !== 'function') return [];
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), STATE_READ_TIMEOUT_MS);
    try {
      const list = await subagents.listDescendants(sessionId, ac.signal);
      return list.filter((entry) => entry.kind === 'child' && entry.activity === 'running');
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  private async waitForQuiescence(
    controller: HostSessionControllerService | undefined,
    jobs: HostJobsService | undefined,
    sessionId: string
  ): Promise<boolean> {
    const deadline = Date.now() + this.stopWaitMs;
    for (;;) {
      const state = await this.readSessionState(controller, sessionId);
      const running = state ? state.running : this.hooks.isSessionLiveRunning(sessionId);
      const jobsRunning = this.listOwnedLiveJobs(jobs, sessionId).some((job) => job.status === 'running');
      if (!running && !jobsRunning) return true;
      if (Date.now() >= deadline) return false;
      await sleep(this.pollIntervalMs);
    }
  }

  private async resolveWorktreeBranch(
    ws: WorkspaceDescriptor,
    archiveId: string,
    sessionId: string
  ): Promise<string | null> {
    const live = this.resolveLiveSession(sessionId);
    const wt = await this.worktreeOrchestrator
      .inspectSessionWorktreeAsync(live, ws.path, archiveId)
      .catch(() => undefined);
    return wt?.branch ?? null;
  }
}
