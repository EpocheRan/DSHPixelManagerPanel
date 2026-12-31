import type {
  MergeClosureDelegation,
  OfficeTask,
  WorktreeAcceptanceCard
} from '../contracts/office-panel.schema.js';
import type { PmStore, WorkspaceDescriptor } from '../storage/pm-store.js';
import type { MergeBlockerKind, WorktreeOrchestrator } from './worktree-orchestrator.js';

/** Marker a closure agent MUST end its report with when continuing would need a human decision. */
export const MERGE_CLOSURE_ESCALATION_MARKER = '【需人工决策】';
export const MAX_MERGE_CLOSURE_ATTEMPTS = 3;

const AGENT_CLOSABLE_BLOCKERS: ReadonlySet<MergeBlockerKind> = new Set<MergeBlockerKind>([
  'conflict',
  'dirty_main',
  'worktree_dirty',
  'gate_failed',
  'unknown'
]);

/** Blockers an agent can resolve on its own; everything else stays a human-readable error. */
export function isAgentClosableMergeBlocker(blocker: MergeBlockerKind | undefined): blocker is MergeBlockerKind {
  return blocker !== undefined && AGENT_CLOSABLE_BLOCKERS.has(blocker);
}

/** Reason a closure agent asked for a human decision, or undefined when it did not. */
export function extractMergeClosureEscalation(report: string): string | undefined {
  const index = report.lastIndexOf(MERGE_CLOSURE_ESCALATION_MARKER);
  if (index < 0) return undefined;
  const tail = report
    .slice(index + MERGE_CLOSURE_ESCALATION_MARKER.length)
    .replace(/\s+/g, ' ')
    .trim();
  return tail.slice(0, 300) || '收口 agent 判定需要人工决策';
}

function summarizeAgentReport(report: string): string {
  const cleaned = report
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 240 ? `${cleaned.slice(0, 240)}…` : cleaned;
}

function shortSessionId(sessionId: string): string {
  return sessionId.replace(/^session-/, '').slice(0, 8);
}

export interface MergeClosureBlocker {
  readonly blocker: MergeBlockerKind;
  readonly message: string;
  readonly conflictFiles?: readonly string[];
  readonly dirtyBlockers?: readonly string[];
}

export interface MergeClosureDispatchRequest {
  readonly ws: WorkspaceDescriptor;
  readonly archiveId: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly worktreePath: string;
  readonly blocker: MergeClosureBlocker;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly previousReport?: string;
  readonly activeTasks: readonly OfficeTask[];
}

export interface MergeClosureDispatchResult {
  readonly ok: boolean;
  readonly sessionId?: string;
  readonly error?: string;
}

export interface MergeClosureNeedsHumanNotice {
  readonly archiveId: string;
  readonly workspaceId: string;
  readonly branch: string;
  readonly reason: string;
  readonly message: string;
}

export interface MergeClosureDelegateDeps {
  readonly store: PmStore;
  readonly worktreeOrchestrator: Pick<WorktreeOrchestrator, 'mergeApprovedBranch' | 'markBranchConflictResolving'>;
  readonly dispatchClosureAgent: (request: MergeClosureDispatchRequest) => Promise<MergeClosureDispatchResult>;
  readonly readAgentReport: (sessionId: string) => Promise<string>;
  readonly isSessionRunning: (sessionId: string) => boolean;
  readonly notifyChanged: () => void;
  readonly getActiveTasks?: (workspaceId: string) => readonly OfficeTask[];
  readonly refreshDistAfterMerge?: (repoPath: string) => Promise<{
    readonly status: 'rebuilt' | 'failed' | 'skipped';
    readonly error?: string;
  }>;
  readonly onNeedsHuman?: (notice: MergeClosureNeedsHumanNotice) => void;
}

export interface MergeClosureDelegationResult {
  readonly ok: boolean;
  readonly state: 'agent_working' | 'needs_human';
  readonly message: string;
  readonly sessionId?: string;
}

