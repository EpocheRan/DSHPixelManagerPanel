/**
 * TaskDrawer 筛选/搜索工具栏的响应式宽度契约。
 *
 * - `DRAWER_FILTERS_COLLAPSE_MAX_WIDTH` 与 `DRAWER_SEARCH_ICON_MAX_WIDTH` 同时驱动
 *   CSS 容器查询（`styles.ts`）和事件逻辑（`TaskDrawer.ts` 的 icon 布局判定、浮层清理）；
 * - 240 / 200 仅用于超窄时逐级收起文字（无需 JS 分支），也在此登记，保证断点只有一份事实源。
 */

/**
 * 抽屉宽度 ≤ 此值时，5 项状态筛选折叠为左置「筛选」按钮 + 可展开菜单；
 * 大于此值时 5 项筛选与动态搜索框同处一行。
 *
 * 依据实测（Windows / Segoe UI / Microsoft YaHei）：
 * - 5 项筛选完整宽度约 377px（两位计数约 409px，三位计数约 441px）；
 * - 搜索框最小 150px、最大 280px，工具栏左右内边距 28px、间距 10px；
 * - 661px 处即便三位计数，仍可给搜索框保留约 182px；660px 为折叠阈值。
 */
export const DRAWER_FILTERS_COLLAPSE_MAX_WIDTH = 660;

/**
 * 抽屉宽度 ≤ 此值时，搜索框收成搜索 icon 按钮；点击后以浮层展开输入框，
 * 不再挤压筛选按钮或把工具栏撑成两行。
 *
 * 依据实测：折叠筛选按钮（含选中条件反馈）最宽约 143px；>360px 区间
 * 仍能给动态搜索框保留 ≥150px（361px 最短约 180px）；≤360px 时搜索已收成 icon，
 * 展开后的浮层输入覆盖整行（左右各 8px）。
 */
export const DRAWER_SEARCH_ICON_MAX_WIDTH = 360;

/** 抽屉宽度 ≤ 此值时收起「筛选」文字，仅保留漏斗图标、选中状态图标与计数。 */
export const DRAWER_FILTER_LABEL_HIDE_MAX_WIDTH = 240;

/** 抽屉宽度 ≤ 此值时再收起选中条件文字，仅保留漏斗图标、状态图标与计数。 */
export const DRAWER_FILTER_CHIP_TEXT_HIDE_MAX_WIDTH = 200;
