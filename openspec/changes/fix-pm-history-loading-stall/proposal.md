# Change Proposal: fix-pm-history-loading-stall

## 背景与问题

用户反复反馈 Pixel PM 主面板卡在任务会话视图：顶部显示 `pm/task-xxx（12 文件变更）`，正文只有 DSH 原生聊天界面的「载入历史…」与「深度求索中」，下方长时间空白。取证结果：

1. **直接表现来自 DSH 宿主**：`chat.loadingHistory`（`载入历史…`）是 DSH `ChatView` 在 `openState === 'loading'` 时的提示；`chat.deepDiving`（`深度求索中`）是 `RunningStatus` 在 `running === true` 且当前窗口拿不到 turn 起始时间时的提示。历史首屏打开由 `sessions.retain(..., connection: true)` 触发的 DSH `session.follow` 流完成，DSH 侧没有超时、取消或失败后的自动重试，插件又把 SessionProvider 直接挂载，因此一旦打开慢，界面没有任何可操作兜底。
2. **插件启动水合放大宿主阻塞（高优先级）**：`RuntimeHub.hydrateLiveSessions()` 先取 `sessionController.list()`，随后对工作区注册表中的**全部会话**调用 `sessionQuery.readTitleSnapshots(allIds)`。DSH 的 `readTitleSnapshots` 对每个非存活会话都要 `inspectPersisted` 打开并解析完整会话日志。本机 10 个工作区注册表共 340 个会话，磁盘上这部分会话压缩日志合计约 367.5MB（`~/.dsh/sessions` 全部 1308 个会话共约 908MB），每次插件启动/hot reload 都会产生一次全量会话历史读取风暴，长时间占满宿主事件循环与磁盘，期间任何 `session.follow` 历史打开都被排队拖慢。
3. **快照构建重复全量读 PM 档案（高优先级）**：真实插件数据（13 个档案目录、10 个工作区）下暖态 `buildSnapshot()` 实测均值约 **57ms**，其中 10 个工作区的 `ensureProjectArchive()` 占约 **35.7ms**；`listAllMetas()` 单次约 1.58ms，每次快照却被 `findMetaByWorkspaceId`、`findSuggestedRecovery`、`listUnboundArchives`、`syncSoftUnbinds` 等路径重复调用二十余次，并重复读取 `project.md`、`memory.md`、`preferences.json`、`history/*.json` 与 `scanRepoSources` 白名单目录。流式期间 `api-session/activity` 节流后仍每 1.5s 触发一次全量 `notifyChanged()` → `buildSnapshot()`，持续制造约 50ms 级主循环毛刺；任务分支（12 文件变更）只是让任务与 Worktree 巡检更多，并不会改变这一重复扫描根因。
4. **标题刷新在每次快照里先全量读事件**：`buildSnapshot()` 对每条无生成标题的运行中会话调用 `refreshCurrentTaskTitle()`，而该函数在检查缓存/已尝试/在途之前就 `await liveSession.readEvents()` 读取整段会话事件并回溯最新人类提示。用户截图对应的工位会话 `0f444109` 正是「生成标题缺失」状态（归档卡片标题退化为「会话 session-」），整轮运行 22 分钟、768 个事件，导致每次快照都做一次全量事件读取/扫描，进一步拉长宿主事件循环。
5. **渲染进程订阅范围过大**：`StudioMainPanel` 用 `useSessions(s => s)`、`useSessionStatus(s => s)` 整快照订阅；DSH 在会话活动（`api-session/activity`，至少每次 `user/message`）时推进摘要 `updatedAt` 并通知订阅者，旧写法会触发 `StudioMainPanel → PixelStudioCanvas/TaskDrawer/PmWorkbench → NativeSessionPane → ChatView` 整链重渲染。`NativeSessionPane` 没有 memo，SSE 快照（约 30KB）每 1.5s 到达也会把整棵原生对话树重渲染一遍。快照 JSON 实测仅约 30KB、解析约 0.14ms，说明主要开销不在 SSE 解析，而在宿主全量 I/O 与不必要的重渲染范围。

## 目标与方案

