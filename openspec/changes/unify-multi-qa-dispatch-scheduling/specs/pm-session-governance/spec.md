# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 无限多小兄弟并发托管与 v4 统一使命归档
系统 SHALL 支持单个工作区同时存在任意数量的桌旁只读调研会话（`quickQas`），每个小兄弟以唯一 `sessionId` 独立追踪状态、只读工具边界、自动回传（正文上限 1200 字）、10 分钟闲置撤画布、手动关闭与原位转正（操作单个小兄弟 MUST NOT 覆盖或移除其他在站小兄弟），同时维持 `quickQa` 与 `quickQaSessionId` 镜像最新在站项以保持向后兼容。所有小兄弟会话 MUST 登记至 `dispatchedSessionIds` 与 `sessionLifecycles`（`role: 'qa'`），永远不得分配工位座位号 `deskSeatOrder` 或回弹成工位；交卷或关闭后 MUST 清零 `awaitingReport` 并解锁等待护栏、标记 `missionEnded: 'qa_done'`，统一交由 `WorkspaceArchiveGovernor` 按使命结束（30 分钟无互动）软归档并写入开工摘要卡，MUST NOT 被误判为用户手开会话。

#### Scenario: 并发派出三名小兄弟且单个转正或归档互不干扰
- **WHEN** PM 连续为同一工作区派出 3 个不同只读调研会话 `qa-1`、`qa-2`、`qa-3`，随后将 `qa-2` 转正为工位并将 `qa-1` 交卷后静置超过 30 分钟
- **THEN** 派出后 `leader.quickQas` 同时包含 3 项且均未进入 `deskSeatOrder`；转正 `qa-2` 后 `qa-1` 与 `qa-3` 继续保留在 `quickQas` 且 `qa-2` 成为唯一工位；`qa-1` 交卷满 30 分钟无互动后由 `WorkspaceArchiveGovernor` 按 `missionEnded: 'qa_done'` 自动软归档，不被误判为手开会话

### Requirement: 同轮多任务并行派发与防轮询护栏共存
`PmDispatchWaitGuard` SHALL 在 PM 成功派发一个任务后继续硬拦截同轮内的 `snapshot`、`read_file`、`write_file` 等轮询/旁路调用（`PM_TURN_DISPATCH_SEALED`）以及同指纹重复派发（`PM_DUPLICATE_AWAITING_DISPATCH`），但 MUST 放行同一轮内针对**不同任务指纹**的并发 `start_quick_qa`、`dispatch_desk`、`followup_desk`、`promote_quick_qa` 调用，并将全部已派出会话一并纳入等待回传清单。

#### Scenario: 用户单轮下发多个独立任务时 PM 同轮并发派出且仍拦截轮询
- **WHEN** 用户在一条消息中要求 PM 同时发起两项不同只读调研与一个开发工位，PM 在同一轮内依次调用不同参数的 `start_quick_qa`、`start_quick_qa`、`dispatch_desk`，随后尝试调用 `snapshot` 或重复派发相同任务
- **THEN** 三次不同指纹的派发全部放行并同时进入 `awaitingDispatches`，随后的 `snapshot` 轮询与重复派发仍被硬拦截且零副作用

### Requirement: 工位续接自动改投、归档恢复与生效会话透传
PM 调用 `followup_desk` 续接既有工位时，系统 SHALL 按顺序执行：若目标会话已在 `sessionLifecycles` 记录 `handoffChildSessionId`，自动沿接班链改投至最新有效子会话；若目标会话处于已归档状态，先通过 `workspaceRegistry.unarchiveSession` 恢复并清除归档标记后再发送指令；若本次续接触发高水位「标题（续）」交接或小兄弟原位转正，`waitGuard` 登记与工具返回值 MUST 使用实际生效的 `sessionId` 并回传变更原因（`requestedSessionId`、`handoffRedirected`、`handedOffToContinuation`、`unarchived`），避免等待锁错锁在旧会话上。

#### Scenario: 续接触发开（续）及再次续接旧会话均准确落到新会话
- **WHEN** PM 对已压且高水位的工位 `s-old` 调用 `followup_desk` 触发自动创建 `s-new`，之后 PM 再次以 `s-old` 调用 `followup_desk`
- **THEN** 第一次调用的 `waitGuard` 等待记录与工具返回 `sessionId` 均为 `s-new`；第二次调用自动改投至 `s-new` 而不向已交班的 `s-old` 发送指令
