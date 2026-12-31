import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  PmMeta,
  TaskDispatchAttempt,
  TaskDispatchDuplicateRef,
  TaskFailureClass,
  TaskFingerprint,
  TaskMutationClass
} from '../contracts/office-panel.schema.js';
import type { PmStore } from '../storage/pm-store.js';
import type { WorktreeOrchestrator } from './worktree-orchestrator.js';

/** Maximum automatic re-dispatches of one task fingerprint before a human must confirm. */
export const MAX_TASK_REDISPATCHES = 1;

/** Appended to every dispatch / follow-up instruction so workers never overwrite or re-produce existing output. */
export const ANTI_DUPLICATE_HINT = '【防重复产出】若发现同名产物或分支已存在，先停下汇报，不要覆盖或重复产出。';

const SELF_HEALABLE_PATTERNS: readonly RegExp[] = [
  /rate.?limit|too many requests|\b429\b|quota|cooldown|cool.?down|限流|配额|冷却|账号池|account.?pool|pool exhausted|insufficient (?:balance|credits)|余额不足|额度/i,
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|network|网络|fetch failed|连接重置|抖动|jitter/i,
  /\b(?:500|502|503|504)\b|bad gateway|service unavailable|gateway time-?out|overloaded|server error|temporarily unavailable|暂时不可用|upstream|上游/i,
  /timed? ?out|timeout|超时/i
];

export type DispatchGateCode =
  | 'DUPLICATE_TASK_RUNNING'
  | 'DUPLICATE_TASK_STOPPED'
  | 'DUPLICATE_TASK_UNSETTLED'
  | 'TASK_ALREADY_DELIVERED'
  | 'BRANCH_ALREADY_EXISTS'
  | 'ARTIFACT_ALREADY_EXISTS'
  | 'FAILURE_SELF_HEALABLE_NEEDS_HUMAN'
  | 'REDISPATCH_REASON_UNKNOWN'
  | 'REDISPATCH_LIMIT_REACHED';

export interface TaskFingerprintInput {
  readonly taskKey?: string;
  readonly title?: string;
  readonly text?: string;
  readonly mutationClass?: TaskMutationClass;
  readonly artifactPath?: string;
  readonly branch?: string;
}

export interface DispatchDedupHooks {
  /** True while the host still observes the session (or its handoff chain) as executing. */
  isSessionLiveRunning(sessionId: string): boolean;
  /** Fingerprints of dispatches waiting in the background priority queue. */
  listPendingQueuedFingerprints(archiveId: string): readonly string[];
}

export type DispatchGateDecision =
  | {
      readonly allowed: true;
      readonly fingerprint: TaskFingerprint;
      readonly isRedispatch: boolean;
      readonly redispatchCount: number;
      readonly previousSessionId?: string;
      readonly previousFailureReason?: string;
    }
  | {
      readonly allowed: false;
      readonly fingerprint: TaskFingerprint;
      readonly code: DispatchGateCode;
      readonly error: string;
      readonly hint: string;
      readonly needsConfirmation?: boolean;
      readonly duplicateOf?: TaskDispatchDuplicateRef;
    };

function shortId(sessionId: string): string {
  return sessionId.replace(/^session-/, '').slice(0, 8);
}

function normalizeLabel(raw: string): string {
  return raw.toLowerCase().replace(/\s+/g, '').replace(/[\p{P}\p{S}]+/gu, '');
}

function normalizePathHint(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
}

function hashKey(prefix: string, value: string): string {
  return `${prefix}:${crypto.createHash('sha1').update(value).digest('hex').slice(0, 20)}`;
}

/**
 * Task fingerprint: an explicit `taskKey` is authoritative on its own; otherwise the key is derived
 * from the normalized title (or prompt head) plus mutation class, artifact path and target branch.
 */
export function buildTaskFingerprint(input: TaskFingerprintInput): TaskFingerprint {
  const taskKey = input.taskKey?.trim();
  if (taskKey) {
    return {
      key: hashKey('k', normalizeLabel(taskKey) || taskKey.toLowerCase()),
      basis: 'task_key',
      label: taskKey.slice(0, 120)
    };
  }
  const suffix = [input.mutationClass ?? 'repo_mutation', normalizePathHint(input.artifactPath ?? ''), (input.branch ?? '').trim()].join('|');
  const title = input.title?.trim();
  if (title) {
    return {
      key: hashKey('t', `${normalizeLabel(title) || title.toLowerCase()}|${suffix}`),
      basis: 'title',
      label: title.slice(0, 120)
    };
  }
  const text = (input.text ?? '').trim();
  return {
    key: hashKey('p', `${normalizeLabel(text).slice(0, 240)}|${suffix}`),
    basis: 'prompt',
    label: text.slice(0, 120) || '未命名任务'
  };
}

