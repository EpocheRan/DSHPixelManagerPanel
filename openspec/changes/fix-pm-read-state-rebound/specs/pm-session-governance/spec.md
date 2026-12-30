# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 已读必须同时写入 DSH 与插件持久状态
点击「已读」时，客户端 MUST 在 DSH reading baseline 就绪时调用 `sessionStatus.mark(sessionId, false)`；Host `markTaskRead` MUST 幂等写入 `meta.readCompletedSessionIds`，按已观察 `completedTurn` 调用 `sessionStatus.mark` 并等待完成，不得用无上限 turn 吞掉并发新结果。不同工位并发已读 MUST 各自落盘，同工位重复点击 MUST 去重；持久化失败 MUST 回滚乐观读态。DSH 同步失败 MUST NOT 阻止插件持久化，并 SHALL 提示。

#### Scenario: 点击已读清除两套未读事实
- **WHEN** 用户在已完成工位点击「已读」，DSH `completionUnread=true` 且插件尚未记录该 id
- **THEN** DSH reading record 的 `readTurn` 推进到最新 `completedTurn`，插件 `meta.json` 与快照 `readCompletedSessionIds` 均包含该 id；重复点击不会重复写入；Host 快照不再返回该 done 工位

### Requirement: 刷新/重连/多终端不得让已读绿勾回弹
`PmLeader.readCompletedSessionIds` MUST 在快照中下发当前工作区已读 id；客户端任务合成 MUST 将 `locallyReadIds` 与持久化已读集合并作为 `readSet`。即使 DSH 仍报告陈旧 `completionUnread=true`，已读工位 MUST NOT 被合成为绿色待读工位；selected read 工位仅在选中时保留，并 MUST 标记 `read: true`。

#### Scenario: 重挂载后 DSH 仍 unread 但插件已读
- **WHEN** 用户已读后刷新页面/重挂载面板或打开第二个客户端，`locallyReadIds` 为空但快照 `readCompletedSessionIds` 含该会话，DSH `completionUnread` 仍为 true
- **THEN** 未选中的已读工位不出现；若该工位仍被 `activeTarget` 选中，它保留会话视图但 `read: true`、`progress` 为已读；老板 `hasDone` 与工位举牌/完成气泡均不出现

### Requirement: 已读工位不显示绿色完成提示
`OfficeTask.read===true` 时，`PixelStudioCanvas` MUST 把该工位显示为 idle 而不是 done，老板 `hasDone` MUST 忽略 read 任务；`TaskDrawer`/`PmWorkbench` MUST NOT 为 read 任务显示「已读」按钮，且 `待读` 计数 MUST 排除 read 任务。

#### Scenario: 选中的已读调研工位保持打开但无绿勾
- **WHEN** 调研工位已完成并已读，用户仍停留在该工位会话（`activeTarget.type==='task'`）
- **THEN** 工位/老板不举绿色对勾，任务行不显示「已读」按钮，进度文案显示「已读，可继续查看会话」，会话内容仍可查看

### Requirement: 只有真正的新结果才重新提示未读
新 run 开始时 Host MUST 清除该会话旧已读 id，客户端 MUST 清除该会话 optimistic read；`turn/start` MUST 清除旧已读标记，`turn/end` MUST 更新 `completedTurn`。快照 MUST 比较已读 turn 与最新 completed turn，只有真正更新的完成事件或 DSH `completedTurn > readTurn` 时，工位才 SHALL 重新显示未读完成提示。

#### Scenario: 已读后开始新一轮并完成
- **WHEN** 已读工位收到新的 running 事件并完成新一轮
- **THEN** 旧 `readCompletedSessionIds` 被移除、`locallyReadIds` 清空；新轮次完成前不显示 done；完成后工位重新以未读 done 出现，点击已读再次消失且幂等