1. **移除启动全量历史水合（`RuntimeHub`）**：不再对所有工作区会话调用 `readTitleSnapshots`。会话标题以 `sessionController.list()` 已返回的标题与 `session/title` 事件为准；缺失时使用短 ID 兜底，不再为了标题读取整段日志。
2. **标题刷新移出快照且按事件驱动**：`buildSnapshot()` 不再触发标题生成。改为在 `session/event` 的 `user/message` 上直接用事件文本与 seq 触发一次性标题生成（带 attempted/inflight 去重与 12s 超时）；只有在确实需要时才做有界读取。
3. **PM 档案读取缓存（`PmStore`）**：为 `listAllMetas`、`getMetaByArchiveId`、`readTimeline`、`readPrefOverrides`、`readManagedFile`、`getGlobalPreferences`、`scanRepoSources` 增加带写失效（revision）的缓存，`saveMeta` / `writePrefOverrides` / `writeTimeline` 等写入路径统一失效；保证暖态 `buildSnapshot()` 在大工作区数下仍保持低耗时。
4. **加载状态可区分、可取消、可重试（`NativeSessionPane`）**：在插件侧等待 `ref.ready`，展示带耗时与「重试 / 全屏打开」的加载态；超过阈值给出超时提示，失败展示错误与重试；只有 `ready` 后才挂载 SessionProvider，避免 DSH 无超时「载入历史…」无限停留时用户无路可走。超时后若底层打开最终成功仍会自动切入正常会话。
5. **收窄客户端重渲染范围**：`StudioMainPanel` 改为按需派生会话/状态摘要（带等值比较的 selector，排除纯 `updatedAt` 活动字段）后通知重渲染；`NativeSessionPane` 使用 memo 隔离不相干的快照更新；任务视图在无关活动心跳下不再重渲染原生对话树。
6. **切换视图保留已打开会话（LRU 保活）**：`NativeSessionPane` 在卸载或切换会话（含 `sessionId` 暂为空）时把已 `ready` 的 DSH session reference 放入上限 5、TTL 5 分钟的 LRU 池；切回时复用该引用（含其已打开的历史窗口），避免每次 PM ↔ 工位切换都重新走冷历史打开并重新传输 1.4~4.5MB 首帧；超时/失败或插件卸载时立即释放，TTL 到期由定时器清理，池满按最久未用淘汰并在插件 disposer 统一释放。
7. **ensure 阶段与客户端微优化**：PM/QA 会话在 `ensure-session` 尚未返回（`sessionId` 为空）时也展示可重试/全屏兜底的加载态；`StudioMainPanel` 忽略乱序的旧 revision 快照且 active target 未变时不重复写 `sessionStorage`；`EmbeddedNativeConversation` 首次绑定才做全量 sanitize，ref 回调保持稳定；`PmTimelineMinimap` 对 PM 流式 token（助手/工具行的 characterData 与行内 childList）不触发全量 DOM 扫描，结构新增、自动回传隐藏属性与滚动仍即时同步。
8. **回归验证**：
   - 新增/扩展宿主基准：真实 10 工作区 PM 数据下暖态 `buildSnapshot()` 较改造前显著下降（目标 `< 15ms`），且 `hydrateLiveSessions` 不再对冷会话调用全量读取；
   - 覆盖长历史任务会话（数百事件）、12 文件变更任务分支、流式活动并发 + 快照节流、`GET /snapshot` 不再同步等待 reconcile；
   - 覆盖 NativeSessionPane 的加载中/超时/失败/重试/全屏兜底状态与 LRU 复用；
   - 覆盖会话摘要 selector 在仅 `updatedAt` 变化时不触发重渲染；
   - `pnpm verify` 与现有渲染/非阻塞快照测试全绿。

## Impact

- Affected specs: `pm-session-governance`
- Affected code: `src/host/runtime-hub.ts`, `src/storage/pm-store.ts`, `src/client/components/NativeConversationHost.ts`, `src/client/components/StudioMainPanel.ts`, `src/client/components/PmWorkbench.ts`, `src/client/types.ts`, `src/client/styles.ts`, `scripts/test-host-nonblocking-snapshot.mjs`, `scripts/test-render-performance.mjs`, `scripts/perf-repro.mjs`
- 不改变 DSH 宿主实现；DSH `session.follow` 无超时/无重试属于宿主边界，由插件侧超时兜底、重试与全屏逃生缓解。