/**
 * Failure reason classification. Model / account-pool cooldown, rate limits, network jitter and
 * upstream 5xx / timeouts are self-healable and MUST NOT trigger an automatic re-dispatch.
 */
export function classifyFailureReason(reason: string | undefined | null): TaskFailureClass {
  const text = (reason ?? '').trim();
  if (!text) return 'unknown';
  return SELF_HEALABLE_PATTERNS.some((pattern) => pattern.test(text)) ? 'self_healable' : 'not_self_healable';
}

export function appendAntiDuplicateHint(promptText: string): string {
  const clean = promptText.trimEnd();
  return clean.includes(ANTI_DUPLICATE_HINT) ? clean : `${clean}\n\n${ANTI_DUPLICATE_HINT}`;
}

/**
 * Engine-level dispatch dedup and re-dispatch gate.
 *
 * Hard blocks (never overridable): a same-fingerprint desk that is running / queued / stopped /
 * unsettled / already delivered, or an explicitly requested branch / artifact that already exists.
 * Human-confirmable blocks: self-healable last failure, unknown last failure, redispatch limit.
 * A single anomaly notification is only a signal: failure is judged by `produced` + `ended`.
 */
export class DispatchDedupGovernor {
  constructor(
    private readonly store: PmStore,
    private readonly worktreeOrchestrator: WorktreeOrchestrator,
    private readonly hooks: DispatchDedupHooks
  ) {}

