# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 真实当前 Turn 执行计时契约、状态机与重启恢复
系统 SHALL 在 `src/contracts/office-panel.schema.ts` 定义 `TaskTimerStateSchema` 并以可选字段挂载至 `OfficeTaskSchema.timer` 与 `QuickQaSessionSchema.timer`，同时在 `StudioSnapshotSchema` 附带可选 `serverTimeMs`。Host `RuntimeHub` MUST 以当前打开的真实 `turn/start` 时间戳（衔接 Worktree 创建预热与派发锚点）维护每个工作会话的净执行计时状态，严禁使用 `session.createdAt` 或 `session.updatedAt` 替代计时起点；仅在状态跃迁时随既有快照广播下发，严禁每秒推送 SSE。

#### Scenario: Followup 再次提问与报错重试重置本轮计时
- **WHEN** 某工位或小兄弟完成上一轮任务（`done` / `error` / 已读待命）后，收到 Followup 指令或用户点击重试并触发新一轮 `turn/start`
- **THEN** Host 将该会话计时状态重置为 `accumulatedMs = 0`、`runningSinceMs = turnStartTime`，客户端头顶计时从 `00:00` 重新开始计数

#### Scenario: 等待用户确认暂停冻结、恢复后无缝续计
- **WHEN** 运行中的工位触发 `agent/paused`（进入 `confirm` 待确认态），停留一段时间后再收到 `agent/resumed` 恢复运行
- **THEN** 暂停期间将已运行毫秒数结算至 `accumulatedMs` 并清除 `runningSinceMs`（冻结不增长），恢复后设置新的 `runningSinceMs` 从暂停处无缝续计，不将等待人工审批的时间计入执行耗时

#### Scenario: 刷新、热重载、Host 重启恢复与前后端时钟偏差校准
- **WHEN** 正在运行的工位或小兄弟遭遇页面刷新、SSE 重连、插件热重载或 Host 重启，或服务端与浏览器时钟存在数分钟偏差
- **THEN** Host 在 `hydrateFromHost()` 阶段通过尾扫 `session.snapshotEvents()` 定位当前未闭合的 `turn/start.time` 精确复原计时起点（缺失时按派发时间降级，绝不回退旧 `createdAt`）；客户端利用 `StudioSnapshot.serverTimeMs` 与 `performance.now()` 建立单调时钟锚点，计算结果不会出现负数、回跳或时差偏移

#### Scenario: Quick QA 转正继承/重置与关闭清理
- **WHEN** 桌旁小兄弟原地转正为正式工位（`promote_quick_qa`），或被手动关闭（`/quick-qa/close`）、归档、移除
- **THEN** 若转正时同一 turn 仍在运行则无缝继承当前计时，若老调研已结束并附带新开发指令则从 `00:00` 启动新轮计时；关闭、归档或会话移除时 Host 立即清除内存中的计时记录，无残留泄漏
