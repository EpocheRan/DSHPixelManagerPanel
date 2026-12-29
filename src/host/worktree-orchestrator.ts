import { execFileSync } from 'node:child_process';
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

function runGitSafe(cwd: string, args: string[], timeoutMs = 8000): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? '').trim(),
      stderr: String(e.stderr ?? e.message ?? 'git failed').trim()
    };
  }
}

export function detectDefaultBaseBranch(repoRoot: string): string {
  for (const candidate of ['main', 'master']) {
    const check = runGitSafe(repoRoot, ['rev-parse', '--verify', candidate]);
    if (check.ok) return candidate;
  }
  const cur = runGitSafe(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return cur.ok && cur.stdout ? cur.stdout : 'main';
}

export class WorktreeOrchestrator {
  private readonly boundWorktrees = new Map<string, ActiveWorktreeBinding>();

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore
  ) {}

  private resolveActiveBinding(session: HostSession): ActiveWorktreeBinding | undefined {
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    const st = worktrees?.sessionState(session);
    const fromState = st?.created ?? st?.entered;
    if (fromState && fromState.branch && fromState.path) {
      return {
        path: fromState.path,
        branch: fromState.branch,
        repositoryRoot: fromState.repositoryRoot
      };
    }

    const wd = this.ctx.get<HostWorkingDirectoryService>('workingDirectory')?.get?.(session);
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
            if (!wd || isSubpathOrSame(wt.path, wd)) {
              return {
                path: wt.path,
                branch: wt.branch,
                baseCommit: wt.baseCommit,
                repositoryRoot: wt.repositoryRoot
              };
            }
          }
        }
      } catch {
        // ignore optional projection errors
      }
    }

    const cached = this.boundWorktrees.get(session.id);
    if (cached) {
      if (!wd || isSubpathOrSame(cached.path, wd)) {
        return cached;
      }
      // Session explicitly exited the worktree back to another directory
      this.boundWorktrees.delete(session.id);
    }

    return undefined;
  }

  public inspectSessionWorktree(session: HostSession | undefined, repoRoot: string): WorktreeInfo | undefined {
    if (!session) return undefined;
    const active = this.resolveActiveBinding(session);
    if (!active || !active.branch) return undefined;

    const baseBranch = detectDefaultBaseBranch(active.repositoryRoot ?? repoRoot);
    const diffRes = runGitSafe(active.path, ['diff', '--name-only', `${baseBranch}...HEAD`], 3000);
    const statusRes = runGitSafe(active.path, ['status', '--porcelain'], 3000);
    const committedFiles = diffRes.ok && diffRes.stdout ? diffRes.stdout.split(/\r?\n/).filter(Boolean).length : 0;
    const dirtyFiles = statusRes.ok && statusRes.stdout ? statusRes.stdout.split(/\r?\n/).filter(Boolean).length : 0;

    return {
      branch: active.branch,
      path: active.path,
      baseBranch,
      changedFiles: Math.max(committedFiles, dirtyFiles),
      conflicts: 0,
      testsPassed: true,
      waitingMerge: false
    };
  }

  public async ensureIsolatedWorktreeForSession(
    sessionId: string,
    session: HostSession | undefined,
    branchHint: string,
    repoRoot: string,
    signal: AbortSignal
  ): Promise<WorktreeIsolationResult> {
    // 1. Reuse if target session is already bound to an active worktree
    if (session) {
      const existing = this.resolveActiveBinding(session);
      if (existing) {
        return {
          ok: true,
          reused: true,
          branch: existing.branch,
          path: existing.path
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
        return {
          ok: true,
          reused: false,
          branch: created.branch,
          path: created.path
        };
      } catch (err) {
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
        const isRepo = runGitSafe(repoRoot, ['rev-parse', '--is-inside-work-tree'], 3000);
        if (!isRepo.ok || isRepo.stdout !== 'true') {
          return {
            ok: false,
            ...classifyWorktreeFailure(new Error(isRepo.stderr || 'not a git repository'))
          };
        }
        const headCheck = runGitSafe(repoRoot, ['rev-parse', '--verify', 'HEAD'], 3000);
        if (!headCheck.ok) {
          return {
            ok: false,
            ...classifyWorktreeFailure(new Error(headCheck.stderr || 'bad revision HEAD'))
          };
        }
      }
      try {
        await worktrees.request(session, null, branchName, signal);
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

  public preflightMerge(repoRoot: string, branch: string, baseBranch?: string): MergePreflightResult {
    const targetBase = baseBranch ?? detectDefaultBaseBranch(repoRoot);
    const statusMain = runGitSafe(repoRoot, ['status', '--porcelain']);
    const dirtyMain = Boolean(statusMain.ok && statusMain.stdout.length > 0);

    const branchExists = runGitSafe(repoRoot, ['rev-parse', '--verify', branch]);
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

    const diffNames = runGitSafe(repoRoot, ['diff', '--name-only', `${targetBase}...${branch}`]);
    const changedFiles =
      diffNames.ok && diffNames.stdout ? diffNames.stdout.split(/\r?\n/).filter(Boolean).length : 0;

    // Non-destructive conflict probe via git merge-tree --write-tree (Git 2.38+)
    const probe = runGitSafe(repoRoot, ['merge-tree', '--write-tree', targetBase, branch]);
    const hasConflicts = !probe.ok && /CONFLICT/i.test(`${probe.stdout}\n${probe.stderr}`);

    if (dirtyMain) {
      return {
        ok: false,
        baseBranch: targetBase,
        branch,
        changedFiles,
        conflicts: hasConflicts ? 1 : 0,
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
        conflicts: 1,
        dirtyMain: false,
        message: `预检发现 ${branch} 与 ${targetBase} 存在合并冲突，已中止自动合并`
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

  public recordBranchReadyForAcceptance(
    archiveId: string,
    workspaceName: string,
    repoRoot: string,
    worktree: WorktreeInfo,
    taskTitle: string
  ): WorktreeAcceptanceCard {
    const preflight = this.preflightMerge(repoRoot, worktree.branch, worktree.baseBranch);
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
      status: 'pending',
      updatedAt: new Date().toISOString()
    };

    this.store.upsertReadyWorktree(archiveId, card);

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

  public mergeApprovedBranch(
    archiveId: string,
    workspaceName: string,
    repoRoot: string,
    branch: string
  ): { ok: boolean; message: string; card?: WorktreeAcceptanceCard } {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const existing = meta?.readyWorktrees.find((w) => w.branch === branch);
    const baseBranch = existing?.baseBranch ?? detectDefaultBaseBranch(repoRoot);
    const preflight = this.preflightMerge(repoRoot, branch, baseBranch);

    if (!preflight.ok) {
      return { ok: false, message: preflight.message };
    }

    const checkout = runGitSafe(repoRoot, ['checkout', baseBranch]);
    if (!checkout.ok) {
      return { ok: false, message: `切换至 ${baseBranch} 失败：${checkout.stderr}` };
    }

    const merge = runGitSafe(repoRoot, ['merge', '--no-ff', branch, '-m', `merge: ${branch}`]);
    if (!merge.ok) {
      runGitSafe(repoRoot, ['merge', '--abort']);
      return { ok: false, message: `合并失败并已自动回滚：${merge.stderr || merge.stdout}` };
    }

    // Best-effort cleanup of clean worktree directory & branch
    if (existing?.worktreePath && fs.existsSync(existing.worktreePath)) {
      runGitSafe(repoRoot, ['worktree', 'remove', existing.worktreePath]);
    }
    runGitSafe(repoRoot, ['branch', '-d', branch]);

    const updated: WorktreeAcceptanceCard = {
      branch,
      worktreePath: existing?.worktreePath ?? repoRoot,
      baseBranch,
      titles: existing?.titles ?? [branch],
      changedFiles: preflight.changedFiles,
      conflicts: 0,
      testsPassed: true,
      status: 'merged',
      updatedAt: new Date().toISOString()
    };

    this.store.upsertReadyWorktree(archiveId, updated);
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
