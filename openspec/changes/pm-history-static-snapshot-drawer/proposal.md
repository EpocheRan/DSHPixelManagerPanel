# Change: 历史 PM 分段静态对话快照、彻底清理与离线回看抽屉

## Why

「项目状态 → 历史 PM 分段」当前只能显示插件动作日志拼出的摘要，且存在三类脏数据：
1. 真换段 `commitPmRotation` 只写 `summary` / `rolloverReason`，新段 `messages: []`，不存真实对话，回看无从谈起；
2. 动作伪切段（`appendPmMessage` 跨天 / 超长自动新建分段）凭空造出无真实会话轮换的「诡异动作 record」；
3. 存量迁移 `archiveOldPmSessions` 生成 `seg-legacy-*` 空壳分段。

老板已认可原型 `docs/prototypes/pm-history-snapshot-drawer-prototype.html`，要求按原型把该功能改造为「离线静态快照抽屉」：操作列统一「回看此段」、彻底移除「只读留存」、彻底删除空壳与动作 record、严禁动态挂载旧会话。

## What Changes

- **契约先行**：在 `src/contracts/office-panel.schema.ts` 新增 `PmSegmentSnapshotMessageSchema`（`id` / `role: 'user' | 'pm'` / `text` / `ts` / 可选 `clipped`）、`PmSegmentSnapshotMetaSchema` 与 `PmSegmentSnapshotSchema`，并给 `PmHistorySegmentSchema` 增加可选 `snapshot` 元信息。
- **快照文件布局（方案 B）**：`<segId>.json` 只保留元信息与有界预览，独立 `<segId>.messages.json` 承载静态快照体；状态表加载零负担，点开抽屉时才单次读盘，老分段无该文件即天然识别为空态。
- **真换段落盘完整对话**：`commitPmRotation` 接收当前 PM 会话真实事件日志提取出的用户消息与 PM 回复正文，一次性序列化为只读 JSON；快照内容边界为「仅用户消息与 agent 回复正文」，思考过程、工具调用、系统事件不采集不落盘不展示。
- **体积上限与截断**：单段快照硬上限 512 KB、单条正文上限 8 KB 字符；超限时按「保头 20% + 保尾 80%」预算保留并记录被截断条数，保留 `summary` / `rolloverReason`。
- **彻底清理**：空壳与动作 record 判定后 MUST 先把待删清单落盘成报告（segId、判定依据、文件路径），再从 `segments.json` 移除索引并物理删除 `<segId>.json` 与 `<segId>.messages.json`。
- **堵住写入源**：存量迁移不再生成空壳分段；`appendPmMessage` 不再自行新建分段（只向当前活跃段追加动作日志）；仅真换段写入新分段。
- **前端对齐原型**：表格列为 序号 / 时段 · 标题 / 摘要说明 / 操作，操作列统一只有「回看此段」；点击后自下而上滑出底部抽屉静态渲染快照，无快照显示摘要与明确空态；不挂载旧原生会话、不建 SSE；不恢复已删除的「历史分段只读回看」旧抽屉，不改动小地图橙色横杠点击行为。

## Impact

- Affected specs: `pm-session-governance`, `pixel-office-pm`
- Affected code:
  - `src/contracts/office-panel.schema.ts`
  - `src/storage/pm-store.ts`
  - `src/host/pm-session-governor.ts`
  - `src/host/pm-history-snapshot.ts`（新增）
  - `src/host/legacy-migration.ts`
  - `src/host/index.ts`
  - `src/client/status-record-table.ts`
  - `src/client/components/PmHistorySnapshotDrawer.ts`（新增）
  - `src/client/components/PmWorkbench.ts`
  - `src/client/components/StudioMainPanel.ts`
  - `src/client/api.ts`
  - `src/client/icons.ts`
  - `src/client/styles.ts`
  - `scripts/test-pm-history-snapshot.mjs`（新增）
  - `scripts/test-pm-history-segment-unification.mjs`
  - `package.json`
