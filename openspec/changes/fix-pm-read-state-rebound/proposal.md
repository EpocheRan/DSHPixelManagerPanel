# Change Proposal: fix-pm-read-state-rebound

## 背景与问题

用户更正反馈：像素面板中老板/PM 与调研工位举着绿色对勾牌；调研结果原本已经「已读」，之后绿色勾又出现（已完成/待查看提示回弹）。用户原话：「不是，第一个是『已读』了，结果又出现了绿色的勾」。这是 PM 主面板已读状态一致性缺陷，不是内容重复调研。

真实数据与代码取证：

1. 生产档案 `~/.dsh/plugins/pixel-pm/projects/DSHPixelManagerPanel--c335f53c/meta.json` 的 `readCompletedSessionIds` 已持久化 7 个会话，其中包含三个 `[调研]` 只读会话（`session-23985383`、`session-499f2201`、`session-997922b4`）；档案 `DSHPixelManagerPanel--8f8a84e7` 也包含同一批已读 id。说明用户确实点过已读，且插件磁盘状态记录了已读。
2. 但 UI 的绿色对勾/举牌来自两套互不同步的「未读」事实：
   - **Host 快照任务**：`completedSessions`（内存）+ `meta.readCompletedSessionIds`（磁盘）。
   - **客户端画布任务**：`StudioMainPanel` 用 DSH `sessionStatus.completionUnread` 合成任务，只叠加 React 内存 `locallyReadIds` 过滤。
3. 点击「已读」只写了插件 `meta.json` 并删除 Host 内存 `completedSessions`；**没有清除 DSH 的共享 reading records**。DSH `UiSessionStatus` 仍保持 `completionUnread=true`。`locallyReadIds` 只存在于当前 React mount，刷新/重挂载/重连即丢失，于是所有已读工位重新被合成为 `done`，老板与工位同时重新举绿勾。
4. `activeTarget` 持久化在 `sessionStorage`；旧逻辑 `isSelectedDesk` 会绕过未读过滤并把该会话回退为 `status: 'done'`，因此即使已经读过的工位被重新选中/刷新恢复，也会再次出现绿勾。
5. 与上一轮合并卡问题同属状态一致性链路：异步/多来源写回缺少统一权威，快照与客户端各自计算；本轮将已读事实双写到 DSH reading records 与插件持久层，并由快照下发已读集合供重挂载兜底。

## 目标与方案

1. **已读双写与 turn 语义**：`RuntimeHub` 监听/水合 `turn/end` 维护每个会话最新 `completedTurn`，在 `meta.readCompletedSessionTurns` 记录已读 turn；`markTaskRead` 只按已观察到的 turn（而非无上限 turn）调用 Host `sessionStatus.mark`，等待其完成后再广播，避免吞掉并发完成的新 turn。`turn/start` 清除旧已读标记，`turn/end` 更新 `completedTurn`；若快照发现 `completedTurn > readTurn`，旧已读 id 不再下发，新结果重新显示未读。关闭/清扫 Quick Q&A 时同样同步 DSH reading record。客户端 `markTaskReadEverywhere` 在 `readingReady !== false` 时调用 `uiSession:sessionStatus.mark(sessionId, false)`，并与插件 `POST /task/mark-read` 并行；任一侧失败不丢另一侧，DSH 失败会提示「DSH 未读状态同步失败（插件已记录已读）」。
2. **快照下发已读集合**：`PmLeader` 增加可选 `readCompletedSessionIds`，由 Host 从持久化 meta 过滤当前工作区会话后下发；客户端合成任务时 `readSet = locallyReadIds ∪ 当前 leader.readCompletedSessionIds`，刷新/重连/多终端仍可抑制陈旧的 DSH `completionUnread`。
3. **已读工位先消绿勾**：客户端合成器保留被选中的已读工位以便继续查看会话，但标记 `read: true`；`PixelStudioCanvas` 的老板 `hasDone`、工位举牌/完成气泡与迷你显示器均忽略 `read` 任务，改为 idle；`TaskDrawer`/`PmWorkbench` 不再为 read 任务显示「已读」按钮与「待读」计数。快照/任务契约增加可选 `read`、`readCompletedSessionIds` 字段。
4. **新内容才重新未读**：新 run 开始时 Host `clearReadFlagForSession` 移除旧已读 id，客户端 `locallyReadIds` 在 running 或收到更新快照且 DSH 新未读时清除；DSH 新 `turn/end` 递增 `completedTurn` 超过 `readTurn` 后重新 `completionUnread=true`，此时才允许绿色勾再次出现。
5. **并发点击与失败回滚**：`handleMarkTaskRead` 使用 `read:${pmId}:${taskId}` 独立锁而非共享 `'other'` 锁，连续点击不同工位都会落盘，同一工位重复点击只发一次；插件持久化失败时回滚乐观已读并提示，DSH 同步失败但插件成功时保留已读并提示。`readClickRevisionRef`/`pendingReadIdsRef` 只在收到更新的 Host 快照且 DSH 报新未读时清理本地乐观读态。
6. **回归验证**：新增 `scripts/test-pm-read-state.mjs`，覆盖 Host 已读持久化/幂等/重启保持/快照下发、新 run 清除旧已读并重新未读、热重载 turn 2 不被 turn 1 已读 id 遮蔽；客户端合成器覆盖陈旧 DSH unread + 持久化已读的刷新回弹、选中已读工位 `read:true/idle`、乐观已读、新内容重新未读；验证客户端与 Host 均调用 DSH mark、readingReady 未就绪时跳过误报、DSH 失败时仍持久化并提示；并用真实 `StudioMainPanel` 手动 React harness 验证并发不同工位已读都落盘、同工位双击去重、持久化失败回滚。

## Impact

- Affected specs: `pm-session-governance`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/host/dsh-types.ts`, `src/host/runtime-hub.ts`, `src/client/types.ts`, `src/client/session-selectors.ts`, `src/client/task-synthesis.ts`, `src/client/read-state.ts`, `src/client/components/StudioMainPanel.ts`, `src/client/components/PixelStudioCanvas.ts`, `src/client/components/TaskDrawer.ts`, `src/client/components/PmWorkbench.ts`, `scripts/test-pm-read-state.mjs`
