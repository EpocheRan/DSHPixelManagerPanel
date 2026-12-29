# Change Proposal: hide-pm-auto-feedback-payload

## 背景与问题
当由 PM 派发的工位或只读调研会话完成时，插件 Host 侧通过 `sessionController.prompt` 向 PM 原生会话投递 `[系统自动回传·...]` 文本以驱动 PM 汇总汇报。由于 `sessionController.prompt` 固定将 `source.kind` 记为 `'user'`，DSH 会将其渲染为用户对话气泡，导致内部任务名、会话 ID、未渲染的 `###`/`**` Markdown 与大段交付原文直接暴露在 PM 对话流及右侧时间线预览中。

## 目标与方案
1. **Host 侧非用户态投递**：改用 DSH 原生 `Agent.followup(message)`，以 `source: { kind: 'pixel-pm-worker-settled', form: 'notice', summary }` 投递自动回传，使 PM Agent 仍完整获得交付事实并生成面向用户的精简中文汇报，同时不再被 DSH 记为人类用户发言、不再污染 `turnOutline` 提示词预览与 `api-session/activity`。
2. **Client 侧仅限 PM 嵌入视图的彻底隐身（新旧兼顾）**：由于 DSH 原生 `TurnTriggerNodeView` 默认可点击展开原始 `content`，且历史 PM 会话日志中已持久化 `source.kind === 'user'` 的旧 `[系统自动回传·...]` 消息，在 `NativeConversationHost` 仅对 `role === 'pm'` 容器通过零闪动 CSS 与受限作用域 DOM 观察器隐藏新回传（`turn-trigger` / `context`）与历史回传（`user` / `steering` 气泡、历史时间线提示词预览及队列条目），保持 `TurnNavigator` 锚点定位正常、不影响未读/归档且绝不触碰普通 DSH 原生会话。
3. **自动化与真 DOM 回归**：补充 Host `Agent.followup` 投递验证与无头 Chrome E2E 对新旧自动回传彻底隐藏、PM 摘要正常可见且普通用户消息不受影响的回归测试。
