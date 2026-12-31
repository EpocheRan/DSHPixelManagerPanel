# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 独立消息引擎、合批唤醒、三态 ACK 与用户穿透直聊静默抄送（cc_only）
Host MUST 通过独立 `MessageEngine` 管理工位、只读调研与自动合并产生的结构化消息信封（每项目有界保留不超过 40 条），执行常规完工短窗合批与紧急告警即时直通，维护 `pending -> delivered -> consumed` 三态游标并在项目档案持久化 `lastConsumedMessageRev` 以支持 PM 切段无损继承；当用户绕过 PM 直接向马仔会话发送消息时，系统 MUST 自动重激活任务并刹停挂起合并，在默认 `directOverrideNotify='cc_only'` 策略下完工仅静默抄送账本与任务概况而不冗余唤醒 PM（遇异常、截断或合并阻塞时仍高优唤醒）；PM 截断续写 MUST 严禁回退写入 `controller.prompt({ mode: 'queue' })` 人类输入队列。

#### Scenario: 多马仔短时间连续完工触发合批短卡唤醒与三态 ACK 推进
- **WHEN** 同一项目内 3 个由 PM 派发的马仔在合批时间窗内相继正常完工
- **THEN** `MessageEngine` 将 3 条结构化信封合并为 1 次紧凑人话短卡唤醒（总长不超过 360 字符、不含 `[系统自动回传]` 内部前缀），并在 PM 本轮正常结束后将游标推进至 `consumed` 且持久化 `lastConsumedMessageRev`；若本轮异常中断则回滚回 `pending` 并在超过重试上限后转入 `dead_letter`

#### Scenario: 用户穿透 PM 直接与马仔对话走 cc_only 静默抄送且 PM 下轮零失忆
- **WHEN** 用户直接向已有工位会话发送跟进消息，随后该马仔正常完工且 `directOverrideNotify` 为 `'cc_only'`
- **THEN** Host 立即取消该工位挂起的合并/清理操作并标记直聊接管态；完工后照常执行分支闭环并更新结构化账本与任务概况，但不主动触发 PM `followup` 唤醒，同时在 PM 下轮原生提示词与桥接反代摘要中自动带入该条未消费抄送

#### Scenario: 并发任务期间凭已完结 msgId 精准白名单查账不死锁
- **WHEN** 马仔 A 已完工并生成已完结消息信封 `msgId`，而马仔 B 仍在执行（`awaiting.length > 0`），PM 调用 `pixel_pm_studio(action='read_message_detail', messageId=msgId)`
- **THEN** `PmDispatchWaitGuard` 核验该 `msgId` 属于已完结记录后放行，返回受 600 字符上限与同轮同单限读 1 次约束的详情；对未完结或未知 ID 的查询仍拦截为 `PM_AWAITING_WORKER_RETURN`

### Requirement: 统一资源管家、项目级合并串行锁与默认静默分支闭环
Host MUST 提供 `ResourceGovernor` 统一管理项目级分支合并串行锁、契约写锁、派发幂等锁、并发队列背压与 Token 预算闸门；全局与客户端默认 `mergePolicy` MUST 设为 `'auto_green'`，确保多马仔并发完工时按项目串行排队自动合入主分支，避免 `.git/index.lock` 竞争与高频人工确认摩擦。

#### Scenario: 同项目多分支并发自动合并经串行锁有序落主
- **WHEN** 同一项目内多个 worktree 分支同时触发自动合并
- **THEN** `ResourceGovernor.withBranchMergeLock` 确保同一时间仅有一个分支执行主仓合并与 worktree 清理，其余分支有序排队执行且在异常退出时自动释放锁

#### Scenario: 超并发上限派发走非阻塞优先级队列并在空席时自动拉起
- **WHEN** 项目当前在跑工位数已达到 `maxConcurrentDesks` 上限且 PM 调用 `dispatch_desk` 派发新任务
- **THEN** 工具调用 MUST 立即非阻塞返回 `queued=true` 与队列位次（绝不挂起阻塞 PM 轮次），并将任务按 `p0_rescue > p1_task > p2_background` 优先级入队；当任意在跑工位结算腾出空席后，Host 自动按优先级拉起队头任务执行

### Requirement: 版本化契约中心按 rev 增量同步
Host MUST 提供 `ContractRegistry` 统一管理项目活白板、约定（`project.md`）、长期记忆（`memory.md`）与任务验收口径，基于内容哈希维护单调递增 `contractRev`；PM 会话在 `contractRev` 未变化时 MUST 跳过重复灌入整份 `project.md` 与 `memory.md` 原文，仅在版本递增时推送增量变更片段；同时所有改码工位（`dispatch_desk`）与只读调研（`qa`）开工时 MUST 自动挂载不超过 500 字符的紧凑契约包（含目标白板、核心约定及该任务验收口径）。

#### Scenario: 契约未变更轮次零重复灌入原文，更新白板后精准推送增量
- **WHEN** PM 在同一会话内连续发起两轮对话且期间契约内容未改动，随后通过 `update_whiteboard` 更新白板内容
- **THEN** 第 2 轮仅注入极简版本指针（不重复拼接 2,100 字 `project.md` / `memory.md` 原文）；白板更新后 `contractRev` 自增 1，第 3 轮仅增量同步新白板片段

### Requirement: 客户端关闭字符级 DOM 监听以降低流式渲染开销
`NativeConversationHost` 与 `PmTimelineMinimap` 的 `MutationObserver` MUST 关闭 `characterData: true`（固定 `characterData: false`），仅基于 `childList` 增量监听节点变更，彻底消除 AI 流式吐字期间的字符级 DOM 回调风暴，同时保持现有前端界面布局与历史污点兼容隐藏能力不变。

#### Scenario: 流式吐字期间不再挂载 characterData 监听
- **WHEN** 客户端挂载 PM 嵌入式原生对话容器
- **THEN** `MutationObserver.observe` 参数固定为 `childList: true, subtree: true, characterData: false`，流式输出不触发字符级观察回调，新增历史脏消息与系统节点仍由 `childList` 增量过滤隐藏
