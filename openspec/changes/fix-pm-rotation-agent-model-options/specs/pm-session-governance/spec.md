# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 隐藏 PM/QA 会话创建、换段与恢复的模型选项兜底与继承
当插件通过 `ctx.agents.create` 或 `ctx.agents.resume` 创建、后台换段或恢复隐藏 PM 与 Quick Q&A 会话时，Host MUST 始终构造并传入有效的 `agentOptions`（优先继承旧/当前 PM 会话真实有效模型与推理强度，其次回退直连快模型或跟随 DSH `agentDefaultModel` 的动态读取）；若已存活或刚创建的隐藏 PM/QA 会话在 `agent.model.current()` 中仍无有效模型，Host MUST 在不覆盖已有真实模型记录的前提下就地补写有效回退选择，确保首轮对话及后台自动回传绝不因缺少 `provider/model` 而中止。

#### Scenario: PM 后台自动换段创建新分段时继承模型并具备有效 agentOptions
- **WHEN** `PmSessionGovernor` 触发后台换段并调用 `createHiddenPmSessionForRotation` 创建新 PM 会话，旧分段已选用特定模型（或使用默认直连路由）
- **THEN** 新建分段通过 `agents.create` 接收到有效 `agentOptions`（优先继承旧分段真实有效模型，否则回退快模型/默认路由），`handle.agent.model.current()` 立即返回有效 `provider` 与 `model` 并记录至 `pmModelLabel`，首条用户消息与自动回传均正常执行

#### Scenario: 恢复空白或历史隐藏 PM/QA 会话时保留已有选择并为无记录会话兜底自愈
- **WHEN** `ensureHiddenNativeSession`、`ensureQaSessionLiveForPromotion` 或 `deliverPmAutoFeedbackNotice` 通过 `agents.resume` 恢复已持久化会话，或采纳/唤醒一个尚无模型记录的存活 PM/QA 会话
- **THEN** 所有 `agents.resume` 调用均携带兜底 `agentOptions`：若持久化日志已有 `model/selection` 或 `request/header` 则 100% 保留用户原模型；若持久化日志为空白或升级前遗留的无模型会话，则自动回退到有效 `provider/model` 并就地治愈，绝不抛出 `has no provider/model` 异常
