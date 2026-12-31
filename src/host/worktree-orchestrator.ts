import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildGitSubprocessEnv } from './git-env.js';
import type {
  WorktreeAcceptanceCard,
  WorktreeInfo,
  WorkspaceGitCapability
} from '../contracts/office-panel.schema.js';
import { cleanRealSessionTitle } from '../contracts/session-title.js';
import type { PmStore } from '../storage/pm-store.js';
import type {
  HostAgentsService,
  HostContext,
  HostSession,
  HostSessionControllerService,
  HostSessionProjectionsService,
  HostWorkingDirectoryService,
  HostWorktreesService
} from './dsh-types.js';

type MergePreflightStatus =
  | 'ready'
  | 'already_merged'
  | 'branch_missing'
  | 'zero_diff'
  | 'dirty_main'
  | 'conflict';

type MergeProofMethod =
  | 'ancestor_merge_commit'
  | 'ancestor_reflog'
  | 'ancestor_history'
  | 'head_commit'
  | 'patch_equivalent'
  | 'merge_log';

/** Why a merge attempt did not complete; agent-closable kinds are delegated to a merge closure agent. */
export type MergeBlockerKind =
  | 'inflight'
  | 'running'
  | 'branch_missing'
  | 'zero_diff'
  | 'conflict'
  | 'dirty_main'
  | 'worktree_dirty'
  | 'gate_failed'
  | 'unknown';

export interface MergePreflightResult {
  readonly ok: boolean;
  readonly status?: MergePreflightStatus;
  readonly baseBranch: string;
  readonly branch: string;
  readonly changedFiles: number;
  readonly aheadCommits?: number;
  readonly headCommit?: string;
  readonly baseCommit?: string;
  readonly mergedVia?: MergeProofMethod;
  readonly conflicts: number;
  readonly conflictFiles?: readonly string[];
  readonly dirtyMain: boolean;
  readonly dirtyBlockers?: readonly string[];
  readonly message: string;
}

export interface WorktreeGcReport {
  readonly cleanedMerged: readonly string[];
  readonly cleanedEmpty: readonly string[];
  readonly cleanedOrphans: readonly string[];
  readonly retried: readonly string[];
  readonly deferredRetry: readonly string[];
  readonly protectedDirty: readonly string[];
  readonly protectedUnmerged: readonly string[];
  /** Branches skipped because their owning session is frozen by `stop_session`. */
  readonly protectedPmStopped?: readonly string[];
  readonly syncedExternalMerges: readonly string[];
  readonly prunedStalePending?: readonly string[];
}

export type WorktreeIsolationResult =
  | {
      readonly ok: true;
      readonly reused: boolean;
      readonly branch: string;
      readonly path: string;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
      readonly hint: string;
    };

type WorktreeRevokeStatus =
  | 'no_worktree'
  | 'already_cleaned'
  | 'already_merged'
  | 'blocked_dirty'
  | 'blocked_unmerged'
  | 'blocked_occupied'
  | 'reclaimed'
  | 'failed';

export interface WorktreeRevokeOutcome {
  readonly status: WorktreeRevokeStatus;
  readonly hadWorktree: boolean;
  readonly branch: string | null;
  readonly worktreePath?: string;
  readonly worktreeRemoved: boolean;
  readonly branchDeleted: boolean;
  /** Commits on the branch that are not merged into the base branch. */
  readonly aheadCommits: number;
  /** Uncommitted/untracked entries observed in the Worktree. */
  readonly dirtyFiles: number;
  readonly dirtyPaths?: readonly string[];
  readonly code?: string;
  readonly reason?: string;
  readonly hint?: string;
}

interface ActiveWorktreeBinding {
  readonly path: string;
  readonly branch: string;
  readonly baseCommit?: string;
  readonly repositoryRoot?: string;
}

function isSubpathOrSame(parentDir: string, candidateDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidateDir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isRelativeBranchName(branch: string): boolean {
  return (
    branch.length > 0 &&
    !branch.startsWith('-') &&
    !branch.includes('\\') &&
    !branch.includes(':') &&
    branch.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
  );
}

function collectErrorChainText(err: unknown): { readonly codes: string[]; readonly messages: string[] } {
  const codes: string[] = [];
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (typeof cur === 'object') {
      const rec = cur as { readonly code?: unknown; readonly message?: unknown; readonly cause?: unknown };
      if (typeof rec.code === 'string' && rec.code) codes.push(rec.code);
      if (typeof rec.message === 'string' && rec.message) messages.push(rec.message);
      cur = rec.cause;
    } else {
      messages.push(String(cur));
      break;
    }
  }
  return { codes, messages };
}

/**
 * Detect DSH Desktop Windows `prepareDirectory` subprocess failures where `@deepseek-ai/dsh-experimental-worktree`
 * attempts to spawn bare `node` (or `node.cmd` without `DSH_DESKTOP_NODE_EXECUTABLE` / shell).
 * Real Git / host / session failures MUST return false so fail-closed classification stays intact.
 */
function isNodePrepareSubprocessError(err: unknown): boolean {
  const { codes, messages } = collectErrorChainText(err);
  const joined = messages.join('\n');
  const blockedCodes = new Set([
    'WORKTREE_NOT_A_CHECKOUT',
    'WORKTREE_ALREADY_EXISTS',
    'WORKTREE_HOST_UNSUPPORTED',
    'WORKTREE_SESSION_STARTED',
    'WORKTREE_INVALID_ARGUMENT',
    'WORKTREE_LOCKED'
  ]);
  if (codes.some((c) => blockedCodes.has(c))) return false;
  if (
    /not a git repository|ambiguous argument ['`"]?HEAD|bad revision|Needed a single revision|unborn|does not have any commits|valid object name|WORKTREE_HOST_UNSUPPORTED/i.test(
      joined
    )
  ) {
    return false;
  }
  if (codes.includes('SUBPROCESS_EXECUTABLE_NOT_FOUND')) return true;
  if (codes.includes('EFTYPE')) return true;
  if (
    /command\s+['`"]?node(?:\.exe|\.cmd)?['`"]?\s+was\s+not\s+found|spawn\s+.*node(?:\.exe|\.cmd)?|spawn\s+EFTYPE|node\.cmd|not a valid Win32 application/i.test(
      joined
    )
  ) {
    return true;
  }
  if (codes.includes('ENOENT') && /\bnode\b/i.test(joined)) return true;
  return false;
}

function classifyWorktreeFailure(err: unknown): { readonly code: string; readonly reason: string; readonly hint: string } {
  const rawCode =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const rawMsg = err instanceof Error ? err.message : String(err ?? 'Worktree 创建失败');

  if (
    rawCode === 'WORKTREE_NOT_A_CHECKOUT' ||
    /not a git repository|WORKTREE_NOT_A_CHECKOUT/i.test(rawMsg)
  ) {
    return {
      code: 'WORKTREE_NOT_A_GIT_REPO',
      reason: `当前工作区不是有效的 Git 仓库，无法创建独立 Worktree（${rawMsg}）`,
      hint: '请先初始化 Git 仓库并完成首个提交，或在「项目状态 → 偏好设置」将该工作区的并行隔离改为「共用（shared）」。'
    };
  }

  if (
    /ambiguous argument ['`"]?HEAD|bad revision|Needed a single revision|unborn|does not have any commits|valid object name/i.test(
      rawMsg
    )
  ) {
    return {
      code: 'WORKTREE_NO_INITIAL_COMMIT',
      reason: `仓库尚无初始提交（HEAD 无效），无法创建 Git Worktree（${rawMsg}）`,
      hint: '请先在主工作区完成首个 git commit，或在「项目状态 → 偏好设置」将该工作区的并行隔离临时改为「共用（shared）」。'
    };
  }

  if (rawCode === 'WORKTREE_HOST_UNSUPPORTED' || /WORKTREE_HOST_UNSUPPORTED/i.test(rawMsg)) {
    return {
      code: 'WORKTREE_HOST_UNSUPPORTED',
      reason: `当前会话运行在不支持本地 Worktree 的执行宿主机上（${rawMsg}）`,
      hint: '请切回本地执行环境，或将并行隔离偏好改为「共用（shared）」。'
    };
  }

  if (rawCode === 'WORKTREE_SESSION_STARTED' || /WORKTREE_SESSION_STARTED/i.test(rawMsg)) {
    return {
      code: 'WORKTREE_SESSION_STARTED',
      reason: `目标会话已启动且无法使用预创建请求补建 Worktree（${rawMsg}）`,
      hint: '请改用新建工位（dispatch_desk）开启独立 Worktree，或将并行隔离偏好改为「共用（shared）」。'
    };
  }

  return {
    code: rawCode || 'WORKTREE_CREATE_FAILED',
    reason: `Git Worktree 创建失败：${rawMsg}`,
    hint: '请排查仓库提交/分支或权限状态后重试，或在「项目状态 → 偏好设置」将该工作区的并行隔离改为「共用（shared）」。'
  };
}

interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

const DEFAULT_BASE_BRANCH_CACHE = new Map<string, { readonly branch: string; readonly at: number }>();
const DEFAULT_BASE_BRANCH_TTL_MS = 60_000;
const WORKTREE_INSPECT_TTL_MS = 15_000;
const GIT_CAPABILITY_TTL_MS = 15_000;
const DEFAULT_EMPTY_WORKTREE_COOLDOWN_MS = 5 * 60_000;
const WORKTREE_GC_TTL_MS = 30_000;

const MAX_CONCURRENT_GIT_PROCESSES = 6;
let activeGitProcesses = 0;
const gitProcessWaiters: Array<() => void> = [];

async function withGitSemaphore<T>(fn: () => Promise<T>): Promise<T> {
  if (activeGitProcesses >= MAX_CONCURRENT_GIT_PROCESSES) {
    await new Promise<void>((resolve) => {
      gitProcessWaiters.push(resolve);
    });
  }
  activeGitProcesses += 1;
  try {
    return await fn();
  } finally {
    activeGitProcesses = Math.max(0, activeGitProcesses - 1);
    const next = gitProcessWaiters.shift();
    if (next) next();
  }
}

function execGitQueued(
  cwd: string,
  args: string[],
  timeoutMs: number,
  trimStdout: boolean
): Promise<GitExecResult> {
  return withGitSemaphore(
    () =>
      new Promise<GitExecResult>((resolve) => {
        execFile(
          'git',
          args,
          {
            cwd,
            encoding: 'utf8',
            timeout: timeoutMs,
            windowsHide: true,
            // Read-only queries should never take the optional index lock; write
            // commands still take the locks they require. Also ensure verified Node
            // runtime bin dir is on PATH so repository Git hooks (`#!/usr/bin/env node`) work.
            env: buildGitSubprocessEnv({ optionalLocks: true })
          },
          (err, stdout, stderr) => {
            const outStr = trimStdout ? String(stdout ?? '').trim() : String(stdout ?? '');
            if (!err) {
              resolve({ ok: true, stdout: outStr, stderr: '' });
              return;
            }
            const e = err as { message?: string };
            resolve({
              ok: false,
              stdout: outStr,
              stderr: String(stderr || e.message || 'git failed').trim()
            });
          }
        );
      })
  );
}

function runGitSafeAsync(cwd: string, args: string[], timeoutMs = 8000): Promise<GitExecResult> {
  return execGitQueued(cwd, args, timeoutMs, true);
}

function runGitRawAsync(cwd: string, args: string[], timeoutMs = 8000): Promise<GitExecResult> {
  return execGitQueued(cwd, args, timeoutMs, false);
}

interface MergeRollbackResult {
  readonly state: 'aborted' | 'not_needed' | 'abort_failed';
  readonly abortError?: string;
}

function compactGitDetail(raw: string, maxLen = 400): string {
  const cleaned = raw.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'git merge 返回非零退出码';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

/** True when a failed `git merge` output shows a repository Git hook (commit/merge gate) blocked the merge. */
function isMergeHookBlocked(mergeOutput: string): boolean {
  const hookMissingNode =
    /\/usr\/bin\/env:\s*['‘"]?node['’"]?:\s*No such file or directory/i.test(mergeOutput) ||
    /\bnode(?:\.exe)?\b[^\n]*(?:command not found|not found|not recognized as an internal or external command)/i.test(
      mergeOutput
    );
  return (
    hookMissingNode ||
    /Not committing merge;\s*use ['"]?git commit['"]? to complete the merge/i.test(mergeOutput) ||
    /\b(?:pre-merge-commit|prepare-commit-msg|commit-msg|pre-commit|lefthook|husky)\b/i.test(mergeOutput) ||
    /hook declined/i.test(mergeOutput)
  );
}

function formatMergeFailureMessage(params: {
  readonly mergeOutput: string;
  readonly mergeConflicted: boolean;
  readonly conflictFiles: readonly string[];
  readonly rollback: MergeRollbackResult;
}): string {
  const { mergeOutput, mergeConflicted, conflictFiles, rollback } = params;
  const detail = compactGitDetail(mergeOutput);
  const hookMissingNode =
    /\/usr\/bin\/env:\s*['‘"]?node['’"]?:\s*No such file or directory/i.test(mergeOutput) ||
    /\bnode(?:\.exe)?\b[^\n]*(?:command not found|not found|not recognized as an internal or external command)/i.test(
      mergeOutput
    );
  const hookBlocked = isMergeHookBlocked(mergeOutput);

  if (mergeConflicted) {
    const preview = formatPathPreview(conflictFiles);
    const conflictDesc = preview ? `合并发生代码冲突（${preview}）` : '合并发生代码冲突';
    if (rollback.state === 'aborted') {
      return `${conflictDesc}，已自动回滚并清理未完成合并`;
    }
    if (rollback.state === 'not_needed') {
      return `${conflictDesc}，主分支未变更`;
    }
    return `${conflictDesc}，且自动回滚未能清理未完成合并（仓库仍停留在 MERGE_HEAD，已保留现场避免丢失改动；回滚报错：${compactGitDetail(rollback.abortError ?? '', 200)}）。请检查工作区改动后手动执行 git merge --abort 清理。`;
  }

  if (hookMissingNode) {
    if (rollback.state === 'aborted') {
      return `合并被仓库 Git hook 阻断（hook 环境找不到 node）；已自动回滚并清理未完成合并，请检查仓库 hook 的 Node 环境配置后重试。（原始报错：${detail}）`;
    }
    if (rollback.state === 'not_needed') {
      return `合并被仓库 Git hook 阻断（hook 环境找不到 node），主分支未变更，请检查仓库 hook 的 Node 环境配置后重试。（原始报错：${detail}）`;
    }
    return `合并被仓库 Git hook 阻断（hook 环境找不到 node），且自动回滚未能清理未完成合并（仓库仍停留在 MERGE_HEAD，已保留现场避免丢失改动；回滚报错：${compactGitDetail(rollback.abortError ?? '', 200)}）。请检查工作区未提交改动后手动执行 git merge --abort 清理。（原始报错：${detail}）`;
  }

  if (hookBlocked) {
    if (rollback.state === 'aborted') {
      return `合并被仓库 Git hook 阻断；已自动回滚并清理未完成合并，请修复 hook 校验问题后重试。（原始报错：${detail}）`;
    }
    if (rollback.state === 'not_needed') {
      return `合并被仓库 Git hook 阻断，主分支未变更，请修复 hook 校验问题后重试。（原始报错：${detail}）`;
    }
    return `合并被仓库 Git hook 阻断，且自动回滚未能清理未完成合并（仓库仍停留在 MERGE_HEAD，已保留现场避免丢失改动；回滚报错：${compactGitDetail(rollback.abortError ?? '', 200)}）。请检查工作区改动后手动执行 git merge --abort 清理。（原始报错：${detail}）`;
  }

  if (rollback.state === 'aborted') {
    return `合并失败并已自动回滚：${detail}`;
  }
  if (rollback.state === 'not_needed') {
    return `合并失败（主分支未变更）：${detail}`;
  }
  return `合并失败且自动回滚未能清理未完成合并（仓库仍停留在 MERGE_HEAD，已保留现场避免丢失改动；回滚报错：${compactGitDetail(rollback.abortError ?? '', 200)}）。请检查工作区改动后手动执行 git merge --abort 清理。（原始报错：${detail}）`;
}

function normalizeGitRelPath(relPath: string): string {
  const unified = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return process.platform === 'win32' ? unified.toLowerCase() : unified;
}

interface ParsedPorcelainStatus {
  readonly trackedDirty: readonly string[];
  readonly untrackedFiles: readonly string[];
}

function parsePorcelainStatusZ(rawStdout: string): ParsedPorcelainStatus {
  const trackedDirty: string[] = [];
  const untrackedFiles: string[] = [];
  if (!rawStdout) return { trackedDirty, untrackedFiles };
  const tokens = rawStdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 3) continue;
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    if (!filePath) continue;
    if (xy === '!!') continue;
    if (xy === '??') {
      untrackedFiles.push(filePath);
      continue;
    }
    trackedDirty.push(filePath);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      // Rename/copy entries emit a second NUL-delimited source path token.
      i += 1;
    }
  }
  return { trackedDirty, untrackedFiles };
}

function hasGitMarkerInAncestors(startDir: string): boolean {
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function formatPathPreview(paths: readonly string[], maxShow = 5): string {
  if (paths.length === 0) return '';
  const shown = paths.slice(0, maxShow).join('、');
  return paths.length > maxShow ? `${shown} 等共 ${paths.length} 个文件` : shown;
}

/** Extract conflicted paths from `git merge-tree --write-tree` output. */
function extractConflictFiles(output: string): string[] {
  const files = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const stage = /^[0-7]{6} [0-9a-f]{40} [123]\t(.+)$/.exec(line);
    if (stage?.[1]) {
      files.add(stage[1]);
      continue;
    }
    const conflict = /^CONFLICT \([^)]*\): Merge conflict in (.+)$/.exec(line);
    if (conflict?.[1]) files.add(conflict[1]);
  }
  return [...files];
}

async function detectDefaultBaseBranchAsync(repoRoot: string): Promise<string> {
  const key = path.resolve(repoRoot);
  const cached = DEFAULT_BASE_BRANCH_CACHE.get(key);
  if (cached && Date.now() - cached.at < DEFAULT_BASE_BRANCH_TTL_MS) {
    return cached.branch;
  }
  for (const candidate of ['main', 'master']) {
    const check = await runGitSafeAsync(repoRoot, ['rev-parse', '--verify', candidate], 3000);
    if (check.ok) {
      DEFAULT_BASE_BRANCH_CACHE.set(key, { branch: candidate, at: Date.now() });
      return candidate;
    }
  }
  const cur = await runGitSafeAsync(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000);
  const resolved = cur.ok && cur.stdout ? cur.stdout : 'main';
  DEFAULT_BASE_BRANCH_CACHE.set(key, { branch: resolved, at: Date.now() });
  return resolved;
}

interface SnapshotWorktreeCacheEntry {
  readonly value: WorktreeInfo | undefined;
  readonly refreshedAt: number;
  readonly key: string;
}

interface BindingCheckResult {
  readonly mergedOrGone: boolean;
  readonly provenMerged?: boolean;
  readonly statusStdout?: string;
  readonly baseBranch?: string;
}

