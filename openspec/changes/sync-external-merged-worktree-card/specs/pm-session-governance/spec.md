# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 外部已合并工位分支的验收卡幂等同步与已迁移会话精准判定
当 `readyWorktrees` 中存在 `status: "pending"` 的验收卡且其对应分支已由外部 Git 操作合入目标主分支（干净 Worktree、无新增提交且经 Git 祖先关系核验确已合入）时，点击「合并到 main」或执行 `WorktreeGC` MUST 将该卡片幂等同步为 `status: "merged"` 并回收已合并的旧 Worktree，不得制造假提交，亦不得误报「请先提交工位改动后再合并」；若卡片原 `sourceSessionId` 已迁移至新的活跃分支或 Worktree，系统 MUST 仅保护其当前占用目录而不再阻断旧已合并分支的状态同步与清理；对从未提交变更的空分支 MUST 继续拒绝空合并。

#### Scenario: 外部 CLI 已合入 main 后点击验收卡「合并到 main」自动同步为已合并
- **WHEN** 工位分支 `pm/b7595f5c-35jmov` 已有提交并生成 `pending` 验收卡，随后通过外部 `git merge` 合入 `main`，用户在界面点击该验收卡的「合并到 main」
- **THEN** `WorktreeOrchestrator` 通过 Git 祖先关系确认该分支已真实合入 `main` 且 Worktree 无未提交改动，将验收卡状态更新为 `merged`、清理过期 Worktree 并返回同步成功，不再报错「相对 main 没有可合并的提交变更」

#### Scenario: 原会话迁入新 Worktree 后 GC 自动同步并清理旧已合并分支
- **WHEN** 会话 `sourceSessionId` 正在新的 Worktree（如 `pm/b7595f5c-fz7joi`）运行，而其历史分支 `pm/b7595f5c-35jmov` 已合入 `main` 且 Worktree 干净
- **THEN** `WorktreeGC` 判定该活跃会话已离开旧分支目录，自动将 `pm/b7595f5c-35jmov` 验收卡同步为 `merged` 并回收旧 Worktree，同时完整保护当前运行中的新 Worktree

#### Scenario: 从未提交改动的空壳分支仍严格拒绝空合并
- **WHEN** 某 Worktree 分支从未产生有效提交且与 `main` 指向同一基线提交，用户触发合并
- **THEN** 系统不将其误判为已合并，继续按防假合并守卫拒绝合并并提示先提交工位改动
