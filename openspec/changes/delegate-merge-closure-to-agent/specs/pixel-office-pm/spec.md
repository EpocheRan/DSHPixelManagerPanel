# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: 「去合并」点击即真实合并且全状态可见反馈
任务抽屉的「去合并」按钮 MUST 把 `branch` 传给宿主既有合并链路（`POST /worktree/merge`）并真实发起合并，MUST NOT 只切换视图或静默无反应。合并中、成功、失败与已交由 agent 处理 MUST 均有明确可见状态（按钮 pending 态、状态胶囊或提示）。`resolveTaskMergeUiPhase` 的显示条件（含自动合并窗口期不闪现「去合并」）MUST 保持不变。

#### Scenario: 点击「去合并」后立即进入合并中并按结果反馈
- **WHEN** 用户点击任务抽屉中 `manual_merge` 阶段的「去合并」
- **THEN** 按钮同步变为「合并中…」且 `disabled` / `aria-busy`，宿主返回后分别呈现：合并成功提示、失败原因提示，或「已交由 agent 收口」提示

#### Scenario: 已交由 agent 收口与需人工决策在任务行可见
- **WHEN** 宿主把合并收口交给 agent（`mergeClosure.state = 'agent_working'`）或升级人工（`'needs_human'`）
- **THEN** 任务抽屉对应行显示「agent 收口中…」或「需人工决策」状态胶囊（悬浮可见原因），不再出现点击后无反应