  public async evaluate(input: {
    readonly archiveId: string;
    readonly wsPath: string;
    readonly fingerprint: TaskFingerprint;
    readonly artifactPath?: string;
    readonly branch?: string;
    readonly confirmRedispatch: boolean;
  }): Promise<DispatchGateDecision> {
    const { archiveId, wsPath, fingerprint } = input;
    const meta = this.store.getMetaByArchiveId(archiveId);
    const block = (
      code: DispatchGateCode,
      error: string,
      hint: string,
      extra?: { readonly needsConfirmation?: boolean; readonly duplicateOf?: TaskDispatchDuplicateRef }
    ): DispatchGateDecision => ({
      allowed: false,
      fingerprint,
      code,
      error,
      hint,
      ...(extra?.needsConfirmation ? { needsConfirmation: true } : {}),
      ...(extra?.duplicateOf ? { duplicateOf: extra.duplicateOf } : {})
    });

    const explicitBranch = input.branch?.trim();
    if (explicitBranch) {
      const state = await this.worktreeOrchestrator.inspectBranchStateForDispatchGateAsync(wsPath, explicitBranch);
      if (state.exists) {
        return block(
          'BRANCH_ALREADY_EXISTS',
          `目标分支 \`${explicitBranch}\` 已存在，不能再开一个工位重复产出`,
          '请先确认是否复用既有分支（用 followup_desk 续接原工位）或人工清理该分支后再派发。'
        );
      }
    }
    const explicitArtifact = input.artifactPath?.trim();
    if (explicitArtifact) {
      const hit = this.findExistingArtifact(meta, wsPath, explicitArtifact);
      if (hit) {
        return block(
          'ARTIFACT_ALREADY_EXISTS',
          `同名产物已存在：${hit}`,
          '请先确认是否复用既有产物；如需覆盖或清理请人工处理后再派发。'
        );
      }
    }

    if (this.hooks.listPendingQueuedFingerprints(archiveId).includes(fingerprint.key)) {
      return block(
        'DUPLICATE_TASK_RUNNING',
        `同一任务指纹「${fingerprint.label}」已在后台排队等待拉起，不能重复派发`,
        '请等待该排队任务自动拉起并回传，或先撤销排队项；禁止并行再开一个。'
      );
    }

    const entry = meta?.taskDispatchLedger?.[fingerprint.key];
    if (!entry || entry.attempts.length === 0) {
      return { allowed: true, fingerprint, isRedispatch: false, redispatchCount: 0 };
    }

    for (let i = entry.attempts.length - 1; i >= 0; i -= 1) {
      const attempt = entry.attempts[i];
      if (!attempt) continue;
      if (this.isAttemptLive(meta, attempt)) {
        return block(
          'DUPLICATE_TASK_RUNNING',
          `同一任务指纹已有在跑工位 ${shortId(attempt.sessionId)}「${entry.title}」，不能再开一个`,
          '请改用 followup_desk 续接该工位，或先 stop_session / revoke_desk 处理旧工位后再决定是否重派；禁止并行再开一个。',
          { duplicateOf: { sessionId: attempt.sessionId, title: entry.title, status: 'running' } }
        );
      }
      const produced = await this.detectProduced(meta, wsPath, attempt);
      if (produced) {
        return block(
          produced.unsettled ? 'DUPLICATE_TASK_UNSETTLED' : 'TASK_ALREADY_DELIVERED',
          produced.unsettled
            ? `同一任务指纹的旧工位 ${shortId(attempt.sessionId)}「${entry.title}」已有未收尾产出（${produced.detail}）`
            : `同一任务指纹的旧工位 ${shortId(attempt.sessionId)}「${entry.title}」已有交付记录`,
          produced.unsettled
            ? '请用 followup_desk 让原工位收尾，或先 revoke_desk 撤销回收；禁止并行再开一个重复产出。'
            : '如确需重做同一任务，请显式传入新的 taskKey；否则请勿重复派发。',
          {
            duplicateOf: {
              sessionId: attempt.sessionId,
              title: entry.title,
              status: produced.unsettled ? 'unsettled' : 'delivered'
            }
          }
        );
      }
      if (this.store.isSessionStoppedByPm(meta, attempt.sessionId) && !this.store.isSessionRevoked(meta, attempt.sessionId)) {
        return block(
          'DUPLICATE_TASK_STOPPED',
          `同一任务指纹的旧工位 ${shortId(attempt.sessionId)}「${entry.title}」已被 stop_session 停止且尚无产出`,
          '可直接 followup_desk 续跑该工位，或先 revoke_desk 撤销后再重派。',
          { duplicateOf: { sessionId: attempt.sessionId, title: entry.title, status: 'stopped' } }
        );
      }
    }

    // No live and no produced attempt left: the last attempt ended without output, so classify why.
    const last = entry.attempts[entry.attempts.length - 1]!;
    const reason = last.failureReason;
    const failureClass = last.failureClass ?? classifyFailureReason(reason);
    // The redispatch cap is the strongest human gate: once reached, no reason class may unlock a re-dispatch.
    if (entry.redispatchCount >= MAX_TASK_REDISPATCHES && !input.confirmRedispatch) {
      return block(
        'REDISPATCH_LIMIT_REACHED',
        `该任务重派次数已达上限（${entry.redispatchCount}/${MAX_TASK_REDISPATCHES}）`,
        '请转人工确认；用户明确同意后重调 dispatch_desk 并传 confirmRedispatch=true。',
        { needsConfirmation: true }
      );
    }
    if (failureClass === 'self_healable' && !input.confirmRedispatch) {
      return block(
        'FAILURE_SELF_HEALABLE_NEEDS_HUMAN',
        `上一次失败原因属于可自愈类（${reason ?? '未知'}），不得自动重派`,
        '请转人工确认；用户明确同意后重调 dispatch_desk 并传 confirmRedispatch=true。',
        { needsConfirmation: true }
      );
    }
    if (failureClass === 'unknown' && !input.confirmRedispatch) {
      return block(
        'REDISPATCH_REASON_UNKNOWN',
        '上一次工位已结束且无产出，但结束原因未知，无法确认不可自愈',
        '请转人工确认；用户明确同意后重调 dispatch_desk 并传 confirmRedispatch=true。',
        { needsConfirmation: true }
      );
    }
    return {
      allowed: true,
      fingerprint,
      isRedispatch: true,
      redispatchCount: entry.redispatchCount,
      previousSessionId: last.sessionId,
      ...(reason ? { previousFailureReason: reason } : {})
    };
  }

  public recordDispatch(input: {
    readonly archiveId: string;
    readonly fingerprint: TaskFingerprint;
    readonly title: string;
    readonly mutationClass?: TaskMutationClass;
    readonly sessionId: string;
    readonly branch?: string;
    readonly artifactPaths?: readonly string[];
    readonly redispatchOf?: string;
    readonly redispatchReason?: string;
  }): void {
    this.store.recordTaskDispatchAttempt(input.archiveId, {
      fingerprint: input.fingerprint.key,
      title: input.title,
      ...(input.mutationClass ? { mutationClass: input.mutationClass } : {}),
      sessionId: input.sessionId,
      ...(input.branch ? { branch: input.branch } : {}),
      ...(input.artifactPaths && input.artifactPaths.length > 0 ? { artifactPaths: input.artifactPaths } : {}),
      ...(input.redispatchOf ? { redispatchOf: input.redispatchOf } : {}),
      ...(input.redispatchReason ? { redispatchReason: input.redispatchReason } : {})
    });
  }

