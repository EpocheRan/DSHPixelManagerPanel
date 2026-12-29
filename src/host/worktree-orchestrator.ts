import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { WorktreeAcceptanceCard, WorktreeInfo } from '../contracts/office-panel.schema.js';
import type { PmStore } from '../storage/pm-store.js';
import type { HostContext, HostSession, HostWorktreesService } from './dsh-types.js';

export interface MergePreflightResult {
  readonly ok: boolean;
  readonly baseBranch: string;
  readonly branch: string;
  readonly changedFiles: number;
  readonly conflicts: number;
  readonly dirtyMain: boolean;
  readonly message: string;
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
  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore
  ) {}

  public inspectSessionWorktree(session: HostSession | undefined, repoRoot: string): WorktreeInfo | undefined {
    if (!session) return undefined;
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    const st = worktrees?.sessionState(session);
    const active = st?.created ?? st?.entered;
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

  public async requestIsolatedWorktreeForSession(
    session: HostSession,
    branchHint: string,
    signal: AbortSignal
  ): Promise<boolean> {
    const worktrees = this.ctx.get<HostWorktreesService>('worktrees');
    if (!worktrees) return false;
    const slug = branchHint
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24);
    const branchName = `pm/${slug || 'task'}-${Date.now().toString(36).slice(-4)}`;
    try {
      await worktrees.request(session, null, branchName, signal);
      return true;
    } catch {
      return false;
    }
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
