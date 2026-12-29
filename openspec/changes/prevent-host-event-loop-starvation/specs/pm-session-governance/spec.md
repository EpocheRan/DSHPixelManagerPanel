# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 宿主快照非阻塞 Worktree 巡检
`RuntimeHub.buildSnapshot()` MUST NOT 在 DSH 宿主主事件循环中同步执行 `git` 子进程，防止多 Worktree 工位并发时阻塞事件循环超过 `dsh-agy-link` 桥接步骤重绑窗口而引发 `no-step-binding`。`WorktreeOrchestrator` SHALL 提供异步巡检方法 `inspectSessionWorktreeAsync()` 与基于 TTL 缓存的非阻塞读取方法 `getCachedSessionWorktree()`，缓存过期或未命中时后台去重刷新并在结果变更时触发异步广播，默认主干分支探测结果 MUST 缓存，Worktree 变更、清理、合并、保留或会话移除时 MUST 立即失效对应缓存。

#### Scenario: 多 Worktree 工位并发期间构建快照不阻塞宿主事件循环
- **WHEN** 同一工作区同时存在多个活跃或待查阅的独立 Git Worktree 工位，且高频触发 `RuntimeHub.buildSnapshot()`
- **THEN** `buildSnapshot()` 同步路径不派发任何同步 `git` 子进程，单次耗时远低于 50ms 且不阻塞并发定时器与 MCP 桥接请求；后台去重异步刷新各 Worktree 的变更文件数与合并状态并在结果变更时推送最新快照

#### Scenario: Worktree 已合并或清理时缓存立即失效并收敛
- **WHEN** 某个工位对应的 Worktree 分支被合并、保留或通过 `worktree/cleanup` 清理后再次构建快照
- **THEN** `WorktreeOrchestrator` 立即失效该会话缓存并在校验后清除已合并或失效的 Worktree 绑定

### Requirement: 高频活动事件广播节流
`RuntimeHub` SHALL 对仅更新时间戳的 `api-session/activity` 事件执行不低于 1,500ms 的低频节流广播，避免流式输出期间每 120ms 全量重算并序列化 `StudioSnapshot`，同时对状态跃迁事件（运行、空闲、异常、暂停、标题与领域状态变更）保持 120ms 防抖即时响应。

#### Scenario: 高频活动心跳节流而不延迟状态跃迁广播
- **WHEN** 多个活跃工位在 500ms 内连续发射数十次 `api-session/activity` 事件，随后某工位触发 `agent/status` 状态变更
- **THEN** 连续的 `api-session/activity` 事件合并按不低于 1,500ms 节流调度广播，而 `agent/status` 状态跃迁仍按 120ms 防抖即时刷新快照
