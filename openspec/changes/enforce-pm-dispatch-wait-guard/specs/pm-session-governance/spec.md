# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: PM 异步派发即止与等待期轮询硬护栏
当 PM 通过 `pixel_pm_studio` 成功执行 `dispatch_desk`、`followup_desk` 或 `start_quick_qa` 后，引擎 MUST 立即封口该 PM 的当前对话轮次并登记目标会话至等待回传集合。同轮内任何后续工具调用（含 `snapshot`、`read_file`、`write_file`、`add_pending_note`、`rebind_archive` 或再次派发）MUST 在工具体执行前被护栏硬拒绝并返回稳定错误码 `PM_TURN_DISPATCH_SEALED`；等待期新轮次中调用 `snapshot` / `read_file` 轮询 MUST 返回 `PM_AWAITING_WORKER_RETURN` 且不实际执行，同指纹重复派发 MUST 返回 `PM_DUPLICATE_AWAITING_DISPATCH`，但用户主动发起的新任务派发与无待回传任务轮次的管理读取 MUST 保持可用。

#### Scenario: 异步派发成功后同轮内禁止任何后续工具调用
- **WHEN** PM 在当前轮次成功调用 `dispatch_desk`、`followup_desk` 或 `start_quick_qa`，随后在同一轮（同批次或下一步）尝试调用 `snapshot`、`read_file`、`write_file` 或再次派发
- **THEN** 引擎护栏在工具体执行前直接硬拒绝并返回错误码 `PM_TURN_DISPATCH_SEALED`、已派发的 `sessionId` 与「已派出，等待自动回传，不要轮询或重复派发」提示，后续工具体零执行

#### Scenario: 等待自动回传期间追问进度禁止轮询但允许用户新任务派发
- **WHEN** 某 PM 已派发任务 `W1` 且尚未收到自动回传，用户在新轮次追问进度或发起新任务
- **THEN** 若 PM 尝试调用 `snapshot` 或 `read_file` 查状态，引擎返回 `PM_AWAITING_WORKER_RETURN` 与 `W1` 等待事实并拒绝实际执行；若用户发起的是新任务且 PM 调用 `dispatch_desk` / `followup_desk` / `start_quick_qa`，引擎允许派发并将新会话 `W2` 纳入等待集合后封口本新轮次

### Requirement: PM 等待回传精确解锁与防死锁可观测性
等待回传状态 MUST 按 `(archiveId, sessionId)` 维度独立追踪，对应目标会话自动回传到达后 MUST 精确清除其等待态并正常开启总结轮次，多任务并行与多工作区 PM 之间 MUST NOT 串台或提前解锁。派发失败、待确认阻断、目标会话 `error`、中止/移除归档、超过等待超时阈值或宿主重启后目标已非运行态时，系统 MUST 自动清理等待态与持久化 `awaitingReport` 标记，绝不永久锁死；工具返回值、`PmLeader.awaitingDispatches` 与护栏日志 MUST 清晰暴露当前等待的会话标识。

#### Scenario: 多任务并行按目标会话精确解锁不串台不提前解锁
- **WHEN** 同一 PM 并行等待 `W1` 与 `W2` 两个已派发会话，期间 `W1` 完成并触发自动回传而 `W2` 仍在运行
- **THEN** 系统仅清除 `W1` 的等待态并正常唤醒 PM 总结 `W1`，`W2` 仍保留在等待集合中继续阻止轮询，直至 `W2` 也回传或终止后才完全解除该 PM 的等待约束，且其他工作区 PM 的状态互不串台

#### Scenario: 派发失败、目标异常、超时与重启恢复正确清理不永久锁死
- **WHEN** 派发返回失败或待确认（`ok: false`）、目标会话进入 `error` 或被中止/移除、等待超过超时阈值，或宿主重启后发现持久化待回传会话已不在运行
- **THEN** 派发失败路径不封口当前轮次亦不写入等待态；其余异常/超时/重启恢复路径均精确清除对应等待态与持久化 `awaitingReport` 标记，确保 PM 不会永久锁死且非派发轮次可恢复正常管理操作