interface ActiveClosure {
  readonly archiveId: string;
  readonly branch: string;
  readonly ws: WorkspaceDescriptor;
  sessionId: string;
  attempts: number;
  readonly startedAt: string;
}

/**
 * Hands a blocked manual merge to a closure agent, retries the merge automatically once the
 * agent settles, and escalates to a human only when the agent asks for a decision or the
 * closure attempts are exhausted. No path- or file-type-specific logic lives here.
 */
export class MergeClosureDelegate {
  private readonly deps: MergeClosureDelegateDeps;
  private readonly active = new Map<string, ActiveClosure>();
  private readonly retrying = new Set<string>();

  public constructor(deps: MergeClosureDelegateDeps) {
    this.deps = deps;
  }

  public async delegate(params: {
    readonly ws: WorkspaceDescriptor;
    readonly archiveId: string;
    readonly branch: string;
    readonly blocker: MergeClosureBlocker;
    readonly activeTasks: readonly OfficeTask[];
  }): Promise<MergeClosureDelegationResult> {
    const key = `${params.archiveId}:${params.branch}`;
    const prior = this.active.get(key);
    if (prior && (this.retrying.has(key) || this.deps.isSessionRunning(prior.sessionId))) {
      return {
        ok: true,
        state: 'agent_working',
        sessionId: prior.sessionId,
        message: `分支 ${params.branch} 的合并收口已由 agent ${shortSessionId(prior.sessionId)} 处理中，完成后会自动合并。`
      };
    }

    const card = this.readCard(params.archiveId, params.branch);
    const startedAt = new Date().toISOString();
    const dispatch = await this.deps.dispatchClosureAgent({
      ws: params.ws,
      archiveId: params.archiveId,
      branch: params.branch,
      baseBranch: card?.baseBranch ?? 'main',
      worktreePath: card?.worktreePath ?? params.ws.path,
      blocker: params.blocker,
      attempt: 1,
      maxAttempts: MAX_MERGE_CLOSURE_ATTEMPTS,
      activeTasks: this.deps.getActiveTasks?.(params.ws.workspaceId) ?? params.activeTasks
    });

    if (!dispatch.ok || !dispatch.sessionId) {
      const reason = `派发收口 agent 失败：${dispatch.error ?? '未知原因'}`;
      this.persistClosure(params.archiveId, params.branch, {
        state: 'needs_human',
        blocker: params.blocker.message,
        attempts: 1,
        reason,
        startedAt,
        updatedAt: new Date().toISOString()
      });
      const message = `分支 ${params.branch} 合并受阻且无法自动派发收口 agent，需人工处理：${reason}`;
      this.appendPmMessage(params.ws, params.archiveId, message);
      this.deps.notifyChanged();
      this.deps.onNeedsHuman?.({
        archiveId: params.archiveId,
        workspaceId: params.ws.workspaceId,
        branch: params.branch,
        reason,
        message
      });
      return { ok: false, state: 'needs_human', message };
    }

    const sessionId = dispatch.sessionId;
    this.active.set(key, {
      archiveId: params.archiveId,
      branch: params.branch,
      ws: params.ws,
      sessionId,
      attempts: 1,
      startedAt
    });
    this.persistClosure(params.archiveId, params.branch, {
      state: 'agent_working',
      sessionId,
      blocker: params.blocker.message,
      attempts: 1,
      startedAt,
      updatedAt: new Date().toISOString()
    });
    const message = `分支 ${params.branch} 合并受阻，已交由 agent ${shortSessionId(sessionId)} 自主收口，完成后自动合并。`;
    this.appendPmMessage(params.ws, params.archiveId, `${message} 阻断原因：${params.blocker.message}`);
    this.deps.notifyChanged();
    return { ok: true, state: 'agent_working', sessionId, message };
  }

