# Change Proposal: harden-30-session-perf-and-health

## 背景与问题
在项目迭代至 50+ 源码文件后，针对 30~50 并发会话场景的代码健康与性能深度审计暴露出四类核心短板：
1. **高并发正确性与治理缺陷**：
   - `PmStore` 中 `dispatchedSessions` 在三处写入路径均按 `dispatchedAt` 直接 `.slice(0, 50)` 截断，未保护 `awaitingReport: true` 在岗会话，30~50 并发时较早派发仍在运行的工位会被挤出导致自动回传断裂；
   - 多 QA 场景在 `RuntimeHub.markTaskRead`、`LegacySessionMigrator` 与 `StudioMainPanel` 仍存在只判单数 `quickQaSessionId` 的漏判；
   - `host/index.ts` 后台巡检中的 PM 换段闭包重复定义且漏传 `modelLabel`；
   - `tools/prompt-budget-check.mjs` 与 `src/prompts/registry.ts` 锚点漂移，且 `pnpm verify` 缺少行为与性能回归验证脚本入口。
2. **P0 宿主 I/O、Git、校验与日志读取瓶颈**：
   - 高频 `api-session/activity` 对非 PM 会话连续 2 次同步写盘（PM 1 次），每次 `saveMeta` 执行解释型 `Value.Check` 并递增 `STORE_CACHE_EPOCH` 清空全工作区缓存，Windows 写锁冲突时 `Atomics.wait` 阻塞事件循环；
   - `WorktreeOrchestrator` 无全局 Git 并发上限、14 处无参清全员缓存、`reconcile` 重复跑主仓 `status`，且 `buildGitSubprocessEnv` 每次拉 git 同步遍历全 `PATH` 做 `fs.existsSync`；
   - PM 提示词热路径触发全量 `getSnapshot()`，客户端设置页额外打开第 2 条 SSE；
   - 完工结算阶段交付物提取与回传连续触发 2 次无界 `readEvents()`，且 `attachment-forwarder` / `context-governor` / `pm-engine` 亦存在无界读取。
3. **P1 客户端渲染、辅助并发与历史写入**：
   - `TaskDrawer` 存在 O(N²) `countWorktreePeers` 与全树级联重渲染；
   - `PixelStudioCanvas` 鼠标像素级移动触发 React 重渲染且无视口裁剪；
   - `generateTaskTitleFromPrompt` 无并发上限、`listAvailableModels` 串行扫 provider、`PmStore.appendPmMessage` 每次重写全部历史分段。
4. **死代码与 P2 长跑稳态**：
   - V3 `dismissingReadTasks` 永远为空状态、`pm-engine` `otherActiveCodingCount` 死传参与 `needsConfirmation` 不可达分支、`ContextSignalInput` 未读字段、18 个死 CSS 类与 3 个未用 SVG 图标、`host/index.ts` 冗余序列化克隆；
   - `RuntimeHub` `api-session/removed` 遗漏多组 Map/Set 清理，20s SSE 心跳与全工作区治理巡检强耦合。

## 目标与方案
在严格保持既有功能行为、安全边界与对外兼容契约不变的前提下，分阶段完成：
1. **正确性与治理修复**：保护 `awaitingReport: true` 在岗记录并将已结算历史保留至 200 条；补齐 3 处多 QA 判定；复用 PM 换段创建函数保留 `modelLabel`；对齐提示词预算锚点并新增 `test:smoke` 与 30+ 并发回归测试。
2. **P0 宿主底座优化**：`validator.ts` 引入预编译 `TypeCompiler` 缓存；`PmStore` 实现按 `archiveId` 精准缓存更新与高频活跃时间戳的内存叠加 + 异步合并刷盘（保证读己所写及 sweep/退出前强制 flush）；`git-env.ts` 按 `PATH` 指纹记忆化缓存；`WorktreeOrchestrator` 增加全局 Git 并发信号量（上限 6）、读命令 inflight 去重、活跃/空闲分级 TTL 与单次主仓 status 复用；PM 提示词改用轻量任务查询、客户端封装单例共享 SSE；完工结算合并单次有界尾部事件读取并为附件/上下文引入有界读取与增量游标。
3. **P1 与 P2 优化及安全清理**：标题生成并发池（上限 3）与并行模型目录缓存；`PmStore` 增量单段写入；`TaskDrawer` O(N) 索引预计算、`StudioMainPanel` 紧凑工作区 selector、`PixelStudioCanvas` HoverRef 位移与视口裁剪、`PmTimelineMinimap` 节流布局读取；清理已确认零消费死代码与冗余克隆；补全 `api-session/removed` 清理并拆离 20s 心跳与 60s 治理巡检。
