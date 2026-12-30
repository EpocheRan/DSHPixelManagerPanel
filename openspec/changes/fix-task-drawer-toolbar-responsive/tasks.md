# Tasks

## 1. 单行响应式工具栏

- [x] 1.1 新增 `src/client/task-drawer-layout.ts` 作为断点单一事实源（`660px` 筛选折叠、`360px` 搜索 icon），`styles.ts` 用其生成 `@container pm-drawer` 规则
- [x] 1.2 `TaskDrawer.ts` 工具栏改为 `flex-wrap: nowrap`，5 项筛选完整内联与「筛选」按钮按抽屉宽度切换
- [x] 1.3 折叠态「筛选」按钮展示当前选中条件与计数（`筛选 | 报错 1`），保留 `aria-label` / `title` / `aria-expanded`，菜单保留 5 项图标/标签/计数与 `aria-checked` 选中态
- [x] 1.4 筛选菜单支持鼠标、`Enter`、方向键、`Home/End`、`Escape`、外部点击与二次点击开关，焦点在按钮/菜单项间正确回归

## 2. 搜索动态宽度与窄屏 icon 浮层

- [x] 2.1 搜索框改为弹性宽度（`min 150px` / `max 280px`），宽屏与中等宽度随剩余空间收缩/伸展
- [x] 2.2 抽屉宽度 `≤ 360px` 时收成搜索 icon 按钮（Crisp SVG、`aria-label` / `title` / `aria-expanded`）
- [x] 2.3 搜索 icon 点击/键盘展开为覆盖工具栏整行的浮层输入，不改变工具栏高度、不撑成两行
- [x] 2.4 输入实时过滤、清空按钮、`Escape`、失焦收回与焦点回归；失焦保留查询并在 icon 上展示激活圆点/高亮/tooltip
- [x] 2.5 宽度跨过断点时自动收起筛选菜单/搜索浮层，筛选/查询/计数/结果不丢失

## 3. 样式与可访问性

- [x] 3.1 新增 Crisp SVG `filter` 图标；筛选/搜索按钮、菜单项、清空按钮补齐 `focus-visible` 焦点环
- [x] 3.2 超窄兜底：`≤ 240px` 收起「筛选」文字、`≤ 200px` 收起选中条件文字，保留图标与计数，工具栏零横向溢出；`prefers-reduced-motion` 关闭动效
- [x] 3.3 遵循现有抽屉深色色板，零 Emoji、零裸 `innerHTML`、零外部资源

## 4. 验证与文档

- [x] 4.1 新增 `scripts/test-task-drawer-toolbar-layout.mjs` 真实浏览器回归（布局矩阵、断点、交互、键盘、缩放、高度记忆、截图）
- [x] 4.2 截图核对宽屏 / 默认 / 中等 / 窄屏 icon / 筛选菜单 / 筛选选中 / 搜索浮层 / 超窄
- [x] 4.3 补 OpenSpec `proposal.md` + `specs/pixel-office-pm/spec.md`（Requirement + Scenario）
- [x] 4.4 同步 `docs/delivery/IMPLEMENTATION-GUIDE.md`、`docs/architecture/DESIGN-PHILOSOPHY.md`、`docs/records/DECISION-LOG.md`
- [x] 4.5 运行 `pnpm verify` 6/6 与 `scripts/test-task-drawer-toolbar-layout.mjs` 真实浏览器回归，构建并提交
