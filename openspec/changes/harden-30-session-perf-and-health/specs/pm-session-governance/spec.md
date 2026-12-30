# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 30+ 并发会话在岗追踪防驱逐与多 QA 一致性守卫
`PmStore` 维护 `dispatchedSessions` 时 MUST 永久保护全部 `awaitingReport === true` 的在岗记录不被时间截断驱逐，并仅对已结算记录按上限（不低于 200 条）做滚动裁剪，防止 30~50 并发场景下较早派发仍在运行的工位丢失自动回传。`RuntimeHub.markTaskRead`、`LegacySessionMigrator` 与 `StudioMainPanel` 在判断站立 Quick Q&A 会话时 MUST 同时覆盖 `quickQas[]` 数组与历史单数镜像 `quickQaSessionId`。

#### Scenario: 50+ 并发派发时较早派发的在岗工位不会被截断挤出
- **WHEN** 同一工作区先派发处于 `awaitingReport: true` 的长运行工位，随后连续派发并结算超过 50 个其他工位
- **THEN** 较早派发的在岗工位始终保留在 `dispatchedSessions` 中，待其结束时正常触发自动回传给 PM

#### Scenario: 多 QA 场景下第 2+ 个站立 QA 仍受已读拦截与迁移保护
- **WHEN** 工作区同时存在多个站立 Quick Q&A 会话（位于 `quickQas[]` 中）
- **THEN** `markTaskRead` 拒绝将任意站立 QA 误标为工位已读，且历史迁移器不会误归档任意活跃 QA

### Requirement: 宿主高频存储异步合并与预编译契约校验
`assertValidContract` SHALL 使用预编译的 TypeBox 校验器缓存替代每次解释执行 `Value.Check`。`PmStore` 对高频活动时间戳写入（工作轮次 `lastUserMessageAt` 与会话 `lastTouchedAt`）SHALL 采用内存叠加视图与异步合并刷盘（消除热路径 `Atomics.wait` 与全工作区 `STORE_CACHE_EPOCH` 失效），同时 MUST 保证进程内读己所写一致性，并在归档巡检、迁移备份与宿主销毁前强制落盘。

#### Scenario: 高频活跃心跳写入不清空全工作区缓存且保证读己所写
- **WHEN** 30 个会话在短时间内连续触发 `api-session/activity` 更新活跃时间戳
- **THEN** 内存读立即反映最新时间戳，归档巡检前强制刷盘落盘，且不触发全工作区 `meta.json` 重复反序列化与全量校验

### Requirement: Git 后台并发信号量与环境缓存及有界日志结算
`WorktreeOrchestrator` MUST 通过全局并发信号量限制后台同时运行的 `git` 子进程数量（上限不高于 6）并对相同只读查询做 inflight 去重；`buildGitSubprocessEnv` SHALL 按 `PATH` 与运行环境指纹记忆化缓存结果，避免每次拉起 `git` 同步遍历全 `PATH` 检查文件存在。`RuntimeHub` 在回合结算时 SHALL 复用单次有界尾部事件读取完成交付物提取与自动回传，避免连续两次无界 `readEvents()` 扫描。

#### Scenario: 30 个 Worktree 同时过期刷新时后台 Git 并发受控且环境构建命中缓存
- **WHEN** 30 个活跃 Worktree 会话同时触发后台异步状态刷新
- **THEN** 同一时刻运行的 `git` 子进程总数不超过信号量上限，且 `buildGitSubprocessEnv` 重复调用零重复文件系统扫描

#### Scenario: 完工结算复用单次有界尾部事件读取并清理移除会话状态
- **WHEN** 长日志工位完成回合触发结算，以及会话被移除触发 `api-session/removed`
- **THEN** 结算链路至多触发一次有界尾部事件读取即可同时完成交付提取与自动回传，会话移除时彻底清理 RuntimeHub 与 ContextGovernor 中的 per-session Map/Set 条目
