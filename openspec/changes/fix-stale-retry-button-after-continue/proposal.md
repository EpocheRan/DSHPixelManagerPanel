# Change Proposal: fix-stale-retry-button-after-continue

## 背景与真实取证（DSH v0.4.0-rc.2 + 插件源码）

结合运行中 DSH v0.4.0-rc.2（`@deepseek-ai/dsh-client-ui-chat`、`@deepseek-ai/dsh-client-ui-conversation`、`@deepseek-ai/dsh-api-session-controller`、`@deepseek-ai/dsh-client-ui-session-status`）源码与本插件客户端/Host 源码取证，定位根因如下：

1. **DSH 原生 `SessionStatusService` 在新轮次开始时不清除上一轮失败标记**：
   - `@deepseek-ai/dsh-client-ui-session-status/src/index.ts` 仅监听 `session/event` 的 `turn/end` 更新 `SessionReadRecord.failed = (reason.kind === 'error')`，在用户手动继续发出新消息触发 `turn/start` 时**不会**清零 `failed`。
   - 插件内嵌视图（`NativeConversationHost`）通过 `source: 'controllerOperation'` 挂载会话（非 DSH `mainView`），因此 `UiSessionStatus` 在整个新轮次运行期间仍持续上报 `completionUnread: true` 与 `completionFailed: true`（映射为 `st.failed = true`），直到新一轮产生新的 `turn/end`。
2. **本插件客户端合成与按钮状态缺陷**：
   - `src/client/task-synthesis.ts` 将 `Boolean(st?.failed)` 与 `isHostTruncBlocked` 放在 `!isParentRunning && !hasBlockingChildWork` 之前无条件判定 `isError`，并屏蔽了 `isConfirm` 与 `isRunning`。导致上一轮失败后用户手动继续发送新消息进入运行态时，`task.status` 仍被锁死为 `'error'`，工位顶部操作栏（`PmWorkbench.ts`）与底部任务抽屉（`TaskDrawer.ts`）持续保留过期的「重试」按钮，且像素画布工位持续停留在报错红态。
   - 点击「重试」后客户端缺少同步乐观消费（`retryingTaskIds`）与防连击锁，且 PM/Quick QA 截断横幅未结合客户端实时运行态收敛过期「继续输出」按钮。
3. **本插件 Host 状态与重试接口竞态缺陷**：
   - `src/host/runtime-hub.ts` 中 `user/message` 仅在截断命中时清理 `errorSessions`；`buildSnapshot` / `createWorkspaceStateProvider` / `markTaskRead` 中 `isError` 优先于 `isRunning`；重启/热重载回放 `captureSessionWorktreeHistory` 未按持久化事件顺序校验最新轮次是否已被继续；`retryErrorTask` 与 `continueTruncatedSession` 缺少运行态/在途锁/最新未继续失败轮次核验，存在竞态点击触发重复请求的风险。
4. **内嵌原生对话流防御层（`NativeConversationHost`）**：
   - DSH 当前 `TurnErrorNodeView` 仅渲染静态错误行、`ModelRetryItem` 仅渲染自动重试历史折叠行（`已重试模型请求（1/3）`），但为防 DSH 后续或槽位扩展在历史失败块中渲染行内重试动作按钮，需在 `.pm-studio-native-conv`（`pm` / `desk` / `qa`）作用域内对已被新轮次或运行态取代的历史失败块中的行内重试按钮做结构化隐藏、禁用、清焦点与点击拦截，同时完整保留历史错误信息与最新未继续失败轮次的正常重试入口，卸载或离开视图时恢复原生状态。

## 目标与改动范围

- **客户端状态与按钮收敛**：`src/client/task-synthesis.ts`、`src/client/components/StudioMainPanel.ts`、`src/client/components/PmWorkbench.ts`、`src/client/components/TaskDrawer.ts`
- **Host 状态与幂等重试门禁**：`src/host/runtime-hub.ts`
- **内嵌原生会话流防残留净化器**：`src/client/components/NativeConversationHost.ts`、`src/client/styles.ts`
- **回归测试与验证**：`scripts/test-stale-retry-button.mjs`、`package.json`
