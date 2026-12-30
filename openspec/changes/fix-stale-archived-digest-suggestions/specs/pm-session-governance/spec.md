# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 归档建议摘要卡快照实时过滤与后台对账自愈
Host 在生成 `leader.archiveDigest` 快照及执行 `sweepArchive` 时，SHALL 按 DSH 实时归档集、`sessionLifecycles.archivedAt`、工作区现存会话集与已忽略记录剔除失效的建议项与已归档欠账项；可见条目归零时快照 MUST 收起不展示幽灵卡片，清扫 MUST 落盘并写入 `dismissedAt` 且广播变更；手动「归档」/「全部归档」遇陈旧已归档项 MUST 幂等移出不报错。

#### Scenario: 全量或部分已归档陈旧建议在快照期实时过滤，且无新扫出条目时后台/启动清扫自动自愈落盘
- **WHEN** 磁盘 `meta.json` 存在未关闭的 `archiveDigest`，其中全部建议条目（如 `Kanghong` 场景）或部分建议条目（如 `BMW-Insurance` 场景）已在 DSH `workspace.json` 实时归档集归档（无论 `sessionLifecycles[sid].archivedAt` 是否已写入）、已被忽略或已在 DSH 中不存在，且随后执行快照输出与本轮未扫出任何新候选的 `sweepArchive`
- **THEN** 快照输出的 `leader.archiveDigest` 立即剔除全部已归档/已忽略/不存在条目：全量失效时输出态自动收起（`dismissedAt` 非空、零可见条目，前端不展示幽灵卡片），部分失效时仅保留真正未归档条目；`sweepArchive` 即使未扫出新候选也主动落盘清理 `meta.json` 中的陈旧建议与已归档欠账，并在全部可见条目归零时写入 `dismissedAt` 且通知 `onDigestOrArchiveChanged`

#### Scenario: 手动触发单条「归档」或「全部归档」遇到已归档陈旧条目时幂等清理不报异常
- **WHEN** 用户对已归档（仅存在于 DSH 实时归档集或 `sessionLifecycles.archivedAt` 非空）或已在 DSH 中消失的陈旧建议条目执行 `archiveSuggestedSession` 或 `archiveAllSuggestedSessions`
- **THEN** 两条链路均幂等将其从 `archiveDigest` 中移除并视剩余可见条目决定是否自动收起 `dismissedAt`，不重复调用失败路径、不抛出异常，并保留其余未归档或带安全欠账的合法条目
