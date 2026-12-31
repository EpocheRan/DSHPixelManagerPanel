# Change Proposal: redesign-pm-chat-pane-option-b

## 背景与问题

右侧 PM 聊天栏采用嵌入式复用 DSH 原生 `conversation.session` 的架构，在零成本继承原生对话能力的同时，随着功能叠加产生了五类系统性摩擦：

1. **顶部叠罗汉挤压阅读高度**：PM 顶栏（40px + 34px Tab）与待合并卡、SSE/错误条、归档建议卡、截断续写条、产物托盘、历史分段条在多事件并发时以 `flex-shrink: 0` 垂直堆叠，800px 视口下可吃掉 70%+ 高度。
2. **自动回传兜底污染人类消息流**：Host 在 `liveAgent.followup` 不可用时退化为 `controller.prompt({ mode: 'queue' })`，将 `[系统自动回传·...]` 原文写进人类用户队列，造成全屏暴露与前端多层 DOM 补丁；同时缺乏结构化的后台回传事件通道供 UI 展示。
3. **并发双 MutationObserver 冗余开销**：`NativeConversationHost` 与 `PmTimelineMinimap` 在同一对话容器挂载两套独立 `MutationObserver`，缺少共享变更总线与未来原生能力开关协商。
4. **预览跳离工作室 & 多目标切换割裂**：预览产物文件强依赖 `sidebarRight` 猴补丁切离虚拟工作室；多 QA 顶栏按钮换行增高；工位缺少同项目快切条；切换目标时误清全局 SSE 断连提示；切会话丢失滚动位置。
5. **历史分段“看得到、跳不到”**：小地图中旧切段节点全部绑定到当前段首行 `topAnchor`，点击无法展开对应旧段对话原文。

## 目标与方案（方案 B 一次性完整落地）

1. **契约先行（TypeBox）**：在 `src/contracts/office-panel.schema.ts` 新增 `PmAutoFeedbackEventSchema`（挂于 `PmLeaderSchema.recentFeedbackEvents`）与 `DeliverablePreviewResponseSchema`。
2. **Host 结构化回传通道 + 安全轻预览接口**：
   - 彻底移除 `deliverPmAutoFeedbackNotice` 中向人类队列写脏消息的 `controller.prompt({ mode: 'queue' })` 兜底，改为安全解析/恢复 `liveAgent` 后走结构化 `liveAgent.followup` 通知，并同步写入 `RuntimeHub` 有界结构化回传事件环（`recentFeedbackEvents`），同时收紧回传正文预算降低上下文膨胀。
   - 在 `src/host/deliverable-engine.ts` 与 `src/host/index.ts` 新增 `POST /api/pixel-office-pm/deliverable/preview` 安全轻预览接口，复用工作区实路径越权校验，支持 HTML、图片与文本/数据文件的安全只读预览。
3. **顶部空间硬收口与浮层抽屉**：
   - PM 顶栏融合为单行紧凑 42px（保留 `.pm-studio-wb-top` 与 `.pm-studio-wb-tabs` 语义结构）；
   - 当 2 类及以上重型顶部横幅并发时，自动收敛为单行 34px 统一通知胶囊栏（`data-pm-notice-strip="true"`），点击任意胶囊以 `position: absolute` 浮层抽屉（`data-pm-notice-popover="true"`）展开操作，锁定顶部常驻外壳高度 `<= 112px`；同时提供结构化「回传动态」胶囊面板。
4. **单 Observer 共享总线、滚动记忆与原生能力协商**：
   - `NativeConversationHost` 向 `PmTimelineMinimap` 提供共享 DOM 变更订阅（PM 视图活跃 `MutationObserver` 由 2 降至 1），支持 `nativeCapabilities` 显式能力协商，并在切换 PM/工位/QA 时记忆并恢复会话滚动位置。
5. **真可展开历史分段只读抽屉 + 工作室内置轻预览抽屉 + 多目标快切**：
   - 点击小地图旧「切段」节点直接打开 `data-pm-history-drawer="true"` 展示对应旧段完整摘要、归档消息与一键切换旧会话；
   - 产物卡片新增「轻预览」按钮，在虚拟工作室内直接滑出 `PmLightPreviewDrawer`（HTML 用沙箱 `<iframe sandbox="allow-scripts" srcDoc>`，图片用 data URI，文本用 `<pre>`），不再强行切离工作室；
   - 切换目标仅清除业务错误并保留全局 SSE 提示；多 QA 切换改为单行不换行条；工位视图提供同项目工位单行快切条。
