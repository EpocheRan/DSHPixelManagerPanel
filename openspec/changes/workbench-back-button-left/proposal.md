# Change Proposal: workbench-back-button-left

## 背景与问题

在虚拟工作室右侧工作台（`PmWorkbench`）进入工位任务会话或简单问答会话时，顶部标题栏（`.pm-studio-wb-head > .pm-studio-wb-top`）需保持左置返回与右置会话跳转的直观操作体验，且文案应简洁清晰：

- 左侧返回按钮采用 Crisp SVG 左尖括号（`chevLeft`）+「返回」（视觉即 `< 返回`），并通过 `title="返回 PM"` 与 `aria-label="返回 PM"` 保留去向语义；
- 工位视图右侧原生会话跳转按钮采用「跳转至会话」（保留原 `external` SVG 图标与全屏切入原生会话行为）。

## 目标与方案

调整 `src/client/icons.ts` 与 `src/client/components/PmWorkbench.ts` 中工位会话与简单问答工作台顶栏的按钮布局与文案，保持原有点击行为、按钮风格与可访问性不变：

1. **工位视图顶栏顺序与文案**：`< 返回`（`chevLeft` SVG + `返回`，`title`/`aria-label="返回 PM"`）`| 标题（flex: 1 + 单行省略 + 原生 title）| [建议开（续）/重试/已读] 跳转至会话`（保留 `external` SVG 图标与原 `onOpenNativeSession` 逻辑）。
2. **简单问答视图顶栏顺序与文案**：`< 返回`（`chevLeft` SVG + `返回`，`title`/`aria-label="返回 PM"`）`| [图标] 标题（flex: 1 + 单行省略 + 原生 title）| [转入工位 结束问答]`。
3. **窄宽与主题适配**：左侧返回按钮与右侧操作区均设置 `flexShrink: 0`，避免长标题挤压按钮或溢出换行；DOM 顺序与视觉顺序一致，键盘 Tab 焦点顺序合理；沿用现有 DSH 主题 CSS 变量，兼容深色/浅色主题，不引入 Emoji、裸 `innerHTML` 或外部资源。
4. **严格边界**：不改动其它按钮（`建议开（续）`/`重试`/`已读`/`转入工位`/`结束问答`），不触碰 `NativeConversationHost`、PM 主对话顶栏（`对话 | 项目状态`）或 DSH 原生会话头部。
