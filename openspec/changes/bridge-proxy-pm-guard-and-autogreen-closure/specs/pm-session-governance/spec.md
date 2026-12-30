# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 外部 Agent 桥接型反代单一权威识别与纯 API 反代放行
系统 SHALL 在 `src/host/model-catalog.ts` 维护单一权威判定函数 `isExternalAgentBridgeProvider`（及上下文查询辅助），统一服务于 PM 初始默认模型避让、辅助标题路由避让与 PM 防失忆兜底通道，严禁在多处散落硬编码 `/antigravity|agy/i`。判定 MUST 准确识别外部 Agent / CLI 桥接型反代（如 `antigravity`、`agy`、`claude-code`、`codex-cli`、`cursor-agent`、`gemini-cli`、`gemini-app`、`*-acp`、`*-agent-bridge` 及显式桥接展示名元数据），同时 MUST 严格放行纯 LLM API 与 API 转发型反代（如 `dsh-connect-workbuddy`、`deepseek-official`、`aliyun`、`kimi-coding`、`minimax-cn`、OpenAI/Anthropic 兼容代理等），严禁误判。

#### Scenario: 精准区分桥接型反代与纯 LLM API 反代
- **WHEN** 依次对 `antigravity`、`agy`、`claude-code`、`codex-cli`、`cursor-agent`、`demo-acp`、`local-agent-bridge`、`{ id: 'x', name: 'Tool (ACP Bridge)' }` 与 `dsh-connect-workbuddy`、`deepseek-official`、`aliyun`、`kimi-coding`、`minimax-cn`、`openai-proxy`、`anthropic-relay` 调用 `isExternalAgentBridgeProvider`
- **THEN** 前一组外部 Agent 桥接型反代全部返回 `true`，后一组纯 LLM API 与 API 转发型反代全部返回 `false`

### Requirement: 桥接型反代 PM 防失忆轻量兜底与零气泡污染
当且仅当 PM 会话运行于桥接型反代（`isExternalAgentBridgeProvider` 为 `true`）且进入新轮次首步（`step === 1`）时，Host MUST 通过不会被 `forwardSystemPrompt=false` 丢弃的非人类消息通道（`agent/pre-step` 注入 `source.kind = 'pixel-pm-bridge-context'`、`form = 'notice'`）投递源自受控提示词 `prompts/system/pm-bridge-guard.md` 的 PM 身份红线与在岗状态摘要。同会话同桥接提供商下身份与在岗状态未变化且历史注入仍在当前会话表面保留时 MUST 零重复注入以保护缓存；仅状态变化时只发送极简状态更新；切换桥接提供商或压缩清理表面后自动补发；直连模型、纯 API 反代与普通编码工位 MUST 零注入。Client 侧 PM 嵌入对话、时间线微缩条与 Host 侧人类消息统计/附件转发 MUST 完全隔离隐藏该内部消息，严禁污染用户可见气泡。

#### Scenario: 桥接型反代 PM 首轮防失忆注入、次轮去重与直连零侵入
- **WHEN** PM 会话先后在 `antigravity`（`forwardSystemPrompt=false`）执行第 1 轮、状态不变的第 2 轮、活跃工位变化的第 3 轮，并对比运行在 `deepseek-official` 与 `dsh-connect-workbuddy` 的 PM 会话
- **THEN** `antigravity` 第 1 轮在用户消息前收到完整受控 `pm-bridge-guard` 身份与红线，第 2 轮零重复注入，第 3 轮仅附极简状态更新且不被桥接过滤器吞掉；`deepseek-official` 与 `dsh-connect-workbuddy` 零注入；PM 对话 UI 与时间线微缩条不露出任何 `pixel-pm-bridge-context` 气泡

### Requirement: auto_green 自动合并防误导回传与合入后收尾闭环
在 `mergePolicy === 'auto_green'` 模式下，工位在独立 Worktree 完成本轮并存在待自动合并变更时，Host 向 PM 投递的完成回传 MUST 明确告知已进入自动合并流程，严禁发出「提醒分支合并确认」误导文案，仅在非 `auto_green`（`confirm`）或自动合并失败/冲突耗尽重试/主分支脏阻断转人工时才向 PM 发出转人工确认提示。自动合并成功合入主分支后，若主工作区存在 `package.json`（含 `scripts.build`）与既有 `dist/` 目录，系统 MUST 自动触发受控的 `dist/` 重建以防旧产物滞留，并向 PM 投递权威合并与构建状态回传完成闭环（严禁诱导 PM 亲自执行 `git`/`build`/`plugin_manager`）。

#### Scenario: auto_green 正常结算不发合并确认并在自动合并后刷新已有 dist 与闭环通知
- **WHEN** 工作区偏好设为 `mergePolicy: 'auto_green'`，工位在 Worktree 提交代码并结算完成，随后自动合并进入已有 `dist/` 与 `scripts.build` 的主分支
- **THEN** 工位完成回传不包含「提醒分支合并确认」字样；自动合并成功后主目录 `dist/` 自动重建更新，并向 PM 投递 `[系统自动回传·自动合并已完成]` 权威状态；仅在 `confirm` 模式或自动合并遇脏主分支/连续冲突转人工时才向 PM 提醒分支合并确认
