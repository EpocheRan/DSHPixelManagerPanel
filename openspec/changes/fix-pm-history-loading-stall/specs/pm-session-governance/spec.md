# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 启动水合禁止全量读取所有会话历史
`RuntimeHub.hydrateLiveSessions()` MUST NOT 为标题水合遍历工作区注册表中的全部会话并调用 `sessionQuery.readTitleSnapshots(allIds)` 或等价的全量日志读取；会话标题 MUST 优先来自 `sessionController.list()` 返回的摘要与 `session/title` 事件，缺失时 SHALL 使用短会话 ID 兜底。插件启动与 hot reload 期间 MUST NOT 因标题水合打开任意冷会话的完整持久化日志。

#### Scenario: 多工作区冷会话不再阻塞宿主启动
- **WHEN** 工作区注册表登记了数百个跨工作区会话、其中绝大多数为未驻留的冷会话，插件启动或热重载触发 `hydrateLiveSessions()`
- **THEN** 插件仅调用一次会话列表读取并合并其摘要标题，不对冷会话执行完整会话日志读取；宿主事件循环在启动阶段不被全量历史解析占用，随后打开任意任务会话的历史首屏不会被插件启动风暴排队阻塞

### Requirement: 首屏快照读取缓存且 reconcile 异步化
`RuntimeHub.getSnapshot()` SHALL 使用脏标记复用最近一次已构建的快照；`scheduleBroadcast()` 与活动广播 MUST 标记脏，`buildSnapshot()` 完成后 MUST 清除脏标记。`GET /api/pixel-office-pm/snapshot` MUST NOT 同步等待 Worktree reconcile 或重复 `buildSnapshot()`；reconcile SHALL 以 TTL/inflight 去重方式后台执行并在发现已提交分支时异步广播。`buildSnapshot()` MUST NOT 调度周期性 reconcile 或同步 git 扫描。

#### Scenario: 面板首屏不再被强制 reconcile 阻塞
- **WHEN** 客户端首次 `GET /api/pixel-office-pm/snapshot`，或多个调用在 120ms 广播合并窗口内连续 `getSnapshot()`
- **THEN** 首屏立即返回已缓存/单次构建的快照，后台 reconcile 不阻塞响应且重复 `getSnapshot()` 返回同一引用；reconcile 发现已提交 Worktree 分支后再异步广播新快照

### Requirement: 快照构建复用 PM 档案缓存并保持低耗时
`PmStore` SHALL 为 `listAllMetas`、按归档读取元数据、历史分段时间线、偏好、受管文件、全局偏好与仓库白名单扫描提供带写失效（revision）的缓存；`saveMeta`、`writePrefOverrides`、`writeTimeline`、`writeManagedFile`、`saveGlobalPreferences` 等写入路径 MUST 同步使相关缓存失效。`RuntimeHub.buildSnapshot()` MUST 在每次广播中复用上述缓存，禁止对每个工作区重复全量读取全部 `meta.json` 与历史/受管文件；暖态构建耗时 MUST 在 10 个工作区的真实规模数据下保持在低毫秒级（回归基准阈值 `< 15ms`），任务分支存在 12 个文件变更时不得因变更统计进一步放大为同步事件循环阻塞。

#### Scenario: 十工作区与任务分支并发时快照不重复全量读盘
- **WHEN** 存在 10 个活跃工作区、13 个已登记 PM 归档以及一个含 12 个文件变更的 `pm/task-*` Worktree 工位，并且流式输出期间每 1.5s 触发一次 `notifyChanged()`
- **THEN** 每次 `buildSnapshot()` 复用已缓存的归档元数据/历史/受管文件与 Worktree 异步缓存，暖态单次耗时低于 15ms，不产生全量 `meta.json` 重复解析与同步 git 巡检；一次 PM 档案写入后的下一次快照能够立即反映最新内容

### Requirement: 任务标题刷新按事件驱动且不在快照中全量读取事件
`RuntimeHub.buildSnapshot()` MUST NOT 调度任务标题生成或调用 `refreshCurrentTaskTitle()`。标题生成 SHALL 由 `session/event` 的 `user/message` 事件文本与 seq 直接触发，并在读取任何会话事件之前完成「已有标题 / 已尝试 seq / 在途 seq」去重；仅当事件未携带可用文本时才允许有界读取。对同一会话同一用户消息 seq 的重试 MUST 受 attempted/inflight 保护，失败不得在后续每次快照中重复全量读取会话日志。

#### Scenario: 长会话运行期间不再每个快照全量读事件
- **WHEN** 一个已产生数百个事件、且尚未生成任务标题的工位会话正在运行，宿主持续收到活动事件并周期性构建快照
- **THEN** `buildSnapshot()` 不再调用该会话的 `readEvents()`；标题仅在新的 `user/message` 到达时最多尝试一次，且先命中缓存/attempted/inflight 判定，长会话不会因快照频率产生重复全量事件读取

