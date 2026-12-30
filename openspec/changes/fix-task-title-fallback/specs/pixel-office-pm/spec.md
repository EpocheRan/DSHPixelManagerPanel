# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: 任务标题多源采集与可靠展示优先级
Host 与 Client SHALL 按 `当前轮次任务名 > 真实 DSH 会话标题 > PM 派发持久化非占位标题 > 首条/最新用户请求摘要` 解析任务标题；仅当全部来源均缺失时才回退为剥离 `session-` 前缀后的 `会话 <8位短ID>`。`RuntimeHub` MUST 从 `SessionSummary.projections`、`sessionProjections`、`session/title` 与按需 `sessionQuery.readTitleSnapshots` 恢复真实标题并即时广播；不得伪造旧标题，也不得以低优先级回退覆盖已生成标题。

#### Scenario: 新开任务在真实标题生成前展示可读临时标题而非会话 ID
- **WHEN** PM 新派一个工位任务（提供派发标题）或用户在工作区手动发起新会话并发送首条请求，而 DSH 会话标题与辅助模型任务名尚未生成返回
- **THEN** 任务抽屉、画布工位与 PM 活跃列表立即展示 PM 派发标题或首条用户请求摘要，不显示 `会话 <短ID>`

#### Scenario: 重启或热重载后从持久化会话投影与摘要恢复真实标题不回落 ID
- **WHEN** 插件经历宿主重启或热重载，已有会话（如 `session-1a53ab94-...`）在 DSH `SessionSummary.projections.values.title` 或 `sessionQuery.readTitleSnapshots` 中存在真实标题（如「Neon设计PM会话与归档」），且顶层 `summary.title` 缺失
- **THEN** Host 从 `projections` / `sessionProjections` / `sessionQuery` 恢复真实标题，Client 合成保底任务时同步合并前端会话摘要标题，所有展示位置均显示真实标题而非 `会话 1a53ab94`

#### Scenario: 真实会话标题生成或更新后即时广播到全部展示位
- **WHEN** 新任务在执行期间通过 `session/title` 事件或 `sessionProjections.onChanged('title')` 收到真实标题，或辅助模型生成当前任务标题
- **THEN** `RuntimeHub` 更新标题缓存并立即触发快照广播，任务抽屉、画布悬停卡、任务详情顶栏与 PM 活跃列表同步切换为最新标题

#### Scenario: 真正无标题且无消息的空会话安全回退至标准短 ID
- **WHEN** 某会话不存在 DSH 标题、无辅助模型任务名、无 PM 派发标题且无任何用户请求文本
- **THEN** 系统安全回退为剥离 `session-` 前缀后的 `会话 <8位短ID>`，不抛出异常且不出现 `会话 session-`

### Requirement: 归档恢复与续接链路防止占位标题覆盖
系统 SHALL 保护持久化任务标题与分支验收卡免受 `会话 <短ID>` / `会话 session-` 等占位串污染：`followup_desk`、`trackDispatchedSession` 与分支验收卡 MUST 拒绝用占位串覆写既有真实标题；归档后再激活的会话 MUST 恢复真实 DSH 标题或持久化非占位派发标题，且不得改变任务 ID、路由、归档或合并语义。

#### Scenario: 归档后再激活的会话恢复真实标题
- **WHEN** 一个已归档的历史任务会话经 `workspace/session-unarchiving` 或 `followup_desk` 重新激活并重新进入活跃列表
- **THEN** 系统保留或通过 `sessionQuery.readTitleSnapshots` 补拉其真实 DSH 标题（缺失时回退至持久化非占位派发标题），不退化为 `会话 <短ID>`

#### Scenario: followup 续接不重置或污染已有真实标题
- **WHEN** PM 对已有任务会话调用 `followup_desk` 且未显式传入新标题，或当前内存标题尚未水合
- **THEN** 续接逻辑保留既有真实会话标题与持久化派发标题，严禁将 `会话 <短ID>` 写入 `dispatchedSessions` 或覆盖原真实标题
