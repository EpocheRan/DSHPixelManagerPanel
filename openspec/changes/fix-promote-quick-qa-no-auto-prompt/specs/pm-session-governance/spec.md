# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 无文本转正严格禁止自造提示词并区分纯转正与带指令续跑
`PmEngine.promoteQuickQaToDesk`、`POST /quick-qa/promote` 与 `pixel_pm_studio(action: "promote_quick_qa")` MUST 遵循「无文本不发送」：未提供 `text` 或仅空白时执行纯转正（`promptSent: false`），严禁自造或发送任何模板提示词、严禁无显式 `title` 时改写原会话标题、严禁置为运行态或封口等待护栏，原子落盘为安静待命工位并解除只读；对已转正同 `sessionId` 重复纯转正 MUST 幂等成功。仅在显式提供非空 `text` 时沿用既有转正续跑与等待回传语义。

#### Scenario: 未提供 text 或仅传空白调用 promote_quick_qa 绝不自造提示词且不锁死 PM
- **WHEN** 通过 HTTP `/quick-qa/promote` 或 PM 工具 `pixel_pm_studio(action: "promote_quick_qa")` 触发转正且 `text` 缺失或仅含空白字符
- **THEN** Host 仅完成原子角色切换、Worktree 隔离与只读解除，返回 `promptSent: false`，零调用 `sessionController.prompt`，不改写原会话标题，不标记工位为 `running`，不封口 PM 等待护栏且不挂起 `awaitingReport`；刷新或重启后仍保持为工位且无伪造 prompt 记录

#### Scenario: 显式传入非空 text 的 promote_quick_qa 与 followup_desk 保留既有转正续跑语义
- **WHEN** PM 调用 `pixel_pm_studio(action: "promote_quick_qa", text: "按调研结论修复该问题")` 或对只读调研会话调用 `followup_desk`
- **THEN** 系统原位转正同一会话、解除只读并按既有续跑语义发送该非空指令（`promptSent: true`），工位进入运行态并纳入 PM 等待回传与完成汇报链路
