# Change Proposal: converge-merge-conflict-status

## 背景与问题

1. **同一流程被渲染成多条状态**：自动解冲突时，PM 工作台合并验收卡的三个按钮同时进入 loading（「自动解冲突中…」+ 两条「冲突处理中…」），下方再叠一条进度文案；任务抽屉行另有「agent 收口中…」「需人工决策」状态胶囊。用户明确要求删除全部状态胶囊，只保留一行说明文案。
2. **存在重复派发窗口**：`dispatchConflictResolution` 没有单飞守卫。提示词已发出但 agent 尚未进入 `running` 的启动窗口内，分支不被视为占用，此时再次触发（手动点击「去合并」、`/worktree/resolve-conflict`、其它事件）会再发一次解冲突提示词。

## 目标与方案

1. **只保留一行说明文案**：流程进行中，合并验收卡只渲染一行说明文案（行首转圈），文案随阶段微调措辞（检测冲突 / 已派工位同步基线并解冲突 / 验证并合并 / 暂缓合并 / agent 自主收口）并始终位于同一位置；不渲染任何状态胶囊、阶段状态条或 loading 按钮。任务抽屉行不再渲染合并收口状态胶囊，收口状态改由该行既有的详情文案表达。不新增装饰元素，`resolveTaskMergeUiPhase` 与自动合并窗口期不闪现「去合并」的规则不变。
2. **冲突处理单飞幂等**：`PmEngine.dispatchConflictResolution` 对同一 `archiveId + branch` 加单飞守卫（派发进行中、收口 agent 仍在运行、启动窗口内），命中时幂等返回 `alreadyResolving` 且不再发送提示词；agent 回合落定后清除守卫允许再次派发。自动合并、手动合并收口与 `/worktree/resolve-conflict` 共用该守卫；修复结果不渲染成任何状态。
3. **回归**：新增 `scripts/test-merge-conflict-status.mjs` 覆盖「冲突时只出现这一行说明、不再渲染任何状态胶囊」与重复触发去重；同步更新既有合并卡与任务抽屉断言。

## Impact

- Affected specs: `pixel-office-pm`, `pm-session-governance`
- Affected code: `src/client/merge-ui-state.ts`, `src/client/components/PmWorkbench.ts`, `src/client/components/TaskDrawer.ts`, `src/client/styles.ts`, `src/host/pm-engine.ts`, `src/host/index.ts`, `scripts/test-merge-conflict-status.mjs`, `scripts/test-merge-closure-delegation.mjs`, `scripts/test-pm-history-ui.mjs`, `scripts/test-merge-policy-and-isolation.mjs`
