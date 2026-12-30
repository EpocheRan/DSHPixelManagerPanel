# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: Host 失败状态收敛与重试接口幂等防重入
`RuntimeHub` 在处理会话事件、快照合成、热重载/重启持久化回放以及执行 `retryErrorTask` / `continueTruncatedSession` 时，SHALL 以持久化事件时序与实时运行态为准：只要新轮次已启动或用户已发出后续消息，旧失败态 MUST 立即失效且不得在热重载/刷新后复活；重试接口 MUST 对运行中会话、并发在途重试以及已被继续的过期失败轮次保持幂等拦截，绝不因竞态点击产生重复请求或重复轮次。

#### Scenario: 手动发送后续消息立即清除 Host 旧失败记录且不随热重载复活
- **WHEN** 某会话上一轮以 `turn/end(error)` 结束并进入 `errorSessions`，随后用户发出新 `user/message` 或启动 `turn/start`（包括之后发生热重载并回放持久化事件日志）
- **THEN** `RuntimeHub` MUST 立即从 `errorSessions` 清除该会话并广播最新快照，快照与工作区状态提供器均以活跃运行态优先于过期失败态，且热重载回放事件日志发现晚于失败 `turn/end` 的 `user/message` / `turn/start` 时 MUST 保持清除而非复活旧失败

#### Scenario: 竞态点击过期重试按钮或连续双击时幂等拦截零重复请求
- **WHEN** 会话已经处于运行中、已有重试请求在途、或持久化事件流显示最后一次失败已被后续用户消息/新轮次取代，客户端仍收到 `POST /api/pixel-office-pm/task/retry`
- **THEN** `RuntimeHub.retryErrorTask` MUST 幂等返回最新快照且不向 `sessionController.prompt` 发送任何重复重试消息；若针对最新未继续的真实失败轮次发起重试，则仅发送一次重试指令，并在底层 `prompt` 异常失败时安全回滚失败态以允许用户再次重试
