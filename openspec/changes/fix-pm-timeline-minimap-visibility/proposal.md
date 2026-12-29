# Change: 修复 PM 对话右侧快速跳转悬浮微缩时间轴在当前及窄窗口宽度不可见问题

## Why
在用户当前插件窗口宽度（约 `700~800px`）以及常见分栏宽度下，PM 对话右侧的「对话快速跳转」一杠一杠悬浮微缩时间轴完全不可见。根因由三层叠加导致：
1. DSH 原生 `TurnNavigator` 在 `conversation.content`（`variant: 'embedded'`）模式下依赖 `--dsh-chat-content-width: min(calc(100% - 32px), 880px)` 计算侧栏槽宽 `(100% - width) / 2`，当嵌入对话宽 `< 976px` 时槽宽 `< 48px`（`<= 912px` 恒为 `16px`），命中 `@container (width < 48px) { .frame { display: none; } }` 被彻底隐藏，且原生版本位于左侧而非规范要求的右侧。
2. 插件自身在 `src/client/styles.ts` 中虽预留了 `.pm-studio-minimap` 样式，但在 `PmWorkbench` / `NativeConversationHost` 接入原生 `NativeSessionPane` 后并未实际渲染右侧悬浮微缩条组件。
3. `.pm-studio-right-wrap` 固定 `flex-shrink: 0; min-width: 340px` 并直接内联 `width: ${workbenchWidth}px`（默认 `540px`、拖拽最大 `1100px`），父级 `.pm-studio-root` 为 `overflow: hidden`，在 `700~800px` 或更窄窗口下右栏会向右溢出并裁切右侧边缘区域。

## What Changes
- **MODIFIED**: `openspec/specs/pm-session-governance/spec.md` — 明确 PM 对话右侧悬浮微缩定位条在 `700~800px` 及更窄/更宽常见视口下的稳定可见性、紧凑 gutter 自适应、工作台宽度收敛防裁切、自动回传过滤及交互契约。
- **Client UI**:
  - 新增 `src/client/components/PmTimelineMinimap.ts`，在 `NativeConversationHost`（仅 `role === 'pm'`）内渲染右侧一杠一杠悬浮微缩时间轴，自动扫描原生对话流可见节点（过滤隐藏的内部自动回传载荷）并与 `leader.timeline` 分段日期/摘要联动；动态测量容器宽度与底部原生输入框高度，在消息可视区垂直居中、窄宽自动切换紧凑右侧 gutter、悬停展开节点列表、点击平滑滚动并短暂高亮、滚动时实时更新当前节点指示，且消息或切段变化后通过 `MutationObserver` + `ResizeObserver` 同步刷新。
  - 在 `StudioMainPanel.ts` 与 `styles.ts` 中对 `.pm-studio-right-wrap` 增加基于容器宽度的响应式收敛保护（保留用户 `localStorage` 偏好宽度，不向右溢出裁切）。
  - 在 `PmWorkbench.ts` 仅透传 `timeline` 属性至 `NativeSessionPane`，不触碰协作偏好模型选择器逻辑，零冲突。
- **Verification**: 在 `scripts/e2e-browser.mjs` 补充 `760px`（当前窗口宽度）、`640px`（更窄窗口）及 `1280px`（宽屏）多宽度回归测试与截图核验，验证悬停展开、点击平滑滚动定位、短暂高亮、当前段指示及新消息到达自动刷新。

## Impact
- Affected specs: `pm-session-governance`
- Affected code: `src/client/components/PmTimelineMinimap.ts`, `src/client/components/NativeConversationHost.ts`, `src/client/components/PmWorkbench.ts`, `src/client/components/StudioMainPanel.ts`, `src/client/types.ts`, `src/client/styles.ts`, `scripts/build-bundle.mjs`, `scripts/e2e-browser.mjs`
