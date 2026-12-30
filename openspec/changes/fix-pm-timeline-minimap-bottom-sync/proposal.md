# Change: 修复 PM 微缩时间轴滚轮到底后活动标记未到底的问题

## Why
在 PM 嵌入对话（`DSHProductManager`）中，当用户通过鼠标滚轮或平滑滚动将对话流滚至最底部时，右侧 PM 自有微缩跳转条（`PmTimelineMinimap`，`data-pm-minimap="true"`）的活动高亮短横线仍停留在中间某一项（如 3 轮对话停在第 2 枚），无法跟随到达最底枚节点。

核查源码与真实渲染行为定位到以下根因：
1. **`detectActiveNodeId` 缺少滚底/滚顶边界判定**：当前仅依据视口上方 35% 处的固定焦点线（`focalY = visibleTop + (visibleBottom - visibleTop) * 0.35`，阈值 `r.top <= focalY + 28`）筛选活动节点；只要最后一轮用户消息气泡位于可视区中下半段（例如短/中等回复长度的 3 轮对话），即便 `scrollTop + clientHeight >= scrollHeight` 已滚至极限底部，最后节点的 `r.top` 仍大于 `focalY + 28`，因此活动高亮永远停在上一轮。对称地，滚至最顶且首轮较短时也会误高亮第 2 轮。
2. **长对话可滚动轨道末尾死区与 `offsetParent` 偏差**：`.pm-studio-minimap-rail` 未声明 `position: relative` 导致 `offsetTop` 参照外层容器，且轨道居中同步带有 `> 12px` 死区（恰好等于单枚短横线按钮高度 + 间距），在 30+ 轮长对话滚到底时最底枚高亮短横线可能未能贴底完全露出；且窗口缩放改变 `bandMaxHeightPx` 时未重对齐轨道。
3. **局部 DOM 失效缓存与内容增高/重绑同步缺口**：`updateActiveOnScroll` 用 `some(n => n.domEl?.isConnected)` 判断缓存有效性，若末尾节点 DOM 被局部重建而前序节点仍连接，会跳过末尾节点；`ResizeObserver` 仅观测 `root` 而未观测 `[data-chat-flow]` 与滚动容器尺寸变化，流式输出、图片/字体加载或输入框高度变化导致内容高度变更时未刷新活动节点；`rebindRef` 重绑容器后未触发同步。

## What Changes
- **ADDED**: `openspec/specs/pm-session-governance/spec.md` — 新增「PM 微缩时间轴滚底对齐与全场景活动节点同步」契约，约束滚底/滚顶边界判定、中间区域几何高亮、30+ 轮可滚动轨道贴底/贴顶对齐、流式增高/缩放/切段/隐藏自动回传/切换会话/keep-alive 恢复及监听清理无泄漏。
- **Client Component (`src/client/components/PmTimelineMinimap.ts`)**:
  - `detectActiveNodeId` 新增不可滚动/已滚底/已滚顶精确判定（兼容亚像素缩放与小溢出边界，防止 `scrollTop === 0` 误判滚底），并在无已连接 DOM 节点时按滚动比例回退；优化焦点线与有效视口边界计算。
  - 修复 `updateActiveOnScroll` 节点连接态校验（任一已绑定 `domEl` 断开即重采）、补绑 `scrollend` 事件、`rebindRef` 触发同步，并在 `[data-chat-flow]` 与滚动容器上挂轻量 `ResizeObserver`（仅触发 rAF 活动节点重算，不破坏流式性能优化，卸载时完整清理）。
  - 修复 `railRef` 与 `popListRef` 在长对话首/末节点的精确滚动对齐（首节点置 `0`、末节点置 `maxScroll`、消除 `12px` 死区并监听 `bandMaxHeightPx` 变化）。
  - 强化 `findScrollContainer` 回退过滤，跳过消息正文内部的局部可滚动块。
- **Client CSS (`src/client/styles.ts`)**:
  - 为 `.pm-studio-minimap-rail` 与 `.pm-studio-minimap-pop-list` 补充 `position: relative`，确保子节点 `offsetTop` 严格相对于滚动容器自身。
- **Regression & E2E (`scripts/test-pm-timeline-minimap-scroll.mjs`, `scripts/e2e-browser.mjs`)**:
  - 新增真实无头浏览器全矩阵回归测试，覆盖 3 轮短对话、单轮、30+ 轮长对话、compaction/切段、隐藏自动回传行、流式增高、点击跳转后滚底、窗口缩放、会话切换、keep-alive 显隐恢复、DOM 局部替换、原生 `TurnNavigator` 隔离以及卸载清理无泄漏；补齐 `e2e-browser.mjs` 滚底 `activeAtBottom === lastDashId` 断言。

- **Impact**
- Affected specs: `pm-session-governance`
- Affected code: `src/client/components/PmTimelineMinimap.ts`, `src/client/styles.ts`, `scripts/test-pm-timeline-minimap-scroll.mjs`, `scripts/e2e-browser.mjs`

## Follow-up UI & Theme Polish
在同组件「对话快速跳转」浮层中同步修复以下视觉与内容缺陷：
1. **文案去重与噪声过滤**：展示层跳过 `context`（如 `上下文注入 time-context`）、`turn-trigger` 及内部自动回传行，优先提取真实回复正文；对折叠执行摘要做结构化去重（消除 `已完成已完成，用时 15秒` 重复拼接，规范化为 `已完成 · 用时 15秒`），空内容或与主标题重复时不渲染子行，不修改真实标题或后端摘要数据。
2. **暗色与亮色双主题适配**：替换在 DSH 暗色下发灰的 `--dsw-alias-bg-overlay` 与硬编码深色 rgba/色值，统一使用 DSH 语义表面/文字/交互/滚动条变量（`--dsw-alias-bg-layer-1`、`--dsw-specific-sidebar-fill`、`--dsw-alias-label-primary/secondary`、`--dsw-alias-interactive-bg-hover`、`--dsw-alias-state-business-primary`、`--dsw-alias-border-l1/l2`、`--dsw-alias-scrollbar-bg-l2`、`--dsw-shadow-lv3`）配合 `body[data-ds-dark-theme]` / `[data-theme]` / `prefers-color-scheme` 降级变量，保证双主题正文与次要信息对比度达标（>= 4.5:1）。
3. **信息层级与截断节奏**：重做弹层头部、条目间距、左侧选中强调条、悬停/聚焦态、标题两行省略与子行单行省略及底部留白，窄屏与多条目滚动零溢出。
