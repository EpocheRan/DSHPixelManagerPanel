# Change Proposal: sync-external-merged-worktree-card

## 背景与问题

当工位分支（例如 `pm/b7595f5c-35jmov`）已在工位提交变更并生成 `readyWorktrees` 待验收卡（`status: "pending"`）后，若该分支经由外部 Git CLI（如 `git merge`）合入 `main`，但 `readyWorktrees` 状态尚未同步：

1. 用户在验收卡点击「合并到 main」时，`executeSerializedMerge` 调用 `preflightMergeAsync` 检测到 `aheadCommits === 0 && changedFiles === 0`，直接返回误导性报错「分支 ... 相对 main 没有可合并的提交变更；请先提交工位改动后再合并」，既未同步卡片为 `merged`，也未清理已合并的旧 Worktree。
2. 若原工位会话（`sourceSessionId`）已在后续轮次切入新的 Worktree（如 `pm/b7595f5c-fz7joi`）继续运行，`runWorktreeGcAsync` 与 `executeSerializedMerge` 仅凭 `busy.sessionIds.has(sourceSessionId)` 便跳过旧分支 `pm/b7595f5c-35jmov`，导致旧卡片长期滞留为 `pending` 且旧 Worktree 无法自动回收。

## 目标与方案

仅在 `src/host/worktree-orchestrator.ts` 中收口「外部已合并分支状态同步」与「已迁移会话占用判定」：

1. **精确判定已迁移会话**：`collectRunningWorktreeState` 补充记录活跃会话当前所在的分支与目录；当 `sourceSessionId` 已迁移到其他分支或目录时，不再将其视为继续占用已合并的旧 Worktree，避免阻断旧分支的 GC 同步与清理；若活跃会话路径未知则维持 fail-closed。
2. **外部已合并分支幂等同步**：在 `executeSerializedMerge` 预检返回 `aheadCommits === 0 && changedFiles === 0` 且存在 `pending` 验收卡时，若经 Git 祖先关系核验证明该分支已真实合入 `baseBranch`（且 Worktree 干净），不再伪造合并提交，也不报「请先提交工位改动」，而是将验收卡状态同步为 `merged`、追加系统纪要并触发已合并 Worktree 清理；对从未提交过的空壳分支仍严格拒绝空合并。
3. **GC 补扫已移除目录的过期卡**：`runWorktreeGcAsync` 除扫描仍在册的 Worktree 外，对目录已被外部移除但仍滞留 `pending` 且已合入 `baseBranch` 的卡片同样同步为 `merged`。
