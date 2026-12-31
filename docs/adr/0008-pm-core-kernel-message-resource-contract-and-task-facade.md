# ADR-0008：PM 五大底层内核解耦（消息引擎 / 资源管家 / 契约中心 / 任务门面 / 冷热分离）与用户 UI 主权

- **状态**：已采纳（Accepted）
- **日期**：2026-12-31

## 背景

在多项目、多马仔并发协作的真实使用下，早期“借道人类聊天流回传 + 单体 `RuntimeHub` 全量推送 + 会话与任务 1:1 死绑”的底层结构暴露出五大瓶颈：
1. **消息通道脆弱且易刷屏**：多马仔连续完工易触发高频逐条唤醒，PM 截断续写曾存在回退写入人类队列（`controller.prompt(queue)`）的脏写风险；用户穿透 PM 直接与马仔对话后缺少“静默抄送但 PM 下轮不失忆”的机制；
2. **并发与资源缺统一闸门**：多分支同时自动合并易竞争 `.git/index.lock`；超并发派发缺乏非阻塞优先级排队，且缺少可配置的并发上限；
3. **契约与记忆反复灌入浪费 Token**：未变更轮次重复拼接整份 `project.md` / `memory.md`，而新派改码工位又缺乏轻量紧凑契约包与验收口径；
4. **高层任务与底层会话耦合过死**：工位高水位交接（`A -> B -> C`）后旧会话仍容易残留或造成“查看”跳错旧马仔；
5. **前后端热路径性能冗余**：客户端 `MutationObserver` 开启 `characterData: true` 在流式吐字时触发字符级回调风暴；SSE 高频推送反复序列化大体积冷字段（`projectFile` / `memoryFile` / `recentAutoArchivedItems`）；设置面板存在未消费的空壳开关（`reportStyle`）与半失效开关（`contextPolicy`）。

## 决策

### 1. 五大底层内核职责分离
- **消息引擎（`src/host/message-engine.ts`）**：统一管理结构化消息信封（每项目有界保留 <= 40 条），常规完工走短窗合批（`burst` 模式首单 0ms、突发 4s 合批），异常/截断/合并阻塞即时直通；维护 `pending -> delivered -> consumed` 三态游标并持久化 `lastConsumedMessageRev` 跨 PM 切段无损继承；彻底删除 PM `controller.prompt({ mode: 'queue' })` 兜底写脏路径。
- **用户穿透直聊与默认 `cc_only`**：用户跳过 PM 直接在马仔会话发言时立即重激活任务并刹停挂起合并；默认 `directOverrideNotify = 'cc_only'`（可在设置页切为 `'brief_summary'`），正常完工仅静默抄送账本并在 PM 下轮自动带入，不打扰不刷屏，遇异常/截断/阻塞仍高优唤醒。
- **资源管家（`src/host/resource-governor.ts`）**：提供项目级分支合并串行锁（`withBranchMergeLock`）、契约写锁、派发幂等锁与非阻塞优先级排队队列（`p0_rescue > p1_task > p2_background`）；超 `maxConcurrentDesks` 立即返回 `queued: true` 与排位，任意工位结算腾出空席即自动拉起队头；默认 `mergePolicy = 'auto_green'` 静默合分支；`maxConcurrentDesks` 不设人为上限（支持任意正整数，默认 6）。
- **版本化契约中心（`src/host/contract-registry.ts`）**：统一管理活白板、`project.md`、`memory.md` 与任务验收口径并维护单调递增 `contractRev`；未变更轮次仅发极简版本指针，变更时仅增量推送差异片段；改码工位与只读调研自动挂载不超过 500 字符的紧凑契约包。
- **高层任务门面（`src/host/task-facade.ts`）与冷热 SSE 分离**：折叠 `handoffChildSessionId` 交接链为单条高层任务，确保点「查看」始终指向最新马仔；排队项以 `status: 'queued'` 直接投影进原版紧凑 `TaskDrawer`（不占像素画布工位）；`stripColdLeaderFields` 从高频增量 SSE 剥离大体积冷字段，由 `GET /api/pixel-office-pm/leader-cold` 在打开「项目状态」或历史抽屉时按需静默水合；从 `RuntimeHub` 拆出无状态事件与路径工具至 `src/host/session-event-utils.ts`。

### 2. 前端减负与分模式收敛
- **全面关闭 `characterData: true`**：`NativeConversationHost` 与 `PmTimelineMinimap` 仅做 `childList` 增量观察，消除流式吐字回调风暴。
- **分模式横幅分流**：`auto_green` 下抑制零冲突常规合并确认卡（仅冲突/主仓脏阻断/解冲突中才展示）；`confirm` 手动模式下保留完整确认卡。
- **`6B` 窄屏常驻极轻结构化里程碑条**：`PmTimelineMinimap` 优先消费结构化 `recentMessageEnvelopes` 与历史切段，在窄分屏持续可见（弥补 DSH 原生跳转条窄屏自动隐藏），有结构化里程碑时跳过昂贵的助手回复 DOM 文本回扫。
- **设置面板真实化**：移除空壳 `reportStyle`（「PM 主动汇报时机」）与 `contextPolicy`（「会话接力模式」），后端高水位自动接棒恒定启用（旧配置读取静默剥离）；暴露「最大并发工位（数字输入，无上限）」与「直聊回传方式」。

### 3. 明确架构边界与用户 UI 主权（补充修正 ADR-0005 解读）
- ADR 仅约束**底层内核职责、数据契约、安全红线与性能纪律**，**绝不以历史 ADR 强行锁死前端页面布局、标签数或视觉样式**；
- 一切前端形态与交互变更（如保留原版紧凑任务表、暂不动「项目状态」页面、保留窄屏里程碑条）必须以用户明确拍板为准，严禁未经确认擅自重画 UI。

## 后果

- **正面**：高并发多马仔场景下显著降低主线程 DOM 抖动、SSE 带宽序列化开销与重复契约 Token 消耗；彻底杜绝 PM 人类队列写脏与 `.git/index.lock` 竞争；用户对并发上限、直聊回传与 UI 演进掌握完全控制权。
- **代价**：新增 4 个独立后端模块与冷数据按需接口，需通过 OpenSpec 与端到端回归脚本（`scripts/test-pm-core-architecture.mjs`）持续守卫跨模块契约一致性。
