# Design

## Context

底部任务抽屉顶栏作用域胶囊右侧使用 `activeLeader.short`（由全局 `shortenName` 生成，如 `DSHPixelManag~`）展示当前工作区名。该短名被全局共享，而胶囊位于窄顶栏且右侧紧邻「展开 / 收起」按钮；长名既可能挤压按钮，也可能与省略号叠加形成重复截断标记。目标输出为 `当前 · DSHPixelM…`（9 个字符 + `…` = 10 个可见字符），`title` 为完整工作区名 `DSHPixelManagerPanel`。上限取 10 个可见字符可完整保留 `Downloads`、`Kanghong` 等 9 字符以内的短工作区名，同时长名仍明显收紧。

## Goals / Non-Goals

**Goals:**

- 胶囊工作区名最多 10 个可见字符（含一个末尾 `…`），不出现重复省略标记。
- 完整工作区名通过原生 `title` 保留。
- 不修改全局短名与其他 UI 位置。
- 保持左右计数、选中态语义与单行布局，不挤压右侧「展开 / 收起」按钮。

**Non-Goals:**

- 不改变 `shortenName` / `PmLeader.short` 的生成规则与数据契约。
- 不调整任务抽屉的筛选、搜索、高度记忆等其他交互。

## Decisions

- **胶囊本地格式化**：在 `TaskDrawer.ts` 内提供胶囊专用格式化：`trim()` → 剥离末尾连续 `~` / `…` → 剥离后为空则回退完整名 → 按 Unicode 码点（`Array.from`）计数；长度不超过 10 原样返回，否则取前 9 个码点加 `…`。因此 `DSHPixelManag~` → `DSHPixelManag` → `DSHPixelM…`，`…` 与 `~` 不会叠加。
- **完整名用原生 title**：右侧作用域按钮 `title = activeLeader.name`（无激活工作区时为「当前项目」），不引入自定义 tooltip。
- **CSS 兜底**：`.pm-studio-scope-btn` 保持 `white-space: nowrap`；`.pm-studio-scope-name` 设 `max-width`、`overflow: hidden`、`text-overflow: ellipsis` 与 `white-space: nowrap`；作用域开关与按钮 `flex-shrink: 0`，避免挤压右侧「展开 / 收起」按钮。
- **不改全局**：全局 `shortenName` 与 `PmLeader.short` 保持原样，其他位置继续使用原全局短名。

## Risks / Trade-offs

- 10 个可见字符是胶囊专用上限，其他位置仍可能显示更长的全局短名；该差异是有意为之，由规格限定作用范围。
- 超长短名截短后仅剩 9 个字符 + `…`，完整名依赖 `title` 悬浮提示；触屏不可见，属桌面端可接受取舍。
- 若全局短名剥离末尾标记后为空（极端输入），回退到完整工作区名再截短，避免显示空名。
