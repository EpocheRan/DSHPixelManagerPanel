# Change: PM Worktree 通用调度重构（V2）

## Why
实地审计全部工作区与现存 Worktree 后暴露出四项系统性缺陷：
1. **非 Git 工作区误报失败**：调度器假设所有工作区都是 Git 仓库，导致纯文件夹工作区在并发时直接触发 `WORKTREE_NOT_A_GIT_REPO`。
2. **只读/独立产物被过度隔离**：系统未区分任务变更性质（只读 / 独立产物 / 改受控代码），且把 `done` / `error` 当作占坑冲突，导致纯报告、只读分析和历史工位续接也被强建 Worktree。
3. **主仓粗暴 `dirtyMain` 409 死锁与首任务污染主仓**：任何无关未跟踪文件（`??`）都会阻断代码分支合并；同时第 1 个改码任务直接写主仓会导致第 2 个并发分支完工后无法合并。
4. **Worktree 清理失灵导致磁盘与分支爆炸**：Windows 目录句柄锁导致 `git worktree remove` 静默失败、空壳与外部 CLI 已合入分支永久堆积，且分支冲突缺少可控的一键回派收口。

## What Changes
- **模块 1（通用能力探测与三级变更分流）**：
  - 增加工作区 Git 能力异步探测缓存（`git_ready | git_empty | non_git`），`non_git` 自动跳过 Worktree 流程永不误报。
  - 在契约与 `pixel_pm_studio` 工具中新增项目无关的 `mutationClass`（`readonly | independent_artifact | repo_mutation`）与三态 `isolationMode`（`auto | shared | worktree`）。
  - 实行「纯净主仓（Clean Main）」默认策略（拍板 1 = A）：`git_ready` 仓库下 `isolation=worktree` 且 `mutationClass=repo_mutation` 从第 1 个任务起即进入独立 Worktree；`readonly` / `independent_artifact` 默认走共享主仓；`done` / `error` / 非 `repo_mutation` 工位不再计入活跃代码写冲突。
- **模块 2（路径求交预检、防假合并、串行合并队列与一键解冲突）**：
  - `preflightMergeAsync` 改用 `git status --porcelain=v1 -z -uall` 区分已跟踪脏改动与未跟踪新文件，仅当存在已跟踪脏改动或未跟踪文件与待合并分支改动路径存在交集时才阻断，并精确返回阻断文件清单 `dirtyBlockers`。
  - 合并前强制校验 `aheadCommits > 0 && changedFiles > 0 && worktreeDirty === 0`，彻底封死假合并；同分支并发点击去重，不同分支按工作区串行排队执行。
  - 分支验收卡展示精确冲突文件清单 `conflictFiles`，并提供需用户显式点击授权的「同步主线并解冲突」按钮（拍板 4 = A），回派原工位或绑定同 Worktree 新工位完成对齐与验证。
- **模块 3（全生命周期 WorktreeGC 与安全保护）**：
  - 清理前先对非活跃绑定会话执行 `worktrees.exit` / `workingDirectory.set(repoRoot)` 释放 Windows 目录句柄锁，再删 Worktree 并进失败重试队列。
  - 在启动、合并后、工位闲置与低频定时巡检四个时机运行 `WorktreeGC`（拍板 2 = A）：自动回收「已合入且干净（含外部 CLI 合并自动同步状态）」与「0 提交 0 改动且空闲超冷却期的空壳」及无用户文件的孤儿残留目录；对任何 `dirty > 0`、`ahead > 0`、运行中或 `kept` 分支严格只读保护、绝不删除。

## Impact
- Affected specs: `pm-session-governance`, `pixel-office-pm`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/storage/pm-store.ts`, `src/host/worktree-orchestrator.ts`, `src/host/pm-engine.ts`, `src/host/runtime-hub.ts`, `src/host/index.ts`, `src/client/api.ts`, `src/client/components/PmWorkbench.ts`, `src/client/components/StudioMainPanel.ts`, `prompts/system/pm-leader.md`
