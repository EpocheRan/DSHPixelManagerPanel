# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 策略隔离代码二态收敛与历史配置平滑迁移
工作区代码隔离偏好 `isolation` SHALL 收敛为二态枚举 `'worktree' | 'shared'`：选择 `'worktree'` 时严格按通用调度 V2 策略（Clean Main：Git 改码走独立 Worktree，只读与独立产物及非 Git 工作区走主目录）调度；选择 `'shared'` 时默认在主目录执行。存储层读取历史遗留的 `isolation: 'ask'` 配置时 MUST 透明迁移为 `'worktree'`，不得触发契约校验失败。

#### Scenario: 读取历史 isolation=ask 配置时透明迁移为 worktree
- **WHEN** `global-preferences.json` 或单项目 `preferences.json` 中存有历史字段 `isolation: 'ask'`
- **THEN** `PmStore` 读取后自动将其迁移为 `isolation: 'worktree'`，通过契约校验并按通用调度 V2 策略调度

### Requirement: 分支合并方式双模式运行时执行（每次问我与自动合并）
系统 SHALL 在 Host 运行时完整消费 `prefs.mergePolicy`（`'confirm' | 'auto_green'`）：
- 在 `'confirm'`（每次问我）模式下，分支完工提交后生成待验收卡等待用户点击合并；当用户点击合并但预检发现合并冲突时，Host MUST 自动派发解冲突任务至对应 Worktree 工位，并将验收卡标记为 `conflictResolving: true` 直至解冲突轮次结束。
- 在 `'auto_green'`（自动合并）模式下，Worktree 工位无报错完成轮次后：若分支存在未提交改动（含需 `git commit` 才触发的门禁测试），系统 SHALL 先在 Worktree 内执行不跳过校验钩子的 `git commit`（严禁 `--no-verify`），门禁失败时 MUST 中止合并并保留未提交改动；提交干净且测试通过后自动合并回主分支；若遇到合并冲突，系统 MUST 自动派发解冲突任务（单分支连续自动解冲突上限为 2 次），并在解冲突完成提交后自动续行合并。

#### Scenario: 每次问我模式下点击合并遇冲突自动派发解冲突
- **WHEN** 工作区 `mergePolicy` 为 `'confirm'`，用户点击分支验收卡合并按钮且预检检测到与基线分支存在冲突
- **THEN** Host 自动派发解冲突任务至该 Worktree 工位，验收卡更新为 `conflictResolving: true` 并在解冲突完成后刷新冲突数与状态

#### Scenario: 自动合并模式下自动触发提交测试、自动解冲突并合回主分支
- **WHEN** 工作区 `mergePolicy` 为 `'auto_green'`，Worktree 工位无报错结束轮次且存在待提交改动，且与主分支存在冲突
- **THEN** Host 先在 Worktree 执行正常 `git commit` 触发提交期测试门禁；提交成功后自动发起合并，遇冲突时自动派发解冲突任务，解冲突完成后自动再次合回主分支并标记 `status: 'merged'`
