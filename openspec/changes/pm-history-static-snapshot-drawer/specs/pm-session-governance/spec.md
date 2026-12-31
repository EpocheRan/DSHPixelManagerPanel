# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: PM 历史分段静态对话快照落盘
真换段 `PmStore.commitPmRotation` MUST 在切换前把当前 PM 会话的完整对话一次性落成静态只读快照。快照内容 MUST 仅含用户消息与 PM（agent）回复正文，思考过程、工具调用与系统事件 MUST NOT 采集、落盘或展示。快照 MUST 采用拆分文件布局：`<segId>.json` 仅保留元信息（`summary`、`rolloverReason`、快照元信息与有界预览），独立 `<segId>.messages.json` 承载快照体并通过 TypeBox 契约校验；读取快照 MUST 为按需单次读盘。

#### Scenario: 真换段把完整对话落成独立静态快照文件
- **WHEN** PM 因收工、高水位或压缩受阻触发真换段，且当前 PM 会话事件日志中含多条用户消息与 PM 回复正文
- **THEN** 被封存的旧段 `<segId>.json` 写入 `summary`、`rolloverReason` 与快照元信息（条数、体积、上限、起止时间、来源会话），同目录生成通过契约校验的 `<segId>.messages.json`，其中按时间顺序完整包含用户消息与 PM 回复正文；新开启的分段 `messages` 为空且不含上一段内容

#### Scenario: 老分段没有快照文件时按无快照处理
- **WHEN** 读取一个不存在 `<segId>.messages.json` 的历史分段，或快照文件损坏无法通过契约校验
- **THEN** 读取结果为空快照且不抛错，该分段被识别为「无快照 · 仅摘要」，其 `summary` 与 `rolloverReason` 仍可读取

### Requirement: 静态快照体积上限与保头尾截断
单段快照 MUST 设硬上限（默认 512 KB，按消息数组序列化 UTF-8 字节计）与单条正文上限（默认 8 KB 字符）。超限时 MUST 按「保头 20% + 保尾 80%」预算保留首尾消息，并在快照中记录原始条数、保留条数与被截断条数；超长单条正文 MUST 截到单条上限并标记为已截断。`summary` 与 `rolloverReason` MUST 始终保留。

#### Scenario: 快照超限时保头尾截断并记录被截断条数
- **WHEN** 当前 PM 会话对话序列化后超过单段体积上限，或单条正文超过单条上限
- **THEN** 快照保留头部约 20% 预算与尾部约 80% 预算的消息，中段被省略，`truncatedCount` 等于被省略条数且 `originalMessageCount` 等于截断前条数，序列化体积不超过上限；超长单条正文被截到单条上限并标记为已截断；`summary` 与 `rolloverReason` 不受影响

### Requirement: 历史分段空壳与动作伪切段彻底清理
系统 MUST 将「无关联真实会话 ID 且 `messages` 为空」「动作伪切段（跨天 / 长对话自动新建、非真实会话轮换产生）」「存量迁移生成的 `seg-legacy-*` 空壳」判定为空壳或动作 record（当前活跃段与已带静态快照的分段除外）。删除前 MUST 先把待删清单落盘成报告（每项含 segId、判定依据、文件路径），随后才从 `segments.json` 原子移除索引项并物理删除对应 `<segId>.json` 与 `<segId>.messages.json`，不留墓碑；被删伪切段的交接摘要 MUST 回填到紧邻的保留分段。

#### Scenario: 先落盘待删清单报告再彻底删除索引项与文件
- **WHEN** 某档案历史中存在无会话 ID 且消息为空的空壳、动作伪切段与 `seg-legacy-*` 空壳，宿主执行历史清理
- **THEN** 先在档案历史目录写入报告文件，逐条列出 segId、判定依据与文件路径；随后 `segments.json` 不再包含这些 segId，对应 `<segId>.json` 与 `<segId>.messages.json` 从磁盘物理删除；带真实会话与摘要的分段、当前活跃段与已带快照的分段保持不变；再次执行清理时无新增报告

### Requirement: 历史分段写入源防再生
存量迁移 MUST NOT 再生成空壳分段；`appendPmMessage` MUST 只向当前活跃段追加动作日志，MUST NOT 因跨天或长度自行新建分段；仅真换段 `commitPmRotation` 可写入新分段，且真换段 MUST 携带静态快照采集步骤。

#### Scenario: 三个写入源不再产生空壳或伪切段
- **WHEN** 存量迁移归档旧 PM 隐藏会话，且 PM 在同一会话内跨天并持续追加大量动作日志
- **THEN** 存量迁移不再向时间线插入任何 `seg-legacy-*` 分段；`appendPmMessage` 始终只追加到当前活跃段，分段数量不因跨天或长度增长；只有真换段才会新增分段

## MODIFIED Requirements

### Requirement: 历史 PM 分段单一权威视图、时间序与摘要严格对齐
系统 SHALL 将「项目状态 → 历史 PM 分段表格」与顶部历史分段提示条收敛为单一权威历史分段模型（仅取 `timeline` 中除当前活跃段外的已封存分段，不再合并非当前 `pmSessionHistory` 选项行），保证所有入口的数量、标题、摘要与归属口径完全一致。历史分段标题 MUST NOT 重复拼接日期前缀（如 `12/30 · 12/30 新时段`），同日同名分段 MUST 自动追加时段或原因消歧标识。`PmStore.commitPmRotation` 封存旧段时 MUST 将旧段摘要、换段原因与静态快照元信息严格写入被关闭的旧段自身而非新开段落；`appendPmMessage` MUST 只向当前活跃段追加动作日志且 MUST NOT 自行新建分段。工作台 MUST NOT 渲染已下线的「历史分段只读回看」抽屉（`data-pm-history-drawer`）及其触发按钮，右侧微缩时间轴保留橙色历史分段横杠展示与悬停预览，点击橙色横杠时不弹出旧回看抽屉且无报错。

#### Scenario: 表格、提示条与时间轴在混合逻辑切段与真实换段下数量标题摘要完全一致
- **WHEN** 某工作区历史中曾混有跨天逻辑切段与收工真实换段，清理后仅保留真实换段产生的已封存分段，且 `pmSessionHistory` 含未对应任何分段的旧会话
- **THEN** 「历史 PM 分段」表格行数、顶部提示条计数与右侧微缩时间轴橙色历史分段横杠数量完全一致且只统计已封存分段；表格按倒序（新→旧）展示，时间轴按真实时间升序展示；所有标题均无重复日期前缀且同日多段互不同名；同一分段在各入口中的标题与摘要完全一致

#### Scenario: 封存旧段摘要严格归属旧段且点击小地图橙色历史分段横杠不弹出已删除回看抽屉
- **WHEN** PM 经历收工自动换段，用户在右侧微缩时间轴悬停并点击橙色历史分段横杠
- **THEN** 被关闭的旧段持久化其自身摘要、换段原因与静态快照元信息，新开启段落不盗用上一段摘要；动作日志不再生成任何新分段；小地图橙色历史分段横杠与悬停预览正常保留，点击后不渲染任何「历史分段只读回看」抽屉且无运行时报错
