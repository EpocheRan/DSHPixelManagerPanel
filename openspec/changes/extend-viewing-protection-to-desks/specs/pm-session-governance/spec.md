# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 工位会话的「用户正在查看」保护
系统 SHALL 将「用户正在查看该工位会话」（面板打开/可见、滚动、滚轮、指针、键盘与聚焦交互）视为一次真实会话活动：Host MUST 为 PM 派出的工位会话记录会话 touch（刷新 `sessionLifecycles[sessionId].lastTouchedAt` 与当前轮次标记），使正在阅读的工位 MUST NOT 被单会话完结超期归档、使命结束归档或新一轮清扫自动归档，并 MUST 保持在画布落座；PM 自身会话、子 Agent、非 PM 派出的手开会话与已归档会话 MUST NOT 受影响；查看 MUST NOT 写入 `acknowledgedAt`、MUST NOT 改变已读/未读状态，MUST NOT 触发合并、回传或任何派发；用户停止查看后，既有归档与落座节奏 MUST 原样恢复。

#### Scenario: 正在阅读的工位不被自动归档且保持画布落座
- **WHEN** 某 PM 派出的工位已完结并已收悉（或使命已结束），距上次互动已超过 `roundSweepGraceMinutes` 与 `deskIdleOffMinutes`，但用户当前正打开该工位面板并持续阅读/滚动
- **THEN** 系统为该会话记录会话 touch，单会话完结超期归档、使命结束归档与新一轮清扫均不归档该工位，且该工位继续留在画布；用户停止查看且无任何互动后，该工位按既有节奏正常归档与离场

#### Scenario: 查看保护不越过 PM、子 Agent、手开会话与已归档会话
- **WHEN** 用户查看 PM 自身对话面板、用户手开的非 PM 派出会话、已归档会话，或系统收到子 Agent 会话的查看上报
- **THEN** 系统不记录任何会话 touch，既有归档、建议与落座行为完全不变；查看期间也不产生已读状态变化、自动合并或回传
