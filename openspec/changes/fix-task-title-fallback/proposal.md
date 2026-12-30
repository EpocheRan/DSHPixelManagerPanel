# Change Proposal: fix-task-title-fallback

## 背景与问题

在真实 DSH 环境中，底部任务抽屉（`TaskDrawer`）、像素办公室工位悬停卡、任务详情顶栏及分支验收卡/归档摘要卡会出现已有任务或新开任务回落为 `会话 <短ID>`（例如 `会话 1a53ab94`、`会话 5a2b83d4` 或 `会话 session-`）的问题：

1. **DSH `SessionSummary` 字段结构不匹配**：DSH 宿主 `sessionController.list()` 与 `api-session/added` 返回的 `SessionSummary` 并不包含顶层 `title` 字段，真实标题存储在 `summary.projections.values.title`（以及 `titleSnapshot.title` / `titleInput.first.text`）中。`RuntimeHub` 仅读取 `item.title` / `summary.title`，导致重启、热重载或会话加入后 `sessionTitles` 对绝大多数工作区会话始终为空。
2. **宿主标题补全与优先级缺失**：`RuntimeHub.hydrateLiveSessions()` 未从内存 live session（`sessionProjections.getProjections` / `snapshotEvents`）或 `sessionQuery.readTitleSnapshots` 补拉工作区活跃/派发会话标题，未订阅 `sessionProjections.onChanged('title')`；`buildSnapshot()`、`onSessionTurnSettled()` 与 `createWorkspaceStateProvider()` 在 `sessionTitles` 缺失时直接退化为 `会话 <短ID>`（`onSessionTurnSettled` 甚至未剥离 `session-` 前缀，产生 `会话 session-`），没有使用 PM 派发记录（`dispatchedSessions`）或首条/最新用户请求摘要作为过渡标题。
3. **`followup_desk` 反向污染持久化标题**：热重载后 `RuntimeHub` 快照给出 `会话 <短ID>`，PM 发起 `followup_desk` 时将该占位标题回写进 `meta.json` 的 `dispatchedSessions`，覆盖了原本的真实任务标题。
4. **前端 `synthesizeDeskTasks` 合并缺失**：当 Host 保底任务（例如重启后尚未被客户端 `statuses.unread` 重建的待查阅任务）进入前端任务列表时，`synthesizeDeskTasks` 直接透传 `{ ...hostTask }`，未合并前端 `useSessions()` 已持有的真实 `displayTitle` / `title`；同时在 live 路径下也未过滤占位标题或回退至 Host 提供的有效 PM/临时标题。

## 目标与方案

1. **统一标题规范化与优先级解析（`src/contracts/session-title.ts`）**：识别并隔离 `会话 <短ID>` / `会话 session-` / 空白默认标题等占位串，建立可靠优先级：`当前轮次已生成任务标题 > 真实 DSH 会话标题 > PM 派发持久化标题 > 首条/最新用户请求摘要 > 安全兜底（会话 <8位短ID>）`。
2. **补齐宿主多源标题采集与实时广播（`src/host/runtime-hub.ts`、`src/host/dsh-types.ts`）**：
   - 从 `summary.projections.values.title` / `titleSnapshot` / `titleInput`、兼容字段 `title`/`displayTitle`、live session `sessionProjections.getProjections` 与 `snapshotEvents` 提取真实标题与首条用户请求；
   - 订阅 `sessionProjections.onChanged` 与 `session/event`（`session/title`、`user/message`），标题生成或用户重命名后立即广播；
   - 启动/热重载、归档恢复（`workspace/session-unarchiving`）及新加入冷会话时按需通过 `sessionQuery.readTitleSnapshots` 异步补拉缺失标题，绝不阻塞快照构建且不伪造旧标题。
3. **防止 `followup_desk` 与验收卡占位标题污染（`src/host/pm-engine.ts`、`src/host/index.ts`、`src/storage/pm-store.ts`、`src/host/worktree-orchestrator.ts`、`src/host/legacy-migration.ts`）**：禁止占位标题覆盖已有真实标题，验收卡收到真实标题时替换既有占位项。
4. **前端任务合成一致兜底（`src/client/task-synthesis.ts`）**：统一 live 会话与 Host 保底任务的标题解析逻辑，确保 `TaskDrawer`、像素画布悬停卡、任务详情顶栏与 PM 活跃列表展示完全一致。
