# Change Proposal: fix-premature-merge-card

## 背景与问题

用户补充反馈：像素工位区仍在忙、修复会话尚未结束时，右侧已出现 `pm/task-2b0li9 → main / 15 文件 · 零冲突` 合并卡（「合并到 main」可点），可能误导用户在未完成状态点击合并。日志取证还原了完整时序：

1. **修复会话仍在运行**：`session-43455abd` 在 `2026-12-29T14:01:02Z` 开始第 4 轮（贯穿冲突解决、验收登记修复、verify/build/hot reload），直到 `14:14:49Z` 才 `turn/end`；14:01:11Z PM 文字说明「我已让原工位补上正确的验收登记，并解决它与最新 main 的 1 处冲突；完成后就能看到合并请求」。
2. **会话 worktree 绑定与真实编辑分支脱节**：该会话 `11:16:40Z` 进入旧 Worktree `.../task-2b0li9`（分支 `pm/task-2b0li9`），但 `13:36:51Z` `workspace-root/change` 切到临时 Worktree `.../pm-task-2b0li9-2h2npl`（分支 `pm/pm-task-2b0li9-2h2npl`）；第 4 轮通过绝对路径/`workdir` 实际修改并提交旧分支 `pm/task-2b0li9`。插件缓存/PM 快照只看到当前临时分支，运行中排除集只含临时分支。
3. **hot reload 触发 reconcile 误登记**：`14:12:31Z` 修复会话启用/热重载插件；插件重启后 reconcile 扫描到干净且已提交的旧分支 `pm/task-2b0li9`，`excludeBranches` 因绑定失配未包含它，于 `14:13:08Z` 前写入 `readyWorktrees` pending 卡（15 文件/零冲突）。此时工位仍在运行，`readyWorktrees` 只按「干净提交 + 分支 ahead」判定，不看运行态/会话归属。
4. **验收卡无运行态/归属**：`WorktreeAcceptanceCard` 只有 status pending/merged/kept，没有 `sourceSessionId` 或 `inProgress`；`PmWorkbench` 直接 `readyWorktrees.filter(status==='pending')` 渲染且按钮恒可点；`mergeApprovedBranch` 也没有运行中守卫。`onSessionTurnSettled` 在每轮结束（running=false 短暂窗口）就会登记，可能被 queued followup 立刻续跑。
5. **与前两个问题共享状态刷新缺陷**：hot reload/`/snapshot` 后台 reconcile、`api-session/status`、`onSessionTurnSettled`、`scheduleBroadcast` 都走同一快照广播；只要写卡时未带运行态/归属，SSE 就会立即把「已完成」错觉推给客户端。合并卡「零冲突」本身来自当时分支对最新 main 的真实 merge-tree（14:13:08 预检确实零冲突），但**验收状态未就绪**，快照未区分「预检通过」与「工位运行中，验收未结束」。

## 目标与方案

1. **记录会话 worktree 历史**：`RuntimeHub` 订阅 `plugin:worktree/entered` / `plugin:worktree/created` 以及真实日志中切换临时 worktree 时写入的 `workspace-root/change`，并在启动/热重载、`api-session/added`、运行态恢复时扫描 live session 内存日志（`snapshotEvents()`）重建；`onSessionTurnSettled` 与 `reconcile` 的运行中排除集同时按 **当前 worktree path、当前分支、历史 worktree path/分支、sessionId** 计算，解决「当前 cwd 是临时分支、实际提交在旧分支」的绑定失配。路径按子目录包含关系匹配，避免 cwd 指向 worktree 子目录时漏判。
2. **登记前运行态守卫与防抖**：`onSessionTurnSettled` 在异步 inspect / preflight 前后都检查会话状态，运行中/暂停待确认/出错中断时不登记；`pendingSettleTimers` 对单轮结束延迟 350ms 再登记，避开实测仅 2ms 的 queued followup 续跑窗口；`WorktreeAcceptanceCard` 增加可选 `sourceSessionId` 记录归属；`reconcile` 增加 `excludePaths` 并在每次异步 preflight 后二次复验运行态，阻塞「preflight 期间会话重新 running」的 TOCTOU。
3. **只允许干净提交登记**：`WorktreeInfo` 增加 `committedFiles` / `dirtyFiles`，`onSessionTurnSettled` 与 `recordBranchReadyForAcceptance` 仅在 `committedFiles > 0 && dirtyFiles === 0` 且 preflight `changedFiles > 0` 时写卡，根治真实日志中「7 个未提交脏文件 / 0 commit ahead 被登记为零冲突、已完成收口」的误判。
4. **快照标记 `inProgress` 并隐藏不可操作合并卡**：`buildSnapshot` 对 `pending` 卡计算 `inProgress`（sourceSessionId 正在运行 / 分支在当前或历史运行集合 / worktreePath 被占用）；忙碌态覆盖 running、paused/confirm、error 中断窗口；`PmWorkbench` 只展示 `status==='pending' && inProgress !== true` 的卡，并交叉核对实时 `leaderTasks`（running/confirm/error）消除 120ms SSE 延迟窗口；`tasks[].worktree.waitingMerge` 也排除 inProgress。
5. **服务端合并/暂缓守卫与冲突刷新**：`POST /worktree/merge`、`POST /worktree/keep` 先调用 `RuntimeHub.isBranchInProgress()`，运行中直接返回 409 可读提示；`WorktreeOrchestrator.mergeApprovedBranch` 再加一层当前运行工位守卫，并在合并前检查工作树 `status --porcelain`，拒绝仍有未提交修改的 pending 卡（避免合并后 `worktree remove` 丢弃未提交工作）。成功合并推进 base 后后台强制 reconcile 其余 `pending` 卡，使「main 已前进但仍显示过期零冲突」的卡片刷新为真实冲突数；工位解决冲突并提交后再次 reconcile 才会恢复真实的零冲突。
6. **回归验证**：新增 `scripts/test-merge-ready-gating.mjs` 覆盖「workspace-root/change + 子目录 cwd 历史」「sourceSessionId 归属」「paused/error/防抖门控」「脏/0 提交拒绝」「preflight 期间续跑中止」「idle 后释放」「新 worktree/entered 事件实时生效」；新增 `scripts/test-merge-ready-reconcile.mjs` 用真实临时 Git 仓库覆盖「运行中不误登记 → idle 补登记 → main 前进后冲突数刷新 → 解决冲突后零冲突复验 → 脏工作树拒绝登记」；`test-pm-history-ui.mjs` 断言 `inProgress` 卡不渲染合并按钮。

## Impact

- Affected specs: `pm-session-governance`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/host/runtime-hub.ts`, `src/host/worktree-orchestrator.ts`, `src/host/index.ts`, `src/client/components/PmWorkbench.ts`, `scripts/test-merge-ready-gating.mjs`, `scripts/test-merge-ready-reconcile.mjs`, `scripts/test-pm-history-ui.mjs`
