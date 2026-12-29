# Change: 移除未经授权的 PM 工具权限硬编码限制并确立显式授权原则

## Why
1. `src/host/index.ts` 的 `attachPmPromptToAgent` 对 PM 会话硬编码施加了 `agentTools.restrict({ allow: ['pixel_pm_studio'], deny: ['cua_run_code'] })`、`PM_DENY_FALLBACK_TOOLS` 以及单调 `agentTools.guard(...)`，导致 PM 被强行锁死为仅能调用 `pixel_pm_studio`，连 `cua_run_code`、`pwsh`、`read`、`write` 与会话管理/归档类工具全部被插件层静默拦截。
2. 该限制既未在任何 ADR / OpenSpec 中立项，也未经用户明确授权，违背项目根本原则：**任何权限限制必须经过用户显式授权；未经授权默认即为完全权限**。
3. 与此同时，桌旁「简单问答」（Quick Q&A）的只读调研语义已在 ADR-0003 §3 与 `openspec/specs/pm-session-governance/spec.md` 中经用户明确设计（并支持点击「转入工位」一键解除），必须谨慎保留并标明依据，不得一刀切破坏已授权能力。

## What Changes
- **移除未授权的 PM 默认工具限制**：彻底删除硬编码的 `PM_DENY_FALLBACK_TOOLS`，移除默认对 PM 注册的 `agentTools.restrict` 与 `agentTools.guard`，让 PM 默认继承 DSH 平台完整工具权限（包含 `cua_run_code`、`pwsh`、`read`、`write`、会话管理/归档工具及 `pixel_pm_studio`），并保持 DSH 平台自身沙箱与审批策略不变。
- **集中式可审计工具策略与显式 opt-in**：在 `src/contracts/office-panel.schema.ts` 新增 `PmToolPolicySchema`（`full_access | dispatcher_only`）并纳入 `PmPreferencesSchema`（默认 `full_access`）；在 `src/host/tool-policy.ts` 集中解析 PM 与 Quick Q&A 工具策略。仅当用户在「项目状态 → PM 协作偏好 → PM 工具权限」显式切换为「仅调度」（`dispatcher_only`）时才施加 `restrict`/`guard`，且拦截文案明确告知用户偏好位置与切回方式，杜绝插件内隐藏静默拒绝；修改偏好后立即热更新当前活跃 PM 会话权限绑定。
- **同步受控系统提示词**：更新 `prompts/system/pm-leader.md`，去除未经授权的“绝不亲自执行代码读写、命令运行”硬禁令，改为优先调度工位/只读调研以保持上下文整洁，并在会话管理、归档或用户直接要求时可直接使用完整 DSH 工具（严守 Promptfoo 预算与锚点）。
- **明确保留已授权边界**：保留 Quick Q&A（`kind === 'qa'`）基于 ADR-0003 §3 授权的只读限制（`QA_DENY_WRITE_TOOLS`）及其在「转入工位」（`promoteQuickQaToDesk`）时的解除链路；保留高风险合并主分支（L3）需用户拍板及 DSH 平台原有认证与文件系统权限边界；不影响普通工作区会话与其他插件。
- **补齐自动化回归与文档**：新增 `scripts/test-pm-tool-policy.mjs`，更新 `scripts/e2e-browser.mjs`、`scripts/check-contracts.mjs` 与 `docs/records/DECISION-LOG.md`、`docs/delivery/IMPLEMENTATION-GUIDE.md`。

## Impact
- Affected specs: `pm-session-governance`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/host/tool-policy.ts`, `src/host/index.ts`, `src/storage/pm-store.ts`, `src/client/components/PmWorkbench.ts`, `src/index.ts`, `prompts/system/pm-leader.md`, `scripts/test-pm-tool-policy.mjs`, `scripts/e2e-browser.mjs`, `scripts/check-contracts.mjs`, `scripts/test-workbench-header-layout.mjs`
