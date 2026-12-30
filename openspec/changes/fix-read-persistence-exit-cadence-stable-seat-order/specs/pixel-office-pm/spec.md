# pixel-office-pm Delta Specification

## ADDED Requirements

### Requirement: 已读完成任务持久化同步与防复活守卫
系统 SHALL 将项目档案持久化的 `readCompletedSessionIds`（至少保留 500 条）通过 `StudioSnapshot.leaders[].readCompletedSessionIds` 下发，并在快照携带 `hostInstanceId` 与 `revision`。Host `POST /api/pixel-office-pm/task/mark-read` MUST 校验归属与运行态，拒绝 `running / confirm / error` 及非一级工位会话（返回 `400/404/409`），仅对完成/空闲任务落盘已读并保留 `readyWorktrees`。客户端 MUST 以持久化已读与本地确认并集过滤 DSH `completionUnread`，禁止 `isSelectedDesk` 复活已读工位，按 `hostInstanceId + revision` 丢弃同实例旧快照；档案合并与重绑定 MUST 保留已读集合，仅在新一轮 `running` 启动时清除已读标记。

#### Scenario: 全部标记已读后刷新、重启、热重载或档案恢复均不复活
- **WHEN** 用户将多个已完成工位全部点击「已读」并收到后端持久化确认，随后刷新页面、重挂载面板、热重载插件、重启 Host 或触发档案合并/重绑定，而 DSH 客户端原生的 `completionUnread` 仍为 `true`
- **THEN** 新快照持续下发 `readCompletedSessionIds`，客户端将已读工位保持隐藏状态，不会重新出现绿勾或已完成工位

#### Scenario: 当前选中的已完成工位点击已读后解除选中并退场
- **WHEN** 用户先点击选中某个已完成工位（`activeTarget.type === 'task'`，且已写入 `sessionStorage`），再在任务抽屉或右侧工位详情页点击「已读」
- **THEN** 后端持久化成功并将 `activeTarget` 切回对应 PM 对话，退场结束后该工位彻底消失，刷新页面也不会因选中态被复活

#### Scenario: 已读会话开启新一轮任务并再次完成时重新提示未读
- **WHEN** 某已读会话随后收到新指令重新进入 `running` 态，并顺利完成新一轮执行
- **THEN** Host 与客户端在会话重新进入 `running` 时清除其已读标记，本轮结束后该工位重新展示完成态绿勾等待查阅

#### Scenario: 非完成态误触发或接口失败时不误隐藏且给出显式错误
- **WHEN** 对 `running`、`confirm`、`error` 任务触发标记已读，或 `/task/mark-read` 请求返回失败
- **THEN** Host 返回非 200 状态与明确原因，客户端不隐藏该任务且在任务抽屉与工作台展示可关闭的错误提示

### Requirement: 已读退场两段式节奏（绿勾立消与马仔延迟淡出）
当用户点击已完成工位的「已读」并获后端持久化确认后，系统 SHALL 立即隐藏该工位的完成态绿勾与举手动作（若其为该 PM 最后一个未读完成工位，PM 领队头顶的绿勾也 MUST 立即消失），同时将工位马仔在原位保留一段短暂退场期（默认总时长 `READ_EXIT_TOTAL_MS = 2000ms`：前 `READ_EXIT_HOLD_MS = 1200ms` 静置停留无绿勾，后 `READ_EXIT_FADE_MS = 800ms` 平滑淡出离开），退场期结束后再从画布与任务抽屉移除。退场期间系统 MUST 忽略同一工位的重复已读点击与二次响应、避免任务闪回、不得误伤其他工位或中断其他工位的独立退场计时；由于后端已在收到点击时立即持久化已读状态，在退场动画中途刷新或重启后该工位 MUST 保持已读不回到未读态。

#### Scenario: 点击已读后先消绿勾再延迟淡出退场
- **WHEN** 用户点击已完成工位 A 的「已读」按钮且后端确认成功
- **THEN** 在确认后的第一时间（`< 300ms`）画布上工位 A 的绿勾与举手立即消失、马仔仍保留在原位，任务抽屉该行进入已读退场禁用态；约 1.2s 后进入 0.8s 淡出阶段，约 2.0s 后工位 A 从画布与任务抽屉彻底移除且不闪回

#### Scenario: 连续点击多个工位已读互不干扰且重复点击幂等无副作用
- **WHEN** 用户在退场期间重复点击工位 A，或先后间隔 300ms 点击工位 A 与工位 B 的「已读」
- **THEN** 工位 A 不发送重复请求、不重置计时器；工位 A 与工位 B 按各自独立计时先后淡出，且其他运行中或未读工位不受影响

#### Scenario: 退场动画尚未结束时刷新页面不会退回未读态
- **WHEN** 用户点击工位 A「已读」并确认成功 300ms 后（尚在 2.0s 退场期内）立即刷新页面
- **THEN** 刷新后工位 A 已在持久化 `readCompletedSessionIds` 中，不再作为未读完成工位出现

### Requirement: 工位落座相对顺序持久化稳定与尾部追加
系统 SHALL 为每个项目档案持久化维护工位落座序号表 `deskSeatOrder` 与单调递增计数器 `nextDeskSeatOrder`，并通过 `PmLeader.deskSeatOrder` 与 `OfficeTask.seatOrder` 同步至客户端。一旦工位首次落座并获得 `seatOrder`，无论其后续发生何种状态变化（`running`、`confirm`、`error`、`done` 或已读退场过渡），系统 MUST 严格按 `seatOrder` 升序排列且严禁按任务状态重排；画布工位区与底部任务抽屉 MUST 共享一致的稳定排序规则。当中间某个工位经已读退场或删除离开后，剩余工位向前紧凑收拢并严格保持既有相对顺序，腾出尾部空位（支持 Bento 卡片按需缩回）；后续新到达的工位（以及离场后再次开启新一轮任务的会话）MUST 分配严格更大的 `nextDeskSeatOrder++` 追加到末尾，不得插入既有工位中间打乱顺序；该稳定顺序 MUST 跨页面刷新、Host 重启与档案合并/重绑定持久保持。

#### Scenario: 居中运行中工位状态变为完成、报错或待确认时不发生重排
- **WHEN** 某项目组内工位按落座顺序排列为 `[A(running), B(running), C(running)]`，随后居中工位 B 状态依次变为 `done`、`error` 或 `confirm`
- **THEN** 像素画布与任务抽屉中三者顺序始终保持 `[A, B, C]`，B 不会跳至已完成区或队首

#### Scenario: 新工位严格追加到末尾且退场后剩余相对顺序保持不变
- **WHEN** 当前工位顺序为 `[A(1), B(2), C(3)]`，工位 B 标记已读退场离席，随后新工位 D 到达
- **THEN** B 退场后剩余顺序稳定为 `[A(1), C(3)]` 并腾出尾部空位，新工位 D 获得序号 `4` 追加到末尾，最终顺序为 `[A(1), C(3), D(4)]`

#### Scenario: 跨页面刷新与重启后工位顺序保持稳定一致
- **WHEN** 某项目组已落座 `[A(1), C(3), D(4)]` 且处于不同状态，随后页面刷新或 Host 重启（即使底层 `sessionIds` 返回顺序不同）
- **THEN** 画布与任务抽屉依据持久化的 `deskSeatOrder` 恢复完全一致的 `[A, C, D]` 顺序
