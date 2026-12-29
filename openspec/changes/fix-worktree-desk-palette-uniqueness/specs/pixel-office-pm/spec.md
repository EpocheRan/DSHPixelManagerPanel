# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: 共享 Worktree 调色分配与全局不撞色
虚拟工作室客户端 SHALL 通过单一共享调色模块（`src/client/worktree-palette.ts`）为页面内所有同时可见的 Git Worktree 统一分配低饱和桌面配色（`body`、`top`、`badge`），严禁在 `PixelStudioCanvas` 与 `TaskDrawer` 中各自维护独立调色板；页面内任意两个同时可见的不同 Worktree MUST 获得互不相同的桌面配色，同一 Worktree（同工作区 `pmId` 且同 `branch`）下的多会话 MUST 保持同色；当分支哈希碰撞或并行数量超出精选预设容量时，系统 MUST 通过冲突消解与动态色彩合成生成可区分新配色，严禁回退共享或撞色。

#### Scenario: 多个并行不同 Worktree（>=5 个）在同屏下桌面颜色严格唯一
- **WHEN** 页面内同时存在 5 个及以上不同分支的 Worktree 任务（含刻意构造的同哈希槽碰撞分支）
- **THEN** 每个不同 Worktree 的桌面 `body`、`top`、`badge` 颜色两两互不相同，且与暖木主工作区桌面（`#523f2e / #735a43`）及空桌（`#3a3442 / #4e4659`）明显区分

#### Scenario: 同一 Worktree 下的多个会话共享完全一致的桌系配色
- **WHEN** 同一项目内有两个及以上工位会话绑定到相同的 Worktree 分支
- **THEN** 这些会话在像素画布上的桌面颜色、悬停卡分支芯片颜色与底部任务抽屉芯片颜色完全一致

#### Scenario: 并行 Worktree 超出预设容量时动态合成可区分高对比度配色
- **WHEN** 页面内同时可见的不同 Worktree 数量超过 12 色精选预设容量（如 16 个或 30 个不同分支）
- **THEN** 调色分配器避开暖木主工作区色相区间动态合成低饱和桌系与高亮徽标色，全部 Worktree 配色严格唯一且芯片文字在深色芯片底上满足 WCAG AA 对比度（`>= 4.5:1`）

### Requirement: Worktree 调色跨视图一致性与排序稳定性
像素画布桌面、任务与 PM 悬停卡分支芯片以及底部任务抽屉分支芯片 MUST 共用同一份全量快照调色映射；无论抽屉处于何种作用域/状态/搜索筛选或任务处于 `waitingMerge` 待合并态（非冲突态），芯片均 MUST 与画布桌面颜色一致（仅 `conflicts > 0` 冲突态保留告警样式）；配色分配 MUST 确定、可复现且与任务数组顺序无关，状态变化引起排序变动时不得换色，增删无关 Worktree 时不得引发大面积级联换色；所有预设与动态芯片文字 MUST 满足 WCAG AA（`>= 4.5:1`）对比度。

#### Scenario: 画布、悬停卡与任务抽屉跨视图调色一致且不受筛选与待合并态漂移
- **WHEN** 用户在像素画布查看某 Worktree 工位、悬停于该工位或对应 PM 卡片，并在底部任务抽屉切换筛选或查看 `waitingMerge = true`（无冲突）的分支
- **THEN** 画布桌面 `body`/`badge`、任务悬停卡芯片、PM 悬停卡芯片与任务抽屉芯片颜色完全一致，不发生组件间漂移

#### Scenario: 任务顺序重排与无关增删下配色稳定可复现
- **WHEN** 同一组 Worktree 任务因状态变更发生数组顺序打乱、页面重载，或新增/移除一个不冲突的 Worktree
- **THEN** 相同快照重排或重载后所有 Worktree 保持 100% 相同配色；增删单个无关 Worktree 时已占用主槽的既有 Worktree 不发生级联换色
