import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WorktreeAcceptanceCard, WorktreeInfo } from '../contracts/office-panel.schema.js';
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

export interface MergePreflightResult {
  readonly ok: boolean;
  readonly baseBranch: string;
  readonly branch: string;
  readonly changedFiles: number;
  readonly conflicts: number;
  readonly conflictFiles?: readonly string[];
  readonly dirtyMain: boolean;
  readonly message: string;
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
const WORKTREE_INSPECT_TTL_MS = 5_000;

function runGitSafeAsync(cwd: string, args: string[], timeoutMs = 8000): Promise<GitExecResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        // Read-only queries should never take the optional index lock; write
        // commands still take the locks they require.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout: String(stdout ?? '').trim(), stderr: '' });
          return;
        }
        const e = err as { message?: string };
        resolve({
          ok: false,
          stdout: String(stdout ?? '').trim(),
          stderr: String(stderr || e.message || 'git failed').trim()
        });
      }
    );
  });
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

export class WorktreeOrchestrator {
  private readonly boundWorktrees = new Map<string, ActiveWorktreeBinding>();
  private readonly lastReconcileAt = new Map<string, number>();
  private readonly reconcileInflight = new Map<string, Promise<number>>();
  private readonly snapshotWorktreeCache = new Map<string, SnapshotWorktreeCacheEntry>();
  private readonly snapshotRefreshInflight = new Map<string, Promise<WorktreeInfo | undefined>>();
  private readonly snapshotCacheGen = new Map<string, number>();
  private readonly mergeInflight = new Set<string>();
  private globalCacheGen = 0;

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore
  ) {}

  private getSessionCacheVersion(sessionId: string): string {
    return `${this.globalCacheGen}:${this.snapshotCacheGen.get(sessionId) ?? 0}`;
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
        return { mergedOrGone: true };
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
          return { mergedOrGone: true };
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
              return { mergedOrGone: true };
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
    const versionBefore = this.getSessionCacheVersion(session.id);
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

    if (this.getSessionCacheVersion(session.id) === versionBefore) {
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
  } {
    const branches = new Set<string>();
    const paths = new Set<string>();
    const sessionIds = new Set<string>();
    const agents = this.ctx.get<HostAgentsService>('agents');
    const workingDirectory = this.ctx.get<HostWorkingDirectoryService>('workingDirectory');
    if (!agents || typeof agents.list !== 'function') return { branches, paths, sessionIds };
    let list: ReturnType<HostAgentsService['list']> = [];
    try {
      list = agents.list() ?? [];
    } catch {
      return { branches, paths, sessionIds };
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
      if (cwd) paths.add(normalizeFsPath(cwd));
      const active = this.getCachedSessionWorktree(session, repoRoot, archiveId);
      if (active?.branch) branches.add(active.branch);
      if (active?.path) paths.add(normalizeFsPath(active.path));
    }
    return { branches, paths, sessionIds };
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
    const titles = existing
      ? existing.titles.includes(taskTitle)
        ? existing.titles
        : [...existing.titles, taskTitle]
      : [taskTitle];

    const card: WorktreeAcceptanceCard = {
      branch: worktree.branch,
      worktreePath: worktree.path,
      baseBranch: preflight.baseBranch,
      titles,
      changedFiles: preflight.changedFiles || worktree.changedFiles,
      conflicts: preflight.conflicts,
      testsPassed: worktree.testsPassed,
      ...(existing?.sourceSessionId ?? sourceSessionId
        ? { sourceSessionId: existing?.sourceSessionId ?? sourceSessionId }
        : {}),
      status: 'pending',
      updatedAt: new Date().toISOString()
    };

    this.store.upsertReadyWorktree(archiveId, card);
    this.invalidateSessionWorktreeCache();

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
    const preflight = await this.preflightMergeAsync(repoRoot, worktree.branch, worktree.baseBranch);
    if (preflight.changedFiles <= 0) return undefined;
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
    baseBranch?: string
  ): Promise<MergePreflightResult> {
    const targetBase = baseBranch ?? (await detectDefaultBaseBranchAsync(repoRoot));
    const [statusMain, branchExists] = await Promise.all([
      runGitSafeAsync(repoRoot, ['status', '--porcelain'], 3000),
      runGitSafeAsync(repoRoot, ['rev-parse', '--verify', branch], 3000)
    ]);
    const dirtyMain = Boolean(statusMain.ok && statusMain.stdout.length > 0);
    if (!branchExists.ok) {
      return {
        ok: false,
        baseBranch: targetBase,
        branch,
        changedFiles: 0,
        conflicts: 0,
        dirtyMain,
        message: `未找到特性分支 ${branch}`
      };
    }

    const [diffNames, probe] = await Promise.all([
      runGitSafeAsync(repoRoot, ['diff', '--name-only', `${targetBase}...${branch}`], 3000),
      runGitSafeAsync(repoRoot, ['merge-tree', '--write-tree', targetBase, branch], 4000)
    ]);
    const changedFiles =
      diffNames.ok && diffNames.stdout ? diffNames.stdout.split(/\r?\n/).filter(Boolean).length : 0;
    if (changedFiles === 0) {
      return {
        ok: false,
        baseBranch: targetBase,
        branch,
        changedFiles: 0,
        conflicts: 0,
        dirtyMain,
        message: `分支 ${branch} 相对 ${targetBase} 没有可合并的提交变更；请先提交工位改动后再合并`
      };
    }
    const hasConflicts = !probe.ok && /CONFLICT/i.test(`${probe.stdout}\n${probe.stderr}`);
    const conflictFiles = hasConflicts
      ? extractConflictFiles(`${probe.stdout}\n${probe.stderr}`)
      : [];
    const conflicts = hasConflicts ? Math.max(1, conflictFiles.length) : 0;

    if (dirtyMain) {
      return {
        ok: false,
        baseBranch: targetBase,
        branch,
        changedFiles,
        conflicts,
        ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
        dirtyMain: true,
        message: `主工作区存在未提交改动，请先提交或暂存后再合并 ${branch} 到 ${targetBase}`
      };
    }
    if (hasConflicts) {
      return {
        ok: false,
        baseBranch: targetBase,
        branch,
        changedFiles,
        conflicts,
        ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
        dirtyMain: false,
        message: `预检发现 ${branch} 与 ${targetBase} 存在合并冲突（${conflicts} 个文件），已中止自动合并`
      };
    }
    return {
      ok: true,
      baseBranch: targetBase,
      branch,
      changedFiles,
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
    if (!fs.existsSync(pmPoolDir)) return 0;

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
      const meta = this.store.getMetaByArchiveId(archiveId);
      const busy = this.collectRunningWorktreeState(repoRoot, archiveId);
      let updatedCount = 0;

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

        const preflight = await this.preflightMergeAsync(repoRoot, branch, baseBranch);
        if (preflight.changedFiles <= 0) {
          continue;
        }
        // The session may have resumed or moved while preflight was in flight;
        // never write a pending card from a stale idle observation.
        if (opts?.isStillBusy?.(branch)) continue;
        const busyAfter = this.collectRunningWorktreeState(repoRoot, archiveId);
        if (
          busyAfter.branches.has(branch) ||
          anyBusyPathOccupies(busyAfter.paths, entry.path) ||
          (existing?.sourceSessionId !== undefined && busyAfter.sessionIds.has(existing.sourceSessionId))
        ) {
          continue;
        }

        if (
          existing &&
          existing.status === 'pending' &&
          existing.changedFiles === preflight.changedFiles &&
          existing.conflicts === preflight.conflicts &&
          existing.baseBranch === preflight.baseBranch &&
          path.resolve(existing.worktreePath) === entry.path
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

      return updatedCount;
    })().finally(() => {
      if (this.reconcileInflight.get(archiveId) === task) {
        this.reconcileInflight.delete(archiveId);
      }
    });

    this.reconcileInflight.set(archiveId, task);
    return task;
  }

  public async mergeApprovedBranch(
    archiveId: string,
    workspaceName: string,
    repoRoot: string,
    branch: string
  ): Promise<{ ok: boolean; message: string; card?: WorktreeAcceptanceCard }> {
    if (this.mergeInflight.has(archiveId)) {
      return { ok: false, message: '当前工作区已有合并在执行，请稍候再试' };
    }
    this.mergeInflight.add(archiveId);
    try {
      const meta = this.store.getMetaByArchiveId(archiveId);
      const existing = meta?.readyWorktrees.find((w) => w.branch === branch);
      const busy = this.collectRunningWorktreeState(repoRoot, archiveId);
      if (
        busy.branches.has(branch) ||
        anyBusyPathOccupies(busy.paths, existing?.worktreePath) ||
        (existing?.sourceSessionId !== undefined && busy.sessionIds.has(existing.sourceSessionId))
      ) {
        return {
          ok: false,
          message: `分支 ${branch} 对应的工位仍在运行，请等待验收完成后再合并`
        };
      }
      // A pending card can become dirty after it was registered (e.g. a
      // follow-up edit or an interrupted repair). Never merge that branch:
      // `worktree remove` would otherwise discard uncommitted work.
      if (
        existing?.worktreePath &&
        fs.existsSync(existing.worktreePath) &&
        normalizeFsPath(existing.worktreePath) !== normalizeFsPath(repoRoot)
      ) {
        const statusRes = await runGitSafeAsync(existing.worktreePath, ['status', '--porcelain'], 3000);
        if (!statusRes.ok || statusRes.stdout.trim().length > 0) {
          return {
            ok: false,
            message: `分支 ${branch} 的工位仍有未提交修改，请先在工位提交或清理后再合并`
          };
        }
      }
      const baseBranch = existing?.baseBranch ?? (await detectDefaultBaseBranchAsync(repoRoot));
      // Async preflight: git status/rev-parse/diff/merge-tree run in parallel
      // child processes, so the Host event loop (history follow, SSE, other
      // sessions) keeps responding while a 15-file merge is being checked.
      const preflight = await this.preflightMergeAsync(repoRoot, branch, baseBranch);

      if (!preflight.ok) {
        let updatedCard: WorktreeAcceptanceCard | undefined;
        if (existing && existing.conflicts !== preflight.conflicts) {
          updatedCard = {
            ...existing,
            conflicts: preflight.conflicts,
            updatedAt: new Date().toISOString()
          };
          this.store.upsertReadyWorktree(archiveId, updatedCard);
          this.invalidateSessionWorktreeCache();
        }
        return {
          ok: false,
          message: preflight.message,
          ...(updatedCard ? { card: updatedCard } : {})
        };
      }

      const checkout = await runGitSafeAsync(repoRoot, ['checkout', baseBranch], 5000);
      if (!checkout.ok) {
        return { ok: false, message: `切换至 ${baseBranch} 失败：${checkout.stderr}` };
      }

      const merge = await runGitSafeAsync(
        repoRoot,
        ['merge', '--no-ff', branch, '-m', `merge: ${branch}`],
        30_000
      );
      if (!merge.ok) {
        await runGitSafeAsync(repoRoot, ['merge', '--abort'], 5000);
        return { ok: false, message: `合并失败并已自动回滚：${merge.stderr || merge.stdout}` };
      }

      // The merge is already committed. Clean the worktree directory and
      // branch in the background so the HTTP response does not wait for
      // Windows directory removal (measured ~0.8s on the real repo).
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
        testsPassed: true,
        ...(existing?.sourceSessionId ? { sourceSessionId: existing.sourceSessionId } : {}),
        status: 'merged',
        updatedAt: new Date().toISOString()
      };

      this.store.upsertReadyWorktree(archiveId, updated);
      this.lastReconcileAt.delete(archiveId);
      this.invalidateSessionWorktreeCache();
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
    } finally {
      this.mergeInflight.delete(archiveId);
    }
  }

  private async cleanupMergedWorktree(
    repoRoot: string,
    worktreePath: string | undefined,
    branch: string
  ): Promise<void> {
    if (worktreePath && fs.existsSync(worktreePath)) {
      const removed = await runGitSafeAsync(repoRoot, ['worktree', 'remove', worktreePath], 10_000);
      if (!removed.ok && fs.existsSync(worktreePath)) {
        // Windows can leave locked/empty worktree directories behind; fall
        // back to a recursive delete and prune git's worktree metadata.
        try {
          await fs.promises.rm(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
        } catch {
          // Best effort: the branch deletion below still runs.
        }
        await runGitSafeAsync(repoRoot, ['worktree', 'prune'], 5000);
      }
    }
    await runGitSafeAsync(repoRoot, ['branch', '-d', branch], 5000);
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
    this.invalidateSessionWorktreeCache();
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
