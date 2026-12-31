# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 结构化自动回传通道、禁止退化污染人类队列与单 Observer 共享总线
Host 在工位或只读调研结算后向 PM 投递自动回传时，MUST 仅通过受控的 `liveAgent.followup` 结构化通知路径投递（必要时先解析或恢复 `liveAgent`），严禁在 `liveAgent.followup` 不可用时退化调用 `controller.prompt({ mode: 'queue' })` 将内部 `[系统自动回传]` 文本写入人类用户队列；Host MUST 同步将结构化回传事件记录至 `PmLeader.recentFeedbackEvents`（有界滚动窗口）供 UI 独立事件轨消费；Client `NativeConversationHost` MUST 与 `PmTimelineMinimap` 共享单一 `MutationObserver` 变更总线，并支持 `nativeCapabilities` 显式能力协商以便原生支持后自动跳过冗余 DOM 净化。

#### Scenario: liveAgent 不可用时不退化写入人类用户队列并保留结构化事件
- **WHEN** 工位任务完成触发自动回传，但目标 PM 会话的 `liveAgent.followup` 暂不可用
- **THEN** Host 不调用 `controller.prompt({ mode: 'queue' })` 写入裸用户消息，同时将本次结算摘要写入 `leader.recentFeedbackEvents` 并在快照中下发至前端结构化事件胶囊

#### Scenario: 工位或只读调研标记已读后自动清除对应回传动态且刷新不复活
- **WHEN** 用户在任务面板、工位视图标记对应工位/只读调研已读，或在动态列表中点击进入对应会话触发已读，或 DSH 阅读状态同步为已读
- **THEN** Host 立即从 `recentFeedbackEvents` 中移除对应 `sessionId` 的回传动态并在快照投影中过滤已读会话事件，确保后续快照推送与页面刷新不再复活该动态条目

#### Scenario: 嵌入式 PM 对话与小地图共享单一 MutationObserver 且安全校验轻预览接口
- **WHEN** 虚拟工作室挂载嵌入式 PM 对话及 `PmTimelineMinimap`，且客户端请求 `POST /api/pixel-office-pm/deliverable/preview`
- **THEN** 容器上仅挂载 1 个活跃 `MutationObserver` 并在卸载时零泄漏清理；Host 轻预览接口仅接受受信任 `deliverableId` 并执行工作区实路径归属校验，拒绝越权路径与符号链接逃逸
