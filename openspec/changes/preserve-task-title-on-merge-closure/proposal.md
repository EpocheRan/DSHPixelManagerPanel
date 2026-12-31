# Change Proposal: preserve-task-title-on-merge-closure

## 背景与问题

1. **自动冲突收口改写了工位标题**：`pm/pm-6dhwev` 自动派发「同步主线并解决冲突」后，原工位（会话 `757203dc`）标题从「历史PM分段功能按原型改造落地」变成「同步主线并解决冲突」。
2. **根因**：`RuntimeHub` 对每条 `user/message`（含引擎自己发给工位的收口/门禁/追加指令）都用 `task-title` 提示词重新生成「当前任务名」，而 `resolveTaskDisplayTitle` 把这个生成名排在真实会话名与 PM 派发名之前；同时 `PmEngine.followupCodingSession` 会用收口标签覆盖 `dispatchedSessions` 的标题，冲突兜底新建工位也被改名为「解冲突：…」。

## 目标与方案

1. **PM 派发工位标题稳定**：`RuntimeHub` 对 PM 派发（desk / Quick Q&A）会话不再从任何提示词重新生成任务名，并清除可能残留的生成名；标题只来自 PM 派发名或用户显式改名。用户自建会话保持原有生成行为。
2. **followup 不覆盖原标题**：`followupCodingSession` 以已登记的派发标题为准，收口/门禁/追加指令的标签只作为流程说明，不得改名。
3. **必须新建工位时保留原任务标题并可追溯**：冲突兜底新工位沿用验收卡记录的原任务标题，并通过 `sessionLifecycles.handoffChildSessionId` 关联原任务会话；合并收口在主目录新建的工位同样沿用原任务标题。
4. **回归**：新增 `scripts/test-task-title-stability.mjs` 覆盖「自动冲突收口前后工位 title 不变」「新建工位保留原标题并关联原任务」「非 PM 派发会话仍可生成任务名」。

## Impact

- Affected specs: `pm-session-governance`
- Affected code: `src/host/runtime-hub.ts`, `src/host/pm-engine.ts`, `scripts/test-task-title-stability.mjs`
