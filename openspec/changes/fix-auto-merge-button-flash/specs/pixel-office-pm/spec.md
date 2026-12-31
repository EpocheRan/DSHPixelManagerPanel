# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: 自动合并窗口期隐藏「去合并」按钮与全端合并态口径统一
当工作区有效策略为自动合并（`mergePolicy === 'auto_green'`）时，Host SHALL 在 `WorktreeInfo` 与 `WorktreeAcceptanceCard` 快照中持续透出 `autoMerging`（覆盖完工结算防抖、预检建卡、自动提交、合并与 `dist` 重建全程）与 `autoMergeFallback`（回退人工态）。`TaskDrawer`、`PixelStudioCanvas` 与 `PmWorkbench` MUST 共用统一判定：在 `auto_green` 正常结算与自动合并窗口期隐藏「去合并」与无冲突待合并提示（可展示「自动合并中…」），仅在手动模式（`confirm`）或自动合并遇冲突/阻断/失败需人工介入时展示「去合并」。

#### Scenario: auto_green 工位刚完工至自动合并完成全程不闪现「去合并」
- **WHEN** 工作区 `mergePolicy` 为 `'auto_green'`，独立 Worktree 工位完成本轮进入 `done` 态并依次经历结算防抖、预检建卡、自动合并与主仓 `dist` 重建，最终变为 `merged`
- **THEN** Host 在合并完成前的每一次快照均标记 `autoMerging: true`；任务抽屉不渲染绿色「去合并」按钮（展示紧凑「自动合并中…」态与「已读」「全屏」），画布悬停卡不显示「待合并 / 待 L3 预检合并」，PM 工作台不闪现合并横幅；合入完成并下发 `merged` 快照后「自动合并中…」平滑消退

#### Scenario: 手动模式 confirm 保留「去合并」入口且已合入分支不再提示
- **WHEN** 工作区 `mergePolicy` 为 `'confirm'`，独立 Worktree 工位完成提交并处于待合并状态；随后用户完成合并使卡片变为 `merged`
- **THEN** 待合并期间任务抽屉正常显示绿色「去合并」按钮且可跳转 PM 合并验收卡，画布悬停卡与工作台合并横幅正常展示待合并态；合入变为 `merged` 后即使 Worktree 目录尚未清理完毕也立即隐藏「去合并」

#### Scenario: auto_green 遇冲突、主仓脏阻断或提交门禁失败回退人工时恢复显示「去合并」
- **WHEN** 工作区 `mergePolicy` 为 `'auto_green'`，自动合并因冲突耗尽重试、主工作区存在阻断改动（`dirtyBlockers`）或 `pre-commit` 门禁失败转为人工处理（`autoMerging` 归假且存在 `conflicts > 0`、`dirtyBlockers` 或 `autoMergeFallback: true`）
- **THEN** 任务抽屉立即恢复显示绿色「去合并」按钮，点击后正常切至 PM 工作台处理合并/冲突
