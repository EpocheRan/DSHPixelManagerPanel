# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 画布小人离场、单会话完结自动归档与 PM 换段作息解耦及外部合并补标
系统 SHALL 将「虚拟工作室」（画布停留）、「旧会话自动归档」、「PM 自身行为」与「上班作息」拆为清晰独立板块：`deskIdleOffMinutes` 支持 `0`（立即撤下）至 `240` 分钟，仅控制画布停留；`archivePolicy: 'rounds'` 下所有 PM 派出、已收悉且无 6 类欠账的完结会话 MUST 按单会话闲置满 `roundSweepGraceMinutes`（默认 30 分钟）自动软归档，不受连续对话或休息日阻塞；外部合并对账、GC 与工位结算检测到分支已合入主分支时 MUST 补标 `missionEnded: 'merged'`；手开会话、受保护 PM 会话与欠账会话继续免于自动归档，`workRoundGapHours` 归属 PM 自身行为，工作日与上下班排班独立成「上班作息」板块服务 PM 收工换段与休息日建议停表。

#### Scenario: 持续与 PM 对话期间，外部合并工位与无分支合并的完结 PM 工位均按单会话独立倒计时自动归档，手开会话与欠账会话受保护
- **WHEN** 用户在工作日或休息日持续与 PM 对话（从未产生 5 小时断档），期间既有经外部 Git CLI 合入主分支并被 `reconcileCommittedWorktrees`/`WorktreeGC` 同步为 `merged` 的改码工位，也有无 Worktree 分支的纯设计/调研已收悉 PM 工位，同时存在用户手开会话、未合并 Worktree 欠账会话、报错会话与 PM 隐藏主会话
- **THEN** 外部合并对账同步后自动补标对应工位 `missionEnded: 'merged'`；上述已合并工位与普通已收悉无欠账 PM 工位在各自最后互动满 `roundSweepGraceMinutes` 后即在同轮自动软归档并同步退出画布，而用户手开会话、未合并欠账、报错会话与受保护 PM 主会话均不被自动归档

#### Scenario: 设置页清晰拆分独立板块且支持画布小人立即撤下与归档延迟独立配置
- **WHEN** 用户打开「设置 → 虚拟工作室」，分别查看「虚拟工作室」、「旧会话自动归档」、「PM 自身行为」与独立的「上班作息」板块，将工位小人停留时长设为「立即撤下（0 分钟）」、将完结后自动归档设为「15 分钟」、在 PM 自身行为中调整「离岗多久算收工换段」并在独立「上班作息」板块调整工作日与开工/收工时间
- **THEN** 各板块职责边界明确互不混放；`deskIdleOffMinutes: 0` 持久化后已完成已读工位立即离开画布而不立即归档；单条完结无欠账 PM 会话满 15 分钟自动软归档且 `workRoundGapHours` 与独立「上班作息」排班生效且不阻断完结工位自动归档