  /** Returns true when the settled session belonged to an active closure and was handled here. */
  public async onAgentSettled(payload: {
    readonly archiveId: string;
    readonly sessionId: string;
    readonly errored?: boolean;
  }): Promise<boolean> {
    const entry = this.findActive(payload.archiveId, payload.sessionId);
    if (!entry) return false;
    const key = `${entry.archiveId}:${entry.branch}`;
    if (this.retrying.has(key)) return true;
    if (!payload.errored && this.deps.isSessionRunning(payload.sessionId)) return true;
    this.retrying.add(key);
    try {
      if (payload.errored) {
        this.escalate(entry, '收口 agent 执行异常，未能完成收口');
        return true;
      }
      const report = await this.deps.readAgentReport(payload.sessionId);
      const escalation = extractMergeClosureEscalation(report);
      if (escalation) {
        this.escalate(entry, escalation);
        return true;
      }

      const card = this.readCard(entry.archiveId, entry.branch);
      const result = await this.deps.worktreeOrchestrator.mergeApprovedBranch(
        entry.archiveId,
        entry.ws.name,
        entry.ws.path,
        entry.branch,
        {
          isOwnerSessionRunning: () =>
            this.deps.isSessionRunning(entry.sessionId) ||
            (card?.sourceSessionId !== undefined && this.deps.isSessionRunning(card.sourceSessionId))
        }
      );
      if (result.ok) {
        await this.finalizeMerged(
          entry,
          result.card?.baseBranch ?? card?.baseBranch ?? 'main',
          report,
          result.alreadyMerged === true
        );
        return true;
      }
      if (!isAgentClosableMergeBlocker(result.blocker)) {
        this.escalate(entry, `agent 收口后仍无法合并：${result.message}`);
        return true;
      }
      if (entry.attempts >= MAX_MERGE_CLOSURE_ATTEMPTS) {
        this.escalate(entry, `agent 连续 ${entry.attempts} 次收口后仍被阻断：${result.message}`);
        return true;
      }

      const nextAttempt = entry.attempts + 1;
      const dispatch = await this.deps.dispatchClosureAgent({
        ws: entry.ws,
        archiveId: entry.archiveId,
        branch: entry.branch,
        baseBranch: result.card?.baseBranch ?? card?.baseBranch ?? 'main',
        worktreePath: result.card?.worktreePath ?? card?.worktreePath ?? entry.ws.path,
        blocker: {
          blocker: result.blocker,
          message: result.message,
          ...(result.conflictFiles ? { conflictFiles: result.conflictFiles } : {}),
          ...(result.dirtyBlockers ? { dirtyBlockers: result.dirtyBlockers } : {})
        },
        attempt: nextAttempt,
        maxAttempts: MAX_MERGE_CLOSURE_ATTEMPTS,
        previousReport: report,
        activeTasks: this.deps.getActiveTasks?.(entry.ws.workspaceId) ?? []
      });
      if (!dispatch.ok || !dispatch.sessionId) {
        this.escalate(entry, `再次派发收口 agent 失败：${dispatch.error ?? '未知原因'}`);
        return true;
      }
      entry.sessionId = dispatch.sessionId;
      entry.attempts = nextAttempt;
      this.persistClosure(entry.archiveId, entry.branch, {
        state: 'agent_working',
        sessionId: dispatch.sessionId,
        blocker: result.message,
        attempts: nextAttempt,
        startedAt: entry.startedAt,
        updatedAt: new Date().toISOString()
      });
      this.appendPmMessage(
        entry.ws,
        entry.archiveId,
        `分支 \`${entry.branch}\` 仍被阻断，已请 agent ${shortSessionId(dispatch.sessionId)} 继续收口（第 ${nextAttempt}/${MAX_MERGE_CLOSURE_ATTEMPTS} 次）：${result.message}`
      );
      this.deps.notifyChanged();
      return true;
    } finally {
      this.retrying.delete(key);
    }
  }