### Requirement: 原生会话加载态可区分、可取消、可重试
`NativeSessionPane` SHALL 在 `sessions.retain()` 之后显式区分「连接/载入历史中」「已就绪」「超时」「失败」状态：等待 `ref.ready` 期间 MUST 展示插件侧加载态与已等待时长，并提供「全屏打开」逃生入口；超过等待阈值 SHALL 展示超时提示与「重试」按钮，`ref.ready` 拒绝或 `retain` 抛错 SHALL 展示可读错误与重试入口。重试 MUST 释放旧引用并重新 `retain`；超时后若底层 `ready` 最终解析成功，界面 MUST 自动切换到正常原生会话。只有 `ready` 后（或会话已就绪）才挂载 `SessionProvider`，避免 DSH `openState === 'loading'` 无超时「载入历史…」无限停留时用户无法操作。

#### Scenario: 历史打开缓慢或失败时用户可重试与全屏逃生
- **WHEN** 任务会话 `ref.ready` 在阈值内未解析、随后被拒绝或一直挂起
- **THEN** 面板显示带已等待时长的加载/超时/失败提示，提供「重试」和「全屏打开」按钮；点击重试释放旧引用并重新打开历史，点击全屏打开调用原生会话入口；若底层的延迟打开随后成功，面板自动进入正常原生对话视图

### Requirement: 已打开会话引用按 LRU 保活
`NativeSessionPane` SHALL 以默认上限 5、TTL 5 分钟的 LRU 池保留已就绪 session reference：卸载、切换会话或 `sessionId` 暂空时 MUST 优先入池而非立即 `release()`，切回同一会话时 MUST 复用而不再 `sessions.retain()`/冷打开历史；超时或 `ready` 拒绝的引用 MUST NOT 入池；TTL 到期 MUST 定时释放；超上限 MUST 淘汰最久未用引用；插件 disposer MUST 调用 `releaseRetainedSessionReferences()` 释放全部池内引用。

#### Scenario: PM 与工位往返切换不重复冷拉历史首帧
- **WHEN** 用户从任务工位切回 PM 再切回同一任务工位（两次切换间隔小于 5 分钟且池未超上限）
- **THEN** 卸载时已就绪引用进入 LRU 池而非被释放；切回时直接复用该引用并显示原生对话，不再次调用 `sessions.retain()`，也不重新传输/解析该会话的历史首帧

### Requirement: 客户端按摘要订阅并隔离原生对话重渲染
`StudioMainPanel` MUST 使用只包含任务渲染所需字段（会话身份、标题、运行/空白/来源/父子关系与状态标志）的等值选择器订阅会话列表与会话状态，MUST NOT 仅因无关会话的 `updatedAt` 活动心跳而重渲染整个面板；`NativeSessionPane` SHALL 以 memo 隔离不相干的父级更新，使任务/PM 会话已挂载的原生对话树不会因 SSE 快照或其它会话活动而整树重渲染。会话任务派生数据 MUST 不依赖 `updatedAt` 等纯活动字段触发 UI 更新。

#### Scenario: 流式活动心跳不触发原生对话整树重渲染
- **WHEN** 任意会话持续产生 `api-session/activity`（仅更新摘要 `updatedAt`）或 PM SSE 快照周期到达，而当前任务会话的标题、运行状态、Worktree 变更数等渲染字段未变化
- **THEN** `StudioMainPanel` 的会话/状态 selector 返回等值摘要，不触发面板重渲染；即便父级因其他原因重渲染，`NativeSessionPane` 的 memo 也保持已就绪的原生对话子树不重渲染

### Requirement: 性能回归验证覆盖大历史、任务分支与流式并发
仓库 MUST 提供可重复运行的性能基线与回归校验：覆盖真实 PM 数据规模的快照序列化/解析、长历史任务会话读取、12 文件变更任务分支的 git 状态扫描、以及会话活动心跳/保存快照并发；宿主快照测试 MUST 断言真实 10 工作区规模下暖态 `buildSnapshot()` 耗时低于阈值，客户端渲染测试 MUST 断言仅 `updatedAt` 变化不触发订阅者重渲染，NativeSessionPane 测试 MUST 覆盖加载/超时/重试/全屏兜底路径。

#### Scenario: 性能回归门禁可复现
- **WHEN** 执行宿主非阻塞快照测试、渲染性能测试与性能基线脚本
- **THEN** 大历史会话、任务分支与流式并发场景均输出可量化耗时并满足阈值；出现「启动全量读历史」「快照重复扫描档案」「仅 updatedAt 变化触发重渲染」或「加载态不可重试」回归时测试失败
