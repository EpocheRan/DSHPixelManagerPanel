# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 运行中工位的合并卡必须隐藏且不可合并
`RuntimeHub` MUST 为每个会话记录当前与历史 worktree（分支、路径、sessionId），来源覆盖 `plugin:worktree/entered|created` 与 `workspace-root/change`，路径匹配 MUST 容忍 worktree 子目录 cwd。`buildSnapshot()` MUST 把仍被占用或归属运行中会话的 `pending` 卡标记 `inProgress: true`；`PmWorkbench` MUST NOT 渲染 `inProgress === true` 的可操作合并卡，并 SHALL 交叉核对实时任务状态。忙碌态 MUST 覆盖 running、paused/confirm 与 error 中断窗口。

#### Scenario: 临时分支 cwd + 旧分支提交的运行中会话不放出合并卡
- **WHEN** 运行中会话当前 worktree 是 `pm/pm-task-2b0li9-2h2npl`，但其历史 worktree 为 `pm/task-2b0li9` 且旧分支已有 15 文件干净提交；插件 hot reload 后 reconcile 尝试扫描该分支
- **THEN** 快照中该 pending 卡带有 `inProgress: true`，客户端不渲染「合并到 main」按钮，`isBranchInProgress` 为真，直接 POST 合并/暂缓返回 409；会话结束后下一次快照 `inProgress` 清除，卡片才可作为验收合并请求展示

#### Scenario: 运行中归属会话与实时 worktree 事件
- **WHEN** pending 卡的 `sourceSessionId` 对应会话仍在运行，或运行中会话收到新的 `plugin:worktree/entered` 事件指向另一工作树
- **THEN** 卡片保持 `inProgress` 并被隐藏/拒绝合并；`worktree/session-changed` 等事件不会误清除该守卫；只有对应会话结束（run 结束）后卡片才恢复可操作

### Requirement: 只有干净提交的工作树才能登记验收卡
`WorktreeInfo` MUST 暴露 `committedFiles`/`dirtyFiles`；`onSessionTurnSettled` 与 `recordBranchReadyForAcceptance` MUST 仅在 `committedFiles > 0 && dirtyFiles === 0` 且 preflight `changedFiles > 0` 时写入 `pending` 卡。`onSessionTurnSettled` MUST 对单轮结束做短暂防抖，并在异步 inspect/preflight 前后复验运行态；`reconcileCommittedPmWorktreesAsync` MUST 在异步 preflight 后二次复验。运行中、preflight 期间续跑或被抢占时 MUST NOT 写卡或追加「已完成收口」PM 消息。

#### Scenario: 未提交脏工作树 / 0 提交分支不得登记为可合并
- **WHEN** 工位单轮结束但 worktree 仍有未提交修改，或分支相对 base 为 0 commit，或异步 preflight 期间会话被 queued followup 重新拉起
- **THEN** `onSessionTurnSettled` / `recordBranchReadyForAcceptance` 不写入 pending 卡、不追加 PM 消息；`reconcile` 同样跳过脏工作树与 0 提交分支

### Requirement: 合并与暂缓守卫及冲突快照刷新
`WorktreeAcceptanceCard` SHALL 记录可选 `sourceSessionId`。`POST /worktree/merge`、`POST /worktree/keep` 与 `mergeApprovedBranch` MUST 对运行中工位返回 409/可读错误而不是执行合并或写死 kept；`mergeApprovedBranch` MUST 在执行合并前拒绝仍有未提交修改的工位。成功合并推进 base 后 MUST 后台强制重检其余 pending 卡的真实冲突数。

#### Scenario: main 推进后零冲突快照必须刷新，冲突解决后复验
- **WHEN** pending 卡最初为 0 冲突，另一个分支合并推进了 main 产生新冲突；随后原工位把 main 合入并提交冲突解决
- **THEN** 合并成功后后台强制 reconcile 将卡片 `conflicts` 更新为真实冲突数；冲突解决提交后再次 reconcile 才恢复为 0 冲突，且只有对应会话空闲时才可作为可操作卡展示
