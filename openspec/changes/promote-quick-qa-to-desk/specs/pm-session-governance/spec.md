# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 只读调研会话原位转正与权限切换
系统 SHALL 支持把已创建的只读调研会话原位转正为正式开发工位。转正 MUST 复用同一底层会话 `sessionId` 及其全部历史消息，禁止另建空会话或丢失上下文；转正后 `quickQa` 与 `quickQaSessionId` MUST 清空，`dispatchedSessions` 中该会话记录 MUST 由 `qa` 变为 `desk`。角色迁移提交后，系统 MUST 解除只读工具限制与只读系统提示、去掉 `[调研]` 标题前缀，再把后续改造指令直接发入该会话，使其按工位流程参与运行态、Worktree/分支验收与自动回流。

#### Scenario: 调研确认根因后原位转正并直接续跑改造
- **WHEN** PM 对当前桌旁只读调研会话调用 `pixel_pm_studio(action: "promote_quick_qa", text: "按调研结论修复该问题")`
- **THEN** 系统保留原 `sessionId` 与全部历史消息，不新建会话，将同一会话转为运行中的工位，把改造指令直接追加到该会话，`quickQa` 与 `quickQaSessionId` 清空，工位区出现唯一对应马仔

#### Scenario: followup_desk 对只读调研会话自动升级
- **WHEN** PM 调用 `followup_desk(sessionId: <只读调研会话>, text: "继续落地修复")`
- **THEN** 系统识别该会话为只读调研并原地转正后发送该指令，返回同一 `sessionId` 且回调结果标记为已转正，不另起新工位

### Requirement: 转正原子性与失败回滚
转正 MUST 以单次原子持久化提交角色、会话指针、派发记录与已读标记：同一会话任何时刻只能归属桌旁只读调研或工位之一，不得双挂、重复计数或从二者同时消失。转正失败或向同一会话发送后续指令失败时，系统 MUST 回滚到迁移前快照、恢复原有只读调研身份与写工具限制；失败时 MUST NOT 留下已解除只读权限的调研会话或未被记录的工位。

#### Scenario: 转正过程中发送指令失败回滚为只读调研
- **WHEN** 角色迁移已提交、只读 guard 已解除，但向同一会话发送后续指令失败
- **THEN** 系统恢复迁移前的 `quickQa`、`quickQaSessionId`、`dispatchedSessions` 与已读标记，并重新挂回只读系统提示与写工具限制，工位区不出现该会话、桌旁小兄弟仍存在且不丢会话

#### Scenario: 转正时旧调研轮次收尾不误报为工位完成
- **WHEN** 转正发生时原调研轮次尚未收尾，随后该旧轮次先于新改造轮次结束
- **THEN** 系统依据转正时记录的轮次基线跳过旧调研轮次的工位完成回传，待包含新改造指令的轮次完成后再按工位任务回传，不重复计数或误判结果

#### Scenario: 重启后转正状态与原会话恢复为工位
- **WHEN** 只读调研已转正且宿主或插件重启
- **THEN** 由于角色迁移已原子持久化，重启后桌旁不再显示该小兄弟、不会重新挂载只读限制，系统按持久化派发记录把同一 `sessionId` 恢复为工位任务，未读时仍出现在工位区与任务计数中

### Requirement: 转正工位隔离与 PM 调度入口
转正后的工位 MUST 遵循现有 `worktree`/`shared`/`ask` 并行隔离策略：存在其他在岗工位且策略为 `worktree` 时，系统 MUST 在发送编码指令前为该同一会话补建或复用 Worktree；策略为 `ask` 且未确认或 Worktree 创建失败时 MUST 保持只读调研身份且不发送任何编码指令。PM MUST 在调研确认需改代码后优先对原调研会话转正续跑；`pixel_pm_studio` SHALL 提供显式转正动作，`followup_desk` 指向只读调研会话时 MUST 自动升级同一会话并执行所给指令。

#### Scenario: 存在其他在岗工位时转正先隔离
- **WHEN** 工作区并行策略为 `worktree`、已有其他在岗工位，PM 转正只读调研会话
- **THEN** 系统在发送编码指令前为该同一会话创建并绑定独立 Worktree（已有有效 Worktree 则复用），随后才解除只读限制并发送指令，完成后沿用分支验收与合并提示

#### Scenario: 策略 ask 未确认或 Worktree 失败时 fail-closed 保留小兄弟
- **WHEN** 存在其他在岗工位、隔离策略为 `ask` 且调用未指定本次隔离模式，或需要 Worktree 隔离但创建失败
- **THEN** 系统不发送编码指令、不解除只读限制、不清空 `quickQa`/`quickQaSessionId`，返回明确阻断原因或待确认标记，只读调研会话仍保持原身份

#### Scenario: 历史只读调研会话可经 sessionId 转正且不影响当前小兄弟
- **WHEN** PM 传入 `sessionId` 指定一条历史只读调研记录执行转正，而当前桌旁仍有另一条活跃调研会话
- **THEN** 转正前历史只读调研不得被误计为工位；转正后仅该历史会话原位变为工位并从历史调研记录中移出，当前活跃只读调研及其小兄弟保持不变，两条会话均不重复计数