function parseGitWorktreeList(porcelain: string): Array<{ readonly path: string; readonly branch: string | null }> {
  const entries: Array<{ path: string; branch: string | null }> = [];
  let curPath: string | null = null;
  let curBranch: string | null = null;

  const flush = () => {
    if (curPath) {
      entries.push({ path: path.resolve(curPath), branch: curBranch });
    }
    curPath = null;
    curBranch = null;
  };

  for (const rawLine of porcelain.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      curPath = line.slice('worktree '.length).trim();
    } else if (line.startsWith('branch refs/heads/')) {
      curBranch = line.slice('branch refs/heads/'.length).trim();
    }
  }
  flush();
  return entries;
}

function isInsideDir(candidatePath: string, parentDir: string): boolean {
  const normCandidate = path.resolve(candidatePath);
  const normParent = path.resolve(parentDir);
  if (process.platform === 'win32') {
    const a = normCandidate.toLowerCase();
    const b = normParent.toLowerCase();
    return a.startsWith(`${b}${path.sep}`) || a.startsWith(`${b}/`);
  }
  return normCandidate.startsWith(`${normParent}${path.sep}`);
}

function normalizeFsPath(candidatePath: string): string {
  const resolved = path.resolve(candidatePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when a running session's cwd/path is the worktree root or a subdirectory of it. */
function pathTouchesWorktree(candidatePath: string, worktreePath: string): boolean {
  const candidate = normalizeFsPath(candidatePath);
  const worktree = normalizeFsPath(worktreePath);
  return candidate === worktree || isInsideDir(candidate, worktree);
}

function anyBusyPathOccupies(paths: ReadonlySet<string>, worktreePath: string | undefined): boolean {
  if (!worktreePath) return false;
  for (const candidate of paths) {
    if (pathTouchesWorktree(candidate, worktreePath)) return true;
  }
  return false;
}

const RECONCILE_TTL_MS = 4000;

interface PendingWorktreeCleanupEntry {
  readonly repoRoot: string;
  readonly worktreePath?: string;
  readonly branch: string;
  readonly forceBranchDelete?: boolean;
  readonly enqueuedAt: number;
  attempts: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isMergeSubjectReferencingBranch(subject: string, branch: string): boolean {
  if (!subject || !branch) return false;
  const pattern = new RegExp(`(?:^|[\\s'"\`(:])${escapeRegExp(branch)}(?:$|[\\s'"\`):,;，。])`);
  return pattern.test(subject);
}

export class WorktreeOrchestrator {
  private readonly boundWorktrees = new Map<string, ActiveWorktreeBinding>();
  private readonly lastReconcileAt = new Map<string, number>();
  private readonly reconcileInflight = new Map<string, Promise<number>>();
  private readonly snapshotWorktreeCache = new Map<string, SnapshotWorktreeCacheEntry>();
  private readonly snapshotRefreshInflight = new Map<string, Promise<WorktreeInfo | undefined>>();
  private readonly snapshotCacheGen = new Map<string, number>();
  private readonly repoCacheGen = new Map<string, number>();
  private readonly gitCapabilityCache = new Map<string, { capability: WorkspaceGitCapability; at: number }>();
  private readonly gitCapabilityInflight = new Map<string, Promise<WorkspaceGitCapability>>();
  private readonly mergeInflightBranches = new Map<string, Set<string>>();
  private readonly mergeQueues = new Map<string, Promise<unknown>>();
  private readonly pendingCleanupQueue = new Map<string, PendingWorktreeCleanupEntry>();
  private readonly gcInflight = new Map<string, Promise<WorktreeGcReport>>();
  private readonly lastGcAt = new Map<string, number>();
  private globalCacheGen = 0;
  private externalMergeHandler?: (archiveId: string, sessionId: string, branch: string) => void;

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore
  ) {}

  public setExternalMergeHandler(
    handler: (archiveId: string, sessionId: string, branch: string) => void
  ): void {
    this.externalMergeHandler = handler;
  }

  private notifyExternalBranchMerged(
    archiveId: string | undefined,
    branch: string,
    explicitSessionId?: string
  ): void {
    if (!archiveId || !branch || !this.externalMergeHandler) return;
    const notified = new Set<string>();
    const emit = (sid: string | undefined) => {
      if (!sid || notified.has(sid)) return;
      notified.add(sid);
      try {
        this.externalMergeHandler?.(archiveId, sid, branch);
      } catch {
        // non-fatal callback
      }
    };
    emit(explicitSessionId);
    for (const [sid, binding] of this.boundWorktrees.entries()) {
      if (binding.branch === branch) emit(sid);
    }
  }

  public async detectSettledExternalMergeAsync(
    session: HostSession,
    repoRoot: string,
    archiveId: string
  ): Promise<string | undefined> {
    if (!repoRoot || !fs.existsSync(repoRoot)) return undefined;
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    const st = worktrees?.sessionState(session);
    const fromState = st?.created ?? st?.entered;
    const bound = this.boundWorktrees.get(session.id);
    const branch = bound?.branch ?? fromState?.branch;
    if (!branch) return undefined;
    const meta = this.store.getMetaByArchiveId(archiveId);
    const card = meta?.readyWorktrees.find((c) => c.branch === branch || c.sourceSessionId === session.id);
    const baseBranch = card?.baseBranch || (await detectDefaultBaseBranchAsync(repoRoot));
    const proof = await this.inspectBranchMergeProofAsync(repoRoot, branch, baseBranch, card);
    if (!proof.alreadyMerged) return undefined;
    this.notifyExternalBranchMerged(archiveId, branch, session.id);
    if (this.boundWorktrees.get(session.id)?.branch === branch) {
      this.boundWorktrees.delete(session.id);
    }
    return branch;
  }

  public async probeWorkspaceGitCapabilityAsync(
    workspacePath: string,
    opts?: { readonly force?: boolean }
  ): Promise<WorkspaceGitCapability> {
    if (!workspacePath || !fs.existsSync(workspacePath)) return 'non_git';
    const key = normalizeFsPath(workspacePath);
    const cached = this.gitCapabilityCache.get(key);
    const now = Date.now();
    if (!opts?.force && cached && now - cached.at < GIT_CAPABILITY_TTL_MS) {
      return cached.capability;
    }
    const inflight = this.gitCapabilityInflight.get(key);
    if (inflight) return inflight;

    const job = (async (): Promise<WorkspaceGitCapability> => {
      if (!hasGitMarkerInAncestors(workspacePath)) {
        this.gitCapabilityCache.set(key, { capability: 'non_git', at: Date.now() });
        return 'non_git';
      }
      const insideRes = await runGitSafeAsync(workspacePath, ['rev-parse', '--is-inside-work-tree'], 3000);
      if (!insideRes.ok || insideRes.stdout !== 'true') {
        this.gitCapabilityCache.set(key, { capability: 'non_git', at: Date.now() });
        return 'non_git';
      }
      const headRes = await runGitSafeAsync(
        workspacePath,
        ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'],
        3000
      );
      const capability: WorkspaceGitCapability = headRes.ok && headRes.stdout ? 'git_ready' : 'git_empty';
      this.gitCapabilityCache.set(key, { capability, at: Date.now() });
      return capability;
    })().finally(() => {
      if (this.gitCapabilityInflight.get(key) === job) {
        this.gitCapabilityInflight.delete(key);
      }
    });

    this.gitCapabilityInflight.set(key, job);
    return job;
  }

  public getCachedWorkspaceGitCapability(
    workspacePath: string,
    onRefreshed?: () => void
  ): WorkspaceGitCapability | undefined {
    if (!workspacePath) return 'non_git';
    const key = normalizeFsPath(workspacePath);
    const cached = this.gitCapabilityCache.get(key);
    if (cached && Date.now() - cached.at < GIT_CAPABILITY_TTL_MS) {
      return cached.capability;
    }
    if (!fs.existsSync(workspacePath) || !hasGitMarkerInAncestors(workspacePath)) {
      this.gitCapabilityCache.set(key, { capability: 'non_git', at: Date.now() });
      return 'non_git';
    }
    if (!this.gitCapabilityInflight.has(key)) {
      const prev = cached?.capability;
      void this.probeWorkspaceGitCapabilityAsync(workspacePath)
        .then((next) => {
          if (next !== prev) onRefreshed?.();
        })
        .catch(() => undefined);
    }
    return cached?.capability;
  }

  public findSessionIdForBranch(branch: string): string | undefined {
    if (!branch) return undefined;
    for (const [sid, binding] of this.boundWorktrees.entries()) {
      if (binding.branch === branch) return sid;
    }
    const agents = this.ctx.get<HostAgentsService>('agents');
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    if (agents && typeof agents.list === 'function' && worktrees?.sessionState) {
      try {
        for (const agent of agents.list() ?? []) {
          const sid = agent?.session?.id;
          if (!sid) continue;
          const st = worktrees.sessionState(agent.session);
          const b = st?.entered?.branch ?? st?.created?.branch;
          if (b === branch) return sid;
        }
      } catch {
        // ignore
      }
    }
    return undefined;
  }

  public async bindExistingWorktreeToSession(
    sessionId: string,
    worktreePath: string,
    branch: string,
    repoRoot: string,
    signal: AbortSignal
  ): Promise<WorktreeIsolationResult> {
    if (!worktreePath || !fs.existsSync(worktreePath)) {
      return {
        ok: false,
        code: 'WORKTREE_PATH_MISSING',
        reason: `目标 Worktree 目录不存在：${worktreePath}`,
        hint: '请检查分支状态后重试或手动在主仓库处理冲突。'
      };
    }
    const agents = this.ctx.get<HostAgentsService>('agents');
    const liveAgent = agents?.get?.(sessionId);
    if (!liveAgent) {
      return {
        ok: false,
        code: 'WORKTREE_AGENT_UNAVAILABLE',
        reason: `无法解析会话 ${sessionId} 的活跃实例，无法绑定既有 Worktree`,
        hint: '请重试或手动打开对应 Worktree 会话处理冲突。'
      };
    }
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    let enteredPath: string | null = null;
    let enteredBranch = branch;
    if (worktrees && typeof worktrees.enter === 'function') {
      try {
        const entered = await worktrees.enter(liveAgent, { name: branch }, signal);
        if (entered?.path) {
          enteredPath = entered.path;
          enteredBranch = entered.branch || branch;
        }
      } catch {
        // Fall back to workingDirectory.set below.
      }
    }
    if (!enteredPath) {
      const wdSvc = this.ctx.get<HostWorkingDirectoryService>('workingDirectory');
      if (wdSvc && typeof wdSvc.set === 'function') {
        try {
          const moved = await wdSvc.set(liveAgent, worktreePath, signal);
          if (moved) enteredPath = moved;
        } catch {
          // handled below
        }
      }
    }
    if (!enteredPath) {
      return {
        ok: false,
        code: 'WORKTREE_ENTER_FAILED',
        reason: `无法将解冲突会话切入 Worktree（${worktreePath}）`,
        hint: '请重载插件后重试，或在原工位会话中直接执行解冲突。'
      };
    }
    this.boundWorktrees.set(sessionId, {
      path: enteredPath,
      branch: enteredBranch,
      repositoryRoot: repoRoot
    });
    this.invalidateSessionWorktreeCache(sessionId);
    return {
      ok: true,
      reused: true,
      branch: enteredBranch,
      path: enteredPath
    };
  }

  private getSessionCacheVersion(sessionId: string, repoRoot?: string): string {
    const repoGen = repoRoot ? this.repoCacheGen.get(normalizeFsPath(path.resolve(repoRoot))) ?? 0 : 0;
    return `${this.globalCacheGen}:${repoGen}:${this.snapshotCacheGen.get(sessionId) ?? 0}`;
  }

  public invalidateSessionWorktreeCache(sessionId?: string): void {
    if (sessionId) {
      this.snapshotWorktreeCache.delete(sessionId);
      this.snapshotCacheGen.set(sessionId, (this.snapshotCacheGen.get(sessionId) ?? 0) + 1);
      return;
    }
    this.snapshotWorktreeCache.clear();
    this.globalCacheGen += 1;
  }

  public invalidateRepoWorktreeCache(repoRoot?: string): void {
    const cleanRoot = repoRoot?.trim();
    if (!cleanRoot) {
      this.invalidateSessionWorktreeCache();
      return;
    }
    const normTarget = normalizeFsPath(path.resolve(cleanRoot));
    this.repoCacheGen.set(normTarget, (this.repoCacheGen.get(normTarget) ?? 0) + 1);
    for (const [sid, entry] of this.snapshotWorktreeCache.entries()) {
      const sepIdx = entry.key.indexOf('|');
      const entryRoot = sepIdx >= 0 ? entry.key.slice(0, sepIdx) : entry.key;
      if (normalizeFsPath(entryRoot) === normTarget) {
        this.snapshotWorktreeCache.delete(sid);
        this.snapshotCacheGen.set(sid, (this.snapshotCacheGen.get(sid) ?? 0) + 1);
      }
    }
  }

  private buildSnapshotCacheKey(
    session: HostSession,
    repoRoot: string,
    archiveId?: string
  ): string {
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    const wd = this.ctx.get<HostWorkingDirectoryService>('workingDirectory')?.get?.(session) ?? '';
    const st = worktrees?.sessionState?.(session);
    const fromState = st?.created ?? st?.entered;
    const bound = this.boundWorktrees.get(session.id);
    const mergedList = archiveId
      ? (this.store.getMetaByArchiveId(archiveId)?.readyWorktrees ?? [])
          .filter((rw) => rw.status === 'merged')
          .map((rw) => rw.branch)
          .sort()
          .join(',')
      : '';
    return [
      path.resolve(repoRoot || '.'),
      wd,
      fromState?.branch ?? '',
      fromState?.path ?? '',
      bound?.branch ?? '',
      bound?.path ?? '',
      mergedList
    ].join('|');
  }

  private resolveFastFallbackWorktree(
    session: HostSession,
    repoRoot: string,
    archiveId?: string
  ): WorktreeInfo | undefined {
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    const wd = this.ctx.get<HostWorkingDirectoryService>('workingDirectory')?.get?.(session);
    const st = worktrees?.sessionState?.(session);
    const fromState = st?.created ?? st?.entered;
    const bound = this.boundWorktrees.get(session.id);

    const candidate: ActiveWorktreeBinding | undefined =
      fromState && fromState.branch && fromState.path
        ? {
            path: fromState.path,
            branch: fromState.branch,
            repositoryRoot: fromState.repositoryRoot
          }
        : bound;
    if (!candidate || !candidate.branch || !candidate.path) return undefined;
    if (wd && !isSubpathOrSame(candidate.path, wd)) return undefined;
    if (archiveId) {
      const meta = this.store.getMetaByArchiveId(archiveId);
      if (meta?.readyWorktrees.some((rw) => rw.branch === candidate.branch && rw.status === 'merged')) {
        return undefined;
      }
    }

    const baseKey = path.resolve(candidate.repositoryRoot ?? repoRoot);
    const baseBranch = DEFAULT_BASE_BRANCH_CACHE.get(baseKey)?.branch ?? 'main';
    return {
      branch: candidate.branch,
      path: candidate.path,
      baseBranch,
      changedFiles: 0,
      conflicts: 0,
      testsPassed: true,
      waitingMerge: false
    };
  }

  private async isBindingMergedOrGoneAsync(
    binding: ActiveWorktreeBinding,
    repoRoot: string,
    archiveId?: string
  ): Promise<BindingCheckResult> {
    if (!binding.path || !fs.existsSync(binding.path)) {
      return { mergedOrGone: true };
    }

    if (archiveId) {
      const meta = this.store.getMetaByArchiveId(archiveId);
      if (meta?.readyWorktrees.some((rw) => rw.branch === binding.branch && rw.status === 'merged')) {
        return { mergedOrGone: true, provenMerged: true };
      }
    }

    const effectiveRoot = binding.repositoryRoot || repoRoot;
    if (!effectiveRoot || !fs.existsSync(effectiveRoot)) {
      return { mergedOrGone: false };
    }

    const [tipRes, baseBranch] = await Promise.all([
      runGitSafeAsync(effectiveRoot, ['rev-parse', '--verify', `refs/heads/${binding.branch}`], 3000),
      detectDefaultBaseBranchAsync(effectiveRoot)
    ]);
    if (!tipRes.ok || !tipRes.stdout) {
      return { mergedOrGone: true };
    }

    // Check Git ancestry to detect branches already merged into main/master.
    // A freshly created worktree with 0 commits shares HEAD with main and MUST still be reusable,
    // so we require either (a) branch tip advanced past recorded baseCommit and is now an ancestor of baseBranch,
    // or (b) branch tip appears as a non-first parent of a merge commit on baseBranch (survives plugin reloads).
    const ancRes = await runGitSafeAsync(
      effectiveRoot,
      ['merge-base', '--is-ancestor', tipRes.stdout, baseBranch],
      3000
    );
    if (ancRes.ok) {
      const dirtyRes = await runGitSafeAsync(binding.path, ['status', '--porcelain'], 3000);
      if (dirtyRes.ok && dirtyRes.stdout.length === 0) {
        if (binding.baseCommit && tipRes.stdout !== binding.baseCommit) {
          return { mergedOrGone: true, provenMerged: true };
        }
        const mergesRes = await runGitSafeAsync(
          effectiveRoot,
          ['rev-list', '--merges', '--parents', '-n', '50', baseBranch],
          3000
        );
        if (mergesRes.ok && mergesRes.stdout) {
          for (const line of mergesRes.stdout.split(/\r?\n/)) {
            const parts = line.trim().split(/\s+/);
            if (parts.length >= 3 && parts.slice(2).includes(tipRes.stdout)) {
              return { mergedOrGone: true, provenMerged: true };
            }
          }
        }
        return { mergedOrGone: false, statusStdout: '', baseBranch };
      }
      if (dirtyRes.ok) {
        return { mergedOrGone: false, statusStdout: dirtyRes.stdout, baseBranch };
      }
    }

    return { mergedOrGone: false, baseBranch };
  }

  private async resolveActiveBindingAsync(
    session: HostSession,
    repoRoot?: string,
    archiveId?: string
  ): Promise<{ readonly binding: ActiveWorktreeBinding; readonly statusStdout?: string; readonly baseBranch?: string } | undefined> {
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    const wd = this.ctx.get<HostWorkingDirectoryService>('workingDirectory')?.get?.(session);
    const rejectedBranches = new Set<string>();

    const acceptCandidate = async (
      candidate: ActiveWorktreeBinding | undefined
    ): Promise<{ readonly binding: ActiveWorktreeBinding; readonly statusStdout?: string; readonly baseBranch?: string } | undefined> => {
      if (!candidate || !candidate.branch || !candidate.path) return undefined;
      if (rejectedBranches.has(candidate.branch)) return undefined;
      if (wd && !isSubpathOrSame(candidate.path, wd)) return undefined;
      if (repoRoot) {
        const check = await this.isBindingMergedOrGoneAsync(candidate, repoRoot, archiveId);
        if (check.mergedOrGone) {
          if (check.provenMerged) {
            this.notifyExternalBranchMerged(archiveId, candidate.branch, session.id);
          }
          rejectedBranches.add(candidate.branch);
          if (this.boundWorktrees.get(session.id)?.branch === candidate.branch) {
            this.boundWorktrees.delete(session.id);
          }
          return undefined;
        }
        return {
          binding: candidate,
          ...(check.statusStdout !== undefined ? { statusStdout: check.statusStdout } : {}),
          ...(check.baseBranch !== undefined ? { baseBranch: check.baseBranch } : {})
        };
      }
      if (!fs.existsSync(candidate.path)) {
        return undefined;
      }
      return { binding: candidate };
    };

    const st = worktrees?.sessionState(session);
    const fromState = st?.created ?? st?.entered;
    if (fromState && fromState.branch && fromState.path) {
      const matched = await acceptCandidate({
        path: fromState.path,
        branch: fromState.branch,
        baseCommit: 'baseCommit' in fromState && typeof fromState.baseCommit === 'string' ? fromState.baseCommit : undefined,
        repositoryRoot: fromState.repositoryRoot
      });
      if (matched) return matched;
    }

    const projSvc = this.ctx.get<HostSessionProjectionsService>('sessionProjections');
    if (projSvc && typeof projSvc.getProjections === 'function') {
      try {
        const res = projSvc.getProjections(session, ['worktree']);
        if ('values' in res && Array.isArray(res.values?.['worktree'])) {
          const items = res.values['worktree'] as readonly {
            readonly worktree?: {
              readonly path?: string;
              readonly branch?: string;
              readonly baseCommit?: string;
              readonly repositoryRoot?: string;
            };
          }[];
          for (let i = items.length - 1; i >= 0; i -= 1) {
            const wt = items[i]?.worktree;
            if (!wt?.branch || !wt?.path) continue;
            const matched = await acceptCandidate({
              path: wt.path,
              branch: wt.branch,
              baseCommit: wt.baseCommit,
              repositoryRoot: wt.repositoryRoot
            });
            if (matched) return matched;
          }
        }
      } catch {
        // ignore optional projection errors
      }
    }

    const cached = this.boundWorktrees.get(session.id);
    if (cached) {
      const matched = await acceptCandidate(cached);
      if (matched) return matched;
      this.boundWorktrees.delete(session.id);
    }

    // Reload resilience: if a session entered a worktree via `worktrees.enter` (whose record isn't exposed on
    // `sessionState.created` or the wire projection), recover its binding from its active workingDirectory.
    if (wd && repoRoot && fs.existsSync(wd) && path.resolve(wd) !== path.resolve(repoRoot)) {
      const poolPath = path.join(repoRoot, '.agents', 'worktrees');
      let isWorktreeDir = isSubpathOrSame(poolPath, wd);
      if (!isWorktreeDir) {
        try {
          isWorktreeDir = fs.statSync(path.join(wd, '.git')).isFile();
        } catch {
          isWorktreeDir = false;
        }
      }
      if (isWorktreeDir) {
        const [topRes, branchRes] = await Promise.all([
          runGitSafeAsync(wd, ['rev-parse', '--show-toplevel'], 3000),
          runGitSafeAsync(wd, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000)
        ]);
        if (
          topRes.ok &&
          topRes.stdout &&
          branchRes.ok &&
          branchRes.stdout &&
          branchRes.stdout !== 'HEAD' &&
          path.resolve(topRes.stdout) !== path.resolve(repoRoot)
        ) {
          const recovered: ActiveWorktreeBinding = {
            path: path.resolve(topRes.stdout),
            branch: branchRes.stdout,
            repositoryRoot: repoRoot
          };
          const matched = await acceptCandidate(recovered);
          if (matched) {
            this.boundWorktrees.set(session.id, matched.binding);
            return matched;
          }
        }
      }
    }

    return undefined;
  }

  public async inspectSessionWorktreeAsync(
    session: HostSession | undefined,
    repoRoot: string,
    archiveId?: string
  ): Promise<WorktreeInfo | undefined> {
    if (!session) return undefined;
    const versionBefore = this.getSessionCacheVersion(session.id, repoRoot);
    const key = this.buildSnapshotCacheKey(session, repoRoot, archiveId);
    const resolved = await this.resolveActiveBindingAsync(session, repoRoot, archiveId);
    let info: WorktreeInfo | undefined;

    if (resolved && resolved.binding.branch) {
      const active = resolved.binding;
      const baseBranch =
        resolved.baseBranch ?? (await detectDefaultBaseBranchAsync(active.repositoryRoot ?? repoRoot));
      const [diffRes, statusOut] = await Promise.all([
        runGitSafeAsync(active.path, ['diff', '--name-only', `${baseBranch}...HEAD`], 3000),
        resolved.statusStdout !== undefined
          ? Promise.resolve(resolved.statusStdout)
          : runGitSafeAsync(active.path, ['status', '--porcelain'], 3000).then((r) => (r.ok ? r.stdout : ''))
      ]);
      const committedFiles = diffRes.ok && diffRes.stdout ? diffRes.stdout.split(/\r?\n/).filter(Boolean).length : 0;
      const dirtyFiles = statusOut ? statusOut.split(/\r?\n/).filter(Boolean).length : 0;

      info = {
        branch: active.branch,
        path: active.path,
        baseBranch,
        changedFiles: Math.max(committedFiles, dirtyFiles),
        committedFiles,
        dirtyFiles,
        conflicts: 0,
        testsPassed: true,
        waitingMerge: false
      };
    }

    if (this.getSessionCacheVersion(session.id, repoRoot) === versionBefore) {
      this.snapshotWorktreeCache.set(session.id, {
        value: info,
        refreshedAt: Date.now(),
        key
      });
    }
    return info;
  }

  /**
   * Snapshot of worktrees currently occupied by running sessions. Matching is
   * by worktree path, current branch, and session id so a stale branch label
   * (e.g. a temporary worktree branch recorded against a session that edits an
   * older worktree) cannot let a merge card surface mid-flight.
   */
  public collectRunningWorktreeState(
    repoRoot: string,
    archiveId?: string
  ): {
    readonly branches: ReadonlySet<string>;
    readonly paths: ReadonlySet<string>;
    readonly sessionIds: ReadonlySet<string>;
    readonly sessionActiveBranches: ReadonlyMap<string, string>;
    readonly sessionActivePaths: ReadonlyMap<string, string>;
  } {
    const branches = new Set<string>();
    const paths = new Set<string>();
    const sessionIds = new Set<string>();
    const sessionActiveBranches = new Map<string, string>();
    const sessionActivePaths = new Map<string, string>();
    const agents = this.ctx.get<HostAgentsService>('agents');
    const workingDirectory = this.ctx.get<HostWorkingDirectoryService>('workingDirectory');
    if (!agents || typeof agents.list !== 'function') {
      return { branches, paths, sessionIds, sessionActiveBranches, sessionActivePaths };
    }
    let list: ReturnType<HostAgentsService['list']> = [];
    try {
      list = agents.list() ?? [];
    } catch {
      return { branches, paths, sessionIds, sessionActiveBranches, sessionActivePaths };
    }
    for (const agent of list) {
      if (agent?.status !== 'running' && agent?.status !== 'confirm' && agent?.status !== 'paused') continue;
      const session = agent.session;
      if (!session?.id) continue;
      if (
        session.header?.parentSession ||
        session.header?.origin === 'side' ||
        session.header?.origin === 'subagent'
      ) {
        continue;
      }
      sessionIds.add(session.id);
      const cwd = workingDirectory?.get?.(session);
      if (cwd) {
        const normCwd = normalizeFsPath(cwd);
        paths.add(normCwd);
        sessionActivePaths.set(session.id, normCwd);
      }
      const active = this.getCachedSessionWorktree(session, repoRoot, archiveId);
      if (active?.branch) {
        branches.add(active.branch);
        sessionActiveBranches.set(session.id, active.branch);
      }
      if (active?.path) {
        const normPath = normalizeFsPath(active.path);
        paths.add(normPath);
        sessionActivePaths.set(session.id, normPath);
      }
    }
    return { branches, paths, sessionIds, sessionActiveBranches, sessionActivePaths };
  }

  private isSourceSessionOccupyingWorktree(
    busy: {
      readonly branches: ReadonlySet<string>;
      readonly paths: ReadonlySet<string>;
      readonly sessionIds: ReadonlySet<string>;
      readonly sessionActiveBranches: ReadonlyMap<string, string>;
      readonly sessionActivePaths: ReadonlyMap<string, string>;
    },
    sourceSessionId: string | undefined,
    branch: string,
    worktreePath: string | undefined
  ): boolean {
    if (!sourceSessionId || !busy.sessionIds.has(sourceSessionId)) return false;
    if (busy.branches.has(branch) || anyBusyPathOccupies(busy.paths, worktreePath)) return true;
    const activeBranch = busy.sessionActiveBranches.get(sourceSessionId);
    if (activeBranch && activeBranch !== branch) return false;
    const activePath = busy.sessionActivePaths.get(sourceSessionId);
    if (activePath && worktreePath && !pathTouchesWorktree(activePath, worktreePath)) return false;
    return true;
  }

  private async inspectBranchMergeProofAsync(
    repoRoot: string,
    branch: string,
    baseBranch: string,
    existingCard?: WorktreeAcceptanceCard
  ): Promise<{
    readonly branchExists: boolean;
    readonly alreadyMerged: boolean;
    readonly mergedVia?: MergeProofMethod;
    readonly baseHead?: string;
    readonly branchHead?: string;
  }> {
    const [baseHeadRes, branchHeadRes] = await Promise.all([
      runGitSafeAsync(repoRoot, ['rev-parse', '--verify', baseBranch], 2500),
      runGitSafeAsync(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}`], 2500)
    ]);
    if (!baseHeadRes.ok) {
      return { branchExists: branchHeadRes.ok, alreadyMerged: false };
    }
    const baseHead = baseHeadRes.stdout.trim();
    if (!baseHead) {
      return { branchExists: branchHeadRes.ok, alreadyMerged: false };
    }

    if (!branchHeadRes.ok) {
      // Branch ref no longer exists. Verify positive cryptographic/merge-log proof
      // so a branch deleted WITHOUT merging is classified as branch_missing (never merged).
      if (
        existingCard?.headCommit &&
        existingCard.headCommit !== existingCard.baseCommit
      ) {
        const headAnc = await runGitSafeAsync(
          repoRoot,
          ['merge-base', '--is-ancestor', existingCard.headCommit, baseHead],
          2500
        );
        if (headAnc.ok) {
          return {
            branchExists: false,
            alreadyMerged: true,
            mergedVia: 'head_commit',
            baseHead
          };
        }
      }
      const logRes = await runGitSafeAsync(
        repoRoot,
        ['log', '--merges', '-n', '200', '--fixed-strings', '--grep', branch, '--format=%s', baseBranch],
        2500
      );
      if (logRes.ok && logRes.stdout) {
        const matched = logRes.stdout
          .split(/\r?\n/)
          .some((subject) => isMergeSubjectReferencingBranch(subject.trim(), branch));
        if (matched) {
          return {
            branchExists: false,
            alreadyMerged: true,
            mergedVia: 'merge_log',
            baseHead
          };
        }
      }
      return { branchExists: false, alreadyMerged: false, baseHead };
    }

    const branchHead = branchHeadRes.stdout.trim();
    if (!branchHead) {
      return { branchExists: false, alreadyMerged: false, baseHead };
    }

    const ancRes = await runGitSafeAsync(
      repoRoot,
      ['merge-base', '--is-ancestor', branchHead, baseHead],
      2500
    );
    if (!ancRes.ok) {
      // Not an ancestor: check patch equivalence (squash merge / cherry-pick / rebase)
      const [baseTreeRes, probeRes, diffNamesRes] = await Promise.all([
        runGitSafeAsync(repoRoot, ['rev-parse', '--verify', `${baseBranch}^{tree}`], 2500),
        runGitSafeAsync(repoRoot, ['merge-tree', '--write-tree', baseBranch, branch], 4000),
        runGitRawAsync(repoRoot, ['diff', '--name-only', '-z', `${baseBranch}...${branch}`], 2500)
      ]);
      const baseTree = baseTreeRes.ok ? baseTreeRes.stdout.trim() : '';
      const mergeTree = probeRes.ok ? probeRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '' : '';
      const branchFiles =
        diffNamesRes.ok && diffNamesRes.stdout
          ? diffNamesRes.stdout.split('\0').filter((entry) => entry.length > 0)
          : [];
      if (baseTree && mergeTree && mergeTree === baseTree) {
        if (branchFiles.length > 0) {
          return {
            branchExists: true,
            alreadyMerged: true,
            mergedVia: 'patch_equivalent',
            baseHead,
            branchHead
          };
        }
        const cherryRes = await runGitSafeAsync(repoRoot, ['cherry', baseBranch, branch], 2500);
        const cherryLines = cherryRes.ok
          ? cherryRes.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
          : [];
        if (cherryLines.length > 0 && cherryLines.every((line) => line.startsWith('- '))) {
          return {
            branchExists: true,
            alreadyMerged: true,
            mergedVia: 'patch_equivalent',
            baseHead,
            branchHead
          };
        }
      }
      return { branchExists: true, alreadyMerged: false, baseHead, branchHead };
    }

    // branchHead IS an ancestor of baseHead (aheadCommits === 0).
    // Require positive proof that commits made on `branch` were integrated into `baseBranch`,
    // so an empty shell branch created at baseHead (even if baseBranch later moved forward)
    // is NEVER falsely marked merged!

    // Proof 1: branchHead is a non-first parent of a merge commit on baseBranch.
    if (branchHead !== baseHead) {
      const mergesRes = await runGitSafeAsync(
        repoRoot,
        ['rev-list', '--merges', '--parents', '-n', '200', `${branchHead}..${baseHead}`],
        2500
      );
      if (mergesRes.ok && mergesRes.stdout) {
        for (const line of mergesRes.stdout.split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 3 && parts.slice(2).includes(branchHead)) {
            return {
              branchExists: true,
              alreadyMerged: true,
              mergedVia: 'ancestor_merge_commit',
              baseHead,
              branchHead
            };
          }
        }
      }
    }

    // Proof 2: Card recorded fork-point baseCommit and branchHead genuinely advanced past it.
    if (existingCard?.baseCommit && existingCard.baseCommit !== branchHead) {
      const movedPastBase = await runGitSafeAsync(
        repoRoot,
        ['merge-base', '--is-ancestor', existingCard.baseCommit, branchHead],
        2500
      );
      if (movedPastBase.ok) {
        return {
          branchExists: true,
          alreadyMerged: true,
          mergedVia: 'head_commit',
          baseHead,
          branchHead
        };
      }
    }

    // Proof 3: Branch reflog shows branchHead was genuinely committed on this branch (covers fast-forward merges).
    const reflogRes = await runGitSafeAsync(
      repoRoot,
      ['reflog', 'show', `refs/heads/${branch}`, '-n', '20', '--format=%H\t%gs'],
      2500
    );
    if (reflogRes.ok && reflogRes.stdout) {
      for (const line of reflogRes.stdout.split(/\r?\n/)) {
        const [sha, action] = line.split('\t');
        if (!sha || !action) continue;
        if (sha.trim() !== branchHead) continue;
        const normalizedAction = action.trim();
        if (/^(?:commit|cherry-pick|rebase|merge)\b/i.test(normalizedAction)) {
          return {
            branchExists: true,
            alreadyMerged: true,
            mergedVia: 'ancestor_reflog',
            baseHead,
            branchHead
          };
        }
        // If newest matching reflog entry is `branch: Created` or `reset:`, stop trusting reflog.
        break;
      }
    }

    // Proof 4: Explicit merge commit subject referencing this exact branch name.
    const logRes = await runGitSafeAsync(
      repoRoot,
      ['log', '--merges', '-n', '200', '--fixed-strings', '--grep', branch, '--format=%s', baseBranch],
      2500
    );
    if (logRes.ok && logRes.stdout) {
      const matched = logRes.stdout
        .split(/\r?\n/)
        .some((subject) => isMergeSubjectReferencingBranch(subject.trim(), branch));
      if (matched) {
        return {
          branchExists: true,
          alreadyMerged: true,
          mergedVia: 'merge_log',
          baseHead,
          branchHead
        };
      }
    }

    // Proof 5: Legacy card fast-forward sitting right at baseHead with matching commit title.
    if (branchHead === baseHead && (existingCard?.changedFiles ?? 0) > 0 && existingCard) {
      const [parentsRes, subjRes] = await Promise.all([
        runGitSafeAsync(repoRoot, ['rev-list', '--parents', '-n', '1', baseHead], 2500),
        runGitSafeAsync(repoRoot, ['log', '-1', '--format=%s', baseHead], 2500)
      ]);
      const subject = subjRes.ok ? subjRes.stdout.trim() : '';
      if (subject && existingCard.titles.some((t) => t === subject)) {
        return {
          branchExists: true,
          alreadyMerged: true,
          mergedVia: 'ancestor_history',
          baseHead,
          branchHead
        };
      }
      if (parentsRes.ok && parentsRes.stdout.trim().split(/\s+/).length >= 3 && isMergeSubjectReferencingBranch(subject, branch)) {
        return {
          branchExists: true,
          alreadyMerged: true,
          mergedVia: 'ancestor_merge_commit',
          baseHead,
          branchHead
        };
      }
    }

    return { branchExists: true, alreadyMerged: false, baseHead, branchHead };
  }

  public getCachedSessionWorktree(
    session: HostSession | undefined,
    repoRoot: string,
    archiveId?: string,
    onRefreshed?: () => void
  ): WorktreeInfo | undefined {
    if (!session) return undefined;
    const key = this.buildSnapshotCacheKey(session, repoRoot, archiveId);
    const cached = this.snapshotWorktreeCache.get(session.id);
    const now = Date.now();
    if (cached && cached.key === key && now - cached.refreshedAt < WORKTREE_INSPECT_TTL_MS) {
      return cached.value;
    }

    const immediateValue =
      cached && cached.key === key ? cached.value : this.resolveFastFallbackWorktree(session, repoRoot, archiveId);

    if (!this.snapshotRefreshInflight.has(session.id)) {
      const prevSignature = JSON.stringify(immediateValue ?? null);
      const versionAtStart = this.getSessionCacheVersion(session.id);
      const job = this.inspectSessionWorktreeAsync(session, repoRoot, archiveId)
        .then((next) => {
          if (
            this.getSessionCacheVersion(session.id) === versionAtStart &&
            JSON.stringify(next ?? null) !== prevSignature
          ) {
            onRefreshed?.();
          }
          return next;
        })
        .catch(() => immediateValue)
        .finally(() => {
          if (this.snapshotRefreshInflight.get(session.id) === job) {
            this.snapshotRefreshInflight.delete(session.id);
          }
        });
      this.snapshotRefreshInflight.set(session.id, job);
    }

    return immediateValue;
  }

  private async createAndEnterWorktreeLocally(
    sessionId: string,
    liveAgent: NonNullable<ReturnType<HostAgentsService['get']>>,
    worktrees: HostWorktreesService,
    branchName: string,
    repoRoot: string,
    signal: AbortSignal
  ): Promise<WorktreeIsolationResult> {
    if (!isRelativeBranchName(branchName)) {
      return {
        ok: false,
        code: 'WORKTREE_INVALID_ARGUMENT',
        reason: `无效的 Worktree 分支名：${branchName}`,
        hint: '请重试或将并行隔离偏好改为「共用（shared）」。'
      };
    }

    if (!repoRoot || !fs.existsSync(repoRoot)) {
      return {
        ok: false,
        code: 'WORKTREE_NOT_A_GIT_REPO',
        reason: `工作区目录不存在，无法创建独立 Worktree（${repoRoot}）`,
        hint: '请检查工作区路径后重试。'
      };
    }

    const rootRes = await runGitSafeAsync(repoRoot, ['rev-parse', '--show-toplevel'], 5000);
    if (!rootRes.ok || !rootRes.stdout) {
      return {
        ok: false,
        ...classifyWorktreeFailure(new Error(rootRes.stderr || 'not a git repository'))
      };
    }
    const resolvedRoot = path.resolve(rootRes.stdout);

    const headRes = await runGitSafeAsync(
      resolvedRoot,
      ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'],
      5000
    );
    if (!headRes.ok || !headRes.stdout) {
      return {
        ok: false,
        ...classifyWorktreeFailure(new Error(headRes.stderr || 'bad revision HEAD'))
      };
    }
    const baseCommit = headRes.stdout.trim();

    const existingRef = await runGitSafeAsync(
      resolvedRoot,
      ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
      5000
    );
    if (existingRef.ok) {
      return {
        ok: false,
        code: 'WORKTREE_ALREADY_EXISTS',
        reason: `Worktree 分支已存在：${branchName}`,
        hint: '请重试以生成新的隔离分支。'
      };
    }

    const poolPath = path.resolve(resolvedRoot, '.agents', 'worktrees');
    const targetPath = path.resolve(poolPath, ...branchName.split('/'));
    if (!isSubpathOrSame(poolPath, targetPath) || targetPath === poolPath) {
      return {
        ok: false,
        code: 'WORKTREE_INVALID_ARGUMENT',
        reason: `Worktree 目标路径越界：${targetPath}`,
        hint: '请重试或将并行隔离偏好改为「共用（shared）」。'
      };
    }
    if (fs.existsSync(targetPath)) {
      return {
        ok: false,
        code: 'WORKTREE_ALREADY_EXISTS',
        reason: `Worktree 目标目录已存在：${targetPath}`,
        hint: '请重试以生成新的隔离目录。'
      };
    }

    try {
      fs.mkdirSync(poolPath, { recursive: true });
      const gitignorePath = path.join(poolPath, '.gitignore');
      if (!fs.existsSync(gitignorePath)) {
        try {
          fs.writeFileSync(gitignorePath, '*\n', { flag: 'wx', encoding: 'utf8' });
        } catch {
          // ignore race if another process created .gitignore simultaneously
        }
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    } catch (err) {
      return {
        ok: false,
        ...classifyWorktreeFailure(err)
      };
    }

    const addRes = await runGitSafeAsync(
      resolvedRoot,
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '--work-tree',
        resolvedRoot,
        'worktree',
        'add',
        '-b',
        branchName,
        '--',
        targetPath,
        baseCommit
      ],
      30_000
    );
    if (!addRes.ok) {
      return {
        ok: false,
        ...classifyWorktreeFailure(new Error(addRes.stderr || 'git worktree add failed'))
      };
    }

    // Bind the live DSH Agent to the newly created checkout (prefer worktrees.enter, which uses git only and
    // records plugin:worktree/entered + updates workingDirectory; fall back to workingDirectory.set if absent).
    let enteredPath: string | null = null;
    let enteredBranch = branchName;
    let bindError: unknown = null;

    if (typeof worktrees.enter === 'function') {
      try {
        const entered = await worktrees.enter(liveAgent, { name: branchName }, signal);
        if (entered?.path) {
          enteredPath = entered.path;
          enteredBranch = entered.branch || branchName;
        }
      } catch (err) {
        bindError = err;
      }
    }

    if (!enteredPath) {
      const wdSvc = this.ctx.get<HostWorkingDirectoryService>('workingDirectory');
      if (wdSvc && typeof wdSvc.set === 'function') {
        try {
          const moved = await wdSvc.set(liveAgent, targetPath, signal);
          if (moved) {
            enteredPath = moved;
            bindError = null;
          }
        } catch (err) {
          bindError = err;
        }
      }
    }

    if (!enteredPath) {
      // Fail-closed rollback: never leave orphan worktree or silently continue in main workspace
      await runGitSafeAsync(resolvedRoot, ['worktree', 'remove', '--force', '--', targetPath], 10_000);
      await runGitSafeAsync(resolvedRoot, ['branch', '-D', branchName], 5000);
      const errMsg = bindError instanceof Error ? bindError.message : String(bindError ?? '无法切换会话工作目录');
      return {
        ok: false,
        code: 'WORKTREE_ENTER_FAILED',
        reason: `已创建本地 Worktree 但无法将目标会话切入隔离目录（${errMsg}），已回滚清理并中止派发以保护主工作区`,
        hint: '请重试或重载插件，或在「项目状态 → 偏好设置」将该工作区的并行隔离临时改为「共用（shared）」。'
      };
    }

    this.boundWorktrees.set(sessionId, {
      path: enteredPath,
      branch: enteredBranch,
      baseCommit,
      repositoryRoot: resolvedRoot
    });
    this.invalidateSessionWorktreeCache(sessionId);

    return {
      ok: true,
      reused: false,
      branch: enteredBranch,
      path: enteredPath
    };
  }

  public async ensureIsolatedWorktreeForSession(
    sessionId: string,
    session: HostSession | undefined,
    branchHint: string,
    repoRoot: string,
    signal: AbortSignal,
    archiveId?: string
  ): Promise<WorktreeIsolationResult> {
    // 1. Reuse if target session is already bound to an active, unmerged worktree
    if (session) {
      const existing = await this.resolveActiveBindingAsync(session, repoRoot, archiveId);
      if (existing) {
        return {
          ok: true,
          reused: true,
          branch: existing.binding.branch,
          path: existing.binding.path
        };
      }
    }

    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    if (!worktrees) {
      return {
        ok: false,
        code: 'WORKTREE_SERVICE_UNAVAILABLE',
        reason: 'DSH worktrees 服务未启用或不可用，无法执行并行 Worktree 隔离',
        hint: '请启用 DSH worktree 插件，或在「项目状态 → 偏好设置」将该工作区的并行隔离改为「共用（shared）」。'
      };
    }

    const slug = branchHint
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 22);
    const uniq = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
    const branchName = `pm/${slug || 'task'}-${uniq}`;

    // 2. Resolve live agent so we can create & enter the worktree immediately (works for BOTH new & followup sessions)
    const agents = this.ctx.get<HostAgentsService>('agents');
    let liveAgent = agents?.get(sessionId);
    if (!liveAgent) {
      const controller = this.ctx.get<HostSessionControllerService>('sessionController');
      if (controller && typeof controller.resolveAgent === 'function') {
        try {
          const resolved = await controller.resolveAgent(sessionId);
          if ('agent' in resolved && resolved.agent) {
            liveAgent = resolved.agent;
          }
        } catch {
          // fall through to check fallback
        }
      }
    }

    // If this old session is still sitting inside a previously merged/stale worktree directory, exit back to repoRoot
    // first so both worktrees.create and worktrees.enter resolve `.agents/worktrees` against the main repo root.
    if (liveAgent && session && repoRoot) {
      const wdSvc = this.ctx.get<HostWorkingDirectoryService>('workingDirectory');
      const curWd = wdSvc?.get?.(session);
      if (curWd && path.resolve(curWd) !== path.resolve(repoRoot)) {
        if (typeof worktrees.exit === 'function') {
          await worktrees.exit(liveAgent, signal).catch(() => undefined);
        }
        const afterExitWd = wdSvc?.get?.(session);
        if (
          afterExitWd &&
          path.resolve(afterExitWd) !== path.resolve(repoRoot) &&
          typeof wdSvc?.set === 'function' &&
          fs.existsSync(repoRoot)
        ) {
          await wdSvc.set(liveAgent, repoRoot, signal).catch(() => undefined);
        }
      }
    }

    if (liveAgent && typeof worktrees.create === 'function') {
      try {
        const created = await worktrees.create(liveAgent, { name: branchName }, signal);
        if (!created || !created.branch || !created.path) {
          return {
            ok: false,
            code: 'WORKTREE_CREATE_EMPTY',
            reason: 'Worktree 创建未返回有效的分支与工作目录，已中止派发以保护主工作区',
            hint: '请检查仓库状态后重试，或在「项目状态 → 偏好设置」改为「共用（shared）」。'
          };
        }
        this.boundWorktrees.set(sessionId, {
          path: created.path,
          branch: created.branch,
          baseCommit: created.baseCommit,
          repositoryRoot: created.repositoryRoot || repoRoot
        });
        this.invalidateSessionWorktreeCache(sessionId);
        return {
          ok: true,
          reused: false,
          branch: created.branch,
          path: created.path
        };
      } catch (err) {
        if (isNodePrepareSubprocessError(err)) {
          return this.createAndEnterWorktreeLocally(
            sessionId,
            liveAgent,
            worktrees,
            branchName,
            repoRoot,
            signal
          );
        }
        return { ok: false, ...classifyWorktreeFailure(err) };
      }
    }

    // 3. Fallback for blank sessions when worktrees.create is absent (e.g., minimal host): use worktrees.request
    //    with strict preflight git HEAD check so failure is immediate & fail-closed.
    if (session && typeof worktrees.request === 'function') {
      const st = worktrees.sessionState?.(session);
      if (st?.editable === false) {
        return {
          ok: false,
          code: 'WORKTREE_SESSION_STARTED',
          reason: '目标会话已启动且当前无法解析活跃 Agent 以立即创建 Worktree',
          hint: '请新建工位（dispatch_desk）开启独立 Worktree，或在「项目状态 → 偏好设置」改为「共用（shared）」。'
        };
      }
      if (repoRoot && fs.existsSync(repoRoot)) {
        const isRepo = await runGitSafeAsync(repoRoot, ['rev-parse', '--is-inside-work-tree'], 3000);
        if (!isRepo.ok || isRepo.stdout !== 'true') {
          return {
            ok: false,
            ...classifyWorktreeFailure(new Error(isRepo.stderr || 'not a git repository'))
          };
        }
        const headCheck = await runGitSafeAsync(repoRoot, ['rev-parse', '--verify', 'HEAD'], 3000);
        if (!headCheck.ok) {
          return {
            ok: false,
            ...classifyWorktreeFailure(new Error(headCheck.stderr || 'bad revision HEAD'))
          };
        }
      }
      try {
        await worktrees.request(session, null, branchName, signal);
        this.invalidateSessionWorktreeCache(sessionId);
        const after = worktrees.sessionState?.(session);
        const confirmedBranch = after?.created?.branch ?? after?.request?.name ?? branchName;
        if (after && !after.created && !after.request) {
          return {
            ok: false,
            code: 'WORKTREE_REQUEST_UNCONFIRMED',
            reason: 'Worktree 申请未被会话状态确认，已中止派发以保护主工作区',
            hint: '请重试或将并行隔离偏好改为「共用（shared）」。'
          };
        }
        return {
          ok: true,
          reused: false,
          branch: confirmedBranch,
          path: after?.created?.path ?? repoRoot
        };
      } catch (err) {
        return { ok: false, ...classifyWorktreeFailure(err) };
      }
    }

    return {
      ok: false,
      code: 'WORKTREE_AGENT_UNAVAILABLE',
      reason: `无法解析会话 ${sessionId} 的活跃实例，无法创建独立 Worktree`,
      hint: '请确认目标会话有效或改用新建工位，或在「项目状态 → 偏好设置」将并行隔离改为「共用（shared）」。'
    };
  }

  private upsertAcceptanceCardFromPreflight(
    archiveId: string,
    workspaceName: string,
    worktree: WorktreeInfo,
    preflight: MergePreflightResult,
    taskTitle: string,
    sourceSessionId?: string
  ): WorktreeAcceptanceCard {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const existing = meta?.readyWorktrees.find((w) => w.branch === worktree.branch);
    const cleanNextTitle = cleanRealSessionTitle(taskTitle);
    const existingRealTitles = existing ? existing.titles.filter((t) => Boolean(cleanRealSessionTitle(t))) : [];
    const titles = cleanNextTitle
      ? existingRealTitles.includes(cleanNextTitle)
        ? existingRealTitles
        : [...existingRealTitles, cleanNextTitle]
      : existing && existing.titles.length > 0
        ? existing.titles
        : [taskTitle];

    const card: WorktreeAcceptanceCard = {
      branch: worktree.branch,
      worktreePath: worktree.path,
      baseBranch: preflight.baseBranch,
      titles,
      changedFiles: preflight.changedFiles || worktree.changedFiles,
      conflicts: preflight.conflicts,
      ...(preflight.conflictFiles && preflight.conflictFiles.length > 0
        ? { conflictFiles: [...preflight.conflictFiles] }
        : {}),
      ...(preflight.dirtyBlockers && preflight.dirtyBlockers.length > 0
        ? { dirtyBlockers: [...preflight.dirtyBlockers] }
        : {}),
      ...(preflight.headCommit ? { headCommit: preflight.headCommit } : existing?.headCommit ? { headCommit: existing.headCommit } : {}),
      ...(preflight.baseCommit ? { baseCommit: preflight.baseCommit } : existing?.baseCommit ? { baseCommit: existing.baseCommit } : {}),
      testsPassed: worktree.testsPassed,
      ...(existing?.sourceSessionId ?? sourceSessionId
        ? { sourceSessionId: existing?.sourceSessionId ?? sourceSessionId }
        : {}),
      conflictResolving: false,
      conflictResolveSessionId: null,
      conflictResolveStartedAt: null,
      status: 'pending',
      updatedAt: new Date().toISOString()
    };

    this.store.upsertReadyWorktree(archiveId, card);
    this.invalidateRepoWorktreeCache(meta?.lastPath);

    if (!existing) {
      const prefs = this.store.resolveEffectivePreferences(archiveId);
      this.store.appendPmMessage(
        archiveId,
        workspaceName,
        {
          role: 'ai',
          text: `分支 \`${card.branch}\` 已完成收口（${card.changedFiles} 个变更文件，${
            card.conflicts === 0 ? '预检零冲突' : `检测到 ${card.conflicts} 处冲突`
          }），请确认是否合并到 \`${card.baseBranch}\`。`,
          cardType: 'branch_acceptance',
          branch: card.branch
        },
        prefs.pmRollover
      );
    }

    return card;
  }

  public async recordBranchReadyForAcceptance(
    archiveId: string,
    workspaceName: string,
    repoRoot: string,
    worktree: WorktreeInfo,
    taskTitle: string,
    sourceSessionId?: string,
    shouldAbort?: () => boolean
  ): Promise<WorktreeAcceptanceCard | undefined> {
    // A ready card is an acceptance request, not a progress marker: only a
    // cleanly committed worktree may become pending. Dirty/zero-commit branches
    // used to surface as "0 conflicts" cards and could merge unfinished work.
    if ((worktree.dirtyFiles ?? 0) > 0) return undefined;
    if ((worktree.committedFiles ?? 0) <= 0) return undefined;
    if (shouldAbort?.()) return undefined;
    const existing = this.store.getMetaByArchiveId(archiveId)?.readyWorktrees.find((w) => w.branch === worktree.branch);
    if (existing?.status === 'merged') return undefined;
    const preflight = await this.preflightMergeAsync(repoRoot, worktree.branch, worktree.baseBranch, existing);
    if (preflight.status === 'already_merged' || preflight.changedFiles <= 0) return undefined;
    // A queued followup may have resumed the session while git was running.
    if (shouldAbort?.()) return undefined;
    return this.upsertAcceptanceCardFromPreflight(
      archiveId,
      workspaceName,
      worktree,
      preflight,
      taskTitle,
      sourceSessionId
    );
  }

  public async preflightMergeAsync(
    repoRoot: string,
    branch: string,
    baseBranch?: string,
    existingCard?: WorktreeAcceptanceCard,
    precomputedMainStatus?: {
      readonly trackedDirty: readonly string[];
      readonly untrackedFiles: readonly string[];
    }
  ): Promise<MergePreflightResult> {
    const targetBase = baseBranch ?? (await detectDefaultBaseBranchAsync(repoRoot));
    const [parsedMainStatus, branchExists, baseTreeRes, mergeHeadRes] = await Promise.all([
      precomputedMainStatus
        ? Promise.resolve(precomputedMainStatus)
        : runGitRawAsync(repoRoot, ['status', '--porcelain=v1', '-z', '-uall'], 3000).then((statusMain) =>
            statusMain.ok
              ? parsePorcelainStatusZ(statusMain.stdout)
              : { trackedDirty: [] as readonly string[], untrackedFiles: [] as readonly string[] }
          ),
      runGitSafeAsync(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}`], 3000),
      runGitSafeAsync(repoRoot, ['rev-parse', '--verify', `${targetBase}^{tree}`], 3000),
      runGitSafeAsync(repoRoot, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], 2500)
    ]);
    const baseTree = baseTreeRes.ok ? baseTreeRes.stdout.trim() : '';
    const hasUnfinishedMerge = Boolean(mergeHeadRes.ok && mergeHeadRes.stdout);

    if (!branchExists.ok) {
      const proof = await this.inspectBranchMergeProofAsync(repoRoot, branch, targetBase, existingCard);
      const dirtyBlockers = parsedMainStatus.trackedDirty;
      if (proof.alreadyMerged) {
        return {
          ok: false,
          status: 'already_merged',
          baseBranch: targetBase,
          branch,
          changedFiles: 0,
          aheadCommits: 0,
          ...(proof.mergedVia ? { mergedVia: proof.mergedVia } : {}),
          conflicts: 0,
          dirtyMain: false,
          message: `分支 ${branch} 已合入 ${targetBase}，无需重复合并`
        };
      }
      return {
        ok: false,
        status: 'branch_missing',
        baseBranch: targetBase,
        branch,
        changedFiles: 0,
        aheadCommits: 0,
        conflicts: 0,
        dirtyMain: dirtyBlockers.length > 0,
        ...(dirtyBlockers.length > 0 ? { dirtyBlockers } : {}),
        message: `未找到特性分支 ${branch}（可能已被外部删除且未合入 ${targetBase}）`
      };
    }

    const headCommit = branchExists.stdout.trim() || undefined;
    const [aheadRes, diffNames, probe, mergeBaseRes] = await Promise.all([
      runGitSafeAsync(repoRoot, ['rev-list', '--count', `${targetBase}..${branch}`], 3000),
      runGitRawAsync(repoRoot, ['diff', '--name-only', '-z', `${targetBase}...${branch}`], 3000),
      runGitSafeAsync(repoRoot, ['merge-tree', '--write-tree', targetBase, branch], 4000),
      runGitSafeAsync(repoRoot, ['merge-base', targetBase, branch], 3000)
    ]);
    const aheadCommits = aheadRes.ok ? Number.parseInt(aheadRes.stdout.trim(), 10) || 0 : 0;
    const baseCommit = mergeBaseRes.ok ? mergeBaseRes.stdout.trim() || undefined : undefined;
    const branchFiles =
      diffNames.ok && diffNames.stdout
        ? diffNames.stdout.split('\0').filter((entry) => entry.length > 0)
        : [];
    const changedFiles = branchFiles.length;

    // Path-intersection dirtyMain check:
    // 1. Any modified/staged tracked file in main blocks merge.
    // 2. Untracked files (`??`) block merge ONLY if their path intersects the
    //    target branch's changed files; unrelated untracked files (reports,
    //    notes, exports, screenshots in any directory) never block merge.
    const branchFileSet = new Set(branchFiles.map(normalizeGitRelPath));
    const blockingUntracked = parsedMainStatus.untrackedFiles.filter((filePath) =>
      branchFileSet.has(normalizeGitRelPath(filePath))
    );
    const dirtyBlockers = [...new Set([...parsedMainStatus.trackedDirty, ...blockingUntracked])];
    const dirtyMain = dirtyBlockers.length > 0;

    if (aheadCommits <= 0 || changedFiles === 0) {
      const proof = await this.inspectBranchMergeProofAsync(repoRoot, branch, targetBase, existingCard);
      if (proof.alreadyMerged) {
        return {
          ok: false,
          status: 'already_merged',
          baseBranch: targetBase,
          branch,
          changedFiles: 0,
          aheadCommits,
          ...(headCommit ? { headCommit } : {}),
          ...(baseCommit ? { baseCommit } : {}),
          ...(proof.mergedVia ? { mergedVia: proof.mergedVia } : {}),
          conflicts: 0,
          dirtyMain: false,
          message: `分支 ${branch} 已合入 ${targetBase}，无需重复合并`
        };
      }
      return {
        ok: false,
        status: 'zero_diff',
        baseBranch: targetBase,
        branch,
        changedFiles: 0,
        aheadCommits,
        ...(headCommit ? { headCommit } : {}),
        ...(baseCommit ? { baseCommit } : {}),
        conflicts: 0,
        dirtyMain,
        ...(dirtyBlockers.length > 0 ? { dirtyBlockers } : {}),
        message: `分支 ${branch} 相对 ${targetBase} 没有可合并的提交变更（未检测到已提交差异）`
      };
    }

    // Patch-equivalence check: even when aheadCommits > 0 and diff base...branch is non-empty,
    // if merge-tree produces the exact same tree as targetBase^{tree}, every change from `branch`
    // is already present in targetBase (e.g. squash-merged or cherry-picked externally).
    const mergeTree = probe.ok ? probe.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '' : '';
    if (probe.ok && baseTree && mergeTree && mergeTree === baseTree) {
      return {
        ok: false,
        status: 'already_merged',
        baseBranch: targetBase,
        branch,
        changedFiles: 0,
        aheadCommits,
        ...(headCommit ? { headCommit } : {}),
        ...(baseCommit ? { baseCommit } : {}),
        mergedVia: 'patch_equivalent',
        conflicts: 0,
        dirtyMain: false,
        message: `分支 ${branch} 的改动已等价合入 ${targetBase}，无需重复合并`
      };
    }

    const hasConflicts = !probe.ok && /CONFLICT/i.test(`${probe.stdout}\n${probe.stderr}`);
    const conflictFiles = hasConflicts
      ? extractConflictFiles(`${probe.stdout}\n${probe.stderr}`)
      : [];
    const conflicts = hasConflicts ? Math.max(1, conflictFiles.length) : 0;

    if (hasUnfinishedMerge) {
      return {
        ok: false,
        status: 'dirty_main',
        baseBranch: targetBase,
        branch,
        changedFiles,
        aheadCommits,
        ...(headCommit ? { headCommit } : {}),
        ...(baseCommit ? { baseCommit } : {}),
        conflicts,
        ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
        dirtyMain: true,
        ...(dirtyBlockers.length > 0 ? { dirtyBlockers } : {}),
        message: `主工作区正处于未完成的合并状态（MERGE_HEAD），请先完成提交或手动执行 git merge --abort 清理后再合并 ${branch} 到 ${targetBase}`
      };
    }
    if (dirtyMain) {
      const preview = formatPathPreview(dirtyBlockers);
      return {
        ok: false,
        status: 'dirty_main',
        baseBranch: targetBase,
        branch,
        changedFiles,
        aheadCommits,
        ...(headCommit ? { headCommit } : {}),
        ...(baseCommit ? { baseCommit } : {}),
        conflicts,
        ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
        dirtyMain: true,
        dirtyBlockers,
        message: `主工作区存在会阻断合并的未提交改动（${preview}），请先提交或暂存后再合并 ${branch} 到 ${targetBase}`
      };
    }
    if (hasConflicts) {
      const conflictPreview = formatPathPreview(conflictFiles);
      return {
        ok: false,
        status: 'conflict',
        baseBranch: targetBase,
        branch,
        changedFiles,
        aheadCommits,
        ...(headCommit ? { headCommit } : {}),
        ...(baseCommit ? { baseCommit } : {}),
        conflicts,
        ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
        dirtyMain: false,
        message: conflictPreview
          ? `预检发现 ${branch} 与 ${targetBase} 存在合并冲突（${conflicts} 个文件：${conflictPreview}），已中止自动合并`
          : `预检发现 ${branch} 与 ${targetBase} 存在合并冲突（${conflicts} 个文件），已中止自动合并`
      };
    }
    return {
      ok: true,
      status: 'ready',
      baseBranch: targetBase,
      branch,
      changedFiles,
      aheadCommits,
      ...(headCommit ? { headCommit } : {}),
      ...(baseCommit ? { baseCommit } : {}),
      conflicts: 0,
      dirtyMain: false,
      message: `预检通过：${changedFiles} 个文件变更，零冲突`
    };
  }

  /**
   * Non-blocking async reconciliation of PM-managed worktrees under `<repoRoot>/.agents/worktrees/pm/`
   * that have clean commits ahead of the default base branch, recovering acceptance cards without
   * ever blocking the Node event loop with synchronous git calls.
   */
  public async reconcileCommittedPmWorktreesAsync(
    archiveId: string,
    workspaceName: string,
    repoRoot: string,
    opts?: {
      readonly force?: boolean;
      readonly excludeBranches?: ReadonlySet<string>;
      readonly excludePaths?: ReadonlySet<string>;
      /** Re-checked after async git work to close the preflight/run TOCTOU window. */
      readonly isStillBusy?: (branch: string) => boolean;
    }
  ): Promise<number> {
    if (!repoRoot || !fs.existsSync(repoRoot)) return 0;
    const pmPoolDir = path.resolve(repoRoot, '.agents', 'worktrees', 'pm');
    const metaBefore = this.store.getMetaByArchiveId(archiveId);
    const hasPendingCards = Boolean(metaBefore?.readyWorktrees.some((c) => c.status === 'pending'));
    if (!fs.existsSync(pmPoolDir) && !hasPendingCards) return 0;

    const existingInflight = this.reconcileInflight.get(archiveId);
    if (existingInflight) {
      return existingInflight;
    }

    const now = Date.now();
    if (!opts?.force && now - (this.lastReconcileAt.get(archiveId) ?? 0) < RECONCILE_TTL_MS) {
      return 0;
    }
    this.lastReconcileAt.set(archiveId, now);

    const task = (async (): Promise<number> => {
      const wtList = await runGitSafeAsync(repoRoot, ['worktree', 'list', '--porcelain'], 3000);
      if (!wtList.ok || !wtList.stdout) return 0;

      const baseBranch = await detectDefaultBaseBranchAsync(repoRoot);
      const entries = parseGitWorktreeList(wtList.stdout);
      const wtByBranch = new Map<string, { readonly path: string; readonly branch: string | null }>();
      for (const entry of entries) {
        if (entry.branch) wtByBranch.set(entry.branch, entry);
      }
      const meta = this.store.getMetaByArchiveId(archiveId);
      const busy = this.collectRunningWorktreeState(repoRoot, archiveId);
      let updatedCount = 0;
      let sharedMainStatusPromise:
        | Promise<{
            readonly trackedDirty: readonly string[];
            readonly untrackedFiles: readonly string[];
          }>
        | null = null;
      const getSharedMainStatus = () => {
        if (!sharedMainStatusPromise) {
          sharedMainStatusPromise = runGitRawAsync(
            repoRoot,
            ['status', '--porcelain=v1', '-z', '-uall'],
            3000
          ).then((statusMain) =>
            statusMain.ok
              ? parsePorcelainStatusZ(statusMain.stdout)
              : { trackedDirty: [] as readonly string[], untrackedFiles: [] as readonly string[] }
          );
        }
        return sharedMainStatusPromise;
      };

      // Part 1: Discover and refresh cleanly committed pm/* worktrees under .agents/worktrees/pm/
      if (fs.existsSync(pmPoolDir)) {
        for (const entry of entries) {
          const branch = entry.branch;
          if (!branch || branch === baseBranch || !branch.startsWith('pm/')) continue;
          if (!isInsideDir(entry.path, pmPoolDir) || !fs.existsSync(entry.path)) continue;
          if (opts?.excludeBranches?.has(branch)) continue;
          const entryPath = normalizeFsPath(entry.path);
          if (opts?.excludePaths?.has(entryPath)) continue;
          // Never surface a branch whose worktree is occupied by a running
          // session, even if the caller's branch/path snapshot was stale.
          if (busy.branches.has(branch) || anyBusyPathOccupies(busy.paths, entry.path)) continue;

          const existing = meta?.readyWorktrees.find((w) => w.branch === branch);
          if (existing && (existing.status === 'merged' || existing.status === 'kept')) {
            continue;
          }
          // PM-stopped desks stay frozen: never surface an acceptance card for their branch.
          if (this.store.isBranchFrozenByPmStop(meta, branch)) continue;

          const [aheadRes, statusRes] = await Promise.all([
            runGitSafeAsync(repoRoot, ['rev-list', '--count', `${baseBranch}..${branch}`], 2500),
            runGitSafeAsync(entry.path, ['status', '--porcelain'], 2500)
          ]);
          const aheadCount = aheadRes.ok ? Number.parseInt(aheadRes.stdout.trim(), 10) : 0;
          if (!Number.isFinite(aheadCount) || aheadCount <= 0) {
            continue;
          }
          // Only surface cleanly committed worktrees, never half-edited dirty worktrees
          if (!statusRes.ok || statusRes.stdout.trim().length > 0) {
            continue;
          }

          const preflight = await this.preflightMergeAsync(
            repoRoot,
            branch,
            baseBranch,
            existing,
            await getSharedMainStatus()
          );
          if (preflight.status === 'already_merged' || preflight.changedFiles <= 0) {
            continue;
          }
          // The session may have resumed or moved while preflight was in flight;
          // never write a pending card from a stale idle observation.
          if (opts?.isStillBusy?.(branch)) continue;
          const busyAfter = this.collectRunningWorktreeState(repoRoot, archiveId);
          if (
            busyAfter.branches.has(branch) ||
            anyBusyPathOccupies(busyAfter.paths, entry.path) ||
            this.isSourceSessionOccupyingWorktree(busyAfter, existing?.sourceSessionId, branch, entry.path)
          ) {
            continue;
          }

          if (
            existing &&
            existing.status === 'pending' &&
            existing.changedFiles === preflight.changedFiles &&
            existing.conflicts === preflight.conflicts &&
            JSON.stringify(existing.conflictFiles ?? []) === JSON.stringify(preflight.conflictFiles ?? []) &&
            existing.baseBranch === preflight.baseBranch &&
            path.resolve(existing.worktreePath) === entry.path &&
            (preflight.headCommit === undefined || existing.headCommit === preflight.headCommit)
          ) {
            continue;
          }

          const subjRes = await runGitSafeAsync(repoRoot, ['log', '-1', '--format=%s', branch], 2500);
          const commitTitle = (subjRes.ok && subjRes.stdout.trim()) || branch;

          this.upsertAcceptanceCardFromPreflight(
            archiveId,
            workspaceName,
            {
              branch,
              path: entry.path,
              baseBranch: preflight.baseBranch,
              changedFiles: preflight.changedFiles,
              conflicts: preflight.conflicts,
              testsPassed: true,
              waitingMerge: true
            },
            preflight,
            commitTitle
          );
          updatedCount += 1;
        }
      }

      // Part 2: Audit every existing 'pending' card against real Git truth
      // (covers externally merged branches, squash/cherry-pick merges, deleted branches,
      // and zero-diff stale cards — even if the worktree dir or pm pool dir is already gone).
      const latestMeta = this.store.getMetaByArchiveId(archiveId);
      const pendingCards = (latestMeta?.readyWorktrees ?? []).filter((c) => c.status === 'pending');
      for (const card of pendingCards) {
        const branch = card.branch;
        const wtPath = wtByBranch.get(branch)?.path ?? card.worktreePath;
        const normWtPath = wtPath ? normalizeFsPath(wtPath) : '';
        if (
          busy.branches.has(branch) ||
          opts?.excludeBranches?.has(branch) ||
          anyBusyPathOccupies(busy.paths, wtPath) ||
          (normWtPath && opts?.excludePaths?.has(normWtPath)) ||
          opts?.isStillBusy?.(branch)
        ) {
          continue;
        }

        const cardBase = card.baseBranch || baseBranch;
        const preflight = await this.preflightMergeAsync(
          repoRoot,
          branch,
          cardBase,
          card,
          await getSharedMainStatus()
        );
        if (opts?.isStillBusy?.(branch)) continue;
        const busyAfter = this.collectRunningWorktreeState(repoRoot, archiveId);
        if (busyAfter.branches.has(branch) || anyBusyPathOccupies(busyAfter.paths, wtPath)) {
          continue;
        }
        // PM-stopped desks stay frozen: a proven merge may still be synced, nothing else may touch them.
        if (preflight.status !== 'already_merged' && this.store.isBranchFrozenByPmStop(latestMeta, branch)) {
          continue;
        }

        if (preflight.status === 'already_merged') {
          // Neither busyAfter.branches nor busyAfter.paths occupies this worktree;
          // safe to sync & reclaim even if sourceSessionId is running elsewhere (or cwd opaque),
          // provided the worktree directory is clean or already removed.
          if (wtPath && fs.existsSync(wtPath) && normalizeFsPath(wtPath) !== normalizeFsPath(repoRoot)) {
            const dirtyCheck = await runGitRawAsync(wtPath, ['status', '--porcelain=v1', '-z'], 2500);
            if (!dirtyCheck.ok || dirtyCheck.stdout.length > 0) {
              continue;
            }
          }
          this.store.upsertReadyWorktree(archiveId, {
            branch: card.branch,
            worktreePath: wtPath || card.worktreePath,
            baseBranch: cardBase,
            titles: card.titles,
            changedFiles: card.changedFiles,
            conflicts: 0,
            ...(card.headCommit ? { headCommit: card.headCommit } : preflight.headCommit ? { headCommit: preflight.headCommit } : {}),
            ...(card.baseCommit ? { baseCommit: card.baseCommit } : preflight.baseCommit ? { baseCommit: preflight.baseCommit } : {}),
            testsPassed: card.testsPassed,
            ...(card.sourceSessionId ? { sourceSessionId: card.sourceSessionId } : {}),
            conflictResolving: false,
            conflictResolveSessionId: null,
            conflictResolveStartedAt: null,
            status: 'merged',
            updatedAt: new Date().toISOString()
          });
          this.invalidateRepoWorktreeCache(repoRoot);
          const prefs = this.store.resolveEffectivePreferences(archiveId);
          this.store.appendPmMessage(
            archiveId,
            workspaceName,
            {
              role: 'sys',
              text: `检测到分支 \`${branch}\` 已合入 \`${cardBase}\`，已自动同步状态并清理过期验收卡。`
            },
            prefs.pmRollover
          );
          void this.cleanupMergedWorktree(
            repoRoot,
            wtPath,
            branch,
            preflight.mergedVia === 'patch_equivalent'
          ).catch(() => undefined);
          this.notifyExternalBranchMerged(archiveId, branch, card.sourceSessionId);
          for (const [sid, binding] of this.boundWorktrees.entries()) {
            if (binding.branch === branch) this.boundWorktrees.delete(sid);
          }
          updatedCount += 1;
          continue;
        }

        if (preflight.status === 'branch_missing' || preflight.status === 'zero_diff') {
          // Do not prune while the owning session is still actively running in this worktree.
          if (this.isSourceSessionOccupyingWorktree(busyAfter, card.sourceSessionId, branch, wtPath)) {
            continue;
          }
          // Never mark missing/zero-diff branches as 'merged'; remove the stale pending card only
          // (never delete the worktree directory here so dirty/empty worktrees remain safely governed by WorktreeGC).
          const removed = this.store.removeReadyWorktree(archiveId, branch);
          if (removed) {
            this.invalidateRepoWorktreeCache(repoRoot);
            if (preflight.status === 'branch_missing') {
              for (const [sid, binding] of this.boundWorktrees.entries()) {
                if (binding.branch === branch) this.boundWorktrees.delete(sid);
              }
            }
            updatedCount += 1;
          }
          continue;
        }

        // Real unmerged branch outside pmPoolDir (not handled in Part 1): refresh drifted metadata.
        const inPool = Boolean(wtPath && isInsideDir(wtPath, pmPoolDir) && fs.existsSync(wtPath));
        if (
          !inPool &&
          preflight.changedFiles > 0 &&
          (card.changedFiles !== preflight.changedFiles ||
            card.conflicts !== preflight.conflicts ||
            JSON.stringify(card.conflictFiles ?? []) !== JSON.stringify(preflight.conflictFiles ?? []) ||
            (preflight.headCommit !== undefined && card.headCommit !== preflight.headCommit))
        ) {
          this.store.upsertReadyWorktree(archiveId, {
            ...card,
            changedFiles: preflight.changedFiles,
            conflicts: preflight.conflicts,
            ...(preflight.conflictFiles && preflight.conflictFiles.length > 0
              ? { conflictFiles: [...preflight.conflictFiles] }
              : { conflictFiles: undefined }),
            ...(preflight.headCommit ? { headCommit: preflight.headCommit } : {}),
            ...(preflight.baseCommit ? { baseCommit: preflight.baseCommit } : {}),
            updatedAt: new Date().toISOString()
          });
          this.invalidateRepoWorktreeCache(repoRoot);
          updatedCount += 1;
        }
      }

      return updatedCount;
    })().finally(() => {
      if (this.reconcileInflight.get(archiveId) === task) {
        this.reconcileInflight.delete(archiveId);
      }
    });

    this.reconcileInflight.set(archiveId, task);
    return task;
  }

  public markBranchConflictResolving(
    archiveId: string,
    branch: string,
    sessionId: string | null
  ): WorktreeAcceptanceCard | undefined {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const existing = meta?.readyWorktrees.find((w) => w.branch === branch);
    if (!existing || existing.status !== 'pending') return undefined;
    const nowIso = new Date().toISOString();
    const updated: WorktreeAcceptanceCard = {
      ...existing,
      conflictResolving: Boolean(sessionId),
      conflictResolveSessionId: sessionId,
      conflictResolveStartedAt: sessionId ? nowIso : null,
      updatedAt: nowIso
    };
    this.store.upsertReadyWorktree(archiveId, updated);
    this.invalidateRepoWorktreeCache(meta?.lastPath);
    return updated;
  }

  /**
   * For `mergePolicy === 'auto_green'`: commit dirty edits inside the worktree
   * WITHOUT `--no-verify` so any commit-triggered tests / pre-commit hooks run.
   * If the commit gate fails, unstage everything and return the exact failure output.
   */
  public async commitWorktreeForAutoMergeAsync(
    worktreePath: string,
    title: string
  ): Promise<{ readonly ok: boolean; readonly committed: boolean; readonly error?: string }> {
    if (!worktreePath || !fs.existsSync(worktreePath)) {
      return { ok: false, committed: false, error: 'Worktree 目录不存在' };
    }
    const statusRes = await runGitRawAsync(worktreePath, ['status', '--porcelain=v1', '-z'], 3000);
    if (!statusRes.ok) {
      return { ok: false, committed: false, error: statusRes.stderr || '无法读取 Worktree 状态' };
    }
    if (statusRes.stdout.length === 0) {
      return { ok: true, committed: false };
    }
    const addRes = await runGitSafeAsync(worktreePath, ['add', '-A'], 10_000);
    if (!addRes.ok) {
      return { ok: false, committed: false, error: addRes.stderr || addRes.stdout || 'git add 失败' };
    }
    const cleanTitle = title.replace(/[\r\n]+/g, ' ').trim().slice(0, 72) || 'worktree changes';
    // Deliberately NEVER pass --no-verify so commit-triggered tests / hooks execute!
    const commitRes = await runGitSafeAsync(
      worktreePath,
      ['commit', '-m', `chore(worktree): ${cleanTitle}`],
      120_000
    );
    if (!commitRes.ok) {
      await runGitSafeAsync(worktreePath, ['reset'], 5000).catch(() => undefined);
      const detail = `${commitRes.stderr}\n${commitRes.stdout}`.trim().slice(0, 1200);
      return {
        ok: false,
        committed: false,
        error: detail || 'git commit（含提交门禁测试）未通过'
      };
    }
    const poolMatch = worktreePath.match(/^(.*)[\\/]\.agents[\\/]worktrees[\\/]/i);
    this.invalidateRepoWorktreeCache(poolMatch?.[1]);
    return { ok: true, committed: true };
  }

  public async mergeApprovedBranch(
    archiveId: string,
    workspaceName: string,
    repoRoot: string,
    branch: string,
    opts?: {
      readonly isOwnerSessionRunning?: () => boolean;
    }
  ): Promise<{
    ok: boolean;
    message: string;
    blocker?: MergeBlockerKind;
    card?: WorktreeAcceptanceCard;
    alreadyMerged?: boolean;
    cardRemoved?: boolean;
    hasConflicts?: boolean;
    dirtyMain?: boolean;
    rollbackFailed?: boolean;
    conflictFiles?: readonly string[];
    dirtyBlockers?: readonly string[];
  }> {
    let inflightSet = this.mergeInflightBranches.get(archiveId);
    if (!inflightSet) {
      inflightSet = new Set<string>();
      this.mergeInflightBranches.set(archiveId, inflightSet);
    }
    // Reject duplicate concurrent clicks on the same branch; serialize merges
    // across distinct branches in the same workspace so multi-branch merges queue cleanly.
    if (inflightSet.has(branch)) {
      return { ok: false, blocker: 'inflight', message: '当前工作区已有合并在执行，请稍候再试' };
    }
    inflightSet.add(branch);

    const prevQueue = this.mergeQueues.get(archiveId) ?? Promise.resolve();
    const runTask = prevQueue
      .catch(() => undefined)
      .then(() => this.executeSerializedMerge(archiveId, workspaceName, repoRoot, branch, opts));
    const tail = runTask.then(
      () => undefined,
      () => undefined
    );
    this.mergeQueues.set(archiveId, tail);

    try {
      return await runTask;
    } finally {
      inflightSet.delete(branch);
      if (inflightSet.size === 0) {
        this.mergeInflightBranches.delete(archiveId);
      }
      if (this.mergeQueues.get(archiveId) === tail) {
        this.mergeQueues.delete(archiveId);
      }
    }
  }

  /** True while a merge of this exact branch is queued or executing in this archive. */
  public isBranchMergeInflight(archiveId: string, branch: string): boolean {
    if (!archiveId || !branch) return false;
    return Boolean(this.mergeInflightBranches.get(archiveId)?.has(branch));
  }

  /** Branch existence + commits ahead of the base branch (used by the engine-level dispatch dedup gate). */
  public async inspectBranchStateForDispatchGateAsync(
    repoRoot: string,
    branch: string,
    baseBranchHint?: string
  ): Promise<{ readonly exists: boolean; readonly aheadCommits: number }> {
    if (!repoRoot || !branch || !isRelativeBranchName(branch) || !fs.existsSync(repoRoot)) {
      return { exists: false, aheadCommits: 0 };
    }
    const existsRes = await runGitSafeAsync(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], 3000);
    if (!existsRes.ok) return { exists: false, aheadCommits: 0 };
    const baseBranch = baseBranchHint || (await detectDefaultBaseBranchAsync(repoRoot));
    const aheadRes = await runGitSafeAsync(repoRoot, ['rev-list', '--count', `${baseBranch}..${branch}`], 3000);
    const aheadCommits = aheadRes.ok ? Math.max(0, Number.parseInt(aheadRes.stdout.trim(), 10) || 0) : 0;
    return { exists: true, aheadCommits };
  }

  private async executeSerializedMerge(
    archiveId: string,
    workspaceName: string,
    repoRoot: string,
    branch: string,
    opts?: {
      readonly isOwnerSessionRunning?: () => boolean;
    }
  ): Promise<{
    ok: boolean;
    message: string;
    blocker?: MergeBlockerKind;
    card?: WorktreeAcceptanceCard;
    alreadyMerged?: boolean;
    cardRemoved?: boolean;
    hasConflicts?: boolean;
    dirtyMain?: boolean;
    rollbackFailed?: boolean;
    conflictFiles?: readonly string[];
    dirtyBlockers?: readonly string[];
  }> {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const existing = meta?.readyWorktrees.find((w) => w.branch === branch);
    const busy = this.collectRunningWorktreeState(repoRoot, archiveId);

    // 1. Idempotent re-entry if this branch is already recorded as merged:
    // never fail with "branch not found" or create empty commits on repeat clicks.
    if (existing?.status === 'merged') {
      const canCleanup =
        !busy.branches.has(branch) && !anyBusyPathOccupies(busy.paths, existing.worktreePath);
      if (canCleanup) {
        const wtDirty =
          existing.worktreePath &&
          fs.existsSync(existing.worktreePath) &&
          normalizeFsPath(existing.worktreePath) !== normalizeFsPath(repoRoot)
            ? await runGitRawAsync(existing.worktreePath, ['status', '--porcelain=v1', '-z'], 2500)
                .then((r) => !r.ok || r.stdout.length > 0)
                .catch(() => true)
            : false;
        if (!wtDirty) {
          void this.cleanupMergedWorktree(repoRoot, existing.worktreePath, branch).catch(() => undefined);
        }
      }
      return {
        ok: true,
        alreadyMerged: true,
        card: existing,
        message: `分支 ${branch} 已合入 ${existing.baseBranch}，无需重复合并`
      };
    }

    // 2. Direct active occupancy on this branch/worktree always blocks merge.
    if (busy.branches.has(branch) || anyBusyPathOccupies(busy.paths, existing?.worktreePath)) {
      return {
        ok: false,
        blocker: 'running',
        message: `分支 ${branch} 对应的工位仍在运行，请等待验收完成后再合并`
      };
    }

    const baseBranch = existing?.baseBranch ?? (await detectDefaultBaseBranchAsync(repoRoot));
    // 3. Real Git preflight (single source of truth): check branch existence, commits/diff,
    // ancestor/merge-parent/headCommit/reflog, and patch-equivalence before deciding.
    const preflight = await this.preflightMergeAsync(repoRoot, branch, baseBranch, existing);

    // 4. Already merged into baseBranch (via external CLI, fast-forward, squash, or cherry-pick):
    // idempotently sync card -> merged and clean clean worktree/branch, even if sourceSessionId
    // has already moved on to another worktree!
    if (preflight.status === 'already_merged') {
      if (
        existing?.worktreePath &&
        fs.existsSync(existing.worktreePath) &&
        normalizeFsPath(existing.worktreePath) !== normalizeFsPath(repoRoot)
      ) {
        const statusRes = await runGitRawAsync(existing.worktreePath, ['status', '--porcelain=v1', '-z'], 3000);
        if (!statusRes.ok || statusRes.stdout.length > 0) {
          return {
            ok: false,
            blocker: 'worktree_dirty',
            message: `分支 ${branch} 的提交已合入 ${baseBranch}，但对应工位仍有未提交修改，已保留工位目录待你提交或清理`
          };
        }
      }
      const forceBranchDelete = preflight.mergedVia === 'patch_equivalent';
      void this.cleanupMergedWorktree(repoRoot, existing?.worktreePath, branch, forceBranchDelete).catch(
        () => undefined
      );
      for (const [sid, binding] of this.boundWorktrees.entries()) {
        if (binding.branch === branch) {
          this.boundWorktrees.delete(sid);
        }
      }
      const syncedCard: WorktreeAcceptanceCard = {
        branch,
        worktreePath: existing?.worktreePath ?? repoRoot,
        baseBranch,
        titles: existing?.titles ?? [branch],
        changedFiles: existing?.changedFiles ?? 0,
        conflicts: 0,
        ...(existing?.headCommit
          ? { headCommit: existing.headCommit }
          : preflight.headCommit
            ? { headCommit: preflight.headCommit }
            : {}),
        ...(existing?.baseCommit
          ? { baseCommit: existing.baseCommit }
          : preflight.baseCommit
            ? { baseCommit: preflight.baseCommit }
            : {}),
        testsPassed: existing?.testsPassed ?? true,
        ...(existing?.sourceSessionId ? { sourceSessionId: existing.sourceSessionId } : {}),
        conflictResolving: false,
        conflictResolveSessionId: null,
        conflictResolveStartedAt: null,
        status: 'merged',
        updatedAt: new Date().toISOString()
      };
      this.store.upsertReadyWorktree(archiveId, syncedCard);
      this.lastReconcileAt.delete(archiveId);
      this.invalidateRepoWorktreeCache(repoRoot);
      const prefs = this.store.resolveEffectivePreferences(archiveId);
      this.store.appendPmMessage(
        archiveId,
        workspaceName,
        {
          role: 'sys',
          text: `检测到分支 \`${branch}\` 已合入 \`${baseBranch}\`，无需重复合并，已同步状态并清理对应 Worktree。`
        },
        prefs.pmRollover
      );
      return {
        ok: true,
        alreadyMerged: true,
        message: `分支 ${branch} 已合入 ${baseBranch}，无需重复合并，已同步状态并清理对应 Worktree`,
        card: syncedCard
      };
    }

    // 5. Branch is NOT already merged: protect any card whose owning session is still running.
    if (
      (existing?.sourceSessionId !== undefined && busy.sessionIds.has(existing.sourceSessionId)) ||
      opts?.isOwnerSessionRunning?.()
    ) {
      return {
        ok: false,
        blocker: 'running',
        message: `分支 ${branch} 对应的工位仍在运行，请等待验收完成后再合并`
      };
    }

    // 6. A pending card can become dirty after it was registered (e.g. a
    // follow-up edit or an interrupted repair). Never merge or delete a dirty worktree.
    if (
      existing?.worktreePath &&
      fs.existsSync(existing.worktreePath) &&
      normalizeFsPath(existing.worktreePath) !== normalizeFsPath(repoRoot)
    ) {
      const statusRes = await runGitRawAsync(existing.worktreePath, ['status', '--porcelain=v1', '-z'], 3000);
      if (!statusRes.ok || statusRes.stdout.length > 0) {
        return {
          ok: false,
          blocker: 'worktree_dirty',
          message: `分支 ${branch} 的工位仍有未提交修改，请先在工位提交或清理后再合并`
        };
      }
    }

    // 7. Missing branch (not merged): clean stale pending card and report exact reason.
    if (preflight.status === 'branch_missing') {
      let cardRemoved = false;
      if (existing?.status === 'pending') {
        cardRemoved = Boolean(this.store.removeReadyWorktree(archiveId, branch));
        for (const [sid, binding] of this.boundWorktrees.entries()) {
          if (binding.branch === branch) this.boundWorktrees.delete(sid);
        }
        this.lastReconcileAt.delete(archiveId);
        this.invalidateRepoWorktreeCache(repoRoot);
        if (cardRemoved) {
          const prefs = this.store.resolveEffectivePreferences(archiveId);
          this.store.appendPmMessage(
            archiveId,
            workspaceName,
            {
              role: 'sys',
              text: `分支 \`${branch}\` 已不存在且未合入 \`${baseBranch}\`，已自动清理过期验收卡。`
            },
            prefs.pmRollover
          );
        }
      }
      return {
        ok: false,
        blocker: 'branch_missing',
        ...(cardRemoved ? { cardRemoved: true } : {}),
        message: cardRemoved
          ? `分支 ${branch} 已不存在（可能已被外部删除且未合入 ${baseBranch}），已清理过期的待合并验收卡`
          : preflight.message
      };
    }

    // 8. True zero-diff branch (clean/absent worktree, NOT merged):
    // never create an empty merge commit, never mark merged, and clear stale pending card
    // with an accurate explanation instead of misleadingly asking to commit edits.
    if (preflight.status === 'zero_diff') {
      let cardRemoved = false;
      if (existing?.status === 'pending') {
        cardRemoved = Boolean(this.store.removeReadyWorktree(archiveId, branch));
        this.lastReconcileAt.delete(archiveId);
        this.invalidateRepoWorktreeCache(repoRoot);
        if (cardRemoved) {
          const prefs = this.store.resolveEffectivePreferences(archiveId);
          this.store.appendPmMessage(
            archiveId,
            workspaceName,
            {
              role: 'sys',
              text: `分支 \`${branch}\` 相对 \`${baseBranch}\` 无可合并提交变更，已自动清理过期验收卡。`
            },
            prefs.pmRollover
          );
        }
      }
      return {
        ok: false,
        blocker: 'zero_diff',
        ...(cardRemoved ? { cardRemoved: true } : {}),
        message: cardRemoved
          ? `分支 ${branch} 相对 ${baseBranch} 没有可合并的提交变更（工作树亦无待提交改动），已清理过期验收卡`
          : preflight.message
      };
    }

    if (!preflight.ok) {
      let updatedCard: WorktreeAcceptanceCard | undefined;
      const nextConflictFiles = preflight.conflictFiles ?? [];
      const nextDirtyBlockers = preflight.dirtyBlockers ?? [];
      const prevConflictSig = JSON.stringify(existing?.conflictFiles ?? []);
      const prevBlockerSig = JSON.stringify(existing?.dirtyBlockers ?? []);
      if (
        existing &&
        (existing.conflicts !== preflight.conflicts ||
          existing.changedFiles !== (preflight.changedFiles || existing.changedFiles) ||
          prevConflictSig !== JSON.stringify(nextConflictFiles) ||
          prevBlockerSig !== JSON.stringify(nextDirtyBlockers))
      ) {
        const nextCard: WorktreeAcceptanceCard = {
          branch: existing.branch,
          worktreePath: existing.worktreePath,
          baseBranch: existing.baseBranch,
          titles: existing.titles,
          changedFiles: preflight.changedFiles || existing.changedFiles,
          conflicts: preflight.conflicts,
          ...(nextConflictFiles.length > 0 ? { conflictFiles: [...nextConflictFiles] } : {}),
          ...(nextDirtyBlockers.length > 0 ? { dirtyBlockers: [...nextDirtyBlockers] } : {}),
          ...(preflight.headCommit ? { headCommit: preflight.headCommit } : existing.headCommit ? { headCommit: existing.headCommit } : {}),
          ...(preflight.baseCommit ? { baseCommit: preflight.baseCommit } : existing.baseCommit ? { baseCommit: existing.baseCommit } : {}),
          testsPassed: existing.testsPassed,
          ...(existing.sourceSessionId ? { sourceSessionId: existing.sourceSessionId } : {}),
          status: existing.status,
          updatedAt: new Date().toISOString()
        };
        updatedCard = nextCard;
        this.store.upsertReadyWorktree(archiveId, nextCard);
        this.invalidateRepoWorktreeCache(repoRoot);
      }
      return {
        ok: false,
        blocker: preflight.dirtyMain ? 'dirty_main' : preflight.conflicts > 0 ? 'conflict' : 'unknown',
        message: preflight.message,
        ...(updatedCard ? { card: updatedCard } : {}),
        ...(preflight.conflicts > 0 ? { hasConflicts: true } : {}),
        ...(preflight.dirtyMain ? { dirtyMain: true } : {}),
        ...(nextConflictFiles.length > 0 ? { conflictFiles: nextConflictFiles } : {}),
        ...(nextDirtyBlockers.length > 0 ? { dirtyBlockers: nextDirtyBlockers } : {})
      };
    }

    // Hard anti-fake-merge assertion: require real committed delta before merge.
    if ((preflight.aheadCommits ?? 0) <= 0 || preflight.changedFiles <= 0) {
      return {
        ok: false,
        blocker: 'zero_diff',
        message: `分支 ${branch} 没有可合入的新增提交变更，已拒绝空合并`
      };
    }

    // Never start a new merge on top of an unfinished MERGE_HEAD in the main repo.
    const existingMergeHead = await runGitSafeAsync(repoRoot, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], 3000);
    if (existingMergeHead.ok && existingMergeHead.stdout) {
      return {
        ok: false,
        blocker: 'dirty_main',
        dirtyMain: true,
        message: `主工作区正处于未完成的合并状态（MERGE_HEAD），请先完成提交或手动执行 git merge --abort 清理后再合并 ${branch}`
      };
    }

    const checkout = await runGitSafeAsync(repoRoot, ['checkout', baseBranch], 5000);
    if (!checkout.ok) {
      return { ok: false, blocker: 'unknown', message: `切换至 ${baseBranch} 失败：${checkout.stderr}` };
    }

    const merge = await runGitSafeAsync(
      repoRoot,
      ['merge', '--no-ff', branch, '-m', `merge: ${branch}`],
      120_000
    );
    if (!merge.ok) {
      const mergeOutput = `${merge.stdout}\n${merge.stderr}`.trim();
      const mergeConflicted = /CONFLICT/i.test(mergeOutput);
      const conflictFiles = mergeConflicted ? extractConflictFiles(mergeOutput) : [];
      const rollback = await this.abortFailedMergeSafelyAsync(repoRoot);
      const rollbackFailed = rollback.state === 'abort_failed';
      let updatedCard: WorktreeAcceptanceCard | undefined;
      if (mergeConflicted && !rollbackFailed && existing) {
        const nextCard: WorktreeAcceptanceCard = {
          ...existing,
          conflicts: Math.max(1, conflictFiles.length),
          ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
          updatedAt: new Date().toISOString()
        };
        this.store.upsertReadyWorktree(archiveId, nextCard);
        this.invalidateRepoWorktreeCache(repoRoot);
        updatedCard = nextCard;
      }
      return {
        ok: false,
        blocker: mergeConflicted
          ? 'conflict'
          : rollbackFailed
            ? 'dirty_main'
            : isMergeHookBlocked(mergeOutput)
              ? 'gate_failed'
              : 'unknown',
        message: formatMergeFailureMessage({
          mergeOutput,
          mergeConflicted,
          conflictFiles,
          rollback
        }),
        ...(updatedCard ? { card: updatedCard } : {}),
        ...(rollbackFailed ? { rollbackFailed: true } : {}),
        ...(mergeConflicted && !rollbackFailed ? { hasConflicts: true } : {}),
        ...(conflictFiles.length > 0 ? { conflictFiles } : {})
      };
    }

    // The merge is already committed. Clean the worktree directory and
    // branch in the background (releasing Windows session directory handles first,
    // and enqueueing into WorktreeGC retry queue if a transient handle lock remains).
    void this.cleanupMergedWorktree(repoRoot, existing?.worktreePath, branch).catch(() => undefined);

    for (const [sid, binding] of this.boundWorktrees.entries()) {
      if (binding.branch === branch) {
        this.boundWorktrees.delete(sid);
      }
    }

    const updated: WorktreeAcceptanceCard = {
      branch,
      worktreePath: existing?.worktreePath ?? repoRoot,
      baseBranch,
      titles: existing?.titles ?? [branch],
      changedFiles: preflight.changedFiles,
      conflicts: 0,
      ...(preflight.headCommit ? { headCommit: preflight.headCommit } : existing?.headCommit ? { headCommit: existing.headCommit } : {}),
      ...(preflight.baseCommit ? { baseCommit: preflight.baseCommit } : existing?.baseCommit ? { baseCommit: existing.baseCommit } : {}),
      testsPassed: true,
      ...(existing?.sourceSessionId ? { sourceSessionId: existing.sourceSessionId } : {}),
      conflictResolving: false,
      conflictResolveSessionId: null,
      conflictResolveStartedAt: null,
      status: 'merged',
      updatedAt: new Date().toISOString()
    };

    this.store.upsertReadyWorktree(archiveId, updated);
    this.lastReconcileAt.delete(archiveId);
    this.invalidateRepoWorktreeCache(repoRoot);
    const prefs = this.store.resolveEffectivePreferences(archiveId);
    this.store.appendPmMessage(
      archiveId,
      workspaceName,
      {
        role: 'sys',
        text: `已将 \`${branch}\` 合并至 \`${baseBranch}\` 并清理对应 Worktree。`
      },
      prefs.pmRollover
    );
    this.store.appendToManagedFile(
      archiveId,
      'project.md',
      '近期交付',
      `已合并 \`${branch}\` → \`${baseBranch}\`（${updated.titles.join(' / ')}）`
    );

    return { ok: true, message: `已成功合并 ${branch} 到 ${baseBranch}`, card: updated };
  }

  private async abortFailedMergeSafelyAsync(repoRoot: string): Promise<MergeRollbackResult> {
    const mergeHeadBefore = await runGitSafeAsync(repoRoot, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], 3000);
    if (!mergeHeadBefore.ok || !mergeHeadBefore.stdout) {
      return { state: 'not_needed' };
    }
    // Safe abort ONLY — never call destructive `git reset --hard` which could wipe user edits.
    const abortRes = await runGitSafeAsync(repoRoot, ['merge', '--abort'], 15_000);
    const mergeHeadAfter = await runGitSafeAsync(repoRoot, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], 3000);
    if (abortRes.ok && (!mergeHeadAfter.ok || !mergeHeadAfter.stdout)) {
      return { state: 'aborted' };
    }
    return {
      state: 'abort_failed',
      abortError: abortRes.stderr || abortRes.stdout || 'MERGE_HEAD 仍未清除'
    };
  }

  private async releaseSessionLocksForWorktree(worktreePath: string, repoRoot: string): Promise<void> {
    if (!worktreePath) return;
    const agents = this.ctx.get<HostAgentsService>('agents');
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    const workingDirectory = this.ctx.get<HostWorkingDirectoryService>('workingDirectory');
    if (!agents || typeof agents.list !== 'function') return;

    let list: ReturnType<HostAgentsService['list']> = [];
    try {
      list = agents.list() ?? [];
    } catch {
      return;
    }

    const controller = new AbortController();
    for (const agent of list) {
      if (!agent?.session?.id) continue;
      if (agent.status === 'running' || agent.status === 'confirm' || agent.status === 'paused') {
        continue;
      }
      const cwd = workingDirectory?.get?.(agent.session);
      const wtState = worktrees?.sessionState?.(agent.session);
      const boundPath = wtState?.entered?.path ?? wtState?.created?.path;
      const touches =
        (cwd !== undefined && pathTouchesWorktree(cwd, worktreePath)) ||
        (boundPath !== undefined && pathTouchesWorktree(boundPath, worktreePath));
      if (!touches) continue;

      if (worktrees && typeof worktrees.exit === 'function') {
        try {
          await worktrees.exit(agent, controller.signal);
        } catch {
          // fall through to workingDirectory.set
        }
      }
      if (workingDirectory && typeof workingDirectory.set === 'function') {
        try {
          await workingDirectory.set(agent, repoRoot, controller.signal);
        } catch {
          // best effort
        }
      }
      this.invalidateSessionWorktreeCache(agent.session.id);
    }
  }

  private async cleanupMergedWorktree(
    repoRoot: string,
    worktreePath: string | undefined,
    branch: string,
    forceBranchDelete = false
  ): Promise<boolean> {
    const cleanKey = `${normalizeFsPath(repoRoot)}::${branch}`;
    const hasDistinctPath =
      Boolean(worktreePath) && normalizeFsPath(worktreePath!) !== normalizeFsPath(repoRoot);

    if (hasDistinctPath && worktreePath) {
      await this.releaseSessionLocksForWorktree(worktreePath, repoRoot);
      if (fs.existsSync(worktreePath)) {
        const removed = await runGitSafeAsync(repoRoot, ['worktree', 'remove', worktreePath], 10_000);
        if (!removed.ok && fs.existsSync(worktreePath)) {
          // Windows can hit Filename too long (node_modules) or transient handle
          // locks; fall back to Node recursive rm + git worktree prune.
          try {
            await fs.promises.rm(worktreePath, {
              recursive: true,
              force: true,
              maxRetries: 3,
              retryDelay: 150
            });
          } catch {
            // Handled by pendingCleanupQueue retry below.
          }
          await runGitSafeAsync(repoRoot, ['worktree', 'prune'], 5000);
        }
      }
    }

    const dirStillExists = Boolean(hasDistinctPath && worktreePath && fs.existsSync(worktreePath));
    const branchCheck = await runGitSafeAsync(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], 3000);
    let branchDeleted = !branchCheck.ok;
    if (branchCheck.ok) {
      const delFlag = forceBranchDelete ? '-D' : '-d';
      const delRes = await runGitSafeAsync(repoRoot, ['branch', delFlag, branch], 5000);
      branchDeleted = delRes.ok;
    }

    if (dirStillExists || !branchDeleted) {
      const prev = this.pendingCleanupQueue.get(cleanKey);
      this.pendingCleanupQueue.set(cleanKey, {
        repoRoot,
        ...(worktreePath ? { worktreePath } : {}),
        branch,
        ...(forceBranchDelete || prev?.forceBranchDelete ? { forceBranchDelete: true } : {}),
        enqueuedAt: prev?.enqueuedAt ?? Date.now(),
        attempts: (prev?.attempts ?? 0) + 1
      });
      return false;
    }

    this.pendingCleanupQueue.delete(cleanKey);
    return true;
  }

  /**
   * Background garbage collector (WorktreeGC):
   * - Drains failed Windows cleanup retry queue after releasing session locks.
   * - Auto-cleans: (1) merged + clean worktrees (syncing cards if merged via external CLI),
   *   (2) 0-commit + 0-dirty empty shells past cooldown, (3) unregistered empty/node_modules-only orphan dirs.
   * - Strictly protects any dirty, unmerged, active/busy, or user-kept worktree.
   */
  public async runWorktreeGcAsync(
    archiveId: string,
    workspaceName: string,
    repoRoot: string,
    opts?: {
      readonly force?: boolean;
      readonly emptyCooldownMs?: number;
      readonly excludeBranches?: ReadonlySet<string>;
      readonly excludePaths?: ReadonlySet<string>;
    }
  ): Promise<WorktreeGcReport> {
    const emptyReport: WorktreeGcReport = {
      cleanedMerged: [],
      cleanedEmpty: [],
      cleanedOrphans: [],
      retried: [],
      deferredRetry: [],
      protectedDirty: [],
      protectedUnmerged: [],
      syncedExternalMerges: []
    };
    if (!repoRoot || !fs.existsSync(repoRoot)) return emptyReport;

    const existing = this.gcInflight.get(archiveId);
    if (existing) return existing;

    const now = Date.now();
    if (!opts?.force && now - (this.lastGcAt.get(archiveId) ?? 0) < WORKTREE_GC_TTL_MS) {
      return emptyReport;
    }
    this.lastGcAt.set(archiveId, now);

    const job = (async (): Promise<WorktreeGcReport> => {
      const capability = await this.probeWorkspaceGitCapabilityAsync(repoRoot);
      if (capability !== 'git_ready') return emptyReport;

      const cleanedMerged: string[] = [];
      const cleanedEmpty: string[] = [];
      const cleanedOrphans: string[] = [];
      const retried: string[] = [];
      const deferredRetry: string[] = [];
      const protectedDirty: string[] = [];
      const protectedUnmerged: string[] = [];
      const protectedPmStopped: string[] = [];
      const syncedExternalMerges: string[] = [];
      const prunedStalePending: string[] = [];

      const busy = this.collectRunningWorktreeState(repoRoot, archiveId);
      const normRoot = normalizeFsPath(repoRoot);
      const emptyCooldownMs = opts?.emptyCooldownMs ?? DEFAULT_EMPTY_WORKTREE_COOLDOWN_MS;

      // 1. Drain retry queue for this repo first
      const metaAtStart = this.store.getMetaByArchiveId(archiveId);
      for (const [key, entry] of [...this.pendingCleanupQueue.entries()]) {
        if (normalizeFsPath(entry.repoRoot) !== normRoot) continue;
        if (this.store.isBranchFrozenByPmStop(metaAtStart, entry.branch)) {
          // A PM-stopped branch may still be reclaimed once it is proven merged; never while unmerged.
          const retryCard = metaAtStart?.readyWorktrees.find((w) => w.branch === entry.branch);
          const retryProof = await this.inspectBranchMergeProofAsync(
            entry.repoRoot,
            entry.branch,
            retryCard?.baseBranch || (await detectDefaultBaseBranchAsync(entry.repoRoot)),
            retryCard
          );
          if (retryCard?.status !== 'merged' && !retryProof.alreadyMerged) {
            protectedPmStopped.push(entry.branch);
            continue;
          }
        }
        if (
          busy.branches.has(entry.branch) ||
          opts?.excludeBranches?.has(entry.branch) ||
          anyBusyPathOccupies(busy.paths, entry.worktreePath) ||
          (entry.worktreePath && opts?.excludePaths?.has(normalizeFsPath(entry.worktreePath)))
        ) {
          continue;
        }
        // Re-verify safety before retry: never delete if dirty files appeared
        if (entry.worktreePath && fs.existsSync(entry.worktreePath)) {
          const st = await runGitRawAsync(entry.worktreePath, ['status', '--porcelain=v1', '-z'], 2500);
          if (st.ok && st.stdout.length > 0) {
            this.pendingCleanupQueue.delete(key);
            protectedDirty.push(entry.branch);
            continue;
          }
        }
        const ok = await this.cleanupMergedWorktree(
          entry.repoRoot,
          entry.worktreePath,
          entry.branch,
          Boolean(entry.forceBranchDelete)
        );
        if (ok) retried.push(entry.branch);
        else deferredRetry.push(entry.branch);
      }

      const pmPoolDir = path.resolve(repoRoot, '.agents', 'worktrees', 'pm');
      const pmPoolExists = fs.existsSync(pmPoolDir);
      const meta = this.store.getMetaByArchiveId(archiveId);
      const hasPendingCards = Boolean(meta?.readyWorktrees.some((c) => c.status === 'pending'));
      if (!pmPoolExists && !hasPendingCards) {
        return {
          cleanedMerged,
          cleanedEmpty,
          cleanedOrphans,
          retried,
          deferredRetry,
          protectedDirty,
          protectedUnmerged,
          syncedExternalMerges,
          prunedStalePending
        };
      }

      const wtListRes = await runGitSafeAsync(repoRoot, ['worktree', 'list', '--porcelain'], 3000);
      if (!wtListRes.ok) {
        return {
          cleanedMerged,
          cleanedEmpty,
          cleanedOrphans,
          retried,
          deferredRetry,
          protectedDirty,
          protectedUnmerged,
          syncedExternalMerges,
          prunedStalePending
        };
      }

      const baseBranch = await detectDefaultBaseBranchAsync(repoRoot);
      const entries = parseGitWorktreeList(wtListRes.stdout);
      const registeredDirNames = new Set<string>();

      // 2. Inspect registered PM worktrees
      if (pmPoolExists) {
        for (const entry of entries) {
          if (!isInsideDir(entry.path, pmPoolDir)) continue;
          registeredDirNames.add(normalizeFsPath(entry.path));
          const branch = entry.branch;
          if (!branch || branch === baseBranch || !branch.startsWith('pm/')) continue;
          if (
            busy.branches.has(branch) ||
            opts?.excludeBranches?.has(branch) ||
            anyBusyPathOccupies(busy.paths, entry.path) ||
            opts?.excludePaths?.has(normalizeFsPath(entry.path))
          ) {
            continue;
          }
          const existingCard = meta?.readyWorktrees.find((w) => w.branch === branch);
          if (existingCard?.status === 'kept') continue;
          const sourceSessionOccupying = this.isSourceSessionOccupyingWorktree(
            busy,
            existingCard?.sourceSessionId,
            branch,
            entry.path
          );

          const [aheadRes, statusRes] = await Promise.all([
            runGitSafeAsync(repoRoot, ['rev-list', '--count', `${baseBranch}..${branch}`], 2500),
            fs.existsSync(entry.path)
              ? runGitRawAsync(entry.path, ['status', '--porcelain=v1', '-z'], 2500)
              : Promise.resolve({ ok: true, stdout: '', stderr: '' })
          ]);

          // Strict dirty protection: never touch if dirty or git status unreadable
          if (!statusRes.ok || statusRes.stdout.length > 0) {
            protectedDirty.push(branch);
            continue;
          }
          const aheadCount = aheadRes.ok ? Number.parseInt(aheadRes.stdout.trim(), 10) : -1;
          if (!Number.isFinite(aheadCount) || aheadCount < 0) {
            protectedUnmerged.push(branch);
            continue;
          }

          const proof = await this.inspectBranchMergeProofAsync(repoRoot, branch, baseBranch, existingCard);
          // PM-stopped desks stay frozen until proven merged: never auto-merge, never GC-reclaim.
          if (
            existingCard?.status !== 'merged' &&
            !proof.alreadyMerged &&
            this.store.isBranchFrozenByPmStop(meta, branch)
          ) {
            protectedPmStopped.push(branch);
            continue;
          }
          if (aheadCount > 0 && !proof.alreadyMerged) {
            protectedUnmerged.push(branch);
            continue;
          }

          // Case A: Proven merged (via UI, external CLI, fast-forward, or patch-equivalent squash/cherry-pick).
          // Safe to sync & reclaim even if sourceSessionId is running elsewhere (or its cwd is opaque),
          // because neither busy.branches nor busy.paths occupies this worktree directory and it is clean.
          const isPendingExternallyMerged = existingCard?.status === 'pending' && proof.alreadyMerged;
          const isKnownMerged = existingCard?.status === 'merged';
          const forceBranchDelete = proof.mergedVia === 'patch_equivalent';

          if (isPendingExternallyMerged && existingCard) {
            this.store.upsertReadyWorktree(archiveId, {
              ...existingCard,
              conflicts: 0,
              conflictResolving: false,
              conflictResolveSessionId: null,
              conflictResolveStartedAt: null,
              status: 'merged',
              updatedAt: new Date().toISOString()
            });
            syncedExternalMerges.push(branch);
            const prefs = this.store.resolveEffectivePreferences(archiveId);
            this.store.appendPmMessage(
              archiveId,
              workspaceName,
              {
                role: 'sys',
                text: `检测到分支 \`${branch}\` 已合入 \`${baseBranch}\`，已同步状态并自动回收对应 Worktree。`
              },
              prefs.pmRollover
            );
          }

          if (isKnownMerged || proof.alreadyMerged) {
            this.notifyExternalBranchMerged(archiveId, branch, existingCard?.sourceSessionId);
            const cleaned = await this.cleanupMergedWorktree(repoRoot, entry.path, branch, forceBranchDelete);
            if (cleaned) {
              cleanedMerged.push(branch);
              for (const [sid, binding] of this.boundWorktrees.entries()) {
                if (binding.branch === branch) this.boundWorktrees.delete(sid);
              }
            } else {
              deferredRetry.push(branch);
            }
            continue;
          }

          // Never prune or recycle an unmerged/empty shell whose sourceSessionId is still running.
          if (sourceSessionOccupying) {
            continue;
          }

          // Stale pending card on an unmerged 0-commit branch: prune card (never fake-merge!).
          if (existingCard?.status === 'pending') {
            if (this.store.removeReadyWorktree(archiveId, branch)) {
              prunedStalePending.push(branch);
            }
          }

          // Case B: Empty shell (0 commits ahead, 0 dirty, never merged).
          // Auto-recycle only after emptyCooldownMs has elapsed since last touch.
          let dirMtimeMs = 0;
          try {
            dirMtimeMs = fs.statSync(entry.path).mtimeMs;
          } catch {
            dirMtimeMs = 0;
          }
          if (Date.now() - dirMtimeMs >= emptyCooldownMs) {
            const cleaned = await this.cleanupMergedWorktree(repoRoot, entry.path, branch);
            if (cleaned) {
              cleanedEmpty.push(branch);
              for (const [sid, binding] of this.boundWorktrees.entries()) {
                if (binding.branch === branch) this.boundWorktrees.delete(sid);
              }
            } else {
              deferredRetry.push(branch);
            }
          }
        }
      }

      // 2b. Reconcile stale 'pending' cards whose worktree directory was already removed externally
      const registeredBranches = new Set(entries.map((e) => e.branch).filter((b): b is string => Boolean(b)));
      const latestMetaFor2b = this.store.getMetaByArchiveId(archiveId);
      for (const card of latestMetaFor2b?.readyWorktrees ?? []) {
        if (card.status !== 'pending') continue;
        if (registeredBranches.has(card.branch)) continue;
        if (
          busy.branches.has(card.branch) ||
          opts?.excludeBranches?.has(card.branch) ||
          anyBusyPathOccupies(busy.paths, card.worktreePath) ||
          this.isSourceSessionOccupyingWorktree(busy, card.sourceSessionId, card.branch, card.worktreePath)
        ) {
          continue;
        }
        const cardBase = card.baseBranch || baseBranch;
        const preflight = await this.preflightMergeAsync(repoRoot, card.branch, cardBase, card);
        // PM-stopped desks stay frozen: only a proven merge may be synced, stale cards are never pruned.
        if (preflight.status !== 'already_merged' && this.store.isBranchFrozenByPmStop(latestMetaFor2b, card.branch)) {
          continue;
        }
        if (preflight.status === 'already_merged') {
          this.store.upsertReadyWorktree(archiveId, {
            ...card,
            conflicts: 0,
            conflictResolving: false,
            conflictResolveSessionId: null,
            conflictResolveStartedAt: null,
            status: 'merged',
            updatedAt: new Date().toISOString()
          });
          syncedExternalMerges.push(card.branch);
          const prefs = this.store.resolveEffectivePreferences(archiveId);
          this.store.appendPmMessage(
            archiveId,
            workspaceName,
            {
              role: 'sys',
              text: `检测到分支 \`${card.branch}\` 已合入 \`${cardBase}\`，已同步状态并归档过期验收卡。`
            },
            prefs.pmRollover
          );
          await this.cleanupMergedWorktree(
            repoRoot,
            card.worktreePath,
            card.branch,
            preflight.mergedVia === 'patch_equivalent'
          ).catch(() => undefined);
          this.notifyExternalBranchMerged(archiveId, card.branch, card.sourceSessionId);
          for (const [sid, binding] of this.boundWorktrees.entries()) {
            if (binding.branch === card.branch) this.boundWorktrees.delete(sid);
          }
        } else if (preflight.status === 'branch_missing' || preflight.status === 'zero_diff') {
          if (this.store.removeReadyWorktree(archiveId, card.branch)) {
            prunedStalePending.push(card.branch);
            for (const [sid, binding] of this.boundWorktrees.entries()) {
              if (binding.branch === card.branch) this.boundWorktrees.delete(sid);
            }
          }
        }
      }

      // 3. Scan unregistered orphan directories under .agents/worktrees/pm/
      if (pmPoolExists) {
        try {
          const dirEntries = fs.readdirSync(pmPoolDir, { withFileTypes: true });
          for (const dirent of dirEntries) {
            if (!dirent.isDirectory()) continue;
            const fullDir = path.join(pmPoolDir, dirent.name);
            const normDir = normalizeFsPath(fullDir);
            if (registeredDirNames.has(normDir)) continue;
            if (anyBusyPathOccupies(busy.paths, fullDir) || opts?.excludePaths?.has(normDir)) {
              continue;
            }
            let children: string[] = [];
            try {
              children = fs.readdirSync(fullDir);
            } catch {
              continue;
            }
            const nonNodeModules = children.filter((c) => c !== 'node_modules');
            if (nonNodeModules.length === 0) {
              try {
                await fs.promises.rm(fullDir, {
                  recursive: true,
                  force: true,
                  maxRetries: 3,
                  retryDelay: 150
                });
                if (!fs.existsSync(fullDir)) {
                  cleanedOrphans.push(dirent.name);
                }
              } catch {
                deferredRetry.push(`orphan:${dirent.name}`);
              }
            } else {
              // Unregistered dir still containing source/user files: protect, never delete!
              protectedDirty.push(`orphan:${dirent.name}`);
            }
          }
        } catch {
          // ignore pool scan failure
        }
      }

      if (
        cleanedMerged.length > 0 ||
        cleanedEmpty.length > 0 ||
        cleanedOrphans.length > 0 ||
        retried.length > 0 ||
        syncedExternalMerges.length > 0 ||
        prunedStalePending.length > 0
      ) {
        if (cleanedMerged.length > 0 || cleanedEmpty.length > 0 || cleanedOrphans.length > 0 || retried.length > 0) {
          await runGitSafeAsync(repoRoot, ['worktree', 'prune'], 5000);
        }
        this.invalidateRepoWorktreeCache(repoRoot);
      }

      return {
        cleanedMerged,
        cleanedEmpty,
        cleanedOrphans,
        retried,
        deferredRetry,
        protectedDirty,
        protectedUnmerged,
        protectedPmStopped,
        syncedExternalMerges,
        prunedStalePending
      };
    })().finally(() => {
      if (this.gcInflight.get(archiveId) === job) {
        this.gcInflight.delete(archiveId);
      }
    });

    this.gcInflight.set(archiveId, job);
    return job;
  }

  /**
   * Raw Worktree candidates of one session (never filtered by merged/gone), used by `revoke_desk`
   * so an already merged or already cleaned binding can still be classified precisely.
   */
  private async collectRawWorktreeCandidates(
    session: HostSession | undefined,
    sessionId: string,
    repoRoot: string,
    archiveId: string
  ): Promise<ActiveWorktreeBinding[]> {
    const out: ActiveWorktreeBinding[] = [];
    const seen = new Set<string>();
    const push = (candidate: ActiveWorktreeBinding | undefined | null): void => {
      if (!candidate?.branch || !candidate.path) return;
      const key = `${normalizeFsPath(candidate.path)}::${candidate.branch}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(candidate);
    };

    if (session) {
      const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
      const st = worktrees?.sessionState?.(session);
      const fromState = st?.created ?? st?.entered;
      if (fromState?.branch && fromState.path) {
        push({
          path: fromState.path,
          branch: fromState.branch,
          baseCommit: 'baseCommit' in fromState && typeof fromState.baseCommit === 'string' ? fromState.baseCommit : undefined,
          repositoryRoot: fromState.repositoryRoot
        });
      }

      const projSvc = this.ctx.get<HostSessionProjectionsService>('sessionProjections');
      if (projSvc && typeof projSvc.getProjections === 'function') {
        try {
          const res = projSvc.getProjections(session, ['worktree']);
          if ('values' in res && Array.isArray(res.values?.['worktree'])) {
            const items = res.values['worktree'] as readonly {
              readonly worktree?: {
                readonly path?: string;
                readonly branch?: string;
                readonly baseCommit?: string;
                readonly repositoryRoot?: string;
              };
            }[];
            for (const item of items) {
              const wt = item?.worktree;
              if (!wt?.branch || !wt.path) continue;
              push({
                path: wt.path,
                branch: wt.branch,
                ...(wt.baseCommit ? { baseCommit: wt.baseCommit } : {}),
                ...(wt.repositoryRoot ? { repositoryRoot: wt.repositoryRoot } : {})
              });
            }
          }
        } catch {
          // ignore optional projection errors
        }
      }

      // Reload resilience: recover a worktree entered via `worktrees.enter` from the active working directory.
      const wd = this.ctx.get<HostWorkingDirectoryService>('workingDirectory')?.get?.(session);
      if (wd && fs.existsSync(wd) && path.resolve(wd) !== path.resolve(repoRoot)) {
        const poolPath = path.join(repoRoot, '.agents', 'worktrees');
        let isWorktreeDir = isSubpathOrSame(poolPath, wd);
        if (!isWorktreeDir) {
          try {
            isWorktreeDir = fs.statSync(path.join(wd, '.git')).isFile();
          } catch {
            isWorktreeDir = false;
          }
        }
        if (isWorktreeDir) {
          const [topRes, branchRes] = await Promise.all([
            runGitSafeAsync(wd, ['rev-parse', '--show-toplevel'], 3000),
            runGitSafeAsync(wd, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000)
          ]);
          if (topRes.ok && topRes.stdout && branchRes.ok && branchRes.stdout && branchRes.stdout !== 'HEAD') {
            push({ path: path.resolve(topRes.stdout), branch: branchRes.stdout, repositoryRoot: repoRoot });
          }
        }
      }
    }

    push(this.boundWorktrees.get(sessionId));

    const meta = this.store.getMetaByArchiveId(archiveId);
    for (const card of meta?.readyWorktrees ?? []) {
      if (card.sourceSessionId !== sessionId) continue;
      push({
        path: card.worktreePath,
        branch: card.branch,
        ...(card.baseCommit ? { baseCommit: card.baseCommit } : {}),
        repositoryRoot: repoRoot
      });
    }
    return out;
  }

  /** Session id of another live (running/paused/confirm) session whose cwd or binding touches the worktree. */
  private findActiveSessionOccupyingWorktree(worktreePath: string, excludeSessionId: string): string | undefined {
    if (!worktreePath) return undefined;
    const agents = this.ctx.get<HostAgentsService>('agents');
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    const workingDirectory = this.ctx.get<HostWorkingDirectoryService>('workingDirectory');
    if (!agents || typeof agents.list !== 'function') return undefined;
    let list: ReturnType<HostAgentsService['list']> = [];
    try {
      list = agents.list() ?? [];
    } catch {
      return undefined;
    }
    for (const agent of list) {
      const sid = agent?.session?.id;
      if (!sid || sid === excludeSessionId) continue;
      if (agent.status !== 'running' && agent.status !== 'paused' && agent.status !== 'confirm') continue;
      const cwd = workingDirectory?.get?.(agent.session);
      const wtState = worktrees?.sessionState?.(agent.session);
      const boundPath = wtState?.entered?.path ?? wtState?.created?.path;
      const touches =
        (cwd !== undefined && pathTouchesWorktree(cwd, worktreePath)) ||
        (boundPath !== undefined && pathTouchesWorktree(boundPath, worktreePath));
      if (touches) return sid;
    }
    return undefined;
  }

  /**
   * Reclaim the Worktree + local branch of one revoked desk. Conservative by default: any
   * uncommitted/untracked change hard-blocks (never discarded), and commits that are not merged
   * into the base branch block until `confirmUnmerged` is explicitly set by the caller.
   */
  public async reclaimSessionWorktreeForRevokeAsync(params: {
    readonly archiveId: string;
    readonly repoRoot: string;
    readonly session: HostSession | undefined;
    readonly sessionId: string;
    readonly confirmUnmerged: boolean;
  }): Promise<WorktreeRevokeOutcome> {
    const { archiveId, repoRoot, session, sessionId, confirmUnmerged } = params;
    const base: WorktreeRevokeOutcome = {
      status: 'no_worktree',
      hadWorktree: false,
      branch: null,
      worktreeRemoved: false,
      branchDeleted: false,
      aheadCommits: 0,
      dirtyFiles: 0
    };
    if (!repoRoot || !fs.existsSync(repoRoot)) return base;

    const candidates = (await this.collectRawWorktreeCandidates(session, sessionId, repoRoot, archiveId)).filter(
      (candidate) => normalizeFsPath(candidate.path) !== normalizeFsPath(repoRoot)
    );
    if (candidates.length === 0) return base;

    const meta = this.store.getMetaByArchiveId(archiveId);
    let sawMerged = false;

    for (const candidate of candidates) {
      const branch = candidate.branch;
      if (!isRelativeBranchName(branch)) {
        return {
          ...base,
          status: 'failed',
          hadWorktree: true,
          branch,
          code: 'WORKTREE_BRANCH_INVALID',
          reason: `分支名不合法，拒绝回收：${branch}`,
          hint: '请人工检查该 Worktree 与分支后处理。'
        };
      }
      const effectiveRoot = candidate.repositoryRoot || repoRoot;
      const pathExists = fs.existsSync(candidate.path);
      const branchCheck = await runGitSafeAsync(
        effectiveRoot,
        ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
        3000
      );
      const branchExists = branchCheck.ok;
      const card = meta?.readyWorktrees.find((c) => c.branch === branch || c.sourceSessionId === sessionId);
      if (!pathExists && !branchExists) {
        if (card?.status === 'merged') sawMerged = true;
        continue;
      }
      const baseBranch = card?.baseBranch || (await detectDefaultBaseBranchAsync(effectiveRoot));

      // 1. Uncommitted / untracked changes: hard block, never discard user work.
      let dirtyFiles = 0;
      let dirtyPaths: string[] = [];
      if (pathExists) {
        const statusRes = await runGitRawAsync(candidate.path, ['status', '--porcelain=v1', '-z', '-uall'], 4000);
        if (!statusRes.ok) {
          return {
            ...base,
            status: 'blocked_dirty',
            hadWorktree: true,
            branch,
            worktreePath: candidate.path,
            code: 'WORKTREE_STATUS_UNREADABLE',
            reason: `无法读取 Worktree \`${branch}\` 的状态（${compactGitDetail(statusRes.stderr, 200)}），按存在未提交改动处理，已阻断撤销。`,
            hint: '请人工进入该 Worktree 确认改动并提交或清理后重试 revoke_desk。'
          };
        }
        const parsed = parsePorcelainStatusZ(statusRes.stdout);
        dirtyPaths = [...parsed.trackedDirty, ...parsed.untrackedFiles];
        dirtyFiles = dirtyPaths.length;
      }
      if (dirtyFiles > 0) {
        return {
          ...base,
          status: 'blocked_dirty',
          hadWorktree: true,
          branch,
          worktreePath: candidate.path,
          dirtyFiles,
          dirtyPaths: dirtyPaths.slice(0, 20),
          code: 'UNCOMMITTED_CHANGES',
          reason: `Worktree \`${branch}\` 存在 ${dirtyFiles} 个未提交改动或未跟踪文件，已停止工位并阻断撤销，未丢弃任何改动。`,
          hint: '请人工进入该 Worktree 提交、暂存或清理改动后重试 revoke_desk。'
        };
      }

      // 2. Another live session still occupies this Worktree.
      const occupant = this.findActiveSessionOccupyingWorktree(candidate.path, sessionId);
      if (occupant) {
        return {
          ...base,
          status: 'blocked_occupied',
          hadWorktree: true,
          branch,
          worktreePath: candidate.path,
          dirtyFiles,
          code: 'WORKTREE_OCCUPIED',
          reason: `Worktree \`${branch}\` 正被会话 ${occupant.slice(0, 8)} 占用，已阻断撤销。`,
          hint: '请先停止或撤销占用该 Worktree 的会话后重试。'
        };
      }

      // 3. Merge truth & unmerged commits.
      const proof: { readonly branchExists: boolean; readonly alreadyMerged: boolean; readonly mergedVia?: MergeProofMethod } =
        branchExists
          ? await this.inspectBranchMergeProofAsync(effectiveRoot, branch, baseBranch, card)
          : { branchExists: false, alreadyMerged: false };
      const merged = card?.status === 'merged' || proof.alreadyMerged;
      const aheadRes = branchExists
        ? await runGitSafeAsync(effectiveRoot, ['rev-list', '--count', `${baseBranch}..${branch}`], 3000)
        : { ok: false, stdout: '', stderr: '' };
      const aheadCommits = aheadRes.ok ? Math.max(0, Number.parseInt(aheadRes.stdout.trim(), 10) || 0) : 0;
      const aheadUnverified = branchExists && !aheadRes.ok;
      if (!merged && aheadUnverified) {
        return {
          ...base,
          status: 'blocked_unmerged',
          hadWorktree: true,
          branch,
          worktreePath: candidate.path,
          dirtyFiles,
          code: 'BRANCH_STATE_UNREADABLE',
          reason: `无法确认分支 \`${branch}\` 相对 \`${baseBranch}\` 的未合入提交（${compactGitDetail(aheadRes.stderr, 200)}），已阻断撤销。`,
          hint: '请人工检查仓库与分支状态后重试。'
        };
      }
      if (!merged && aheadCommits > 0 && !confirmUnmerged) {
        return {
          ...base,
          status: 'blocked_unmerged',
          hadWorktree: true,
          branch,
          worktreePath: candidate.path,
          dirtyFiles,
          aheadCommits,
          code: 'UNMERGED_COMMITS',
          reason: `分支 \`${branch}\` 有 ${aheadCommits} 个提交尚未合入 \`${baseBranch}\`，回收会删除这些提交；已阻断并等待人工决策。`,
          hint: '先向用户说明并取得明确同意后，重调 revoke_desk 并传 confirmUnmerged=true；否则请保留分支或先合并。'
        };
      }

      // 4. Reclaim (never `--force` on git worktree remove; raw rm only after a clean re-check).
      const forceBranchDelete = aheadCommits > 0 && (confirmUnmerged || proof.mergedVia === 'patch_equivalent');
      const removal = await this.removeWorktreeAndBranchForRevoke(
        effectiveRoot,
        pathExists ? candidate.path : undefined,
        branch,
        forceBranchDelete
      );
      if (!removal.worktreeRemoved || !removal.branchDeleted) {
        return {
          ...base,
          status: 'failed',
          hadWorktree: true,
          branch,
          worktreePath: candidate.path,
          worktreeRemoved: removal.worktreeRemoved,
          branchDeleted: removal.branchDeleted,
          aheadCommits,
          dirtyFiles,
          code: 'WORKTREE_RECLAIM_INCOMPLETE',
          reason:
            removal.error ??
            `Worktree 或分支未能完全回收（目录已移除=${removal.worktreeRemoved}，分支已删除=${removal.branchDeleted}）`,
          hint: '请检查是否有进程占用该目录，或分支是否仍被其他 Worktree 检出后重试。'
        };
      }
      return {
        status: merged ? 'already_merged' : 'reclaimed',
        hadWorktree: true,
        branch,
        worktreePath: candidate.path,
        worktreeRemoved: true,
        branchDeleted: true,
        aheadCommits,
        dirtyFiles
      };
    }

    return {
      ...base,
      status: sawMerged ? 'already_merged' : 'already_cleaned',
      hadWorktree: true,
      branch: candidates[0]?.branch ?? null,
      worktreeRemoved: true,
      branchDeleted: true
    };
  }

  private async removeWorktreeAndBranchForRevoke(
    repoRoot: string,
    worktreePath: string | undefined,
    branch: string,
    forceBranchDelete: boolean
  ): Promise<{ readonly worktreeRemoved: boolean; readonly branchDeleted: boolean; readonly error?: string }> {
    let error: string | undefined;
    let worktreeRemoved = !worktreePath || !fs.existsSync(worktreePath);
    let removeDetail = '';

    if (!worktreeRemoved && worktreePath) {
      await this.releaseSessionLocksForWorktree(worktreePath, repoRoot);
      const removed = await runGitSafeAsync(repoRoot, ['worktree', 'remove', worktreePath], 15_000);
      removeDetail = compactGitDetail(removed.stderr || removed.stdout);
      if (!removed.ok && fs.existsSync(worktreePath)) {
        // Windows long paths / transient locks: fall back to raw rm ONLY after re-verifying the
        // tree is still clean, so files that appeared since the pre-check are never destroyed.
        const recheck = await runGitRawAsync(worktreePath, ['status', '--porcelain=v1', '-z', '-uall'], 4000);
        if (recheck.ok && recheck.stdout.length === 0) {
          try {
            await fs.promises.rm(worktreePath, {
              recursive: true,
              force: true,
              maxRetries: 3,
              retryDelay: 150
            });
          } catch (err) {
            error = `Worktree 目录删除失败：${err instanceof Error ? err.message : String(err)}`;
          }
          await runGitSafeAsync(repoRoot, ['worktree', 'prune'], 5000);
        } else {
          error = `git worktree remove 失败：${removeDetail}`;
        }
      }
      worktreeRemoved = !fs.existsSync(worktreePath);
      if (!worktreeRemoved && !error) {
        error = `git worktree remove 失败：${removeDetail}`;
      }
    }

    const branchCheck = await runGitSafeAsync(
      repoRoot,
      ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
      3000
    );
    let branchDeleted = !branchCheck.ok;
    if (branchCheck.ok) {
      const delRes = await runGitSafeAsync(repoRoot, ['branch', forceBranchDelete ? '-D' : '-d', branch], 5000);
      branchDeleted = delRes.ok;
      if (!delRes.ok) {
        error = error ?? `分支 \`${branch}\` 删除失败：${compactGitDetail(delRes.stderr || delRes.stdout)}`;
      }
    }

    for (const [sid, binding] of this.boundWorktrees.entries()) {
      if (binding.branch === branch) this.boundWorktrees.delete(sid);
    }
    this.pendingCleanupQueue.delete(`${normalizeFsPath(repoRoot)}::${branch}`);
    this.invalidateRepoWorktreeCache(repoRoot);
    return { worktreeRemoved, branchDeleted, ...(error ? { error } : {}) };
  }

  public keepBranchUnmerged(
    archiveId: string,
    workspaceName: string,
    branch: string
  ): { ok: boolean; message: string } {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const existing = meta?.readyWorktrees.find((w) => w.branch === branch);
    if (!existing) {
      return { ok: false, message: `未找到待验收分支 ${branch}` };
    }
    this.store.upsertReadyWorktree(archiveId, {
      ...existing,
      status: 'kept',
      updatedAt: new Date().toISOString()
    });
    this.lastReconcileAt.delete(archiveId);
    this.invalidateRepoWorktreeCache(meta?.lastPath);
    const prefs = this.store.resolveEffectivePreferences(archiveId);
    this.store.appendPmMessage(
      archiveId,
      workspaceName,
      {
        role: 'sys',
        text: `已暂缓合并分支 \`${branch}\`，代码与 Worktree 保留待后续处理。`
      },
      prefs.pmRollover
    );
    return { ok: true, message: `已保留分支 ${branch}` };
  }
}
