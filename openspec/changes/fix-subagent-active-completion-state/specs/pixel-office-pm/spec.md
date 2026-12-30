# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: 虚拟工作室活跃子任务视觉与交互防误判
当某一级工位会话存在活跃子 Agent（含多级嵌套）或后台任务时，客户端 `synthesizeDeskTasks` 与像素画布/任务抽屉 SHALL 结合 Host `childActivity` 与客户端多级祖先归并结果保持该工位为 `running` 态（严禁被 DSH 原生 `completionUnread` 覆盖为 `done` 或静置已读态）；工位像素小人 MUST 保持工作动画且不举完成绿勾，悬浮卡与任务抽屉 MUST 清晰展示「子 Agent 运行中 / 子 Agent 待确认 / 后台任务运行中」可辨提示，且隐藏「已读」与「去合并」操作按钮。

#### Scenario: 父会话空闲但子 Agent 仍在运行时画布与抽屉持续显示进行中
- **WHEN** DSH 原生 `sessionStatus` 对父会话上报 `running: false` 与 `unread: true`，而该会话在 Host `childActivity` 或客户端嵌套子会话中仍有活跃子 Agent
- **THEN** 客户端合成任务状态保持 `running`（`read` 不为 `true`）、展示全树 `subagents` 计数与「子 Agent 运行中」进度提示，工位小人保持工作态且顶部活跃计数计入该工位，任务抽屉不显示「已读」或「去合并」按钮
