# Change: 在 PM 嵌入对话中稳定隐藏 DSH 原生左侧 TurnNavigator 轮次跳转条

## Why
在宽屏（PM 工作台对话区宽 `>= 976px`）下，DSH 原生左侧灰色轮次跳转条（`TurnNavigator`）仍会与右侧 PM 自有 `PmTimelineMinimap` 同时显示，形成左右重复导航。

通过核查运行中的 `@deepseek-ai/dsh-client-ui-chat`（`0.4.0-rc.2`）源码与 `NativeConversationHost.ts` 定位到三层根因：
1. **延迟挂载与空虚拟列表竞态**：`ChatView` 初始渲染时 `scroll.initialized === false`，`TurnNavigator` 尚未挂载；当 `scroll.initialized` 变为 `true` 并插入 `div.slot > nav(aria-label=t('chat.turnNavigation.label'))` 时，`TurnNavigator` 使用 `@tanstack/react-virtual` 且 `initialRect: { width: 0, height: 0 }`，首帧 `virtualItems` 为空，此时 `<nav>` 内尚无 `button[data-index]`，既有 `sanitizePmAutoFeedbackDom` 的 `nav.querySelector('button[data-index]')` 判定为假而漏标。
2. **增量 MutationObserver 仅向下查找导致漏扫**：随后 `TurnNavigator` 的 `ResizeObserver` 回调触发虚拟列表渲染，向 `div.marks` 批量插入约 42~46 个 `<button data-index>`（低于 `MAX_INCREMENTAL_PENDING_NODES = 48` 阈值，不会触发全量重扫）；增量回调将这些 `<button>` 交给 `sanitizeElementScope`，而 `sanitizeElementScope` 只向下调用 `el.querySelectorAll('nav')`，从未向上回溯 `el.closest('nav')` 也不匹配 `el` 自身，导致原生左侧 `TurnNavigator` 永远不会被标记 `data-pm-native-turn-nav="hidden"`。
3. **缺少零闪动结构 CSS 作用域兜底与卸载恢复**：既有 CSS 仅依赖运行时 JS 打标属性 `[data-pm-native-turn-nav="hidden"]`，且在清理/切角色/卸载时未显式清理附加属性；既有 E2E 测试只覆盖了首帧同步带按钮的静态 mock，未复现延迟挂载与异步虚拟按钮注入场景。

## What Changes
- **ADDED / MODIFIED**: `openspec/specs/pm-session-governance/spec.md` — 明确 PM 嵌入对话 MUST 稳定隐藏左侧 DSH 原生 `TurnNavigator`（含延迟挂载与异步虚拟按钮渲染、零占宽、零可点区域），保留右侧 `PmTimelineMinimap`，不依赖易变 CSS Module 哈希类名，绝不误伤右侧条、普通工位/QA 或原生 DSH 会话，并在卸载或角色切换时清理附加标记恢复原状。
- **Client CSS (`src/client/styles.ts`)**：在 `.pm-studio-native-conv[data-pixel-studio-role="pm"]` 作用域内补充基于稳定语义 DOM 结构（不依赖哈希类名）的零闪动隐藏规则，覆盖 `[data-conversation-scroll]` 内位于 `[data-chat-flow]` 之前的原生 `TurnNavigator` 槽位与含 `button[data-index]` 的非 minimap `<nav>`，确保 `display: none !important`、零宽零高且不可交互。
- **Client DOM Sanitizer (`src/client/components/NativeConversationHost.ts`)**：
  - 抽取原生 `TurnNavigator` 识别、隐藏与恢复逻辑，同时支持：延迟挂载的空 `<nav>`（位于 `[data-conversation-scroll]` 且与 `[data-chat-flow]` 同帧相邻，非 `[data-pm-minimap="true"]`、非 `[data-chat-flow]`/`[data-composer-seat]` 后代）以及异步插入 `button[data-index]` 的 `<nav>`；
  - 修复 `MutationObserver` 与 `sanitizeElementScope`，遇到 `<nav>` 自身或其后代（如异步插入的 `<button data-index>`）时向上定位所属 `<nav>` 统一打标，且绝不误标 `[data-conversation-scroll]` 或包含 `[data-chat-flow]` 的容器；
  - 在 sanitizer cleanup（组件卸载、会话切换或 `role` 离开 `'pm'`）时清理 `data-pm-native-turn-nav` 与对应 `aria-hidden`，不残留全局或跨视图隐藏状态。
- **Regression & E2E (`scripts/e2e-browser.mjs`, `scripts/test-pm-native-turn-nav.mjs`)**：补充延迟挂载 + 异步插入 `<button data-index>`（模拟真实 `@tanstack/react-virtual` 时序）、宽屏左栏零宽/零命中、右侧 minimap 保留与悬停/点击跳转、非 PM 工位/普通原生会话不误隐藏、工作台关闭重开以及卸载/切角色恢复等自动化回归测试。

## Impact
- Affected specs: `pm-session-governance`
- Affected code: `src/client/styles.ts`, `src/client/components/NativeConversationHost.ts`, `scripts/e2e-browser.mjs`, `scripts/test-pm-native-turn-nav.mjs`
