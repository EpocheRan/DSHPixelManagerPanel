# Change Proposal: fix-pm-rotation-agent-model-options

## 背景与根因

通过核查 DSH v0.4.0-rc.2 运行时源码（`@deepseek-ai/dsh-agent-loop/src/agent.ts`、`@deepseek-ai/dsh-agent/src/model-selection.ts`、`@deepseek-ai/dsh-api-session-controller/src/agent.ts`）与本插件 `src/host/index.ts`，定位 `agent "<id>" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection` 报错根因如下：

1. DSH `ReactLoopAgent.preStep` 在每步开始前调用 `this.model.current()`，若会话既未在持久化日志中记录 `model/selection` 或 `request/header`，又未在 `agents.create` / `agents.resume` 时传入有效的 `agentOptions`（`provider`/`model`），则立即抛出该异常并中止本轮执行。
2. `src/host/index.ts` 中 `createHiddenPmSessionForRotation` 调用 `agents.create` 创建后台换段的新 PM 会话时完全遗漏 `agentOptions`，也未继承上一分段 PM 会话的模型或写入初始模型选择；导致任意触发过自动换段的空白新 PM 会话在首条消息或自动回传到达时必然报错。
3. `src/host/index.ts` 中三处 `agents.resume` 调用（`ensureHiddenNativeSession`、`ensureQaSessionLiveForPromotion`、`deliverPmAutoFeedbackNotice`）同样遗漏 `agentOptions`；若被恢复的会话在崩溃/重启前尚未写入 `model/selection` 或 `request/header`（包含升级前已换段产生的受损空白会话），恢复后仍会撞到同一异常。

## 目标与方案

1. 在 `src/host/model-catalog.ts` 提取统一的 `resolvePmOrQaAgentOptions`（与现有 `resolveCurrentPmModelSelection` 共享会话/默认模型与直连快模型检索逻辑，零重复）：
   - 换段创建或恢复 PM 会话时优先继承旧/当前 PM 会话的真实有效模型选择（含 `reasoningEffort`）；
   - 若无已记录选择或默认路由为外部 Agent Bridge（PM 场景），回退选择直连 LLM 快模型或 `agentDefaultModel`；
   - 当静态解析仍缺失时提供指向 `agentDefaultModel.currentSelection()` 的动态 getter `agentOptions`。
2. 在 `src/host/index.ts` 全量补齐：
   - `createHiddenPmSessionForRotation` 传入 `agentOptions` 并在会话创建后同步确保新分段模型可读取（继承显式选择或写入 `model/selection`）；
   - `ensureHiddenNativeSession`、`ensureQaSessionLiveForPromotion`、`deliverPmAutoFeedbackNotice` 的 `agents.resume` 均传入 `agentOptions`（有历史 `model/selection` / `request/header` 时由 DSH 原生优先保留，无记录时自动兜底治愈）；
   - 在采纳已存活 PM/QA Agent（`adoptLiveAgent` / `bindLiveAgentPrompt` / `deliverPmAutoFeedbackNotice` 发送 `followup` 前）时，若检测到 `agent.model?.current?.()` 为 `undefined` 则就地补写兜底模型选择，确保升级前已产生的受损空白会话无需手工重建即可自愈。
