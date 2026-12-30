# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 合并验收卡真实 Git 单一事实源对账
系统 MUST 以真实 Git 状态（分支存在性、提交与 diff、Worktree 脏状态、祖先/合并父提交/`headCommit`/reflog 与 patch 等价性）作为验收卡唯一事实源，禁止仅信缓存。在启动、刷新快照、工位落稳、合并后及 `WorktreeGC` 扫描时，系统 MUST 对账全部 `pending` 卡（含 Worktree 目录已不存在场景），已合入卡同步为 `merged` 且刷新/重启/档案合并不复活，分支缺失或未合入零差异过期卡自动清理并广播最新快照，其他活跃/脏/未合入工位受严密保护。

#### Scenario: 启动与刷新自动对账过期 pending 卡且重启不复活
- **WHEN** 某分支在外部完成合入或清理后，宿主重启或客户端请求 `/snapshot` 刷新，甚至 `.agents/worktrees/pm/` 目录已被移除
- **THEN** 启动预热与后台对账扫描全部 `pending` 卡，已合入卡同步为 `merged` 并回收残留 Worktree，分支缺失/零差异过期卡被清除；再次刷新或重启后已合并/已清理卡片均不复活，其他含脏改动或未合入提交的工位与验收卡完全不受误伤

### Requirement: 分支合并幂等语义与精准错误分类
重复点击已合入卡片或合入分支（含 CLI、FF、squash/cherry-pick 等价合入）时，系统 MUST 幂等更新为 `merged`、回收干净 Worktree/分支并告知无需重复合并，绝不生成空提交。对未合入的分支缺失与零差异（工作树无脏改动）场景，系统 MUST 清理过期 `pending` 卡并给出准确原因，严禁误标 `merged` 或误导提示「请先提交工位改动」。并发双击 MUST 串行去重，合并期间基线冲突 MUST 自动回滚并刷新卡片冲突状态。

#### Scenario: 重复点击已合入验收卡或补丁等价合入分支保持幂等同步
- **WHEN** 某分支已通过 UI、外部 CLI、fast-forward 或 squash/cherry-pick 合入 `main`（包括卡片已是 `merged` 后重入、或卡片仍为过期 `pending`），用户点击「合并到 main」
- **THEN** 引擎基于真实 Git 祖先或 patch 等价核验确认已合入，幂等返回成功并告知无需重复合并，原子将卡片更新为 `merged`、回收干净 Worktree 与分支、广播最新快照，且 `main` 不产生任何空提交或假合并

#### Scenario: 分支缺失或真实零差异时清理过期验收卡且不误导提交
- **WHEN** 某 `pending` 验收卡对应的特性分支已被外部删除（且未合入 `main`），或分支存在但相对 `main` 为 0 提交变更且 Worktree 无未提交改动，用户点击「合并到 main」或触发刷新对账
- **THEN** 系统将该过期 `pending` 卡片从 `readyWorktrees` 移除（绝不标记为 `merged`、绝不执行空合并），广播最新快照使界面卡片消失，并返回准确原因（分支不存在或相对基线无提交变更），不出现误导性的「请先提交工位改动」提示

#### Scenario: 合并期间主线演进与并发双击安全收敛
- **WHEN** 用户双击「合并到 main」或同一分支在合并前后 `main` 出现新提交（含冲突或无冲突演进）
- **THEN** 并发请求按同分支去重、同工作区串行排队执行；若 `main` 演进导致冲突则自动回滚并刷新卡片冲突信息，绝不污染 `main` 或将失败分支误标为 `merged`
