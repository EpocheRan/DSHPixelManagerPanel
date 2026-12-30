# Change Proposal: fix-promote-quick-qa-no-auto-prompt

## 背景与根因

用户点击只读调研（简单问答 / 桌旁小兄弟）会话顶栏的「转入工位」按钮后，期望只完成原地角色转换（小兄弟离场、新工位马仔落座、保留原会话与上下文、按需创建/复用 Worktree 并解除只读限制），由用户自行输入或 PM 后续派发，而不应自动向会话发送模板提示词。

实查代码链路确认根因：
1. **UI 按钮入口**：`src/client/components/PmWorkbench.ts` 渲染「转入工位」按钮，经 `StudioMainPanel.ts` → `src/client/api.ts` 发送 `POST /api/pixel-office-pm/quick-qa/promote`（`{ pmId, sessionId }`，不携带 `text`）。
2. **引擎无条件拼接发送硬编码模板提示词**：`src/host/pm-engine.ts` 的 `promoteQuickQaToDesk` 在 `options?.text` 为空/空白时仍调用 `buildPromotionPrompt(undefined)`，自动拼出 `【转入正式工位】只读调研已结束，本会话现转为正式开发工位，先前的只读限制已解除。请基于本会话既有调研结论继续推进落地实施。`，随后无条件调用 `sessionController.rename` 改写会话标题，并通过 `sendPromptWithPmAttachments` 发出该用户消息、启动新一轮模型运行。
3. **Host 状态强制置为运行态与等待回传**：`src/host/index.ts`（HTTP `/quick-qa/promote` 与 PM 工具 `promote_quick_qa`）在转正成功后无条件调用 `runtimeHub.rememberSessionTitle`、`runtimeHub.markPromotedSessionRunning`，且 `PmStore.promoteQuickQaToDesk` 无条件写入 `awaitingReport: true`，PM 工具分支在空 `text` 时还会错误封口等待回传。
4. **客户端体验与失败保护缺口**：`StudioMainPanel.ts` 在调用 API 前提前清理 QA 缓存（失败时可能丢失已验证状态），且成功后固定切回 `leader` 而非停留在刚转正的同一工位会话；`task-synthesis.ts` 在空白会话或未水合重载瞬间可能误滤掉 `read: true` 的安静待命工位。

## 修复范围

- **引擎与存储（`src/host/pm-engine.ts`、`src/storage/pm-store.ts`）**：
  - 统一「无文本不发送」语义：`options?.text` 为空或纯空白时执行纯转正路径（`promptSent: false`），不构造也不发送任何提示词、不触发新 turn / 模型运行、不调用 `sessionController.rename` 改写标题、不往对话流插入气泡；保持 Worktree 隔离、原子角色切换与解除只读限制；落盘为安静待命工位（`awaitingReport: false`、`acknowledgedAt: now`、已读态不误亮绿勾）。
  - 纯转正对已转正的同一 `sessionId` 幂等返回成功（`alreadyDesk: true, promptSent: false`），不重复建会话/工位/Worktree；失败时保持原小兄弟身份、上下文与只读边界不变并清晰返回错误。
  - 保留带非空 `text` 的转正续跑能力（PM 工具 `promote_quick_qa` 带 `text`、`followup_desk` 自动转正），不破坏既有 PM 派发链路。
- **Host 接口与运行时（`src/host/index.ts`、`src/host/runtime-hub.ts`）**：
  - 新增 `runtimeHub.markPromotedSessionStandby(sessionId)`；HTTP `/quick-qa/promote` 与 PM 工具 `promote_quick_qa` 仅在 `promoted.promptSent === true` 时标记运行态并封口等待回传，仅在显式提供 `title` 或发送后续指令时覆盖标题缓存。
- **客户端（`src/client/api.ts`、`src/client/task-synthesis.ts`、`src/client/components/StudioMainPanel.ts`）**：
  - 点击「转入工位」成功后再清理 QA 缓存，并将焦点切换至同一 `sessionId` 的工位视图（保持原对话流与输入框就绪，零伪造提示词）；失败时停留在原 QA 视图并显示清晰提示；确保安静待命工位在刷新/重载后稳定显示。
- **测试与规范**：补充 OpenSpec Requirement + Scenario，更新并扩展 `scripts/test-quick-qa-promotion.mjs` 覆盖纯转正、零 prompt/零 turn、标题保留、手动继续执行、带 `text` 旧路径兼容、重复点击幂等、失败保持与重启恢复，以及真实浏览器 DOM/事件回归与截图。