  /** Record an anomaly / failure notification as a signal only (never a failure verdict on its own). */
  public recordFailureSignal(archiveId: string, sessionId: string, reason: string): void {
    this.store.recordTaskAttemptFailureSignal(archiveId, sessionId, reason, classifyFailureReason(reason));
  }

  public recordAttemptSettled(input: {
    readonly archiveId: string;
    readonly sessionId: string;
    readonly produced: boolean;
    readonly errored: boolean;
    readonly stillRunning: boolean;
    readonly branch?: string;
    readonly artifactPaths?: readonly string[];
  }): void {
    if (input.stillRunning) {
      // The session is still executing: an anomaly notice stays a signal and the attempt stays in flight.
      return;
    }
    this.store.recordTaskAttemptSettled(input.archiveId, input.sessionId, {
      outcome: input.produced ? 'produced' : input.errored ? 'failed' : 'ended_no_output',
      ...(input.branch ? { branch: input.branch } : {}),
      ...(input.artifactPaths && input.artifactPaths.length > 0 ? { artifactPaths: input.artifactPaths } : {})
    });
  }

  public recordAttemptRevoked(archiveId: string, sessionId: string): void {
    this.store.recordTaskAttemptRevoked(archiveId, sessionId);
  }

  private isAttemptLive(meta: PmMeta | null, attempt: TaskDispatchAttempt): boolean {
    const dispatched = meta?.dispatchedSessions ?? {};
    const visited = new Set<string>();
    let current: string | undefined = attempt.sessionId;
    for (let hop = 0; hop < 10 && current && !visited.has(current); hop += 1) {
      visited.add(current);
      if (this.hooks.isSessionLiveRunning(current) || dispatched[current]?.awaitingReport === true) {
        return true;
      }
      current = meta?.sessionLifecycles?.[current]?.handoffChildSessionId ?? undefined;
    }
    return false;
  }

  private async detectProduced(
    meta: PmMeta | null,
    wsPath: string,
    attempt: TaskDispatchAttempt
  ): Promise<{ readonly unsettled: boolean; readonly detail: string } | null> {
    const deliverables = (meta?.deliverables ?? []).filter((item) => item.sourceSessionId === attempt.sessionId);
    const artifactHits = (attempt.artifactPaths ?? []).filter((item) => this.artifactExists(meta, wsPath, item));
    let branchExists = false;
    let aheadCommits = 0;
    if (attempt.branch) {
      const state = await this.worktreeOrchestrator.inspectBranchStateForDispatchGateAsync(wsPath, attempt.branch);
      branchExists = state.exists;
      aheadCommits = state.aheadCommits;
    }
    const card = attempt.branch
      ? meta?.readyWorktrees.find((item) => item.branch === attempt.branch && item.status !== 'merged')
      : undefined;
    const produced =
      attempt.outcome === 'produced' ||
      deliverables.length > 0 ||
      artifactHits.length > 0 ||
      (branchExists && aheadCommits > 0) ||
      Boolean(card);
    if (!produced) return null;
    const unsettled = branchExists || artifactHits.length > 0 || Boolean(card);
    const detail = card
      ? `验收卡 ${card.branch} 仍为 ${card.status}`
      : branchExists
        ? `分支 ${attempt.branch} 仍存在（${aheadCommits} 个未合入提交）`
        : artifactHits.length > 0
          ? `产物 ${artifactHits[0]} 仍在`
          : '已记录交付物';
    return { unsettled, detail };
  }

  private findExistingArtifact(meta: PmMeta | null, wsPath: string, artifactPath: string): string | null {
    if (this.artifactExists(meta, wsPath, artifactPath)) return artifactPath;
    const normalized = normalizePathHint(artifactPath);
    const hit = (meta?.deliverables ?? []).find(
      (item) => normalizePathHint(item.displayPath) === normalized || normalizePathHint(item.fileName) === normalized
    );
    return hit ? hit.displayPath : null;
  }

  private artifactExists(meta: PmMeta | null, wsPath: string, artifactPath: string): boolean {
    const raw = artifactPath.trim();
    if (!raw || !wsPath) return false;
    const roots = [wsPath, ...(meta?.readyWorktrees ?? []).map((card) => card.worktreePath)];
    for (const root of roots) {
      if (!root) continue;
      const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
      const rel = path.relative(path.resolve(root), resolved);
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      if (fs.existsSync(resolved)) return true;
    }
    return false;
  }
}
