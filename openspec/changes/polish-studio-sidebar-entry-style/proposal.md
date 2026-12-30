# Change Proposal: polish-studio-sidebar-entry-style

## 背景与问题

左侧栏「虚拟工作室」入口（`src/client/components/SidebarEntry.ts`，挂载于 `sidebar.session.action` 槽位）目前在 `src/client/styles.ts` 中使用硬描边盒子样式：

1. **暗色主题割裂**：激活态 `.pm-studio-nav-btn.active` 使用 `border-color: var(--dsw-alias-state-business-primary)` 形成 `1px` 生硬亮蓝描边圆角盒（配灰底 `--dsw-alias-bg-layer-2`），与 DSH 原生侧栏导航项（`.panelEntryActive` / `.sessionRow.selected` 无硬描边、柔和填充态）及上方 `.newSession` 风格明显割裂；
2. **亮色主题层次缺失**：DSH 亮色主题中 `--dsw-alias-bg-layer-1` 与 `--dsw-alias-bg-layer-2` 同为 `#ffffff`，导致原按钮在亮色侧栏下非激活/悬停/激活三态底色几乎完全一致，激活态仅剩生硬蓝线框、悬停无背景反馈；
3. **交互与可访问性细节不完整**：缺少 `:active` 按压态、`:focus-visible` 键盘聚焦环、激活+悬停区分，图标颜色硬编码在组件行内 `stroke` 而未走 CSS 语义状态过渡，折叠窄栏（`wide = false`）下未对齐 DSH 原生 `36×36` 无边框图标项，且使用 `aria-pressed` 而非与 DSH 原生 `PanelRow` 一致的 `aria-current="page"`。

## 目标与方案

严格限定改动作用域在「虚拟工作室」侧栏入口（`SidebarEntry.ts` 与 `.pm-studio-sidebar-wrap` / `.pm-studio-nav-btn*` CSS 规则），不触碰其他侧栏项与 DSH 全局样式：

1. **与 DSH 原生侧栏语言统一的暗/亮双主题视觉**：
   - 全量基于 DSH 主题语义变量（`--dsw-alias-label-primary`、`--dsw-alias-label-secondary`、`--dsw-alias-interactive-bg-hover`、`--dsw-alias-interactive-bg-active`、`--dsw-alias-state-business-primary`、`--dsw-radius-md`、`--dsw-focus-ring-width`、`--dsw-focus-ring-color`）与 `color-mix(in srgb, ...)` 实现，提供稳健回退值，不硬编码仅在暗色成立的色值；
   - 去除生硬 `1px` 蓝色描边盒子（各态保持 `border: 1px solid transparent` 零跳动占位）；
   - **非激活态**：透明无框底色，字号与行高对齐 DSH 原生侧栏（`14px / 22px`，`font-weight: 500`），图标默认走 `--dsw-alias-label-secondary`、悬停转 `--dsw-alias-label-primary`，悬停与按压分别使用 `--dsw-alias-interactive-bg-hover` 与 `--dsw-alias-interactive-bg-active`；
   - **激活态**：采用柔和的主题主色半透明选中底色（`color-mix(in srgb, var(--dsw-alias-state-business-primary) 13%, transparent)`，暗/亮及半透明侧栏下均协调清晰）、宽栏左缘 `3px × 16px` 圆角强调指示条（`::before`）、主色图标（`--dsw-alias-state-business-primary`）与高对比度主文本（`--dsw-alias-label-primary`，`font-weight: 600`），并在激活+悬停、激活+按压时逐级加深柔和选中层；
   - **键盘聚焦态**：与 DSH 原生 `.panelRow:focus-visible` 一致的内嵌 `2px` 聚焦环（`outline-offset: -2px`）；
   - **折叠窄栏（`wide = false`）**：对齐 DSH 原生 `36×36` 圆角图标按钮，非激活态透明无边框，激活态保留清晰柔和主色选中底与主色图标，并在包装层窄态居中对齐。
2. **状态与可访问性正确性**：
   - 保持 `activePanelId === 'pixel-studio'` 唯一激活判据，进入工作室高亮、切回新会话/普通会话/其他面板立即取消、工作室内切换子视图保持高亮、折叠/刷新/热重载恢复后状态一致；
   - 使用 `aria-current={isActive ? 'page' : undefined}` 对齐 DSH 原生侧栏面板项，保留 `title` 与 `aria-label="虚拟工作室"`，附加 `data-pixel-studio-nav="entry"` 与 `data-active` 语义属性；
   - 图标采用 Crisp SVG `currentColor` 继承 CSS 状态色，零 Emoji、零裸 `innerHTML`、零外部资源。
