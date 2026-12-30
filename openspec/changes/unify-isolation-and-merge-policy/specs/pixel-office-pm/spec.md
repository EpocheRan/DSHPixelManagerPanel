# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: 策略隔离代码与分支合并方式设置页及冲突处理 Loading 禁用态
插件设置页（`PixelSettingsSection`）SHALL 将原「多任务隔离代码」更名为「策略隔离代码」，文案明确说明由通用调度 V2 策略调度，仅提供「策略隔离」（`worktree`）与「共用主目录」（`shared`）两项；「分支合并方式」提供「每次问我」（`confirm`）与「自动合并」（`auto_green`）两项。当工作区某待合并分支验收卡处于 `conflictResolving: true`（PM 自动派发或手动触发解冲突进行中）时，前端 MUST 保持该验收卡可见，将其全部操作按钮切换为 Loading 样式且全部 `disabled`，并展示正在自动处理冲突的进度提示。

#### Scenario: 冲突处理进行中验收卡保留显示且全部按钮为 Loading 禁用态
- **WHEN** 某分支验收卡 `status === 'pending'` 且 `conflictResolving === true`
- **THEN** 该卡片保留显示在 PM 验收横幅中，所有操作按钮均呈 Loading 样式且 `disabled === true`，直至后端解冲突任务结束清除 `conflictResolving`
