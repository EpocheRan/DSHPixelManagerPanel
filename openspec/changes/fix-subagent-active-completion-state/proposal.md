# Change Proposal: fix-subagent-active-completion-state

## 背景与真实取证（DSH v0.4.0-rc.2）

通过检查运行中 DSH v0.4.0-rc.2（`@deepseek-ai/dsh-subagent`、`@deepseek-ai/dsh-tool-subagent`、`@deepseek-ai/dsh-jobs`、`@deepseek-ai/dsh-client-ui-session-status`）真实源码与本插件 `RuntimeHub` / `task-synthesis.ts`，确认根因如下：

1. **DSH 异步子 Agent 模型**：`subagent` / `subagent_fork` 工具调用 `ctx.subagents.startActivation(...)` 后立即返回子 Agent 名称；DSH 明确指示父会话「仅剩等待子 Agent 结果时应直接结束当前轮次，勿睡眠或轮询，后续由运行时自动投递完成通知唤醒父会话进入新一轮」。因此父会话**必然**在子 Agent 仍在执行期间先发出 `turn/end(completed)`、`agent/status: 'idle'` 与 `api-session/status: false`。
2. **多级嵌套与后台任务真实信号**：
   - `subagent/start`（`SubagentRunInfo`）与 `subagent/end`（`SubagentRunEndInfo`，携带 `stopReason: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'`）使用**直接父会话** `parentSessionId`（A → B → C 时，C 的 `parentSessionId` 为 B 而非 A），而非根会话。
   - `dsh-subagent/src/manager.ts` 在子 Agent 结束时先调用 `parent.followup(subagent-settled)` 将结果入父收件箱，再同步发出 `subagent/end`；父会话在下一微任务/事件循环才唤醒进入新一轮汇总最终回复。
   - `ctx.jobs`（后台 `pwsh`/`bash` 等任务）拥有独立于父轮次的 `running` / `stopping` 生命周期，同样可挂在父会话或子 Agent 下。
   - `dsh-client-ui-session-status` 仅监听 `session/event` 的 `turn/end` 即更新 `completedTurn`，不会因活跃子 Agent 抑制 `completionUnread`。
3. **本插件原有缺陷**：
   - `RuntimeHub` 仅用扁平 `subagentCounts` 按直接 `parentSessionId` 计数，既不沿祖先链归并嵌套子 Agent，也不接入 `ctx.jobs`，且在 `api-session/status: false` / `agent/status: 'idle'` / `turn/end` / `hydrateLiveSessions` / `markSessionRead` / `createWorkspaceStateProvider` / `notifyDispatchedWorkerSettled` 中完全未将其纳入运行态门禁，导致父轮一结束就提前加入 `completedSessions`、冻结计时器、触发验收合并卡与自动合并、提前把半成品回传 PM、解除归档保护。
   - 客户端 `synthesizeDeskTasks` 与 `StudioMainPanel` 仅按直接 `parentId` 计数且仍以父会话自身的 `st?.running` 与 `st?.unread` 判定完成，覆盖了 Host 的活跃子任务状态，导致画布马仔停工、顶部活跃计数归零并展示错误已读/完成态。

## 目标与方案

1. **契约与持久化（TypeBox）**：在 `src/contracts/office-panel.schema.ts` 新增 `ChildActivityStopReasonSchema`、`ActiveChildRunSchema` 与 `SessionChildActivitySchema`，向后兼容扩展 `OfficeTask.childActivity`、`QuickQaSession.subagents/childActivity` 与 `PmMeta.sessionChildActivities`。
2. **增量活跃子任务引擎（`src/host/child-activity-tracker.ts`）**：
   - O(1) 增量索引活跃子 Agent（支持多级嵌套沿 `rootOf`/祖先链归并至根会话、区分本地与外部 provider、追踪子 Agent `agent/paused` 待确认态）与后台 `jobs`（归并至所属根会话）。
   - **父轮先结束保护**：只要根会话仍有活跃子 Agent / 后台任务，父会话 `turn/end` / `idle` / `status=false` 不得进入 `completedSessions`、不冻结计时器、不触发 `scheduleTurnSettled`（验收卡/自动合并）、不触发 `notifyDispatchedWorkerSettled`、不将 Quick QA 标为 `done`、不解除归档保护、拒绝标记已读（HTTP 409）。
   - **子任务全部结束后的唤醒宽限与真实终态结算**：最后一个子任务结束且父会话处于空闲等待时，进入短暂 `awaitingParentWake` 宽限窗（默认 450ms）等待 DSH 投递 `subagent-settled` 唤醒父会话汇总最终答复；父会话唤醒并跑完最终轮次后一次性按正常流程结算并回传 PM（附子 Agent 终态摘要）；若宽限后父会话未唤醒且全部子任务正常完成则一次性结算，若有子任务失败/中止/拒答/超限或孤儿超时则按真实异常终态标记 `error` 并通知 PM，绝不重复结算/重复回传/双验收卡；绝不绕过 `OutputTruncationGovernor` 的 `max-tokens` 截断续写逻辑。
   - **重启/热重载恢复与保守孤儿回收**：启动时结合 `PmMeta.sessionChildActivities`、`ctx.agents.list()`、`sessionController.list()`、`ctx.jobs.list()` 与异步 `ctx.subagents.listDescendants()` 对账恢复仍在运行的子任务，清理已失联本地子进程与超时无活动孤儿（保守超时：运行态 30 分钟、待确认态 60 分钟，且先以 `listDescendants` 复核），并在线清理会话归档/删除时的残留记录。
3. **客户端合成与 UI 对齐**：修正 `task-synthesis.ts`、`StudioMainPanel.ts`、`PixelStudioCanvas.ts` 与 `TaskDrawer.ts`，支持多级子 Agent 归并与 Host `childActivity` 优先运行态判定，画布马仔保持工作态，悬浮卡与任务抽屉清晰展示「子 Agent 运行中 / 子 Agent 待确认 / 后台任务运行中」提示，禁止提前展示已读与去合并按钮。
