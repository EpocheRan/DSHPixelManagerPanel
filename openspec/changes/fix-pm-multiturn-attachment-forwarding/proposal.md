# Change Proposal: fix-pm-multiturn-attachment-forwarding

## 背景与问题

在 DSH 实际多轮 PM 对话中，用户常见的工作流是：

1. 第 1 轮向 PM 发送截图或文件附件（讨论问题、确认方案），PM 回复后该轮结束并写入 `turn/end`；
2. 第 2 轮（或第 3/4 轮）用户仅发纯文本指令（如「按刚才那张截图派个工位修一下」），PM 通过 `pixel_pm_studio` 派活（`dispatch_desk`、`followup_desk`、`start_quick_qa`、`promote_quick_qa`），参数 `forwardAttachments` 默认为 `true`。

此前 `src/host/attachment-forwarder.ts` 的 `extractCurrentTurnPmAttachments()` 仅截取最后一个 `turn/end` 之后的事件，导致跨轮无新附件时完全找不到上一轮或更早轮次用户上传的截图/文件，工位收到的 `user/message` 仅有文本而缺少附件。此外，复核发现还存在四类丢附件或边界缺口：

- `followupCodingSession` 触发高水位自动工位交接（`contextGovernor.executeWorkerHandoff`）时直接发送纯文本，未走附件透传管线；
- 插件热重载、Host 重启、PM 会话切段/轮换（`commitPmRotation`）或冷会话恢复后，仅查内存 `sessions.get(pmSessionId)` 无法取回历史段/冷会话中的最近用户附件批次；
- 对宿主文件型附件存储（`imageHostPath` / `fileHostPath`）缺少底层路径存在性、可读性与 DSH 受信任目录归属校验；
- 返回摘要 `forwardedAttachments` 缺少来源轮次/会话/偏移等溯源字段，不利于 UI 与日志核查复用了哪一轮的附件。

## 目标与方案

1. **多轮回溯与单批替换语义**：
   - `forwardAttachments !== false` 时，优先提取当前开放用户轮次的新附件；若当前轮为真实人类用户发起且无新附件，沿同一 PM 对话历史跨多轮逆序回溯，提取最近一次人类用户上传的单个附件批次并透传，统一覆盖 `dispatch_desk`、`followup_desk`（含自动工位交接）、`start_quick_qa` 与 `promote_quick_qa`。
   - 后续用户上传新附件时，以最新批次整体替换旧批次，绝不合并跨轮旧批次，亦不重复转发已过期旧批次。
   - 仅采信真实人类用户 `user/message`（`source.kind === 'user'` 且排除自动回传/自动续写/交接简报/工具结果/模型回复/注入上下文）；若当前开放轮次由系统自动回传或自动续写唤醒（无人类消息），严禁回溯并转发旧用户附件；`forwardAttachments: false` 严格纯文本；无任何历史附件时保持无附件行为、不编造。
2. **契约先行与跨重启/切段持久化（TypeBox）**：
   - 在 `src/contracts/office-panel.schema.ts` 新增 `PmAttachmentBatchSchema`、`ForwardedAttachmentSourceSchema`、`ForwardedAttachmentsSummarySchema`，向后兼容扩展 `PmMeta.pmAttachmentBatches`（按 `pmSessionId` 隔离持久化，单档案最多 8 项）与 `PmGovernanceState.rotationParents`（有向轮换血缘表）。
   - `RuntimeHub` 在监听到 PM 真实用户带附件消息时以 O(1) 幂等写入持久化批次；`commitPmRotation` 沿轮换血缘继承最新批次；冷会话回退 `sessionQuery.readSession` 与持久化批次；手动切换无关历史 PM 会话（`switchPmSession`）与多工作区之间严格隔离不串附件；实时读取采用尾部有界分段扫描避免 30+ 会话性能回退。
3. **路径安全与溯源可观测**：
   - 透传前校验 `attachmentId` 合法性；宿主提供 `imageHostPath` / `fileHostPath` 时核验真实路径存在、为常规可读文件且严格归属 DSH 受信任目录，缺失/不可读/越界按既有跳过策略清晰计数并附 `warning`，绝不编造。
   - `forwardedAttachments` 补充 `source`（`current_turn` / `prior_turn` / `prior_segment`）、`sourceSessionId`、`sourceTurn`、`sourceSeq` 与 `turnsAgo`，清晰记录实际复用的附件来源。
