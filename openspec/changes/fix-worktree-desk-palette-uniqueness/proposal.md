# Change Proposal: fix-worktree-desk-palette-uniqueness

## 背景与问题

在像素虚拟工作室中，同一工作区并行启动多个独立 Git Worktree 工位（当前常见 `>= 5` 个，甚至超过 10 个）时，界面出现**不同 Worktree 的马仔桌面撞色**的问题（如多个不同分支同时落入金色或蓝色桌系）：

1. `PixelStudioCanvas.ts` 与 `TaskDrawer.ts` 各自维护一份仅含 4 色的 `WT_PALETTES` 与局部 `getWorktreePalette(branch)` 哈希映射；
2. 仅靠 `hash(branch) % 4` 映射时，不仅超过 4 个并行 Worktree 必然撞色，即使 `<= 4` 个也极易发生哈希碰撞；
3. 画布桌面、工位/PM 悬停卡、底部任务抽屉若各自独立算色或在 `waitingMerge` 态回退为固定绿色芯片，会导致跨视图颜色漂移或不同待合并 Worktree 失去区分度。

## 目标与方案

1. **单一共享调色模块（`src/client/worktree-palette.ts`）**：
   - 消除 `PixelStudioCanvas.ts` 与 `TaskDrawer.ts` 的重复 `WT_PALETTES` / `getWorktreePalette` 实现，统一导出 `buildWorktreePaletteMap`、`resolveWorktreePalette`、`getWorktreeChipPresentation`。
   - `StudioMainPanel` 基于全量可见 `tasks` 计算并下发同一份 `WorktreePaletteMap`，`PixelStudioCanvas`（像素画布桌面、任务悬停卡、PM 组悬停卡）与 `TaskDrawer`（展开列表分支芯片）共用同一映射；两组件在未显式传参时也回退调用同一纯函数以保持单测/独立渲染一致。
2. **两阶段确定性防撞色分配 + 无上限动态扩展**：
   - **Worktree 标识键**：按 `pmId + branch` 规范化键控；同一项目同分支多会话共享同一键与完全一致配色，不同分支或不同项目下的独立 Worktree 拥有独立键且强制分配不同配色。
   - **12 色低饱和精选预设桌系**：避开暖胡桃木主工作区桌面（色相约 `28°`）与灰紫空桌（低饱和中性色），相邻预设色相间距 `>= 22°`，所有芯片文字 `badge` 对深色芯片底满足 WCAG AA（`>= 4.5:1`）对比度。
   - **Pass 1（自然哈希认领）+ Pass 2（冲突消解）**：先对全部可见 Worktree 键去重并按字典序规范排序（与 `tasks` 排序/状态变化无关），各键按主哈希认领偏好预设槽，同槽冲突时仅字典序最靠前的键保留主槽，其余冲突键不抢占其他键的主槽，再通过次哈希与互质步长探测未占预设槽，避免增删单个 Worktree 引发大面积级联换色。
   - **Pass 3（超容量动态合成）**：当同时可见的不同 Worktree 超过 12 色预设容量时，在避开暖木色相禁区（`[18°, 38°]`）的色环区间内按分层中点 + 黄金角低差异序列动态合成低饱和桌身/桌顶与高亮徽标色，并自动微调徽标亮度确保 WCAG AA（`>= 4.5:1`）对比度及 `body/top/badge` 全局唯一，永不回退共享或撞色。
3. **跨视图芯片一致性**：
   - 画布桌面、任务悬停卡、PM 组悬停卡与底部任务抽屉统一使用共享调色结果；非冲突态（含 `waitingMerge`）芯片保持与桌面一致的 Worktree 专属色系，仅 `conflicts > 0` 保留红色冲突告警态。
4. **TypeBox 契约与变更边界评估**：
   - 桌面与芯片配色属于纯客户端渲染展示推导，无需向 `src/contracts/office-panel.schema.ts` 新增跨模块字段或改动持久化格式；
   - 不改动 Worktree 创建/隔离策略、Host 快照逻辑、`PmWorkbench.ts` 或 `styles.ts`，避免与并行工位产生冲突。
