# Change Proposal: pm-core-architecture-redesign

## 背景与目标

当前插件将大量运行时状态、锁、队列、消息回传与契约文本混合堆叠在 `RuntimeHub`（4,700+ 行）与 `host/index.ts`（2,800+ 行）中，客户端亦长期开启 `characterData: true` 字符级 DOM 监听，导致三大系统性痛点：
1. **性能损耗**：流式输出期间字符级 DOM 回调频繁触发，多会话并发下锁与内存缺少统一护栏；
2. **消息处理薄弱**：马仔完工后直接拼接 950~1,800 字长文注入 PM 对话流，缺少合批节流、三态 ACK、死信保护与用户穿透直聊的静默抄送分流；
3. **无效 Token 消耗与低价值摩擦**：每轮重复注入 2,100 字 `project.md` + `memory.md`、默认 `mergePolicy: 'confirm'` 带来大量低价值手动合并确认、并发查账易与防轮询守卫冲突。

## 核心改动

1. **独立消息引擎（`MessageEngine`）**：
   - 将工位/调研/自动合并事件封装为有界结构化信封（每项目最多 40 条），支持常规完工 4 秒合批防轰炸、紧急错误/截断/阻塞 0ms 直通、三态 ACK 游标（`pending -> delivered -> consumed`，失败回滚与 `dead_letter` 保护）及跨 PM 切段持久化继承；
   - 支持用户穿透 PM 直接与马仔会话对话的 **`cc_only`（静默抄送）** 策略：自动重激活任务并刹停挂起合并，完工后静默更新任务概况与未消费摘要而不冗余唤醒 PM（遇异常/阻塞仍高优唤醒）；
   - 彻底消除 `runtime-hub.ts` 中 PM 截断续写回退至 `controller.prompt(queue)` 的路径；
   - 为 `PmDispatchWaitGuard` 开放已完结 `msgId` 的精准只读白名单 `read_message_detail`（受单次 <=600 字与同轮同单限读 1 次预算约束）。
2. **统一资源管家（`ResourceGovernor`）**：
   - 提供项目级分支合并串行锁（防止多马仔并发合并碰撞）、契约写锁、派发幂等锁与用户直聊接管锁；
   - 提供带优先级与并发上限的调度队列背压管理、Token 预算闸门及有界 LRU 清理工具。
3. **版本化契约中心（`ContractRegistry`）**：
   - 统一纳管白板、项目约定（`project.md`）、长期记忆（`memory.md`）与任务验收口径，基于内容哈希维护单调 `contractRev`；
   - PM 未变更轮次零重复灌入 2,100 字原文，仅在 `rev` 增长时增量同步变更片段，同时提供原生 `systemPrompt` 与外部桥接反代双轨支持。
4. **默认静默分支闭环与前端性能优化**：
   - 默认 `mergePolicy` 升级为 `auto_green`（结合合并串行锁与既有自动解冲突，消除 99% 低价值手动 Git 决策），并新增 `directOverrideNotify`（默认 `'cc_only'`）与 `maxConcurrentDesks` 偏好；
   - 关闭 `NativeConversationHost` 与 `PmTimelineMinimap` 的 `characterData: true` 字符级 DOM 监听，显著降低流式输出期 CPU 占用，且不擅自改变既有前端布局。
