# Change Proposal: handle-output-token-truncation-and-batch-output

## 背景与问题

在 DSH 实际运行中，当工位、只读调研（Quick Q&A）或 PM 自身隐藏会话的单轮模型回复触及输出 token 上限时，DSH 的底层事件链路（`@deepseek-ai/dsh-agent-loop`）会：

1. 将已生成的部分内容正常落盘为 `assistant/message`（流结束原因为 `FinishReason { kind: 'max-tokens', maxTokens? }`）；
2. 写入持久化会话事件 `turn/end`，其结构化原因为 `{ kind: 'max-tokens' }`（单轮粘性，不会被后续 step 降级）；
3. **不触发** `agent/error` / `api-session/error`，随后正常切换为 `agent/status: 'idle'` 与 `api-session/status: false`。

原生对话 UI 通过 `turn/end` 的 `reason.kind === 'max-tokens'` 渲染「已达到输出 token 上限 / 回答被截断，已有输出保留在对话中。发送“继续”可让模型接着输出。」。但本插件此前仅监听了 `error/aborted/blocked`，漏判了 `max-tokens`，导致：

- 截断后的半成品被错误标记为 `done`（已完成），甚至可能触发自动合并或验收卡；
- 自动回传给 PM 的消息错误标注为「工位任务已完成 / 只读调研已完成」，PM 误向用户报完成；
- 用户被迫手动在会话中回复「继续」；
- Agent 缺乏统一、跨模型 provider 生效的「分批/分段增量落盘 + 精简摘要回复」规范，容易单轮输出超长内容爆输出上限或推高上下文压力。

## 目标与方案

1. **真实结构化截断检测与契约（TypeBox）**：
   - 在 `src/contracts/office-panel.schema.ts` 新增 `OutputTruncationStateSchema`，向后兼容扩展 `OfficeTask`、`QuickQaSession`、`PmLeader`、`PmMeta` 与 `PmPreferences`（`maxAutoContinuations`，默认 2，范围 0~5）。
   - 优先消费 DSH 真实结构化信号：`session/event` 的 `turn/end(reason.kind === 'max-tokens')`、`agent/request-finish(reason.kind === 'max-tokens')` 与 `assistant/message` 的 `stream/usage` 元数据；仅在无结构化事件可用时启用严格文案兜底并标注 `source: 'text_fallback'`。
2. **有上限、幂等、可停止且防冲突的自动续写引擎（`OutputTruncationGovernor`）**：
   - 统一覆盖工位（desk）、只读调研（qa）与 PM 自身隐藏会话（pm）。
   - 检测到 `max-tokens` 截断后，不把会话标为 `done`、不触发验收卡/自动合并、不误发已完成回传；若未达续写上限（默认 2 次），在短防抖窗口内确认无在跑 turn 且无用户/PM 新发 followup 后，通过 DSH 安全通道（`sessionController.prompt(mode: 'queue')` / `agent.followup`）自动续写，保留已有输出并要求从断点分批落盘。
   - 持久化 `(turn, turnEndSeq)` 幂等游标与续写次数，确保重启、重载与事件重放绝不重复触发续写；正常完成后清零并合并续写段输出回传；达到上限仍截断或自动续写关闭时停止续写、标为 `error`/需人工确认，并向 PM 发送 `[系统自动回传·输出被截断未完成]`（附真实上下文水位，若 >= 75% 建议拆分子任务/交接）。
3. **跨模型生效的分批输出受控提示词**：
   - 新增受控提示词 `prompts/system/worker-batch-output.md`（纳入 `PROMPT_REGISTRY`、Promptfoo 与 budget 门禁，不突破全局 2250 字符总预算），通过 DSH 原生 `systemPrompt.section(complete: false)` 注入全部工位与只读调研会话，结合真实 `tokenMeter` 水位动态追加高水位收敛提示；同步精简并更新 `prompts/system/pm-leader.md`，教导 PM 正确处置截断回传与分批派发。
4. **UI 清晰可辨与可操作反馈**：
   - 在任务抽屉、像素画布悬浮卡、PM 工作台顶部与设置页展示清晰无阻塞的截断/续写状态与「继续输出」动作，严禁误标已完成。
