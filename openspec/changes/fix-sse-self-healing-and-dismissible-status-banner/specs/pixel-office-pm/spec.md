# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: Host SSE 保活心跳与客户端自愈重连引擎
Host `/events` SSE 通道 MUST 为每个活跃连接维持周期性 `: ping\n\n` 保活心跳（20–25s 间隔）并在连接断开或插件 dispose 时彻底清理定时器与关闭流句柄，确保零泄漏。客户端 `subscribeStudioSnapshot` 维护的共享 `EventSource` MUST 在 `onerror` 上提供 `1500ms–2000ms` 宽限防抖以过滤热重载瞬断；在检测到 `EventSource.CLOSED`（包括 `onerror` 后及 `ensureSharedEventSource` 调用时）MUST 清理失效实例并按指数退避（`1s → 2s → 4s → 8s`，上限 `15s`）自动重建；在 `onopen` 或收到有效快照帧时 MUST 取消待触发错误计时器、清零退避计数、通知恢复并在断连恢复场景下同步补拉一次快照；同时 MUST 导出 `reconnectStudioSnapshot()` 以支持显式立即重连，且在无订阅者时清理全部定时器与连接。

#### Scenario: 热重载瞬断返回非 SSE 或 503 导致 EventSource 进入 CLOSED 后自动退避重建并自愈清零提示
- **WHEN** Host 热重载瞬间 `/events` 短暂返回 503/404 导致浏览器将 `EventSource` 永久置为 `EventSource.CLOSED (2)`，随后 Host 恢复正常提供 `text/event-stream`
- **THEN** 客户端 MUST 清理 `CLOSED` 实例并按 `1s → 2s → 4s → 8s`（上限 `15s`）退避自动创建新的 `EventSource`，当新连接 `onopen` 或收到 `snapshot` 帧后 MUST 自动清除「SSE 连接重试中」提示并恢复实时同步

#### Scenario: 短暂网络抖动或热重载瞬断在宽限防抖窗口内恢复时不闪烁报错
- **WHEN** `EventSource` 触发 `onerror` 后，在 `1500ms–2000ms` 防抖窗口内迅速触发 `onopen` 或收到新 `snapshot`
- **THEN** 客户端 MUST 取消待触发的错误通知计时器，页面顶部 MUST NOT 闪烁显示「SSE 连接重试中」提示

#### Scenario: Host SSE 心跳在客户端断开与插件 dispose 时彻底清理无泄漏
- **WHEN** 客户端建立 `/events` SSE 连接后收到周期性 `: ping\n\n` 心跳，随后客户端主动断开连接或插件触发 dispose
- **THEN** Host MUST 立即清除对应心跳定时器并从 `sseClients` 移除连接；dispose 时 MUST 结束全部活跃 SSE 响应流并清空所有心跳定时器，无句柄或定时器泄漏

### Requirement: 工作台顶部状态提示条支持可关闭、可手动重连与业务报错隔离
`PmWorkbench` 中 PM、工位与快速问答全部 `statusMessage` 渲染位置 MUST 统一渲染紧凑的状态提示条（`.pm-studio-status-banner`），使用 DSH 语义主题 Token 适配暗色/亮色双主题与宽窄屏（零 Emoji、零裸 `innerHTML`）。所有状态提示条 MUST 提供 Crisp SVG 关闭按钮（支持 `aria-label` 与键盘聚焦），点击后立即清空并从 DOM 移除；当提示为 SSE 连接重试/断连告警时 MUST 同步提供紧凑的「立即重连」按钮（点击立即调用 `reconnectStudioSnapshot()` 取消退避并重建连接与拉取快照）；当 SSE 自动或手动恢复时 MUST 自动清除 SSE 断连提示，但 MUST NOT 误清用户尚未阅读关闭的其他业务操作报错。

#### Scenario: SSE 断连提示展示立即重连与关闭按钮，点击立即重连后恢复并自动消掉提示
- **WHEN** SSE 持续断连超过防抖窗口后顶部显示「SSE 连接重试中」提示条，用户点击「立即重连」且此时 Host 已恢复服务
- **THEN** 客户端 MUST 立即取消退避定时器、重建 `EventSource` 并拉取一次最新快照，连接恢复后 SSE 提示条 MUST 自动消失

#### Scenario: 点击关闭按钮立即清空状态提示条，且 SSE 恢复不误清其他业务操作报错
- **WHEN** PM、工位或快速问答顶部显示业务操作报错（如合并/归档/打开文件失败）期间 SSE 发生重连恢复，随后用户点击提示条右侧 Crisp SVG 关闭按钮
- **THEN** SSE 恢复事件 MUST NOT 清除该未读业务操作报错；用户点击关闭按钮（或通过键盘聚焦触发）后提示条 MUST 立即从 DOM 消失不占高度，且在暗色/亮色双主题与窄屏下无文字遮挡或横向溢出
