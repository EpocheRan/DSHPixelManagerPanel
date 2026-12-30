# Change: Persist Archive Suggestion Dismissal & Harden Suggested Session Archiving

## Why

在 PM 对话工作台顶部，当存量迁移或开工轮次扫描识别到未归档的用户手开旧会话（或 `archivePolicy: 'manual'` 下的旧会话）时，会展示「有 N 个旧会话建议归档」摘要卡（`.pm-studio-digest-card`）。用户点击「知道了」关闭后，该卡片仍会反复重新弹出，根因如下：

1. **忽略态未按会话持久化**：`PmStore.dismissArchiveDigest` 仅在当前 `meta.archiveDigest` 对象上写入 `dismissedAt`，从未持久化记录用户已忽略哪些候选 `sessionId`；当新开工轮次满 30 分钟触发 `WorkspaceArchiveGovernor.sweepArchive`，或同轮/后续自动归档覆写 `archiveDigest` 后，同一批手开旧会话会被重新扫出并以 `dismissedAt: null` 生成新摘要卡反复弹出。
2. **并发与历史兼容缺失**：`/archive/dismiss-digest` 未与 `sweepArchive` 共享归档互斥锁，且旧版磁盘 `meta.json` 中已带有 `archiveDigest.dismissedAt` 的候选集合在下一轮清扫前未被迁移沉淀，导致升级后仍可能复活。
3. **「建议收」保护校验、失败反馈与计数清理不完整**：`archiveSuggestedSession` 未校验受保护会话（当前/历史 PM 会话、活跃 Quick QA）及 6 类安全欠账（运行中、待审批、报错、未合并/脏 Worktree、置顶、未收悉），异常原因被吞掉；归档成功后将手动采纳项搬入 `archivedItems` 导致标题跳变为「已自动收纳 1 个」且全部处理后残留僵尸卡片；外部侧栏手动归档亦未同步剔除摘要卡里的陈旧建议项。

## What Changes

- **按规范 `sessionId` 持久化忽略态**：在 TypeBox 契约 `PmMetaSchema` 新增可选 `dismissedArchiveSuggestionIds`、在 `WorkspaceSessionLifecycleSchema` 新增可选 `suggestionDismissedAt`，所有持久化写入均落盘至工作区 `meta.json`（并在档案合并 `mergeArchivePair` 时做并集保留）。
- **「知道了」彻底关闭且跨轮次不复活**：`dismissArchiveDigest` 在归档互斥锁内执行，将当前摘要卡内所有候选规范 `sessionId` 持久化记入 `dismissedArchiveSuggestionIds`（并同步已有生命周期记录的 `suggestionDismissedAt`）同时写入 `archiveDigest.dismissedAt`；`sweepArchive` 与 `LegacySessionMigrator.diagnose` 严格跳过已忽略候选，并在覆写旧已关闭摘要前自动沉淀历史 `archiveDigest.dismissedAt` 中的旧候选以兼容旧版档案数据。仅当确实出现新的、未被忽略的旧会话时才再次提示。
- **「建议收」安全归档、精准计数与显式失败提示**：`archiveSuggestedSession` 在归档互斥锁内校验受保护会话与 6 类安全欠账，通过真实 `workspaceRegistry.archiveSession` 软归档并持久化 `archivedAt`/`archivedBy: 'user'`，成功后就地移出 `suggestedItems`/`suggestedSessionIds`（不污染 `archivedItems`），当所有分段为空且无迁移回滚入口时自动关闭摘要卡不留僵尸横幅；若因保护条件或底层服务失败，返回具体原因并在卡片内展示可见错误提示，保持该条目可重试、不假成功。同步在 `workspace/session-archived` 钩子中移除已外部归档的陈旧建议项。
- **双主题协调与回归验证**：使用 DSH 语义主题变量与 `color-mix` 完善 `.pm-studio-digest-card` 及卡片内错误提示在暗/亮双主题下的可读性；新增覆盖单元、Host 持久化、多轮/重启/切工作区/PM 轮换及真实无头浏览器交互的回归测试。

## Impact

- Affected specs: `pm-session-governance`
- Affected code:
  - `src/contracts/office-panel.schema.ts`
  - `src/storage/pm-store.ts`
  - `src/host/workspace-archive-governor.ts`
  - `src/host/legacy-migration.ts`
  - `src/host/index.ts`
  - `src/client/api.ts`
  - `src/client/components/PmWorkbench.ts`
  - `src/client/components/StudioMainPanel.ts`
  - `src/client/styles.ts`
  - `scripts/test-archive-suggestion-persistence.mjs`
  - `package.json`
