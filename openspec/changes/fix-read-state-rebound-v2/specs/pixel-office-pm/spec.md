# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: Host 订阅 DSH 阅读流并与持久化已读双向收敛
Host SHALL 订阅 DSH `sessionStatus.follow(signal)` 阅读记录流，并将插件持久化已读与 DSH 阅读记录双向收敛。DSH 报告非运行中会话 `readTurn >= completedTurn` 且 `manualUnread === false` 时，Host MUST 移除 `completedSessions` 并落盘 `readCompletedSessionIds` 与 `readCompletedSessionTurns`；启动水合 MUST 先等待 DSH 阅读基线，严禁把 DSH 已读或已结案工位复活为未读。若 DSH 记录滞后于插件已读（同轮次），Host MUST 保持已读并幂等补写 DSH。

#### Scenario: 原生查看已读工位在热重载与 20 分钟待命期满后不复活绿勾
- **WHEN** 已派发工位完成轮次后用户在工作台或原生会话中已将其读完（DSH `readTurn >= completedTurn` 且 `completionUnread === false`），随后发生插件热重载或 Host 重启，且 20 分钟静默待命窗口期满
- **THEN** Host 启动水合通过 DSH 阅读基线将该会话收敛为持久化已读且不加入 `completedSessions`，客户端合成器亦不会在待命期满后从 `hostTasks` 复活未读绿勾，工位平稳离席不再回弹

### Requirement: 真实完成轮次落盘与防延迟写覆写
`markSessionReadInternal` MUST 综合内存 `completedTurns`、DSH `sessionStatus` 与会话日志解析真实 `completedTurn`，严禁写入伪 `0` 导致历史 `turn/end` 回放反杀已读。`PmStore` 异步延迟落盘 MUST 通过档案单调写序号防竞态，严禁覆盖更新的同步 `saveMeta`；档案合并与重绑定 MUST 保留 `readCompletedSessionTurns`。`POST /api/pixel-office-pm/task/touch` MUST 仅刷新 `lastTouchedAt` 不伪造 `acknowledgedAt`；客户端合成器在 DSH 明确 `st.unread === false` 且非活跃态时 MUST NOT 从 `hostTasks` 复活未读绿勾。

#### Scenario: 休眠已完成工位重启后点击已读不被历史 turn 回放反杀
- **WHEN** 某工位在第 5 轮完成后经历插件热重载且尚未载入内存日志，用户点击「已读」完成落盘，随后系统加载该会话历史事件并读取到历史 `turn/end`（`turn=5`）
- **THEN** 已读记录保存了真实轮次（或未写入伪 `0`），后续快照持续保留该会话于 `readCompletedSessionIds`，不会因历史回放重新标为未读；仅当第 6 轮真正启动并完成时才重新提示未读

#### Scenario: 延迟落盘异步写与同步标记已读并发时不丢失已读状态
- **WHEN** 某档案存在待刷盘的延迟写入（如 `recordSessionTouch`），在 `flushDeferredWritesAsync` 异步落盘期间用户触发同步 `markSessionCompletedRead`
- **THEN** 磁盘 `meta.json` 最终保留已读标记，后续重新加载 `PmStore` 或重启 Host 不会丢失该会话的 `readCompletedSessionIds`

#### Scenario: 点击运行中工位仅刷新触摸时间不伪造已读确认
- **WHEN** 用户在画布或任务抽屉点击一个正在运行的工位触发 `POST /api/pixel-office-pm/task/touch`
- **THEN** 仅更新 `sessionLifecycles[sid].lastTouchedAt`，不写入伪造的 `acknowledgedAt`，工位保持运行态与计时胶囊语义一致
