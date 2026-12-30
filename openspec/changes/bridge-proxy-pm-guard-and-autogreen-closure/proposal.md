# Change: External Agent Bridge Compatibility, PM Anti-Amnesia/Anti-Overreach Guard & Auto-Green Closure

## Why

在真实生产环境中发现 4 层串联根因导致 PM 在外部 Agent 桥接型反代下失忆越界，以及 `mergePolicy === 'auto_green'` 收尾半截：
1. `src/host/index.ts` 与 `src/host/runtime-hub.ts` 两处重复硬编码 `/antigravity|agy/i`，未抽象为通用的「外部 Agent / CLI 桥接型反代」判定，既无法覆盖 `claude-code` / `codex-cli` / `cursor-agent` / `*-acp` / `*-agent-bridge` 等同类桥接，又缺乏与「纯 LLM API 转发型反代」（如 `dsh-connect-workbuddy`、`deepseek-official`、`aliyun`、`kimi-coding`、`minimax-cn`）的清晰边界。
2. 实证核对 `dsh-agent-loop` 与 `dsh-agy-link` 后确认：`dsh-agy-link` 默认 `forwardSystemPrompt=false`，会吞掉 `systemPrompt.section('pixel-pm-leader')` 且同时跳过 `runtime-context` 快照通道，导致运行在桥接型反代上的 PM 丢失角色与红线、退化为普通编码助手。
3. `prompts/system/pm-leader.md` 原先为软建议（「优先通过 `pixel_pm_studio` 调度」），未明确禁止 PM 亲自改仓库文件、跑 `build`、执行 `git commit`/`git merge` 或调用 `plugin_manager`，也未写死同一工位/分支收尾（含补建 `dist`、热重载、修遗漏）一律走 `followup_desk`。
4. `mergePolicy === 'auto_green'` 下，`workerSettledHandler` 在自动合并前即向 PM 发送「并提醒分支合并确认」误导文案，且自动合并进入 `main` 后未自动刷新已有 `dist` 产物或向 PM 补发权威合并结果，诱发 PM 亲自越界补锅。

## What Changes

- **桥接型反代单一权威判定（`src/host/model-catalog.ts`）**：
  - 导出 `isExternalAgentBridgeProvider` 与 `isExternalAgentBridgeProviderInContext`，统一供 PM 初始默认模型避让、辅助标题路由避让与 PM 防失忆兜底通道使用，彻底移除 `index.ts` 与 `runtime-hub.ts` 中的 `/antigravity|agy/i` 硬编码；
  - 精准识别 `antigravity` / `agy` / `claude-code` / `codex-cli` / `cursor-agent` / `gemini-cli` / `gemini-app` / `*-acp` / `*-agent-bridge` 及桥接展示名元数据，严格放行纯 LLM API 与 API 转发型反代（`dsh-connect-workbuddy`、`deepseek-official`、`aliyun`、`kimi-coding`、`minimax-cn`、OpenAI/Anthropic 兼容代理等）。
- **桥接型反代 PM 防失忆兜底通道（`prompts/system/pm-bridge-guard.md` + `src/host/pm-bridge-guard.ts` + `src/host/index.ts` + Client/Host 噪声隔离）**：
  - 新增受控提示词 `prompts/system/pm-bridge-guard.md` 并在 `src/prompts/registry.ts`、`src/prompts/loader.ts`、`tools/prompt-budget-check.mjs` 与 `promptfooconfig.yaml` 登记；
  - 经 `agent/pre-step`（仅 `isPm && step === 1` 且当前 `modelSelection.provider` 命中桥接型反代时）在用户消息前注入 `source: { kind: 'pixel-pm-bridge-context', form: 'notice' }` 轻量防失忆指令（实证不被 `dsh-agy-link` `forwardSystemPrompt=false` 及 `D_(e)` 噪声过滤器丢弃）；
  - 通过表面保留检测 + 指纹去重（身份不变且状态未变时零重复注入；身份已保留仅状态变化时只发极简状态行；压缩清理或切换桥接提供商后自动补发）保护上下文缓存；直连模型、纯 API 反代与普通编码工位零影响；
  - Client 侧（`NativeConversationHost.ts`、`PmTimelineMinimap.ts`）与 Host 侧（`context-governor.ts`、`attachment-forwarder.ts`、`runtime-hub.ts`）统一隐藏并隔离 `pixel-pm-bridge-context`，零用户气泡污染。
- **PM 防越界硬红线与权限说明透明化（`prompts/system/pm-leader.md` + `src/host/tool-policy.ts` + `src/client/components/PixelSettingsSection.ts`）**：
  - 精简改写 `prompts/system/pm-leader.md` 明确硬红线：严禁 PM 亲自改仓库文件、跑 `build`/`git commit`/`git merge` 或调用 `plugin_manager`；同分支收尾一律 `followup_desk` 原工位，新独立改动一律 `dispatch_desk`；全量提示词总字符数保持在 `GLOBAL_PROMPT_MAX_CHARS`（2250）内；
  - 保持 `DEFAULT_PM_TOOL_POLICY = 'full_access'` 既有授权边界（默认零硬拦截，显式 `dispatcher_only` 照常拦截），并在设置页与代码注释中透明说明桥接型反代内置工具与 `forwardSystemPrompt` 的关系。
- **`auto_green` 回传提示与合入后收尾闭环修复（`src/host/post-merge-closing.ts` + `src/host/index.ts`）**：
  - 抽出 `buildWorkerSettledFeedbackPayload`，`mergePolicy === 'auto_green'` 且分支有变更待自动合并时绝不发送「提醒分支合并确认」，仅在非 `auto_green` 或自动合并失败/冲突转人工时提醒合并确认；
  - 自动合并成功进入 `main` 后，若主工作区存在 `package.json`（含 `scripts.build`）与既有 `dist/` 目录，自动以验证过的 Node 环境重建 `dist/` 防止旧产物滞留，并向 PM 投递权威 `[系统自动回传·自动合并已完成]` / `[系统自动回传·自动合并后构建失败]` / `[系统自动回传·自动合并转人工确认]` 通知完成闭环。

## Impact

- Affected specs: `pm-session-governance`, `prompt-governance`
- Affected code:
  - `prompts/system/pm-leader.md`
  - `prompts/system/pm-bridge-guard.md`
  - `src/prompts/registry.ts`
  - `src/prompts/loader.ts`
  - `tools/prompt-budget-check.mjs`
  - `promptfooconfig.yaml`
  - `src/host/model-catalog.ts`
  - `src/host/pm-bridge-guard.ts`
  - `src/host/post-merge-closing.ts`
  - `src/host/index.ts`
  - `src/host/runtime-hub.ts`
  - `src/host/tool-policy.ts`
  - `src/host/context-governor.ts`
  - `src/host/attachment-forwarder.ts`
  - `src/client/components/NativeConversationHost.ts`
  - `src/client/components/PmTimelineMinimap.ts`
  - `src/client/components/PixelSettingsSection.ts`
  - `src/index.ts`
  - `scripts/test-bridge-pm-guard-and-autogreen.mjs`
  - `package.json`
