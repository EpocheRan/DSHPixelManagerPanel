# ADR-0010：引擎级派发去重与重派前置门禁（防重复派发不再靠 PM 自觉）

- **状态**：已采纳（Accepted）
- **日期**：2026-12-31

## 背景

1. **防重复派发此前只是提示词约束**：PM 系统提示词与等待守卫（`PmDispatchWaitGuard`）只按「同轮/等待期同文本指纹」拦截重复派发，调度引擎本身不做任务身份去重，也不做任何重派前置校验。
2. **真实事故**：原型任务先上报一次异常，PM 误判失败后重派第二个工位；随后第一个工位自己完成，两个工位都交付了同一产物。
3. **根因**：「单次异常通知」被当成了任务失败判据；重派前既不检查同名产物/分支是否已存在，也不判断上一次失败是否可自愈，更没有重派次数上限。

## 决策

### 1. 任务指纹定义

- 显式 `taskKey` **优先且单独决定**指纹（`basis = task_key`）。
- 缺省时由 **归一化标题 + 变更级别（`mutationClass`）+ 产物路径 + 目标分支** 计算（`basis = title`）；无标题时退化为提示词前 240 字归一化（`basis = prompt`）。
- 归一化口径：小写、去空白、去标点符号；产物路径统一分隔符并去尾斜杠。
- 指纹仅用于引擎去重与重派台账，不改变派发标题、Worktree 分支名或任何用户可见命名。

### 2. 硬拦截（不可绕过，无确认开关）

| 判定 | 返回码 | 判定口径 |
| :--- | :--- | :--- |
| 同指纹在跑 | `DUPLICATE_TASK_RUNNING` | 旧工位或其交接链会话仍在执行，或仍处于等待自动回传（含后台排队中的同指纹派发） |
| 同指纹已停止 | `DUPLICATE_TASK_STOPPED` | 旧工位被 `stop_session` 停止且尚无产出 |
| 同指纹未收尾 | `DUPLICATE_TASK_UNSETTLED` | 旧工位已有产出且分支仍存在、产物仍在或验收卡未合并 |
| 同指纹已交付 | `TASK_ALREADY_DELIVERED` | 旧工位已有交付记录但分支/产物已收尾 |
| 分支已存在 | `BRANCH_ALREADY_EXISTS` | 派发显式指定的 `branch` 已存在 |
| 产物已存在 | `ARTIFACT_ALREADY_EXISTS` | 派发显式指定的 `artifactPath` 已存在于工作区/Worktree 或交付物账本 |

阻断返回均带 `duplicateOf`（原 `sessionId`、标题、状态）与可读 `error` / `hint`，且**不创建会话、不创建 Worktree、不发任何提示词**。

### 3. 需人工确认的阻断（`needsConfirmation: true`，仅 `confirmRedispatch: true` 可放行）

| 判定 | 返回码 | 口径 |
| :--- | :--- | :--- |
| 上次失败可自愈 | `FAILURE_SELF_HEALABLE_NEEDS_HUMAN` | 模型/账号池冷却、限流配额、网络抖动、上游 5xx/超时 |
| 上次失败原因未知 | `REDISPATCH_REASON_UNKNOWN` | 已结束且无产出，但结束原因无法归类 |
| 重派次数达上限 | `REDISPATCH_LIMIT_REACHED` | 同一指纹重派次数 ≥ 上限（默认 1 次） |

`confirmRedispatch` 只应在**用户明确同意后**传入；PM 不得自行绕过门禁。

### 4. 异常不等于失败

- 异常通知只作为**信号**写入台账（`failureReason` + `failureClass`），不改变任务判定。
- 失败判定只有一条口径：**底层会话已结束 且 确认无产出**。
- 会话仍在执行时，该次尝试保持「进行中」，同指纹重复派发一律硬拦截。
- 会话随后产出结果或交付物时，该次尝试记为 `produced`，同指纹再次派发被拦截并说明已有产出。

### 5. 重派前置校验顺序

`显式分支存在性 → 显式产物存在性 → 后台排队同指纹 → 在跑 → 已产出/未收尾 → 已停止 → 重派次数上限 → 失败原因分类`。
只有「确认无产出 + 底层会话已结束 + 原因不可自愈（或已人工确认）」同时成立才允许重派。

### 6. 重派台账

- `PmMeta.taskDispatchLedger[fingerprint]` 记录 `title`、`mutationClass`、每次尝试（`sessionId`、`dispatchedAt`、`endedAt`、`outcome`、`failureReason`、`failureClass`、`branch`、`artifactPaths`、`redispatchOf`、`redispatchReason`）与 `redispatchCount`。
- 持久化在项目档案 `meta.json`，随会话/重启保留；单档案最多 60 个指纹、每个指纹最多 8 次尝试。
- 被 `revoke_desk` 撤销的尝试记为 `not_self_healable`（人工决策），不参与可自愈判定。

### 7. 派发文本自动注入防重提示

每条派发与续接指令（新建工位、续接、转正、只读调研、解冲突）自动追加：

> 【防重复产出】若发现同名产物或分支已存在，先停下汇报，不要覆盖或重复产出。

提示文本内联在引擎代码中（与既有「解冲突」「提交门禁回派」指令同类），不占用 `prompts/system/*.md` 预算。

### 8. 与 stop / revoke 打通

- 旧工位仍在跑：返回 `DUPLICATE_TASK_RUNNING`，提示先 `stop_session` / `revoke_desk` 或改用 `followup_desk`。
- 旧工位已 `stop_session`：返回 `DUPLICATE_TASK_STOPPED`，提示直接 `followup_desk` 续跑。
- 旧工位已 `revoke_desk`：撤销尝试记为不可自愈失败，重派仍受次数上限约束。
- 不回退任何既有行为：合并阻断交 agent 自主收口（ADR-0009）、stop/revoke、僵尸 running 对账均保持不变。

### 9. 软提示（不阻断）

- 返回体透出 `taskFingerprint`、`isRedispatch`、`redispatchCount`，供 PM 与前端展示。
- 派发指令内的防重提示为工位侧软约束，引擎不依赖其生效。

## PM 侧配合方式

1. 常规派活仍一步调用；被 `DUPLICATE_*` 拦截时如实告知用户，并按 `hint` 改用 `followup_desk` 或先 stop/revoke，禁止换标题重试以绕过指纹。
2. 收到 `needsConfirmation: true` 时必须先向用户说明原因并取得明确同意，才可带 `confirmRedispatch: true` 重调。
3. 需要「同一任务重做」时显式传新的 `taskKey`，不要复用旧标题。
4. 传 `artifactPath` / `branch` 可让引擎在派发前拦截同名产物与分支。

## 后果

- **正面**：重复派发由引擎硬拦截；可自愈失败不再被自动重派；异常通知不再导致误判重派；重派有台账与上限。
- **约束与风险**：指纹基于标题时，改标题即视为新任务（需 `taskKey` 才能稳定同一任务）；可自愈分类是正则启发式，命中即转人工而非自动重试；台账为有界结构，历史超出部分按最近时间淘汰。
- **验证**：`pnpm verify` 全绿；`scripts/test-dispatch-dedup-gate.mjs` 覆盖重复拦截、产物已存在、可自愈转人工、异常不算失败、次数上限、防重提示注入；同步 OpenSpec `enforce-dispatch-dedup-and-redispatch-gate`。
