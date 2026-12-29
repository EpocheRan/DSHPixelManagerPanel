# Change Proposal: fix-pm-merge-click-feedback

## 背景与问题

用户反馈：PM 主面板「对话」页任务分支合并卡片（`pm/task-2b0li9 → main`，`15 文件 · 1 冲突`）点击「合并到 main」后会卡顿一下，前端表现为点了没反应。取证结果：

1. **点击到可见反馈之间没有 pending 文案**：`PmWorkbench` 的合并按钮只有 `disabled: props.busy`，点击后 `StudioMainPanel.runAction()` 确实同步调用了 `setBusy(true)`，但按钮文案仍为「合并到 main」，没有「合并中…」、进度文案或 `aria-busy`；`disabled` 样式也几乎无视觉变化，用户无法判断点击是否生效。`runAction` 亦无同步 in-flight 锁，同 tick 连点可能重复 POST。
2. **合并请求是宿主事件循环上的全同步 git 链**：`POST /worktree/merge` 直接调用 `worktreeOrchestrator.mergeApprovedBranch()`，内部用 `execFileSync('git', ...)` 依次执行 `status --porcelain`、`rev-parse --verify`、`diff --name-only`、`merge-tree --write-tree`、`checkout`、`merge --no-ff`、`worktree remove`、`branch -d`。合成 15 文件干净合并实测 **451ms 连续阻塞**（并发 20ms 定时器直到 451.3ms 才触发）；真实仓库 15 文件分支基线 `status` 43.8ms、`rev-parse` 37.3ms、`diff` 42.4ms、`merge-tree` 43.0ms，同步 preflight 串行约 166ms。冲突场景（1 冲突）同样要跑完整 preflight，然后才返回 409。
3. **失败反馈会被随后 SSE 清掉**：路由在 preflight 失败（`ok:false`）时仍调用 `runtimeHub.notifyChanged()` 广播快照；客户端 `subscribeStudioSnapshot` 收到任意 snapshot 都 `setStatusMessage(null)`，与 409 响应存在竞态，可能把「预检发现合并冲突」错误提示抹掉。用户只感到“卡了一下，什么也没发生”。
4. **与「载入历史…」同源**：合并的同步 git 链与历史首屏 `session/follow`、SSE 广播共用 DSH 宿主事件循环；合并期间历史页、流式输出与其它会话状态更新都会排队。合并后客户端还要接收全量快照并重渲染整壳（虽已有 selector/memo 隔离原生对话，但合并结果本身需要一次快照刷新）。

## 目标与方案

1. **即时 optimistic pending 反馈（客户端）**：点击合并/暂不合并时，在事件处理同步阶段进入 pending：按钮文案改「合并中… / 处理中…」，设置 `disabled`、`aria-busy` 与 `data-pm-*-pending` 标记，并在卡片内显示带旋转指示的「正在预检冲突并合并到目标分支，请稍候…」；所有操作加 `actionLockRef` 同步防连点；完成后（成功/失败）恢复。
2. **错误提示不被 SSE 消失**：`StudioMainPanel` 仅在清理 SSE 传输错误时清对应消息，收到 snapshot 不再无条件清空 `statusMessage`；`runAction` 的错误会一直显示到下一次用户操作或新错误。
3. **宿主合并异步化 / 不阻塞事件循环**：`mergeApprovedBranch` 改为 async，改用已有 `preflightMergeAsync`（status/rev-parse 并行、diff/merge-tree 并行）与 `runGitSafeAsync`（checkout/merge/abort）；加 archive 级 in-flight 守卫，重复合并返回可读忙碌提示；失败预检不调用 `notifyChanged()`（除非刷新了卡片冲突数），只返回当前 snapshot 与 409 错误信息；成功后再广播。任务收口时的 `recordBranchReadyForAcceptance` 也改为异步 preflight，避免回合结束瞬间同步 git 阻塞宿主。删除不再使用的同步 `detectDefaultBaseBranch/preflightMerge/runGitSafe`，并为 `runGitSafeAsync` 注入 `GIT_OPTIONAL_LOCKS=0` 避免只读命令争抢 index 锁。
4. **成功路径去除 `worktree remove` 长尾**：真实仓库 `git worktree remove` 实测约 835ms（占成功合并约 60%）。合并提交与 `meta.json`（`status: merged`）落盘后立即返回 200，把 `git worktree remove`、失败时的 `fs.promises.rm` + `worktree prune` 兜底与 `branch -d` 移到后台执行，避免 HTTP 响应与按钮 pending 被目录清理拖住。
5. **冲突数真实化与卡片一致**：从 `git merge-tree` 输出解析真实冲突文件数（不再硬编码 1）；预检发现冲突数变化时回写卡片并广播，避免“卡片显示零冲突、报错说有冲突”；卡片存在冲突时显示冲突提示，明确需先在工位解决。
6. **回归验证**：新增 `scripts/test-merge-feedback.mjs` 覆盖 15 文件/1 冲突的异步 preflight、20ms 定时器 lag（断言 `<150ms`）、15 文件完整合并、in-flight 守卫、后台 worktree/branch 清理、冲突数回写与 project.md 记录；`scripts/test-pm-history-ui.mjs` 增加合并/暂缓 pending 文案、disabled、aria-busy、进度 copy 与冲突提示断言；JS DOM 点击实验验证 click→pending 约 5ms、双击只 1 次 POST、409 错误在随后 SSE 后仍可见、失败后卡片冲突数刷新、成功后卡片移除。

## Impact

- Affected specs: `pm-session-governance`
- Affected code: `src/client/components/PmWorkbench.ts`, `src/client/components/StudioMainPanel.ts`, `src/client/styles.ts`, `src/host/index.ts`, `src/host/worktree-orchestrator.ts`, `scripts/test-merge-feedback.mjs`, `scripts/test-pm-history-ui.mjs`
