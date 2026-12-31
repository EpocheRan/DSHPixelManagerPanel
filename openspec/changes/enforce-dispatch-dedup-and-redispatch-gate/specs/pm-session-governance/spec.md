# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 引擎级派发去重（硬拦截）
调度引擎 SHALL 在每条新工位派发创建会话前计算任务指纹（显式 `taskKey` 优先，缺省由「标题 + 变更级别 + 产物路径 / 目标分支」归一化得出），并对同指纹工位去重：已有在跑工位（含排队中、等待自动回传中）或未收尾工位（已产出且分支、产物或验收卡仍在）时 MUST 硬拦截并返回明确原因与 `duplicateOf`，严禁并行再开一个。

#### Scenario: 同指纹在跑工位时重复派发被硬拦截
- **WHEN** PM 对一个正在执行的工位任务再次调用 `dispatch_desk`（相同标题与变更级别，或相同 `taskKey`）
- **THEN** 引擎不创建新会话、不创建新 Worktree，返回 `ok: false` 与 `DUPLICATE_TASK_RUNNING` 及 `duplicateOf`（原 sessionId、标题、状态），并提示改用 `followup_desk` 或先 `stop_session` / `revoke_desk`

#### Scenario: 旧工位已被停止时提示续接或先撤销
- **WHEN** 同指纹旧工位已被 `stop_session` 停止且尚无产出，PM 再次派发同一任务
- **THEN** 引擎返回 `ok: false` 与 `DUPLICATE_TASK_STOPPED`，提示直接 `followup_desk` 续跑或先 `revoke_desk` 撤销后再重派

### Requirement: 重派前置校验与失败原因分类
重派前引擎 MUST 校验同名产物或目标分支是否已存在（存在即硬拦截），并把上一次失败原因分类为「可自愈 / 不可自愈 / 未知」：可自愈类（模型或账号池冷却、限流配额、网络抖动、上游 5xx 或超时）MUST 转人工、不得自动重派；仅当「确认无产出 + 底层会话已结束 + 原因不可自愈」同时成立时才允许重派。

#### Scenario: 同名产物或分支已存在时被阻断
- **WHEN** PM 派发任务时显式指定的产物路径或目标分支已存在（或同指纹历史工位的分支、产物仍在）
- **THEN** 引擎返回 `ok: false` 与 `ARTIFACT_ALREADY_EXISTS` 或 `BRANCH_ALREADY_EXISTS` 及可读原因，不启动任何工位

#### Scenario: 可自愈失败不自动重派
- **WHEN** 同指纹上一次工位已结束且无产出，失败原因为限流、账号池冷却、网络抖动或上游超时
- **THEN** 引擎返回 `ok: false` 与 `FAILURE_SELF_HEALABLE_NEEDS_HUMAN`（`needsConfirmation: true`），不自动重派；仅在人工确认后以 `confirmRedispatch: true` 重调才允许

### Requirement: 重派台账与次数上限
引擎 MUST 持久化重派台账：每次重派记录任务指纹、原 sessionId、原因与时间；同一任务指纹的重派次数上限默认为 1 次，超限 MUST 转人工确认，不得静默继续重派。

#### Scenario: 重派次数达上限转人工
- **WHEN** 同一任务指纹的重派次数已达上限（默认 1 次）且再次发起重派
- **THEN** 引擎返回 `ok: false` 与 `REDISPATCH_LIMIT_REACHED`（`needsConfirmation: true`），等待人工确认后才允许继续

### Requirement: 派发指令自动注入防重提示
引擎向工位发送的每条派发与续接指令 MUST 自动附加防重提示：「若发现同名产物或分支已存在，先停下汇报，不要覆盖或重复产出」。

#### Scenario: 派发指令自动注入防重提示
- **WHEN** 引擎向工位发送任何派发或续接指令
- **THEN** 指令文本末尾自动附加「若发现同名产物或分支已存在，先停下汇报，不要覆盖或重复产出」

### Requirement: 异常不等于失败（以产出与会话结束为准）
单次异常通知 MUST NOT 作为任务失败判据。引擎 SHALL 以「是否已产出 / 底层会话是否已结束」为准重新判定：异常通知到达时会话仍在执行则任务保持进行中；会话随后产出结果或交付物则该次尝试视为已产出而非失败；只有会话已结束且确认无产出时才按失败原因分类进入重派门禁。

#### Scenario: 单次异常后工位仍产出不算失败
- **WHEN** 某工位先上报一次异常通知，随后继续执行并产出结果或交付物
- **THEN** 引擎将该次尝试判定为已产出（不是失败），同指纹再次派发被硬拦截并说明已有产出，避免两个工位重复交付

#### Scenario: 异常通知后工位仍在跑时阻断重复派发
- **WHEN** 某工位刚上报异常通知但底层会话仍在执行
- **THEN** 引擎判定该任务仍在跑，同指纹重复派发被 `DUPLICATE_TASK_RUNNING` 硬拦截，PM 不得据此另开工位
