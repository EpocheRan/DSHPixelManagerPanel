# Change: Redesign Project Status Record Lists as Compact Paginated Tables

## Why

「项目状态」页签中的「历史 PM 分段」与「最近自动归档」记录目前直接以大字号平铺列表展示全部条目（如 21 条记录一次拉长整屏，且 `.pm-studio-sec-hd` / `.pm-studio-sec-body` 缺少样式约束），无表头、无列对齐、缺少语义胶囊标签与分页器，造成信息密度失衡与浏览低效。

## What Changes

- **统一紧凑表格视图**：将「项目状态」中的「历史 PM 分段」与「最近自动归档」重构为标准紧凑表格（12–13px 字号、柔和表头、细行分隔、行悬停反馈、长标题单行 `text-overflow: ellipsis` + `title` 悬停全称），并对齐页签内折叠区标题栏样式。
  - **历史 PM 分段表**：分列展示 `序号`、`时段 / 标题`、`摘要说明`、`操作`（保留既有「回看此段」切换动作，无独立会话时展示只读留存状态胶囊），隐藏提示条时表底保留紧凑提示栏与「重新显示提示条」按钮。
  - **最近自动归档表**：分列展示 `序号`、`会话标题`、`归档原因`（语义状态胶囊标签）、`操作`（「恢复」按钮含恢复中防重态与 Crisp SVG 图标），表顶提供轻量关键词搜索框与「重置」按钮，隐藏回执时表底保留紧凑提示栏与「重新显示回执」按钮。
- **克制分页与页码安全回落**：默认每页展示 **5 条**；表格底部提供标准分页栏（左侧 `共 N 条 · 第 X / Y 页`，右侧 Crisp SVG `< 上一页` + 主色实底高亮页码按钮 + 多页省略号 + `下一页 >`）。切换工作区、搜索筛选或点击「恢复」导致总数变化时，当前页码自动回落至合法范围 `[1, totalPages]`，杜绝空白页。
- **暗亮双主题与宽窄屏响应式**：全部样式基于 DSH 语义主题 Token（`--dsw-alias-*` + `color-mix`），保障暗色与亮色模式对比度 `>= 4.5:1`，在宽屏与窄工作台（`420px–560px`）均无溢出或操作按钮换行挤压；全程零 Emoji、零裸 `innerHTML`。

## Impact

- Affected specs: `pixel-office-pm`
- Affected code:
  - `src/client/status-record-table.ts`
  - `src/client/components/PmWorkbench.ts`
  - `src/client/styles.ts`
  - `scripts/build-bundle.mjs`
  - `scripts/test-status-record-tables.mjs`
  - `package.json`
