# Change: Dismissible & Self-Explanatory PM History Segment Banner

## Why

PM 嵌入对话顶部在发生后台自动分段后，会展示一条虚线提示条（旧文案为「上一段 · 12/29 今日工作流（共 2 段历史已自动衔接）」与「展开摘要」）。用户反馈：
1. 不明白这条提示条代表什么含义；
2. 无法关闭该提示条，长期占据 PM 对话顶部空间。

## What Changes

- **可理解文案**：在不显著增加提示条高度的前提下，使用通俗直白的中文文案与提示说明，明确表达这是「PM 对话过长自动分段后衔接的上一段对话摘要，旧消息仍保留」，同时保持「展开摘要 / 收起摘要」抽屉与既有摘要内容完全可用。
- **克制可关闭且不占位**：在提示条右侧新增独立 Crisp SVG 关闭按钮（`aria-label`、`title`、键盘 Tab/Enter/Space 与 `focus-visible` 完整支持，绝不嵌套 `<button>`，无 Emoji），点击后整条提示条立即从 DOM 移除，零高度占位，不影响对话流滚动、右侧时间轴微缩条、自动回传隐藏、历史消息留存或上下文恢复。
- **全局前端持久化**：在 TypeBox 契约 `StudioUiStateSchema`（`src/contracts/office-panel.schema.ts`）与 `src/client/studio-ui-state.ts` 的 `dsh.pixel-studio.ui-state` 中新增向后兼容布尔偏好 `pmHistorySegmentBannerDismissed`（默认 `false` 不倒退）；用户关闭后永久记住，刷新页面、切换会话/工作区、组件重挂载、插件热重载、Host 重启或出现新历史分段均不会重新弹出。
- **低调恢复入口**：不在对话页增加常驻恢复按钮；在 DSH 原生设置「设置 → 虚拟工作室 → PM 自身行为」新增「PM 历史分段提示条（显示 / 隐藏）」开关（通过 `subscribeStudioUiState` 实时联动并持久化），并在「项目状态 → 历史 PM 分段」折叠区内提供隐藏时的次级说明与「重新显示提示条」入口。
- **双主题与宽窄屏适配**：使用 DSH 语义主题变量（`--dsw-alias-*` + `color-mix`）适配暗色/亮色主题，宽屏单行紧凑、窄屏自然折行截断不溢出不遮挡。

## Impact

- Affected specs: `pm-session-governance`
- Affected code:
  - `src/contracts/office-panel.schema.ts`
  - `src/client/studio-ui-state.ts`
  - `src/client/components/PmWorkbench.ts`
  - `src/client/components/StudioMainPanel.ts`
  - `src/client/components/PixelSettingsSection.ts`
  - `src/client/styles.ts`
  - `scripts/test-pm-history-segment-banner.mjs`
  - `package.json`
