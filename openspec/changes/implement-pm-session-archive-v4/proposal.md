# Change: 会话管理方案 v4（DSH 管压缩 · 插件管换新 · 开工轮次管归档）

## Why
按 `docs/reports/pm-session-archive-design-2026-12-30.html`（v4）拍板结论，彻底修复当前会话治理的 9 项缺口（`G-01 ~ G-09`）：
1. 插件不再主动调用 `compactNow` 与 DSH 自带 `compactIfNeeded` 重复压缩；压缩次数改由会话日志读取，重启不丢。
2. PM 主会话独立纳入 `PmSessionGovernor`，仅在「收工 5 小时 / 压过仍 >=80% / >=90% 且压不动」三种条件触发原子 CAS 换段，并在换段期间串行转投在途工位回传。
3. 工位换新仅在「DSH 已压过 >=1 次且水位 >=80%」且 PM 派续接时先开「标题（续）」并经 `worktrees.enter` 继承原分支与未提交改动，交接单写真实 `git status` / `diff --stat`；无人续聊零额外 Token，原生窗口直聊不拦截并在工位卡提供一键「建议开（续）」。
4. 下桌与归档按「开工轮次」引擎（`WorkspaceArchiveGovernor`）运行：收悉后 20 分钟下桌、连续 5 小时无用户消息后下次开口开启新一轮、满 30 分钟归档本轮未碰的 PM 派出旧会话；6 类欠账永不自动收且接入 DSH 原生 `workspace/session-activity` / `workspace/session-unarchiving` / `workspace/session-archived` 钩子；用户手开会话只列建议绝不自动收。
5. 首次启用自动执行幂等存量迁移（体检 → 备份 → 按「空壳 → 工位 → 旧 PM」顺序软归档 → 回执与开工摘要卡），支持单条恢复与一键整体回滚；撤下顶部 PM 手动切换芯片条，改用连续流切段分割线与项目状态折叠区。

## What Changes
- **契约与存储**：在 `office-panel.schema.ts` 新增 `PmGovernanceStateSchema`、`WorkRoundStateSchema`、`WorkspaceSessionLifecycleSchema`、`ArchiveDigestSchema`，`archivePolicy` 收敛为 `'rounds' | 'manual'`（旧 `'on_read' | '3d'` 自动迁移为 `'rounds'`），新增 `dispatchedSessionIds` 与 `archivedPmSessions` 持久化登记，合并归档时扣除 `archivedPmSessions` 防止复活。
- **上下文与换新引擎**：重构 `ContextGovernor` 删除全部 `compactNow` 调用，新增基于会话日志的压缩次数/有效轮数/报错死循环分析与 4 步「标题（续）」真交接单执行器；新增 `PmSessionGovernor` 实现 3 条件原子 CAS 换段、2m/10m/30m 失败退避与 30s 延迟释放旧活体。
- **开工轮次与原生钩子**：新增 `WorkspaceArchiveGovernor` 实现 3 条规则 + 6 类欠账锁 + 使命结束（已合并/已接棒）30 分钟收纳 + DSH 原生 `workspace/session-activity`、`workspace/session-unarchiving`、`workspace/session-archived` 钩子。
- **存量迁移与前端体验**：新增 `LegacySessionMigrator`（体检/备份/执行/回执/一键回滚）；前端上线开工摘要卡（`ArchiveDigest`）、切段分割线与状态页「历史 PM 分段」折叠区、撤下顶部手切芯片条、工位页新增「建议开（续）」按钮。

## Impact
- Affected specs: `pm-session-governance`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/storage/pm-store.ts`, `src/host/context-governor.ts`, `src/host/pm-session-governor.ts`, `src/host/workspace-archive-governor.ts`, `src/host/legacy-migration.ts`, `src/host/pm-engine.ts`, `src/host/runtime-hub.ts`, `src/host/index.ts`, `src/client/api.ts`, `src/client/task-synthesis.ts`, `src/client/components/PmWorkbench.ts`, `src/client/components/StudioMainPanel.ts`, `src/client/styles.ts`
