# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 活跃子 Agent 与后台子任务全生命周期运行态门禁
当工位或只读调研（Quick Q&A）会话仍有活跃子 Agent（含直接派生、多级嵌套、外部 provider 或 `agent/paused` 待确认子 Agent）或未结算后台任务（`ctx.jobs`）运行时，Host SHALL 将该根会话保持在运行态（`status: 'running'`，持续计时并暴露向后兼容的 `SessionChildActivity`），即使父会话本轮已发出 `turn/end`、`agent/status: 'idle'` 或 `api-session/status: false`，也 MUST 禁止进入 `completedSessions`、禁止生成验收合并卡或触发自动合并、禁止向 PM 发送已完成自动回传、禁止将 Quick QA 标为 `done`、禁止解除归档保护，且 `markSessionRead` MUST 拒绝标记已读（返回 HTTP 409）。

#### Scenario: 父会话本轮结束但子 Agent 仍在运行时保持运行态且不提前结算
- **WHEN** 工位或只读调研父会话派生子 Agent（含 A → B → C 多级嵌套）或启动后台 job，随后父会话发出 `turn/end(completed)` 与 `agent/status: 'idle'` / `api-session/status: false` 而子任务尚未结束
- **THEN** Host 保持该根会话为 `running`、维持计时器继续计时、汇总全树活跃子任务计数至 `subagents` 与 `childActivity`，不将其加入 `completedSessions`、不注册分支验收卡、不向 PM 触发自动回传，且拒绝已读与自动归档

#### Scenario: 全部子 Agent 正常结束后等待父会话汇总并仅结算与回传一次
- **WHEN** 所有活跃子 Agent 正常结束（`subagent/end` `stopReason: 'completed'`），DSH 投递完成通知唤醒父会话执行最终汇总轮次并结束，或宽限窗后父会话确认无后续轮次
- **THEN** 在父会话唤醒宽限窗内不提前回传旧轮次半成品；待父会话最终轮次结束（或确认空闲结束）后仅一次性结算为 `done`、生成至多一张验收卡并向 PM 发送一次包含最终回复与子 Agent 终态摘要的自动回传

#### Scenario: 子 Agent 异常失败或中止时按真实终态标记失败并通知 PM
- **WHEN** 子 Agent 以 `error`、`aborted`、`refusal` 或 `max-tokens` 结束（或后台 job `failed`/`killed`），且父会话未通过后续有效恢复动作成功收尾
- **THEN** Host 不将该根会话标为已完成或触发自动合并，而是按真实终态标记 `error` 并向 PM 回传异常通知；若父会话同时触及 `max-tokens` 输出截断，现有截断自动续写/未完成门禁 MUST 完整生效且不得被子 Agent 逻辑绕过

#### Scenario: 热重载重启恢复活跃子任务与保守孤儿对账防永久卡死
- **WHEN** 插件热重载或 Host 重启时存在持久化 `PmMeta.sessionChildActivities` 与仍在运行的实时子 Agent/后台任务，或某个子 Agent 进程异常消失/长时间无活动成为孤儿
- **THEN** 启动水合通过实时运行态与持久化状态恢复仍在运行的子任务追踪且绝不因重启误标 `completed` 或重复回传；定期对账器在宽限/保守超时后识别已不存在的本地子 Agent 或长期无活动外部孤儿，清理追踪并按异常终态收敛而非永久卡在运行态，且归档或删除会话时同步清理残留追踪
