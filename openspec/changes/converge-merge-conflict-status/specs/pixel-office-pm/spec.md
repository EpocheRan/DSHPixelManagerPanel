# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: 合并验收卡流程中只保留一行说明文案，不渲染任何状态胶囊
`PmWorkbench` 合并验收卡在同一分支任一流程进行中（检测冲突、同步基线并解决冲突、验证并合并、暂缓合并、agent 自主收口）MUST 只渲染一行说明文案（行首可带转圈指示），文案 MAY 随阶段微调措辞但 MUST 始终只有这一行且位于同一位置；MUST NOT 渲染任何状态胶囊、阶段状态条或带 loading 态的按钮。任务抽屉行 MUST NOT 渲染合并收口状态胶囊，收口状态由该行既有详情文案表达。`resolveTaskMergeUiPhase` 与自动合并窗口期不闪现「去合并」的显示规则 MUST 保持不变。

#### Scenario: 冲突处理期间只显示一行说明
- **WHEN** 某分支验收卡 `conflictResolving` 为真，agent 正在 Worktree 同步基线并解决冲突
- **THEN** 卡片只显示「检测到合并冲突，PM 已自动派发工位同步 main 并解决冲突，请稍候…」这一行说明（行首转圈），卡内不存在任何状态胶囊、阶段状态条或 loading 按钮

#### Scenario: 阶段变化时同一行就地更新
- **WHEN** 用户点击合并（进入检测冲突），随后宿主派发解冲突 agent，再随后进入验证并合并
- **THEN** 同一位置的说明行依次更新措辞，任何时刻都只有这一行说明，没有并列状态
