# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 合并与暂缓操作即时反馈且防重复提交
`PmWorkbench` 的任务分支合并卡片在「合并到 main」/「暂不合并」点击后 MUST 立即进入 pending 视觉态：按钮文案变为「合并中…」/「处理中…」、`disabled=true`、`aria-busy="true"`，并显示进行中进度文案与指示器；`StudioMainPanel` MUST 在发起请求前同步设置 pending 状态，并用同步 in-flight 锁保证同一 tick 的连点只发出一次请求。请求成功或失败后 MUST 恢复按钮可用并清除 pending。

#### Scenario: 点击合并后立即出现待处理反馈
- **WHEN** 用户点击 `pm/task-2b0li9 → main`（15 文件 · 1 冲突）的「合并到 main」，宿主尚未返回
- **THEN** 下一次提交（实测约 5ms）按钮即显示「合并中…」并 disabled/aria-busy，卡片显示「正在预检冲突并合并到目标分支，请稍候…」；同一 tick 的第二次点击不产生第二次合并请求

### Requirement: 合并错误反馈不被 SSE 快照清除
`StudioMainPanel` 收到 SSE snapshot 时 MUST NOT 无条件清空 `statusMessage`；合并/暂缓失败必须保留 409/404 返回的可读错误文案，直到用户发起下一次操作或出现新错误。只有 SSE 传输错误恢复时 SHALL 清除对应的连接提示。

#### Scenario: 冲突失败提示在后续 SSE 帧后仍可见
- **WHEN** 宿主合并预检返回 409「预检发现 ... 存在合并冲突」，随后客户端又收到一帧普通 snapshot
- **THEN** 卡片仍保持可见，错误提示仍显示冲突原因，按钮恢复为「合并到 main」可再次点击；成功后卡片随新快照移除

### Requirement: 宿主合并链路异步且不阻塞事件循环
`WorktreeOrchestrator.mergeApprovedBranch()` MUST 为异步实现，使用异步 git 子进程（`preflightMergeAsync` 并行 status/rev-parse 与 diff/merge-tree，`runGitSafeAsync` 执行 checkout/merge/abort），MUST NOT 在合并期间用 `execFileSync` 独占宿主事件循环；`recordBranchReadyForAcceptance()` 同样 SHALL 使用异步 preflight；同一 archive 的并发合并 SHALL 被 in-flight 守卫拒绝并返回可读忙碌提示；预检失败 MUST NOT 触发 `notifyChanged()` 快照广播（冲突数刷新时除外），成功后才广播；提交与卡片落盘后 SHALL 立即返回，`worktree remove`/`branch -d` 后台执行并在失败时用递归删除 + `worktree prune` 兜底。

#### Scenario: 冲突数真实回写且成功合并不等目录清理
- **WHEN** 卡片初始 `conflicts=0`，预检发现多个冲突文件（真实仓库历史场景为 2 个文件），或 15 文件零冲突合并成功后 Windows 目录删除耗时约 0.8s
- **THEN** 合并接口返回 409 时真实冲突文件数已回写卡片并广播，错误文案与卡片一致；成功合并的 HTTP 响应在提交与卡片落盘后即返回，不等待 `worktree remove`，后台随后完成目录与分支清理且无空孤儿目录残留

#### Scenario: 15 文件合并与冲突预检不卡住宿主事件循环
- **WHEN** 合成仓库存在 15 个变更文件的分支，分别执行 1 冲突预检与完整合并，同时存在 20ms 定时器
- **THEN** 冲突预检约 150ms、完整合并约 420～530ms 内完成，但事件循环定时器延迟均保持约 20～30ms（断言 `<150ms`）；冲突不改动 main，成功合并删除 worktree 与分支并写入 `project.md`；同 archive 第二次并发合并被拒绝为正在执行
