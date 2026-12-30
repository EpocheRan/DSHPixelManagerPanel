# Change: Persist Auto-Archive Receipt Dismissal & Add Re-enable / History Restore

## Why

在 PM 对话工作台顶部，当 `WorkspaceArchiveGovernor.sweepArchive` 按开工轮次、空壳清理或使命结束（`merged` / `handed_off` / `qa_done` 满 30 分钟无互动）自动软归档旧会话时，会生成并展示「已自动收纳 N 个旧会话进归档」回执卡（`.pm-studio-digest-card`）。尽管上一单（`persist-archive-suggestion-dismissal`）已彻底修复「建议归档」条目反复弹出，但自动收纳回执卡在用户点击「知道了」后仍会反复重现，根因如下：

1. **「知道了」仅关闭当前快照，未持久化关闭「自动收纳回执提示」偏好**：`PmStore.dismissArchiveDigest` 仅在当前 `meta.archiveDigest` 写入 `dismissedAt` 并持久化 `suggestedSessionIds`，对包含 `archivedItems` 的自动收纳回执没有任何持久关闭标记。
2. **后台 60 秒清扫周期在每批新自动收纳时重建 `dismissedAt: null` 的摘要卡**：`src/host/index.ts` 每 60 秒执行 `sweepArchive`；每当新一个已合并工位或完结的 Quick QA 满足 30 分钟未互动被自动归档时，`sweepArchive` 见到前一张摘要已被关闭（`existingDigest.dismissedAt !== null`），便以 `dismissedAt: null` 写入全新的 `archiveDigest`，导致「已自动收纳 N 个旧会话进归档」再次弹出。
3. **缺少独立开关与静默历史恢复入口**：一旦压制顶部弹卡，用户仍需要能在「设置 → 虚拟工作室」随时重新开启提示，并在「项目状态 → 最近自动归档」查看最近被后台自动收纳的会话并一键「恢复」。

## What Changes

- **持久化「自动收纳回执提示」开关与历史兼容**：在 `PmPreferencesSchema` 新增 `autoArchiveDigestNotice?: 'show' | 'hide'`（默认 `'show'`），在 `PmMetaSchema` 新增 `autoArchiveDigestDismissedAt` 与有界滚动列表 `recentAutoArchivedItems`（同步暴露至 `PmLeaderSchema` 并在 `mergeArchivePair` 中合并保留）。当用户点击包含 `archivedItems` 的摘要卡「知道了」时，在归档锁内同时落盘 `global-preferences.json` 的 `autoArchiveDigestNotice: 'hide'` 与 `meta.json` 的 `autoArchiveDigestDismissedAt` / `archiveDigest.dismissedAt`；对于升级前已在旧版 `meta.json` 点击过「知道了」的自动收纳回执，自动识别为已关闭状态，升级后不再补弹。
- **静默后台自动归档与跨工作区/跨批次防重弹**：`WorkspaceArchiveGovernor.sweepArchive` 与 `LegacySessionMigrator.runMigration` 在 `isAutoArchiveDigestSuppressed` 为真时仍照常安全执行自动软归档（严守受保护会话与 6 类安全欠账）并记录 `recentAutoArchivedItems`，但不再将 `archivedItems` 写入可见弹卡（若同批次无新的未忽略建议项或欠账，则不生成或覆写可见 `archiveDigest`）；前端 `PmWorkbench` 同步做兜底过滤，确保切换至此前已生成旧自动收纳回执的其他工作区也不会重弹。仅包含建议项的「知道了」不会误关闭自动收纳回执提示，建议项持久忽略逻辑保持完整不变。
- **「恢复」按钮加固与归档历史/设置入口**：`restoreArchivedSession` 纳入归档互斥锁，恢复成功后同步清理 `archiveDigest.archivedItems`（清空时自动收敛 `dismissedAt` 防僵尸卡）与 `recentAutoArchivedItems`，并在 `workspace/session-unarchiving` 钩子中同步清理；「设置 → 虚拟工作室 → 旧会话下桌与自动归档」新增「自动收纳回执提示（显示 / 隐藏）」控制项，「项目状态」新增可折叠「最近自动归档」区支持随时查看、一键「恢复」及「重新开启提示」。

## Impact

- Affected specs: `pm-session-governance`
- Affected code:
  - `src/contracts/office-panel.schema.ts`
  - `src/storage/pm-store.ts`
  - `src/host/workspace-archive-governor.ts`
  - `src/host/legacy-migration.ts`
  - `src/host/runtime-hub.ts`
  - `src/host/index.ts`
  - `src/client/components/PixelSettingsSection.ts`
  - `src/client/components/PmWorkbench.ts`
  - `src/client/components/StudioMainPanel.ts`
  - `scripts/test-auto-archive-receipt-persistence.mjs`
  - `package.json`
