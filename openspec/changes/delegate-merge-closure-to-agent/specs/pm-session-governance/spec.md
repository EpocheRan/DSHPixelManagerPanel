# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 合并受阻时自动交由 agent 自主收口并续行合并
手动触发分支合并（`POST /worktree/merge`）时，宿主 MUST 真实执行合并链路。当合并返回可收口阻断（`conflict` / `dirty_main` / `worktree_dirty` / `gate_failed` / `unknown`）时，宿主 MUST 自动把该分支的合并收口交给 agent（工位）自主处理，并把阻断原因与收口边界写入指令；宿主 MUST NOT 按文件路径、文件类型或任何白名单做特例分支。agent 回合落定后宿主 MUST 自动重试合并，成功后回传结果。仅 `inflight` / `running` / `branch_missing` / `zero_diff` 等 agent 无法收口的状态保留原可读错误。

#### Scenario: 主工作区未提交改动阻断后由 agent 规范提交并完成合并
- **WHEN** 用户点击「去合并」，宿主预检返回 `dirty_main`（主工作区存在未提交改动），随后收口 agent 在主工作区完成规范提交并落定
- **THEN** 宿主在点击后立即返回「已交由 agent 收口」结果与 `mergeClosure.state = 'agent_working'`；agent 落定后宿主自动重试合并并成功合入目标基线、追加 PM 纪要、清理收口状态

#### Scenario: 合并冲突由 agent 在分支 Worktree 解决后自动合并
- **WHEN** 用户点击「去合并」，宿主预检返回 `conflict`，收口 agent 在分支 Worktree 同步目标基线、解决冲突并干净提交
- **THEN** 宿主自动重试合并并成功合入，冲突标记与收口状态清除，PM 对话收到合并完成纪要

### Requirement: agent 收口边界与人工升级
收口 agent 的指令 MUST 明确：严禁 `--no-verify`、严禁 `git push`；不得擅自丢弃用户未提交改动，若必须丢弃或执行破坏性操作 MUST 先停下征询；冲突解决 MUST 保留双方完整功能；可自行执行规范提交、还原无关改动、重建 `dist`、运行项目校验。agent 以 `【需人工决策】` 标记回报时，宿主 MUST 立即停止自动收口并升级人工；连续收口仍未解除阻断时 MUST 升级人工，并在验收卡与 PM 对话给出明确原因与可操作提示。

#### Scenario: 需要不可逆或破坏性操作时升级人工并提示
- **WHEN** 收口 agent 判定继续收口需要丢弃用户未提交改动或执行破坏性操作，并以 `【需人工决策】` 标记回报
- **THEN** 宿主不再重试或再次派发，将验收卡标记为 `mergeClosure.state = 'needs_human'` 并写入原因，PM 对话与任务抽屉显示需人工决策提示，合并保持未完成

### Requirement: 合并收口状态随验收卡透出
`WorktreeAcceptanceCard` SHALL 携带可选 `mergeClosure`，记录 `state`（`agent_working` / `needs_human`）、`sessionId`、`blocker`、`attempts` 与时间戳。宿主 MUST 在派发、续行、升级人工与合并完成时更新该状态，且 MUST NOT 因验收卡刷新而丢失进行中的收口状态。

#### Scenario: 收口进行中与升级人工的状态可被快照读取
- **WHEN** 收口 agent 正在处理阻断，或宿主已升级人工
- **THEN** 快照中的验收卡分别呈现 `mergeClosure.state = 'agent_working'` 与 `'needs_human'`（含原因），合并成功后 `mergeClosure` 被清除
