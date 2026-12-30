# Change: Fix SSE Self-Healing Reconnect & Dismissible Status Banner

## Why

用户反馈「SSE 连接重试中」及各类 `statusMessage` 报错信息会长期挂在工作台顶部，既不会自动消失，也无法手动关闭或重连。核实根因如下：
1. Host `/events` SSE 路由连接保活与关闭清理依赖全局定时器和单一 `req.on('close')` 监听，缺少每连接独立心跳清理、响应关闭事件清理与防缓冲响应头，热重载或代理空闲场景易发生断连或句柄/定时器残留。
2. 客户端 `src/client/api.ts` 的共享 `EventSource` 在热重载瞬间遇到 404/503 或非 `text/event-stream` 响应时，浏览器会将其永久置为 `EventSource.CLOSED (2)` 并停止重连；但 `ensureSharedEventSource()` 仅检查 `if (sharedEventSource) return`，既不检测 `CLOSED` 状态也不做退避重建；同时 `onerror` 无防抖直接推送 `'SSE 连接重试中'` 且未监听 `onopen` 恢复。
3. `PmWorkbench.ts` 中 PM、工位与快速问答三处均直接渲染裸 `<div>{props.statusMessage}</div>`，缺少 Crisp SVG 关闭按钮与 SSE 手动「立即重连」入口。

## What Changes

- **Host SSE 保活心跳与优雅关闭（`src/host/sse-broker.ts` + `src/host/index.ts`）**：
  - 为每个 `/events` SSE 连接输出 `X-Accel-Buffering: no` 与保活心跳（每 20s 发送 `: ping\n\n`），监听 `res.on('close')`、`res.on('error')` 与 `req.on('close')`（安全幂等清理）以及插件 dispose，自动清理全部心跳定时器并结束 `sseClients`，确保零句柄与零定时器泄漏。
- **客户端 SSE 自愈引擎（`src/client/api.ts` + `StudioMainPanel.ts`）**：
  - `es.onerror` 增加 `1800ms` 宽限防抖，热重载瞬断自动恢复时不闪烁报错；
  - 监听 `es.onopen` 与新 `snapshot` / `snapshot_delta` 帧，立即取消待触发错误计时器、清零退避计数、触发恢复回调清零 SSE 警告，并在断连恢复后补拉一次最新快照防漏帧；
  - 检测到 `es.readyState === EventSource.CLOSED`（无论在 `onerror` 还是 `ensureSharedEventSource()` 中）时，清理死实例并按指数退避（`1s → 2s → 4s → 8s`，上限 `15s`）自动重建新 `EventSource`；
  - 导出 `reconnectStudioSnapshot()`，支持立即取消退避定时器、重建 SSE 并拉取一次快照；当全部订阅者取消订阅时清理所有定时器与连接。
- **可关闭、可重连的状态提示条（`PmWorkbench.ts` + `StudioMainPanel.ts` + `styles.ts`）**：
  - 统一覆盖 PM、工位、快速问答三处 `statusMessage` 渲染位置；
  - 为所有 `statusMessage` 提供 Crisp SVG 关闭按钮（支持 `aria-label`、键盘 Tab/Enter/Space 与 `focus-visible`），点击后立即清空隐藏；
  - 当提示为 SSE 连接重试/断连时，同步提供紧凑的「立即重连」按钮并展示重连态；
  - 当 SSE 恢复（`onopen` / 收到新快照）时自动清除 SSE 断连提示，但严禁误清用户未读的其他业务操作报错；
  - 全面使用 DSH 语义主题变量适配暗色/亮色双主题与宽窄屏（零 Emoji、零裸 `innerHTML`）。

## Impact

- Affected specs: `pixel-office-pm`
- Affected code:
  - `src/host/sse-broker.ts`
  - `src/host/index.ts`
  - `src/client/api.ts`
  - `src/client/components/StudioMainPanel.ts`
  - `src/client/components/PmWorkbench.ts`
  - `src/client/styles.ts`
  - `scripts/test-sse-self-healing-and-status-banner.mjs`
  - `package.json`
