# Change Proposal: fix-stale-archived-digest-suggestions

## 背景与实盘证据

在实盘工作区档案中发现已归档会话仍滞留在归档建议摘要卡（`archiveDigest.suggestedItems`）的两处漏洞：

1. `Kanghong--3e00633c/meta.json` 中 `session-efcfa63a-d62c-4933-8307-1cff18f673c6` 已在 `2026-12-30T05:15:58.107Z` 被用户手动归档（`sessionLifecycles.archivedAt` 非空且位于 DSH `workspace.json` 的 `archivedSessionIds` 中），但因归档发生于 `pruneSuggestedSessionFromDigest` 合入之前，仍残留于 `archiveDigest.suggestedItems` 中导致页面持续展示幽灵卡片。
2. `BMW-Insurance--b05b13e0/meta.json` 中 7 条建议归档条目里有 3 条已归档，同样持续滞留展示。

## 根因

1. **快照输出期透传磁盘原始对象**：`src/host/runtime-hub.ts` 构建 `leader.archiveDigest` 时直接透传 `bundle.meta.archiveDigest`，未结合 DSH 实时归档集 `this.archivedSessions`、`sessionLifecycles[sid]?.archivedAt`、工作区现存会话集与已忽略记录做实时投影过滤，也未在过滤后所有可见条目归零时收起输出态。
2. **后台清扫未对现存未关闭摘要执行空轮对账自愈**：`src/host/workspace-archive-governor.ts` 中 `sweepArchive` 仅在本轮新扫出 `visibleArchivedIds / suggestedIds / debtIds` 时才进入摘要合并流程；当本轮无新增候选时，对未关闭的 `existingDigest` 完全不校验、不剔除陈旧已归档/已忽略/在 DSH 中已不存在的建议或欠账条目，导致历史残留永不自愈。

## 目标与改动范围

- **快照实时过滤与启动水位同步**：`src/host/runtime-hub.ts`、`src/host/index.ts`
- **后台清扫与启动对账自愈 + 幂等归档清理**：`src/host/workspace-archive-governor.ts`、`src/storage/pm-store.ts`
- **隔离 `DSH_HOME` 自动化回归测试**：`scripts/test-archive-suggestion-persistence.mjs`
