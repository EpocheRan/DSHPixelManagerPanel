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

### Requirement: 后台高层任务解耦（TaskFacade）、排队态投影与交接链最新马仔路由
Host MUST 通过 `TaskFacade` 统一归并工位任务与非阻塞并发排队任务：存在 `handoffChildSessionId` 交接链的工位 MUST 折叠为同一条高层任务并始终将活跃 `sessionId` 指向链尾最新马仔；超并发上限的排队项 MUST 以 `status='queued'` 直接投影进既有任务表数据流，前端 `TaskDrawer` 保持原版紧凑表样式不变、仅新增 `排队中` 状态展示与筛选，且排队任务不占用像素办公室在岗工位。

#### Scenario: 交接链折叠与排队任务直接进入原版紧凑任务表
- **WHEN** 任务 A 经交接生成新马仔会话 `sess-2` 且项目内另有 1 条超并发上限的排队任务 `q_1`
- **THEN** `TaskFacade` 将任务 A 折叠为单条记录且 `sessionId='sess-2'`（点击「查看」始终打开最新马仔），同时输出 `status='queued'` 的排队任务供既有 `TaskDrawer` 展示与筛选

### Requirement: 对话顶栏横幅按自动与手动策略精准分流
PM 对话顶栏横幅 MUST 严格遵循有效偏好策略分流：在自动合并模式（`mergePolicy='auto_green'`）下仅展示存在冲突、主仓脏阻断或解冲突中的待合并卡片，隐藏无冲突的常规手动确认横幅；在手动合并模式（`mergePolicy='confirm'`）下保留完整合并确认卡片；在自动归档或自动切段静默模式下不主动弹出干扰性横幅，而在手动模式下保留对应操作入口。

#### Scenario: auto_green 隐藏无冲突合并确认条，confirm 模式完整保留
- **WHEN** 工作区存在 1 张零冲突待合并卡片且 `mergePolicy='auto_green'`
- **THEN** PM 对话顶栏不渲染常规手动合并横幅；当用户将策略切为 `confirm` 或卡片出现冲突/脏阻断时立即渲染对应合并/解冲突操作卡

### Requirement: 窄屏常驻的极轻结构化里程碑条（6B）与纯后端冷热快照分离
PM 对话右侧里程碑条 MUST 优先消费结构化数据源（历史切段、`recentMessageEnvelopes` 与轻量用户轮次锚点）并在窄分屏下持续可见，不再对助手回复正文执行重度 DOM 文本爬取；Host 高频 SSE 推送 MUST 经 `stripColdLeaderFields` 剥离冷大字段（`projectFile`、`memoryFile`、`recentAutoArchivedItems` 等）以降低序列化与传输开销，并提供 `GET /api/pixel-office-pm/leader-cold` 供客户端按需懒加载且不改变既有「项目状态」页布局。

#### Scenario: 高频 SSE 剥离冷字段并通过 leader-cold 接口按需补齐
- **WHEN** 客户端建立 SSE 增量订阅并在需要时请求 `GET /api/pixel-office-pm/leader-cold?pmId=<id>`
- **THEN** 高频 SSE 帧不含 `projectFile`、`memoryFile` 与 `recentAutoArchivedItems` 等冷大块，且按需接口返回对应项目的完整冷数据供既有面板无缝渲染

### Requirement: 清理空壳与失效偏好开关并暴露并发上限与直聊回传配置
设置面板与偏好契约（`PmPreferencesSchema`）MUST 移除未消费的 `reportStyle`（「PM 主动汇报时机」）与 `contextPolicy`（「会话接力模式」），并在磁盘读取历史配置时静默剥离旧字段保持向后兼容；后端工位追问高水位接力 MUST 恒定默认启用自动开（续）接棒，不得再存在“关闭自动接棒”分支；同时设置页 MUST 暴露「最大并发工位（`maxConcurrentDesks`，正整数，默认 6，不设人为上限）」与「直聊回传方式（`directOverrideNotify`：`cc_only` 静默抄送 / `brief_summary` 汇报摘要，默认 `cc_only`）」配置项。

#### Scenario: 旧配置无痛迁移且设置页直接管控并发上限与直聊回传
- **WHEN** 磁盘 `global-preferences.json` 含历史 `reportStyle` 或 `contextPolicy: 'notify'` 字段，用户加载偏好并在设置页调整「最大并发工位」与「直聊回传方式」
- **THEN** `PmStore` 静默剥离已废弃字段且不抛错，后端在工位高水位追问时恒定执行自动接棒，且新的 `maxConcurrentDesks` 与 `directOverrideNotify` 立即持久化并对全局工作区生效


