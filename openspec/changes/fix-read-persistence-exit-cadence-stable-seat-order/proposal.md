# Change Proposal: fix-read-persistence-exit-cadence-stable-seat-order

## 背景与问题

在像素虚拟办公室中，连续出现三类互相耦合的工位状态与交互缺陷：

1. **已读任务复活**：尽管后端 `meta.json` 已持久化 `readCompletedSessionIds`（并在档案合并时正确取并集），但 `PmLeaderSchema` 与 `RuntimeHub.buildSnapshot()` 未将 `readCompletedSessionIds` 下发给前端，`StudioMainPanel` 仅在组件内存 `locallyReadIds` 中维护已读集合；同时 DSH 原生 `sessionStatus.completionUnread` 在插件标记已读后仍保持为 `true`，且 `isSelectedDesk` 强制保留选中工位而未过滤已读态、客户端也缺少基于 `hostInstanceId + revision` 的防旧快照回退机制。一旦发生页面刷新、面板重挂载、插件热重载、DSH 重启或档案重绑定，已读已完成工位就会全部复活并重新亮起绿勾。
2. **已读退场过于突兀**：点击「已读」后工位立即从画布与任务抽屉消失，缺乏「绿勾消失 → 马仔短暂停留并淡出退场」的肉眼可见反馈，且在退场/请求窗口内缺乏防重复点击与防闪回保护。
3. **工位相对顺序随状态跳变**：`PixelStudioCanvas` 按 `STATUS_RANK`、`TaskDrawer` 按 `STATUS_META.rank` 动态排序，且依赖可能变动的 `sessionIds` 顺序；每当工位在 `running / done / confirm / error` 之间切换（例如居中运行中工位完成），整个工位排布就会被重排，已完成工位整体插到左侧，新来工位也无法稳定追加。

## 目标与方案

1. **已读持久同步与严格状态守卫（合并兼容 `pm/task-lhrlcd`）**：
   - 在 `PmLeaderSchema` 透出 `readCompletedSessionIds`，在 `StudioSnapshotSchema` 增补 `hostInstanceId`，定义 `MarkTaskReadResponseSchema`；
   - `RuntimeHub.markTaskRead` 校验参数、归属工作区与运行态（拒绝 `running / confirm / error` 及 PM/QuickQA/子会话，返回明确 `409/404/400`），允许已完成/空闲任务幂等已读并持久化到 `meta.json`（保留上限扩展至 500 条）；`rebindArchive` 与 `mergeArchivePair` 均保留已读集合不丢失；
   - 客户端 `StudioMainPanel` 合并后端 `leader.readCompletedSessionIds` 与前端已确认集合作为唯一已读判据，禁止 `isSelectedDesk` 复活已读工位，按 `hostInstanceId + revision` 丢弃同实例乱序旧快照并在重启/热重载后自动重置版本号；当已读会话真正开启新一轮执行（`running`）时清理已读标记，新完成后重新提示未读。
2. **已读两段式退场节奏（默认 2000ms = 1200ms 静置停留 + 800ms 淡出退场）**：
   - 定义受控常量 `READ_EXIT_HOLD_MS = 1200`、`READ_EXIT_FADE_MS = 800`、`READ_EXIT_TOTAL_MS = 2000`；
   - 点击「已读」并获后端持久化确认后：绿勾与举手态（含 PM 顶部的完成绿勾，若已无其他未读完成任务）**立即消失**，同时后端已持久化已读状态（中途刷新/重启不会回到未读）；工位马仔在原位静置停留 1.2s 后用 0.8s 平滑淡出离开（画布留空桌，抽屉行同步渐隐并禁用重复点击），退场结束自动消失且不闪回、不误伤其他工位。
3. **持久化稳定落座顺序（`deskSeatOrder` + `nextDeskSeatOrder`）**：
   - 在 `PmMetaSchema` 持久化 `deskSeatOrder` 与单调递增计数器 `nextDeskSeatOrder`，并在 `PmLeader.deskSeatOrder` 与 `OfficeTask.seatOrder` 透传至客户端；
   - 首次出现时按确定性规则（`dispatchedAt / createdAt` 升序 + 稳定 ID 兜底）分配不可变 `seatOrder`，状态变化（`running / confirm / error / done / read-exiting`）严禁重排；
   - 已读退场或删除后，剩余工位向前紧凑收拢并严格保持相对顺序（同时配合 Bento 网格自动回缩），后续新工位（以及离场后再次开启新一轮任务的旧会话）一律分配 `nextDeskSeatOrder++` 追加到末尾；画布与任务抽屉共享同一确定性排序比较器，跨刷新、重启与档案恢复保持一致。
