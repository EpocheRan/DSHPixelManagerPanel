# Change: 消除自动合并窗口期「去合并」按钮与待合并态闪现

## Why
当用户启用自动合并（`mergePolicy === 'auto_green'`）且独立 Worktree 工位刚完工时，Host 会先推送 `status: 'done'` 且携带旧 `worktree` 的快照（120ms），随后在 350ms 结算防抖、预检建卡与异步自动合并/重建 `dist` 完成前持续暴露未合并分支；同时 `TaskDrawer` 仅判断 `task.status === 'done' && !task.read && task.worktree`，既未感知 `mergePolicy`，也未感知自动合并进行中态，导致顶部操作行短暂闪出绿色「去合并」按钮，像素画布悬停卡也会短暂闪出「待合并 / 待 L3 预检合并」。

## What Changes
1. **契约层（`src/contracts/office-panel.schema.ts`）**：在 `WorktreeInfoSchema` 与 `WorktreeAcceptanceCardSchema` 中新增快照态可选字段 `autoMerging` 与 `autoMergeFallback`。
2. **Host 运行时（`src/host/runtime-hub.ts`、`src/host/index.ts`）**：将 `pendingSettleTimers`、异步 `onSessionTurnSettled`（`settlingSessions`）与 `autoMergeBranchHandler` 执行全程连续映射为 `autoMerging: true`；当自动合并因提交门禁失败、冲突重试耗尽或主工作区脏阻断回退人工时标记 `autoMergeFallback: true`，合入成功或重启新一轮时清除。
3. **客户端统一口径（`src/client/merge-ui-state.ts`、`TaskDrawer.ts`、`PixelStudioCanvas.ts`、`PmWorkbench.ts`、`StudioMainPanel.ts`、`styles.ts`）**：抽取统一合并展示阶段判定 `resolveTaskMergeUiPhase` 与 `isMergeCardManualActionable`，在 `auto_green` 自动合并窗口期隐藏绿色「去合并」按钮并展示紧凑「自动合并中…」状态，同步对齐画布悬停卡与工作台合并横幅口径；仅在手动模式（`confirm`）或自动合并失败/冲突/阻断需人工介入时展示「去合并」。
