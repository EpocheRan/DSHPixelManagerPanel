# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: 手动继续或重试开启新轮后立即撤销旧失败重试入口
当工位、Quick QA 或 PM 会话在上一轮运行失败（含模型错误、中止或截断）后，用户手动发出新消息继续对话、点击「重试 / 继续输出」、或由系统自动补发后续指令开启新轮次时，客户端状态合成（`synthesizeDeskTasks`）、工位工作台顶部栏（`PmWorkbench`）、底部任务抽屉（`TaskDrawer`）及内嵌原生会话容器（`NativeConversationHost`）SHALL 立即隐藏并失效所有过期的「重试 / 继续输出」按钮（不占位、不可点击、不残留键盘焦点），同时完整保留历史失败块中的错误提示信息供查看；仅当**最新一轮且尚未被继续**的轮次处于失败态时，才允许显示并触发可用重试按钮。

#### Scenario: 上一轮失败后手动发出新消息进入运行态时旧重试按钮立即消失
- **WHEN** 某工位会话第 1 轮以错误结束（DSH `sessionStatus` 上报 `failed: true`），随后用户手动发送新消息开启第 2 轮且会话进入运行态（`running: true`），此时 DSH `sessionStatus` 仍保留上一轮 `failed: true`
- **THEN** 客户端 `synthesizeDeskTasks` MUST 将该工位状态收敛为 `running` 而非 `error`，工位顶部操作栏与底部任务抽屉 MUST 立即移除「重试」按钮，且像素画布恢复工作态

#### Scenario: 新轮次进入待确认态时不被旧失败状态覆盖
- **WHEN** 会话在第 1 轮失败后手动继续进入第 2 轮并暂停等待人工审批/确认（`pending: true`，DSH 仍残留 `failed: true`）
- **THEN** 客户端 MUST 展示 `confirm` 状态而非 `error`，不显示过期「重试」按钮

#### Scenario: 点击重试按钮后立即消费旧按钮且新一轮再次失败时仅新轮可重试
- **WHEN** 最新未继续的失败轮次展示「重试」按钮，用户点击「重试」
- **THEN** 客户端 MUST 立即乐观消费并移除该按钮（不残留焦点且拦截连击），触发一次真实重试请求；若新轮次再次以错误结束且未被继续，则重新为新失败轮次展示可用「重试」按钮

#### Scenario: 内嵌原生会话流中仅最新未继续失败轮保留行内重试入口
- **WHEN** `.pm-studio-native-conv`（含 `pm`、`desk`、`qa` 角色）的 `[data-chat-flow]` 中存在历史 `[data-chat-flow-kind="turn-error"]` 失败块，且其后已出现新轮次/新用户消息/运行态（或在虚拟列表滚动重挂、重绘后）
- **THEN** `NativeConversationHost` 净化器 MUST 完整保留历史失败块的错误文案与自动重试记录折叠行，仅隐藏、禁用、清除焦点并拦截历史失败块中的过期货行内重试动作按钮；若某个失败块为最新且尚未被继续的失败轮，则其重试按钮 MUST 保持可见可用；且该逻辑严禁影响 `.pm-studio-native-conv` 之外的 DSH 原生普通会话，并在卸载或切换会话时恢复原生 DOM 属性
