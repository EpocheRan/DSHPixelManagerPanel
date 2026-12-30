# Change Proposal: polish-studio-sidebar-entry-style

## 背景与问题

左侧栏「虚拟工作室」入口（`src/client/components/SidebarEntry.ts`，挂载于 `sidebar.session.action` 槽位）存在以下体验问题：

1. **原版激活态生硬**：旧版 `.pm-studio-nav-btn.active` 使用 `1px` 实线纯蓝描边盒配灰底，亮色主题下 `--dsw-alias-bg-layer-1/2` 同为 `#ffffff` 导致悬停与激活底色无层次；
2. **与「新会话」大按钮的按钮感需要呼应**：位于「新会话」大按钮正下方时，宽栏未激活态必须保留清晰的圆角边框按钮形态，避免看起来像悬浮裸文字；
3. **激活态需要明确的文字与图标双变色反馈**：进入虚拟工作室后，按钮底色转为柔和主题主色层 + 浅主色柔边，同时**文字与 SVG logo 均同步切换为高对比主题强调色**，在暗色与亮色主题下都清晰可辨且不脏、不刺眼。

## 目标与方案

严格限定改动作用域在「虚拟工作室」侧栏入口（`SidebarEntry.ts` 与 `.pm-studio-sidebar-wrap` / `.pm-studio-nav-btn*` CSS 规则），不触碰其他侧栏项与 DSH 全局样式：

1. **宽栏未激活态（带边框按钮）**：
   - 保留 `38px` 高度、`var(--dsw-radius-md, 12px)` 圆角、`14px / 22px` 字号；
   - 使用 `1px solid var(--dsw-alias-border-l2)` 清晰柔和边框与 `var(--dsw-alias-bg-layer-1)` 按钮底色，在暗色（`#232324` + `12%` 白边）与亮色（`#ffffff` + `10%` 黑边）下均与上方「新会话」形成统一的双按钮视觉节奏；
   - 悬停使用 `--dsw-alias-button-floating-hover` + `--dsw-alias-border-l3`（暗/亮均有清晰底色与边框层次），按压使用 `--dsw-specific-sidebar-nav-item-active`。
2. **激活态（柔和主色层 + 文字与 logo 双变色）**：
   - 底色采用 `color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent)`，边框柔化为 `color-mix(in srgb, var(--dsw-alias-state-business-primary) 28%, transparent)`（彻底告别生硬 100% 实线蓝框）；
   - **文字与 Crisp SVG 图标同步变色**为 `color-mix(in srgb, var(--dsw-alias-state-business-primary) 80%, var(--dsw-alias-label-primary))`（暗色自动提亮至柔和天蓝、亮色自动加深至深海蓝，双主题均满足 WCAG AA `>= 4.5:1` 对比度），字重 `600`；
   - 激活+悬停（`17%` 底 / `36%` 边）、激活+按压（`22%` 底 / `40%` 边）逐级反馈；键盘 `:focus-visible` 对齐 DSH 原生 `2px` 内嵌聚焦环。
3. **折叠窄栏与可访问性**：
   - `56px` 折叠窄栏（`wide = false`）保持居中 `36×36` 圆角图标按钮，非激活透明无边框，激活态呈现柔和主色底与变色主色图标；
   - 严格绑定 `activePanelId === 'pixel-studio'` 并维护 `aria-current="page"`、`aria-label`、`title`。
