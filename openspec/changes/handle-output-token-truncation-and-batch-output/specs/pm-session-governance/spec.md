# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 输出 token 上限截断结构化检测与状态契约
当工位、只读调研（Quick Q&A）或 PM 自身隐藏会话触及输出 token 上限时，Host SHALL 优先依据 DSH 结构化事件（`turn/end` 中 `reason.kind === 'max-tokens'`、`agent/request-finish` 与 `assistant/message` 元数据）识别截断并写入向后兼容的 `OutputTruncationState`，严禁将截断误标为 `done`、触发自动合并或发送「已完成」自动回传；仅无结构化事件可用时采用严格文案兜底并标注 `source: 'text_fallback'`。

#### Scenario: 普通完成不误触发截断，真实 max-tokens 准确标记来源
- **WHEN** 会话以 `turn/end(reason.kind === 'completed')` 结束（即使文本含“截断”字样），或以 `turn/end(reason.kind === 'max-tokens')` 结束
- **THEN** 普通完成不产生 `truncation` 状态；`max-tokens` 准确记录 `truncated: true`、`source: 'turn_end_max_tokens'`、`turn`、`turnEndSeq` 及可观测的 token 用量，且不将工位标为 `done`

### Requirement: 有上限幂等自动续写与耗尽转人工回传
Host SHALL 为工位、只读调研与 PM 自身隐藏会话提供有上限（默认 2 次，可配置 `0..5`）、强幂等（按持久化 `turn`/`turnEndSeq` 去重且重放/重启不重复续写）且防并发抢占（在跑 turn 或新发用户/PM followup 到达时让步取消）的自动续写机制；后续轮次正常完成时 MUST 清除截断态并合并连续段输出正常回传；续写耗尽仍截断或自动续写关闭时 MUST 停止续写、将工位/调研标为 `error` 禁止标记已读（PM 会话展示可操作提示条），并向 PM 发送 `[系统自动回传·输出被截断未完成]`（附真实 `tokenMeter` 水位建议）。

#### Scenario: 工位触发 max-tokens 截断后自动续写并正常完成
- **WHEN** 某工作区工位触发 `turn/end`（`reason.kind === 'max-tokens'`）且自动续写上限为 2
- **THEN** Host 保持工位为 `running` 与 `truncation.phase === 'continuing'`、不生成验收卡且不发已完成回传，通过 DSH 安全通道自动发送断点续写指令；下一轮 `completed` 后清除截断态、合并续写前后输出并正常回传 PM

#### Scenario: 自动续写耗尽仍截断时停止循环、标为异常并向 PM 回传未完成
- **WHEN** 工位或只读调研连续触发 `max-tokens` 耗尽 `maxAutoContinuations` 次数后仍然截断
- **THEN** Host 停止续写避免死循环，将状态置为 `error`（`phase: 'exhausted'`），解锁等待护栏并向 PM 推送 `[系统自动回传·输出被截断未完成]`，任务抽屉与悬浮卡展示清晰截断提示且禁止标记已读

#### Scenario: 重放重启与并发用户 followup 保持幂等且不冲突
- **WHEN** 插件重启后重放已处理过的 `turn/end(max-tokens)`，或在待发续写窗口内用户/PM 主动发送新 followup
- **THEN** 重启/重放凭持久化游标绝不重复续写；用户或 PM 主动 followup 到达时自动取消待发续写，不产生并发抢占

#### Scenario: PM 自身隐藏会话与只读调研统一支持截断检测与续写
- **WHEN** PM 隐藏会话（`origin: 'side'`）或只读调研（Quick Q&A）触发 `turn/end`（`reason.kind === 'max-tokens'`）
- **THEN** Host 使用同一截断治理状态机在上限内自动续写（PM 优先走非人类 `agent.followup` 通道），耗尽后通过 `leader.pmTruncation` 或 `quickQa.truncation` 向 UI 清晰展示并支持人工一键继续输出

### Requirement: 跨模型生效的工位分批输出与高水位收敛注入
Host SHALL 通过 DSH 原生 `systemPrompt.section`（非覆盖模式 `complete: false`）将受控提示词 `prompts/system/worker-batch-output.md` 注入工作区开发工位与只读调研会话，要求大 HTML、长报告与大规模改码采用「先建骨架、后分批增量落盘」且单轮回复保持简洁摘要与文件路径；当 `tokenMeter` 观测到真实上下文水位 `>= 75%` 时动态追加真实水位百分比收敛提示。

#### Scenario: 工位与只读调研自动加载受控分批输出提示词与真实高水位提醒
- **WHEN** 任意模型提供方的新建或恢复工作区工位或只读调研 Agent 启动并组装系统提示词
- **THEN** 系统提示词自动包含受控文件 `prompts/system/worker-batch-output.md` 的分批落盘与摘要规范；当 `tokenMeter` 返回当前上下文水位 `>= 75%` 时动态附带真实水位百分比与收敛建议
