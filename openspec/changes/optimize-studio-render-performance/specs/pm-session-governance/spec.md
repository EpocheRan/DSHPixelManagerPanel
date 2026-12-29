# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: PM 嵌入对话低开销增量 DOM 净化与精准会话订阅
在 PM 嵌入原生对话宿主（`NativeConversationHost`）中，前端隐藏 `[系统自动回传...]` 载荷的 DOM 观察器 MUST 采用按帧合批与增量过滤策略：对属于普通助手流式输出（非 `turn-trigger` / `context` / `user` / `steering`）的文本与子节点变更 MUST 在观察回调入口直接跳过，严禁在每次流式 token 刷新时同步全量遍历历史消息 `.textContent` 或所有 Markdown `<li>`；同时 `EmbeddedNativeConversation` 对 `useSession` 的状态订阅 MUST 收窄至计算 `settling` 所需的最小原语布尔结果，避免流式推理期间触发外层宿主组件高频无效重渲染。

#### Scenario: PM 流式回复期间不触发全量历史 DOM 扫描与外层重渲染
- **WHEN** PM 会话处于「深度求索中」流式输出阶段，助手消息节点持续产生高频 `characterData` 与 `childList` 变更
- **THEN** `MutationObserver` 直接剪枝忽略助手消息区内的流式变更，不触发全量 `[data-chat-flow-kind]` 或 `<li>` 扫描，且 `EmbeddedNativeConversation` 在 `settling` 未变化时不发生额外重渲染

#### Scenario: 新增或复用自动回传节点、提示气泡与队列条目仍被及时隐藏
- **WHEN** PM 对话流挂载新的 `turn-trigger`/`context`/历史自动回传 `user` 气泡、悬浮复用 `[role="tooltip"]` 或在输入框队列出现 `[系统自动回传...]` 列表项
- **THEN** 增量观察器在下一动画帧内准确识别并设置对应隐藏属性，保持与既有自动回传隐身规范完全一致的视觉与无障碍行为
