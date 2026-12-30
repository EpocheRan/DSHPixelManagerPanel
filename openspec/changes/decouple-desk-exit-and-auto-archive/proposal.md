# Change: 拆分解耦画布小人离场、单会话自动归档与 PM 换段作息，并修复外部合并漏归档

## Why

在高频连续与 PM 对话的真实工作流中，现有归档机制与设置页面暴露出三个明显问题：

1. **外部/对账合并漏标 `missionEnded: 'merged'`**：`archiveGovernor.markMissionEnded(..., 'merged')` 仅在插件内置合并入口（`auto_green` 与 `POST /worktree/merge`）触发；当分支经工位/人工通过 Git CLI 直接合入主分支，并由 `WorktreeOrchestrator.reconcileCommittedWorktrees` 或 `WorktreeGC` 对账同步为 `status: 'merged'` 或清理 Worktree 时，从未回写 `missionEnded: 'merged'`，且 `sweepArchive` 未对已有 `readyWorktrees.status === 'merged'` 的会话兜底对齐，导致大量已合并工位滞留侧栏。
2. **连续对话期间普通完结 PM 工位死等「停聊 5 小时开新一轮」**：无分支合并的 PM 工位（设计报告、调研审计、主目录任务、跨轮恢复复盘等）在同轮内永不自动归档，用户连续和 PM 工作 6~10 小时不间断时，已完结无欠账会话持续堆积导致侧栏爆炸。
3. **设置页面将三件不同职责的事混为一谈**：「旧会话下桌与自动归档」同时混放了画布小人下桌时长（`deskIdleOffMinutes`）、侧栏自动归档开关与延迟（`archivePolicy` / `roundSweepGraceMinutes`）以及全工作区停聊换轮时长（`workRoundGapHours`），而「上班作息」又独立悬浮且文案暗示会阻断普通归档，导致用户无法直观理解各自作用范围。

## What Changes

- **单会话完结超期自动归档（不再被 5 小时断档卡死）**：在 `WorkspaceArchiveGovernor.sweepArchive` 中，当 `archivePolicy === 'rounds'` 时，对任意 **PM 派出、已完成、已收悉且无 6 类安全欠账** 的会话，均按单条会话的最后活跃时间独立计时，闲置满 `roundSweepGraceMinutes`（默认 30 分钟，支持 15 / 30 / 60 / 120 分钟）即自动软归档，不受是否持续跟 PM 对话或休息日限制；用户手开会话仍绝不自动归档（仅在开启新一轮时给出建议），6 类欠账与受保护 PM 会话保持严格硬锁。
- **修复外部合并/对账/GC/结算前自合并漏标 `missionEnded: 'merged'`**：
  - `WorktreeOrchestrator` 增加外部合并回调 `setExternalMergeHandler`，在 `reconcileCommittedWorktrees` 与 `WorktreeGC` 识别外部已合并并同步卡片/清理 Worktree 时回调补标 `archiveGovernor.markMissionEnded(..., 'merged')`；
  - `RuntimeHub` 工位结算时若检测到所绑分支已直接合入主分支亦补标 `merged`；
  - `WorkspaceArchiveGovernor.sweepArchive` 兜底识别 `meta.readyWorktrees` 中已有 `status === 'merged'` 的对应会话按使命结束归档。
- **支持画布小人「立即撤下（0 分钟）」与归档自动联动退场**：`PmPreferencesSchema.deskIdleOffMinutes` 下限扩展至 `0`（0 = 立即撤下，默认仍为 20）；已归档会话自动从画布撤下不留残影。
- **设置页面彻底拆分为清晰独立板块**：
  - 独立「**虚拟工作室 · 小人离场**」（`data-pref-group="desk"`）：仅管理工位小人停留时长（含「立即撤下」）。
  - 独立「**左侧栏 · 旧会话自动归档**」（`data-pref-group="archive"`）：仅管理自动归档开关、完结后多久自动归档（15/30/60/120 分钟）与自动收纳回执提示。
  - 将「离岗多久算收工换段」（原「多久没消息算新一轮」，`workRoundGapHours`）及「上班作息排班」（`workDays` / `workStartHour` / `workEndHour`）归入「**PM 自身行为**」（`data-pref-group="pm"`），专职服务 PM 收工换段与休息日手开旧会话建议停表。

## Impact

- Affected specs: `pm-session-governance`
- Affected code:
  - `src/contracts/office-panel.schema.ts`
  - `src/storage/pm-store.ts`
  - `src/host/workspace-archive-governor.ts`
  - `src/host/worktree-orchestrator.ts`
  - `src/host/runtime-hub.ts`
  - `src/host/index.ts`
  - `src/client/task-synthesis.ts`
  - `src/client/components/PixelSettingsSection.ts`
  - `scripts/test-session-archive-v4.mjs`
  - `scripts/test-decoupled-auto-archive.mjs`
  - `package.json`
