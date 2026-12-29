# Proposal

## Why

底部任务抽屉顶栏的作用域胶囊右侧直接展示全局短名（如 `DSHPixelManag~`），长工作区名会在窄顶栏中挤压右侧「展开 / 收起」按钮，并可能与省略号叠加形成重复截断标记。需要在不改动全局短名与其他位置的前提下，为胶囊提供确定、紧凑且不重复省略标记的工作区名展示。上限取 10 个可见字符可完整保留 `Downloads`、`Kanghong` 等 9 字符以内的短工作区名，同时仍明显收紧长名。

## What Changes

- 胶囊右侧「当前 · <工作区名>」的工作区显示名最多 10 个可见字符（含末尾省略号「…」）；当完整工作区名为 `DSHPixelManagerPanel`（全局短名 `DSHPixelManag~`）时显示为 `当前 · DSHPixelM…`。
- 截短前先剥离输入短名末尾既有的 `~` / `…`，最终只保留一个省略标记，绝不出现重复 `~` / `…`。
- 完整工作区名通过右侧按钮原生 `title` 悬浮提示保留（`title = activeLeader.name`）。
- 左侧「全部项目」文案、左右两侧计数与 `active` 选中态语义、右侧「展开 / 收起」按钮均保持不变；胶囊保持单行，不挤压右侧按钮。
- 不修改全局 `shortenName` / `PmLeader.short`，不影响其他位置。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pixel-office-pm`: 新增「任务抽屉作用域胶囊工作区名紧凑展示与完整名保留」要求，约束显示名上限、省略标记去重与完整名悬浮提示，并回归左右计数、选中态与单行布局。

## Impact

- 仅影响 `src/client/components/TaskDrawer.ts` 的胶囊工作区名格式化与 `src/client/styles.ts` 中胶囊名称的溢出兜底样式。
- 同步更新 `openspec/specs/pixel-office-pm/spec.md` 与 `docs/` 中三处相关说明；不新增依赖、不修改 DSH 数据契约、存储格式或全局短名逻辑。
