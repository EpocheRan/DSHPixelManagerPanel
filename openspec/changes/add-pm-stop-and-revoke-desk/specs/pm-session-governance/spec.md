# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: PM 会话止损停止（stop_session）
PM SHALL 能通过 `pixel_pm_studio(action="stop_session")` 停止某个由 PM 派发的工位或只读调研会话：系统 MUST 取消其正在执行的回合、终止该会话拥有的后台作业、interrupt 运行中的子 Agent，并丢弃尚未处理的排队提示词以保证停止成立；停止 MUST 保留会话本身、Worktree、分支与已提交内容，使后续 `followup_desk` 仍可续跑。返回结构 MUST 明确区分「已停止 / 本已结束 / 会话不存在 / 停止失败」：对已结束会话（含已撤销会话）幂等返回「本已结束」；对不存在或非 PM 派发的会话（含 PM 自身会话）MUST 返回明确错误；取消后经有界等待仍未停止时 MUST 返回失败原因，严禁静默成功或假成功。

#### Scenario: 运行中会话停止成功且可续跑
- **WHEN** PM 对一个正在执行回合的工位会话调用 `stop_session`
- **THEN** 系统取消该回合、终止其后台作业与运行中子 Agent、丢弃排队提示词并等待会话静止，返回 `ok: true` 与 `status: "stopped"`；会话、Worktree、分支与已提交内容保持不变，宿主快照不再显示该工位为 running，且随后 `followup_desk` 可继续向该会话派发指令

#### Scenario: 已结束会话停止幂等
- **WHEN** PM 对一个已结束（未在执行回合且无后台作业）的会话再次调用 `stop_session`
- **THEN** 系统不产生任何副作用并返回 `ok: true` 与 `status: "already_ended"`

#### Scenario: 不存在或非 PM 派发的会话停止报错
- **WHEN** PM 对一个不存在的 `sessionId`、PM 自身会话或非 PM 派发的会话调用 `stop_session`
- **THEN** 系统返回 `ok: false` 与可读原因（`SESSION_NOT_FOUND` 或 `SESSION_NOT_MANAGED`），且不改动任何会话、工作区或存储状态

### Requirement: PM 工位撤销与 Worktree 回收（revoke_desk）
PM SHALL 能通过 `pixel_pm_studio(action="revoke_desk")` 撤销某个已派发工位：系统 MUST 先取消该工位当前任务（等价于 `stop_session` 的停止语义），再回收其 Worktree 与本地分支，最后归档会话并同步清理画布、任务面板、已读状态、等待回传记录、后台结构化回传动态与验收卡残留。安全边界 MUST 保守：
- Worktree 存在未提交改动（含未跟踪文件）或 `git status` 不可读时，系统 MUST 先停下并返回明确阻断信息等待人工决策，严禁擅自丢弃用户改动；
- 分支存在未合入基线的提交时，系统 MUST 先返回阻断并要求征询人工，仅在显式 `confirmUnmerged: true` 时才允许回收；
- Worktree 正被其他会话占用或分支正处于自动合并中时 MUST 阻断；
- 对已合并、已撤销、已清理的工位 MUST 返回明确状态；回收失败 MUST 返回可读原因且不得谎报成功。

#### Scenario: 撤销运行中工位
- **WHEN** PM 对一个正在执行且 Worktree 干净、无未合入提交的工位调用 `revoke_desk`
- **THEN** 系统停止其回合与后台任务，回收 Worktree 目录与本地分支，归档会话并返回 `ok: true` 与 `status: "revoked"`；画布、任务面板、已读状态、等待回传记录与结构化回传动态均无该工位残留

#### Scenario: 撤销已完工未合并工位需先征询
- **WHEN** PM 对一个已完工但分支仍有未合入基线提交的工位调用 `revoke_desk` 且未传 `confirmUnmerged: true`
- **THEN** 系统返回 `ok: false`、`status: "blocked"`、`needsConfirmation: true` 与未合入提交数，Worktree、分支与会话保持原样；人工确认后以 `confirmUnmerged: true` 重调才回收

#### Scenario: 撤销已合并工位返回明确状态
- **WHEN** PM 对一个分支已合入基线（Worktree 与分支已随合并清理）的工位调用 `revoke_desk`
- **THEN** 系统返回 `ok: true` 与 `status: "already_merged"`，并完成画布、任务面板、已读状态与回传动态的残留清理

#### Scenario: 存在未提交改动时撤销被阻断并提示
- **WHEN** PM 对一个 Worktree 存在未提交改动或未跟踪文件的工位调用 `revoke_desk`
- **THEN** 系统先停止该工位回合，返回 `ok: false`、`status: "blocked"` 与阻断码 `UNCOMMITTED_CHANGES` 及改动文件清单，保留 Worktree、分支与会话等待人工决策，不丢弃任何改动

#### Scenario: 不存在的 sessionId 撤销报错
- **WHEN** PM 以不存在的 `sessionId` 调用 `revoke_desk`
- **THEN** 系统返回 `ok: false`、`status: "not_found"` 与可读原因，且不改动任何状态

### Requirement: 止损后的冻结语义与状态一致性
`stop_session` 成功后该会话 MUST 进入「PM 已停止」冻结态，直至下一次 `followup_desk` 解除：冻结期间系统 MUST NOT 残留 running 状态、MUST NOT 重复自动回传（不再唤醒 PM）、MUST NOT 触发自动合并、自动续写、验收卡自动登记或 Worktree GC 回收；`revoke_desk` 成功后系统 MUST NOT 再为该工位触发自动合并，且 `followup_desk` MUST 明确拒绝复活已撤销工位。宿主快照与客户端状态 MUST 一致，不出现僵尸 running 或残留条目。

#### Scenario: 停止后不再自动合并与重复回传
- **WHEN** 某工位被 `stop_session` 停止且其 Worktree 存在干净提交，工作区为「自动合并」策略
- **THEN** 后续轮次落定、周期对账与 Worktree GC 均不为该会话登记验收卡、不触发自动合并且不再向 PM 自动回传，直到 `followup_desk` 重新派发

#### Scenario: 撤销后拒绝复活
- **WHEN** PM 对一个已被 `revoke_desk` 撤销的工位会话调用 `followup_desk`
- **THEN** 系统返回明确错误（`DESK_REVOKED`）且不恢复该会话、不重建 Worktree、不产生新的画布条目
