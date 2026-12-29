# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: PM 自动回传用户侧隐身与内部载荷隔离
由 PM 派发的工位编码或只读调研会话完成或异常中断时，系统 SHALL 将「驱动 PM Agent 汇总的完成回传载荷」与「用户可见的 PM 对话流」严格解耦：Host 侧 MUST 优先通过非 `'user'` 来源（如 `Agent.followup` 搭配 `source.kind = 'pixel-pm-worker-settled'` 与无内部字段的一行 `summary`）唤醒 PM Agent 生成精简汇报；Client 侧在 PM 嵌入对话视图内 MUST 隐藏所有新旧自动回传原文（包括可展开的 `turn-trigger`/`context` 与历史已持久化的 `[系统自动回传...]` 用户气泡及对应原始提示词预览），严禁向用户露出会话 ID、内部字段、未渲染 Markdown 或大段报告，同时 MUST 保持 PM 摘要正常展示、时间线定位与历史归档不受影响，且绝不干扰普通 DSH 原生会话。

#### Scenario: 新工位完成自动回传仅向用户呈现 PM 摘要且不露出原始载荷
- **WHEN** PM 派发的工位或只读调研会话执行完成并触发自动回传
- **THEN** Host 以非 `'user'` 来源唤醒 PM Agent 传入完整交付事实，PM 正常输出面向用户的精简中文汇报；用户可见的 PM 对话流不展示回传原文、会话 ID、未渲染 Markdown 或可展开的原始载荷卡片

#### Scenario: 历史已持久化的自动回传消息在 PM 对话中同样隐藏
- **WHEN** 用户打开一个历史上已通过 `source.kind === 'user'` 写入 `[系统自动回传·...]` 消息的 PM 会话
- **THEN** 历史自动回传气泡及其原始时间线提示词预览在 PM 对话视图中被隐藏且不可展开，紧随其后的 PM 中文汇报与真实用户提问保持完整可见

#### Scenario: 隐藏自动回传不影响普通 DSH 会话与真实用户消息
- **WHEN** 用户在 PM 对话发送普通消息或切换到普通 DSH 工作区开发会话
- **THEN** 真实用户消息与普通 DSH 原生会话内容不受任何过滤影响，完整按 DSH 原生样式展示