  private findActive(archiveId: string, sessionId: string): ActiveClosure | undefined {
    for (const entry of this.active.values()) {
      if (entry.archiveId === archiveId && entry.sessionId === sessionId) return entry;
    }
    const meta = this.deps.store.getMetaByArchiveId(archiveId);
    const card = meta?.readyWorktrees.find(
      (candidate) =>
        candidate.mergeClosure?.state === 'agent_working' && candidate.mergeClosure.sessionId === sessionId
    );
    if (!meta || !card?.mergeClosure || !meta.lastPath) return undefined;
    const entry: ActiveClosure = {
      archiveId,
      branch: card.branch,
      ws: { workspaceId: meta.workspaceId ?? '', name: meta.workspaceName, path: meta.lastPath },
      sessionId,
      attempts: card.mergeClosure.attempts,
      startedAt: card.mergeClosure.startedAt
    };
    this.active.set(`${archiveId}:${card.branch}`, entry);
    return entry;
  }

  private async finalizeMerged(
    entry: ActiveClosure,
    baseBranch: string,
    report: string,
    alreadyMerged: boolean
  ): Promise<void> {
    this.active.delete(`${entry.archiveId}:${entry.branch}`);
    this.deps.worktreeOrchestrator.markBranchConflictResolving(entry.archiveId, entry.branch, null);
    this.persistClosure(entry.archiveId, entry.branch, undefined);
    const summary = summarizeAgentReport(report);
    this.appendPmMessage(
      entry.ws,
      entry.archiveId,
      `分支 \`${entry.branch}\` 已由 agent 收口并自动合入 \`${baseBranch}\`。${summary ? `收口汇报：${summary}` : ''}`
    );
    if (!alreadyMerged && this.deps.refreshDistAfterMerge) {
      const refresh = await this.deps
        .refreshDistAfterMerge(entry.ws.path)
        .catch(() => ({ status: 'failed' as const, error: '重建过程异常' }));
      if (refresh.status === 'failed') {
        this.appendPmMessage(
          entry.ws,
          entry.archiveId,
          `分支 \`${entry.branch}\` 已合入 \`${baseBranch}\`，但主目录 dist 自动重建失败：${refresh.error ?? '未知错误'}`
        );
      }
    }
    this.deps.notifyChanged();
  }

  private escalate(entry: ActiveClosure, reason: string): void {
    this.active.delete(`${entry.archiveId}:${entry.branch}`);
    this.deps.worktreeOrchestrator.markBranchConflictResolving(entry.archiveId, entry.branch, null);
    this.persistClosure(entry.archiveId, entry.branch, {
      state: 'needs_human',
      sessionId: entry.sessionId,
      blocker: this.readCard(entry.archiveId, entry.branch)?.mergeClosure?.blocker ?? reason,
      attempts: entry.attempts,
      reason,
      startedAt: entry.startedAt,
      updatedAt: new Date().toISOString()
    });
    const message = `分支 ${entry.branch} 的合并收口需人工决策：${reason}`;
    this.appendPmMessage(entry.ws, entry.archiveId, message);
    this.deps.notifyChanged();
    this.deps.onNeedsHuman?.({
      archiveId: entry.archiveId,
      workspaceId: entry.ws.workspaceId,
      branch: entry.branch,
      reason,
      message
    });
  }

  private readCard(archiveId: string, branch: string): WorktreeAcceptanceCard | undefined {
    return this.deps.store.getMetaByArchiveId(archiveId)?.readyWorktrees.find((card) => card.branch === branch);
  }

  private persistClosure(
    archiveId: string,
    branch: string,
    closure: MergeClosureDelegation | undefined
  ): void {
    const card = this.readCard(archiveId, branch);
    if (!card || card.status !== 'pending') return;
    const next: WorktreeAcceptanceCard = { ...card, updatedAt: new Date().toISOString() };
    if (closure) {
      next.mergeClosure = closure;
    } else {
      delete next.mergeClosure;
    }
    this.deps.store.upsertReadyWorktree(archiveId, next);
  }

  private appendPmMessage(ws: WorkspaceDescriptor, archiveId: string, text: string): void {
    const prefs = this.deps.store.resolveEffectivePreferences(archiveId);
    this.deps.store.appendPmMessage(archiveId, ws.name, { role: 'sys', text }, prefs.pmRollover);
  }
}
