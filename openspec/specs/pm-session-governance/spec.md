# pm-session-governance Specification

## Purpose

定义 PM Leader 对工作区一级会话生命周期、上下文水位治理、并行需求 Git Worktree 隔离与合并权限边界、PM 自身会话隐身自治及双层活项目状态画布的核心行为契约。

## Requirements

### Requirement: 工作区一级会话调度与上下文生命周期治理
PM SHALL 将开发任务落地为工作区一级会话（而非嵌套在 PM 下的子会话），根据语义关联决定复用历史会话或新建会话；当工作区会话过多或完结超期时 PM SHALL 执行归档；当会话上下文达到预设软阈值（默认 80%）时，PM MUST 在「原地 Compact 续跑」与「摘要交接开新会话并归档旧会话」之间进行决策，且后者 MUST 保留旧会话为只读归档而不得物理删除。

#### Scenario: 关联需求复用已有工作区会话
- **WHEN** 用户向 PM 提出的新需求与当前工作区内某活跃一级会话处于同一条连续研发链路
- **THEN** PM 将该需求路由至已有工作区会话继续推进，而不重复创建新会话或嵌套子会话

#### Scenario: 上下文高水位触发摘要交接并保留只读归档
- **WHEN** 某工作区会话上下文达到软阈值且上一阶段已收敛或积累了大量排障噪音
- **THEN** PM 生成结构化交接摘要创建新工作区一级会话承接后续执行，并将旧会话标记为只读归档以供随时回溯

### Requirement: 并行需求 Worktree 隔离与三级自治合并权限
同一工作区并行推进编码任务时，系统 SHALL 统一判定「存在其他在岗工位」（计入除目标自身外所有可见的 `running`、`confirm`、`done` 待查阅及 `error` 工位），并在新建工位（`dispatch_desk`）与续接工位（`followup_desk`）保持一致隔离保证：策略为 `worktree` 时 MUST 先绑定独立 Git Worktree 再发编码指令（已有则复用）；策略为 `shared` 时 MUST 不误建 Worktree；策略为 `ask` 且未显式确认时 MUST 阻断待确认；所有需隔离路径 MUST 严格 fail-closed，申请失败绝不降级主工作区并返回明确原因与可操作建议；高风险写主分支操作 MUST 上浮由用户拍板，禁止静默强行合并。

#### Scenario: 多需求并行自动创建 Worktree 并在合并前请求拍板
- **WHEN** 用户向同一 PM 同时下达 3 个可能修改共享模块的并行需求
- **THEN** PM 自动为并行会话分配独立 Git Worktree 执行开发，在任务完成后将合并请求上浮至「待确认」待用户批准后再合并与清理 Worktree

#### Scenario: 存在 done 待查阅工位时新派任务强制隔离
- **WHEN** 某工作区隔离策略为 `worktree`，存在已完成但仍处于「待你查阅」（`done`）状态的工位，PM 执行 `dispatch_desk`
- **THEN** 系统判定存在其他在岗工位，先为新会话创建独立 Git Worktree 后再发送编码指令，绝不直接在主工作区启动

#### Scenario: 存在其他在岗工位时 followup 无 Worktree 会话先补建隔离
- **WHEN** 某工作区隔离策略为 `worktree` 且存在其他在岗工位，PM 对无 Worktree 的已有会话执行 `followup_desk`
- **THEN** 系统在追加编码指令前先为目标会话创建并绑定独立 Worktree，成功后再发提示；目标已有 Worktree 则直接复用

#### Scenario: Worktree 创建失败时 fail-closed 禁止降级主工作区
- **WHEN** 需要 Worktree 隔离但底层创建失败（如仓库无初始提交、非 Git 仓库或服务不可用）
- **THEN** 系统 fail-closed 阻断派发或续接，绝不向主工作区发送编码指令，清理未使用的临时空白会话，并返回明确原因与可操作建议

#### Scenario: 隔离策略为 shared 时不误建 Worktree
- **WHEN** 某工作区隔离策略为 `shared` 且存在其他在岗工位，PM 执行 `dispatch_desk` 或 `followup_desk`
- **THEN** 系统保留用户显式共享语义，不触发 Worktree 创建而直接在主工作区执行

#### Scenario: 隔离策略为 ask 且未确认时阻断等待用户拍板
- **WHEN** 某工作区隔离策略为 `ask` 且存在其他在岗工位，PM 未传入本次显式隔离模式即派发或续接任务
- **THEN** 系统阻断派发并返回 `needsConfirmation`，不静默落入主工作区亦不静默强建 Worktree，直至用户明确选择 `worktree` 或 `shared`

### Requirement: Worktree 本地建仓兼容、已合并续接与工位可观测兜底
当 DSH 原生 `worktrees.create` 因宿主环境缺少 `node` 可执行文件或 Windows `.cmd` 启动限制失败时，Host SHALL 在校验 Git 仓库与 `HEAD` 有效后本地执行 `git worktree add` 并通过 `worktrees.enter`（或 `workingDirectory.set`）绑定隔离目录，任一步失败即回滚并保持 fail-closed；旧会话仅在原 Worktree 未合并且目录仍存在时复用，若已合并或已清理则 MUST 先退出旧目录再新建独立 Worktree；`RuntimeHub` MUST 同步监听 `agent/status` 与 `worktrees.sessionState` 失败状态，严禁已派发会话因空白挂起而从侧边栏与工位静默消失。

#### Scenario: Windows 缺少全局 node 时通过本地建 Worktree 并 enter 正常启动新工位
- **WHEN** 某工作区并行策略为 `worktree` 且存在其他在岗工位，DSH 原生 `worktrees.create` 因环境缺少 `node` 可执行文件或 `.cmd` 启动限制报错，而目标仓库具备有效 `HEAD` 提交
- **THEN** Host 在 `.agents/worktrees` 下本地执行 `git worktree add` 创建隔离分支与目录并通过 `worktrees.enter` 绑定该会话，随后正常启动首轮任务，使新会话在 DSH 侧边栏与工作室工位同步可见

#### Scenario: 旧会话关联的 Worktree 已合并后再次并行续接自动新建 Worktree
- **WHEN** 某旧会话之前绑定的 Worktree 分支已合并回主分支（或目录已被清理），且工作区存在其他在岗工位、隔离策略为 `worktree`，PM 对该旧会话执行 `followup_desk`
- **THEN** 系统判定旧 Worktree 已不可复用，为该旧会话创建并切入新的独立 Git Worktree 后再追加指令；若旧 Worktree 尚未合并且目录有效则直接复用

#### Scenario: 底层 Worktree 创建失败挂起时工位显式报错而非隐身
- **WHEN** 某工作区会话在 DSH `worktrees.sessionState` 中存在未恢复的 Worktree 创建失败挂起状态
- **THEN** 工作室快照将其显式上浮为 `error` 状态工位并携带失败原因，不使其因 `blank` 或未进入 `running` 而从工位与抽屉静默消失

#### Scenario: 重启丢失 Worktree 绑定后已提交的 PM 隔离分支仍自动恢复待合并验收卡
- **WHEN** 宿主重启或会话投影失配导致某个已在 `.agents/worktrees/pm/` 内完成干净提交且领先主分支的 `pm/*` 分支未被 `inspectSessionWorktree` 命中
- **THEN** `WorktreeOrchestrator` 基于真实 Git 工作树与 `git merge-tree` 预检自动补登或刷新其 `pending` 验收卡至 `readyWorktrees`（空分支与未提交脏工作树不误登，已合并/已保留分支不复活），使 PM 对话展示真实的「合并到 main」请求卡片

### Requirement: PM 自身会话隐身自治与无缝连续历史流
用户与 PM 的对话会话 MUST NOT 出现在 DSH 原生左侧边栏的普通开发会话树中；PM 底层 SHALL 按时间间隔与上下文水位静默轮换会话以控制成本，但表层 MUST 对用户呈现为一条可无限向上滚动的连续历史对话流（禁止要求用户通过下拉框手动切换或新建 PM 会话）；每次后台切段 MUST 在流内插入低调可展开摘要的衔接分割线，历史定位 SHALL 采用 DSH 同款右侧悬浮微缩条（一杠一杠，悬停展开节点列表、点击平滑滚动定位）而不占用顶部垂直空间；PM 自身会话 SHALL 专职管理态对话，需读取源码但不改文件的只读调研问答 SHALL 每次创建独立的新工作区只读会话（并挂载最新会话于桌旁站立小人），且所有由 PM 派发的只读调研与工位编码会话在完成后 MUST 自动将最终结论回流至 PM 会话。

#### Scenario: 通过对话流右侧悬浮微缩条快速定位历史原话
- **WHEN** 用户将鼠标悬停于 PM 对话流右侧的一杠一杠微缩定位条并点击某历史节点
- **THEN** 界面平滑滚动至对应日期的历史原话并短暂高亮，顶部区域保持纯净无额外横排跳转栏

### Requirement: PM 对话右侧快速跳转微缩条全宽度可见与自适应
PM 对话右侧悬浮微缩时间轴（一杠一杠）MUST 在当前插件常用窗口宽度（约 `700~800px`）及更窄/更宽常见视口下稳定可见且可操作；工作台右栏宽度 MUST 随容器自动收敛以防溢出裁切；空间紧张时 SHALL 切换紧凑右侧 gutter 轨道与自适应弹层宽度并避开底部输入框与任务抽屉，绝不得因容器宽度阈值直接隐藏；轨道 MUST 支持悬停展开节点列表（含日期/摘要）、点击平滑滚动并短暂高亮、当前可见段指示及消息/切段更新后同步刷新，同时过滤隐藏的内部自动回传载荷且不干扰普通工位与 DSH 原生会话。

#### Scenario: 窄窗与当前窗口宽度下右侧微缩定位条稳定可见不裁切
- **WHEN** 用户在约 `700~800px` 插件窗口及更窄或更宽的常见视口宽度下打开 PM 对话（含多轮消息或历史切段）
- **THEN** 工作台右栏宽度自动收敛不向右溢出裁切，右侧一杠一杠微缩条在消息可视区垂直居中且避开底部原生输入框与任务抽屉稳定显示；空间紧张时自动切换紧凑右侧轨道与自适应弹层宽度，点击可平滑滚动定位并短暂高亮目标节点，滚动时同步更新当前段指示，新消息或切段更新后自动刷新

#### Scenario: 右侧微缩定位条过滤内部自动回传且不干扰普通会话
- **WHEN** PM 对话流内存在已隐藏的内部自动回传载荷（`[系统自动回传...]`、`turn-trigger`、`context`）或用户切换至工位与普通 DSH 原生会话
- **THEN** PM 右侧微缩定位条仅索引真实可见对话节点与切段而不暴露内部回传原文，且普通工位与 DSH 原生会话的排版、滚动与导航不受任何干扰

### Requirement: PM 微缩时间轴滚底对齐与全场景活动节点同步
在 PM 嵌入对话中，右侧自有 `PmTimelineMinimap`（`data-pm-minimap="true"`）的活动节点判定 MUST 兼顾滚动边界与视口几何：当滚动容器滚至底部（`scrollTop > 0` 且剩余距底 `<= 阈值`）或内容未溢出时，MUST 判定最后一个有效节点为活动节点；滚至顶部时 MUST 判定首个节点为活动节点；滚动至中间区域时 MUST 按视口焦点高亮对应节点。长对话可滚动轨道与弹层 MUST 精确贴合首末视觉位置且不留末尾死区；内容增高、窗口缩放、隐藏回传、切段、局部重建、会话切换与 keep-alive 恢复 MUST 正确同步，卸载时 MUST 完整清理监听与 Observer 且不退化流式性能。

#### Scenario: 短对话与长对话滚轮滚至底部时活动标记到达最后节点且轨道视觉贴底
- **WHEN** 用户在 3 轮短对话、单轮对话或 30+ 轮长对话（含隐藏 `[系统自动回传...]` 行、历史切段或 `compaction` 节点）中通过滚轮或平滑滚动滚至对话最底部（含 1~2px 亚像素缩放偏差）
- **THEN** `PmTimelineMinimap` 最后一个节点标记为 `aria-current="true"`（`.active`），30+ 轮可滚动轨道的 `scrollTop` 贴合最大可滚动偏移使最底枚高亮短横线完全可见于底端；向上滚回中间或顶部时，活动高亮同步准确切换至对应中间节点或首个节点

#### Scenario: 点击跳转、流式增高、缩放、切换与显隐恢复后活动同步准确且无泄漏
- **WHEN** 用户点击微缩条跳转至顶部或中间节点后再滚回底部，或对话区发生流式助手内容增高、容器窗口缩放、节点 DOM 局部替换、会话切换、`display: none` keep-alive 显隐恢复，随后卸载组件
- **THEN** 上述所有场景中微缩条均能准确重算活动节点并保持滚底命中最后节点，悬停展开、点击平滑定位与闪烁高亮及左侧原生 `TurnNavigator` 隐藏隔离均不受破坏，卸载后所有事件监听与 `MutationObserver`/`ResizeObserver` 完整释放且流式输出期间不触发全量节点重扫

### Requirement: PM 微缩跳转弹层展示清洗与暗亮双主题视觉对齐
`PmTimelineMinimap` 的「对话快速跳转」弹层与轨道 MUST 在展示层对子标题做结构化清洗与去重，过滤内部上下文注入（如 `context` / `time-context`）与自动回传噪声，消除重复状态/耗时拼接（如将重复前缀收敛为单次状态与耗时），空内容或与标题重复时不渲染占位子行且不改动真实标题或后端摘要数据；弹层与轨道视觉 MUST 遵循 DSH 语义主题变量（表面、边框、主次文字、交互悬停、强调色、阴影与滚动条）自动适配暗色与亮色主题，保证双主题下对比度清晰且层级协调，并规范多行标题与单行子行截断、选中态指示、底部留白与视口收敛防溢出。

#### Scenario: 弹层子行过滤内部注入并消除状态耗时重复拼接
- **WHEN** 对话流中用户轮次之后紧邻 `data-chat-flow-kind="context"`（如 `上下文注入 time-context`）、自动回传行或含重复状态标签的执行摘要（如 `已完成已完成，用时 15秒`）
- **THEN** 弹层优先展示对应真实回复摘要；若仅存在状态与耗时，则规范展示单次状态与耗时（如 `已完成 · 用时 15秒`）；纯内部上下文注入或空摘要不展示子行，真实用户标题保持原样

#### Scenario: 暗色与亮色主题及宽窄视口下弹层对比清晰且不溢出
- **WHEN** 用户分别在暗色主题（`body[data-ds-dark-theme]`）与亮色主题（`body:not([data-ds-dark-theme])`）及宽屏/窄屏下悬停打开「对话快速跳转」弹层浏览长标题、选中项与多条目滚动列表
- **THEN** 弹层表面、边框、阴影、主次文字、序号徽标、选中项高亮与滚动条均随当前主题语义变量生效且正文及次要文字对比清晰可读，长标题与长子行规范省略不撑破容器，原有点击跳转、闪烁高亮与滚底同步功能全部保持正常

### Requirement: PM 自动回传用户侧隐身与内部载荷隔离
由 PM 派发的工位编码或只读调研会话完成或异常中断时，系统 SHALL 将「驱动 PM Agent 汇总的完成回传载荷」与「用户可见的 PM 对话流」严格解耦：Host 侧 MUST 优先通过非 `'user'` 来源（如 `Agent.followup` 搭配 `source.kind = 'pixel-pm-worker-settled'` 与无内部字段的一行 `summary`）唤醒 PM Agent 生成精简汇报；Client 侧在 PM 嵌入对话视图内 MUST 隐藏所有新旧自动回传原文（包括可展开的 `turn-trigger`/`context` 与历史已持久化的 `[系统自动回传...]` 用户气泡及对应原始提示词预览），严禁向用户露出会话 ID、内部字段、未渲染 Markdown 或大段报告，同时 MUST 保持 PM 摘要正常展示、时间线定位与历史归档不受影响，且绝不干扰普通 DSH 原生会话。

#### Scenario: 新工位完成自动回传仅向用户呈现 PM 摘要且不露出原始载荷
- **WHEN** PM 派发的工位或只读调研会话执行完成并触发自动回传
- **THEN** Host 以非 `'user'` 来源唤醒 PM Agent 传入完整交付事实，PM 正常输出面向用户的精简中文汇报；用户可见的 PM 对话流不展示回传原文、会话 ID、未渲染 Markdown 或可展开的原始载荷卡片

#### Scenario: 历史已持久化的自动回传消息在 PM 对话中同样隐藏
- **WHEN** 用户打开一个历史上已通过 `source.kind === 'user'` 写入 `[系统自动回传·...]` 消息的 PM 会话
- **THEN** 历史自动回传气泡及其原始时间线提示词预览在 PM 对话视图中被隐藏且不可展开，紧随其后的 PM 中文汇报与真实用户提问保持完整可见

#### Scenario: 隐藏自动回传不影响普通 DSH 会话与真实用户消息
- **WHEN** 用户在 PM 对话发送普通消息或切换到普通 DSH 工作区开发会话
- **THEN** 真实用户消息与普通 DSH 原生会话内容不受任何过滤影响，完整按 DSH 原生样式展示

### Requirement: 虚拟工作室与 DSH 原生会话的清晰交互边界
虚拟工作室插件 SHALL 作为注册于 `main` 槽位的独立总控面板运行，绝不得魔改 DSH 原生会话样式或其他插件标签；点击左侧边栏普通工作区开发会话（或在虚拟工作室工位预览中点击全屏打开）MUST 直接切换至 100% 原生全宽 DSH 会话视图；点击左侧顶置「虚拟工作室」大按钮 MUST 随时切回像素办公室总控视图。

#### Scenario: 点击左侧边栏普通开发会话切回原生全宽 DSH 视图
- **WHEN** 用户在虚拟工作室中点击 DSH 左侧边栏的某条工作区开发会话
- **THEN** 像素办公室总控视图切换为 100% 原生全宽 DSH 会话视图且保留全部原生标签，再次点击顶部「虚拟工作室」大按钮可无缝返回像素办公室

### Requirement: 双层活项目状态画布与防状态漂移
PM 维护的活项目状态画布 MUST 采用事件驱动事实层与 PM 增量语义层双轨架构：底层会话增删、Token 水位、运行/报错状态与 Git Worktree 拓扑 MUST 由运行时事件自动同步，确保用户直接穿透进工位会话操作时状态画布不发生漂移。

#### Scenario: 用户绕过 PM 直接在工位会话操作后画布自动同步
- **WHEN** 用户点击像素办公室工位小人直接进入工作区会话继续执行并触发状态或水位变化
- **THEN** 活项目状态画布的事实层实时同步最新状态与水位，PM 后续决策基于最新事实而非过时记忆

### Requirement: 后台静默三档水位自治与四维 Compact/Handoff 判据
PM 后台引擎 SHALL 按 `75%` 预警、`80%` 决策、`90%` 硬熔断三档静默管理工作区会话上下文水位；同一会话连续 Compact 次数达到 2 次时 MUST 强制转为「摘要交接开新会话」；摘要交接 MUST 生成 `<= 1200` 字且包含真实 Git 分支与变更事实的标准交接单；常规水位治理 MUST 由 PM 后台静默完成而不得向用户界面堆砌水位告警条与手动压缩按钮，仅在执行后于会话流留下一条轻量系统纪要。

#### Scenario: 连续 Compact 两次后再次达 80% 由 PM 静默完成摘要交接
- **WHEN** 某工作区一级会话已执行过 2 次原地 Compact 且上下文水位再次达到 80%
- **THEN** PM 在后台静默生成含 `goal / gitRef / completed / decisions / nextSteps` 的交接单启动新一级会话并归档旧会话，在会话流内记录轻量衔接提示，无需用户手动干预

### Requirement: PM 双档案零污染存储、防误删恢复与合规沉淀路由
所有 PM 持久化文件（项目档案 `project.md`、PM 记忆 `memory.md`、多锚点指纹 `meta.json`、两级偏好 `preferences.json` 与隐身历史 `history/`）MUST 统一存储于 DSH 根目录受管路径 `~/.dsh/plugins/pixel-pm/projects/<WorkspaceName>--<shortHash>/`，严禁在项目工作区目录内创建任何 `.xxx` 隐藏文件；当工作区被删除或移除时，系统 MUST 仅标记解绑而不得物理销毁对应 PM 档案，且 MUST 支持按 Git 指纹/路径/工作区名自动匹配或通过「恢复档案」手动重新绑定；`项目状态` 面板内所有模块 MUST 支持独立折叠且不得堆叠解释性说明文字；仓库规范引用胶囊 MUST 仅展示清晰路径而不附加无语义数字角标；待沉淀口径 MUST NOT 直接写入 `openspec/specs/`，仅允许路由至 `memory.md`、`project.md` 或派发正式变更任务按规范流程执行。

#### Scenario: 误删工作区后重建工作区可通过历史档案一键恢复
- **WHEN** 用户误删 DSH 中的某项目工作区并随后重新打开同一仓库
- **THEN** 原 PM 档案（含 `project.md`、`memory.md` 与历史对话）在 DSH 根目录保持完整未销毁，系统按 Git 指纹/工作区名识别或允许用户通过「恢复档案」一键重新绑定恢复

### Requirement: 新任务模型偏好配置与动态调度解析
「PM 协作偏好」MUST 在现有 6 项下方提供第 7 项「新任务模型偏好」，包含「同 PM 模型」是/否开关（默认「是」即 `follow_pm` 并隐藏自定义选择区；切「否」时优先恢复上次有效自定义选择，否则预选 PM 当前模型与推理强度）。自定义区 MUST 提供 DSH 风格可搜索、按 provider 分组展示完整模型名与勾选、且底部带推理强度滑块（无推理档位则隐藏）的选择器，选项来自 DSH 实时可用目录且不得硬编码。偏好沿用全局/单项目覆盖并平滑迁移旧配置；仅作用于新建编码工位（`dispatch_desk`），不得修改 PM、`followup_desk` 或只读调研模型；配置失效时 UI 明确提示且派发安全回退至 PM 当前模型。

#### Scenario: 默认沿用 PM 模型时随 PM 当前实际模型动态派发
- **WHEN** 「同 PM 模型」开关为「是」（`follow_pm`）且 PM 会话在底部输入框切换了驱动模型或推理强度（或首次新建 PM 会话采用回退直连模型）
- **THEN** 初始 PM 会话 MUST 将当前生效模型写入会话 `model/selection` 记录以消除底部输入框与宿主 `agentOptions` 的视图分裂；PM 会话发生 `model/selection` / `request/header` 变化时 `runtime-hub` MUST 立即同步 `pmModelLabel` / `pmModelSelection` 并广播快照刷新 `TaskModelPicker` 展示；PM 执行 `dispatch_desk` 新建编码工位时 MUST 与展示共用同一份 PM 实时 `provider / model / reasoningEffort` 动态应用，不固化旧值

#### Scenario: 关闭同 PM 模型开关后通过 DSH 风格选择器配置模型与推理强度
- **WHEN** 用户将「同 PM 模型」切为「否」，在 DSH 风格选择器中搜索或按 provider 分组勾选可用模型并拖动底部推理强度滑块
- **THEN** 偏好持久化且重开面板保持选择；切回「是」再切「否」可恢复上次有效自定义选择（无记录则预选 PM 当前模型）；新建编码工位应用该配置，而 PM 自身会话、`followup_desk` 与 `start_quick_qa` 不被篡改

#### Scenario: 旧偏好文件平滑迁移与失效模型安全回退
- **WHEN** 读取缺少 `taskModel` 字段的旧偏好文件，或已配置的自定义模型/推理档位在派发时已从 DSH 目录中移除
- **THEN** 旧配置自动迁移为「同 PM 模型 = 是」（`follow_pm`）；已失效配置在 UI 明确标注不可用状态，派发时不崩溃亦不静默错用，而是给出明确提示并安全回退到 PM 当前模型

#### Scenario: 待沉淀口径涉及需求变更时派发正式任务而非直写 openspec/specs
- **WHEN** 用户在「待沉淀口径」中为涉及需求规格变更的条目选择去向「建变更任务」并点击「沉淀」
- **THEN** PM 在工作区创建正式一级开发会话按规范流程推进变更提案，而不直接篡改 `openspec/specs/` 文件

### Requirement: 模型选择器 provider 标识统一注册表、品牌图形与可读回退
PM 主面板模型选择器（`TaskModelPicker`）的触发条、provider 图标栏与分组标题 MUST 共用同一套 provider 标识组件与统一圆角底板，并按实时 provider id 与名称解析品牌图形；已知 provider SHALL 渲染与 model-manager 选择器一致的品牌标识（标准品牌来自 Simple Icons / LobeHub，扩展标识为 model-manager 近似稿），未知或已失效 provider MUST 回退为确定性首字母徽标且不得空白。标识 MUST `aria-hidden` 且保留既有 provider 文本与 `title`；品牌矢量资源 MUST 沉淀于本仓库并保留来源与许可说明，MUST NOT 运行时依赖用户 profile 内第三方插件文件或外部图片；底板 MUST 兼容深浅主题，尺寸与圆角 MUST 适配触发条 20px 槽位、46px rail / 34px tab 与分组标题，不得溢出或挤压模型名、推理强度与失效徽标；MUST NOT 引入 Emoji。

#### Scenario: DeepSeek 等已识别 provider 在三处图标位呈现一致官方标识
- **WHEN** 用户将「同 PM 模型」切为「否」打开选择器并选中 DeepSeek、Antigravity、Kimi、MiniMax 或 WorkBuddy 等已识别 provider 的模型
- **THEN** 触发条、provider 图标栏与分组标题均渲染同一注册表提供的品牌标识（DeepSeek 为与 model-manager 一致的 Simple Icons 蓝鲸而非手绘蓝鱼），三处底板尺寸、圆角与明暗适配一致且不产生横向溢出

#### Scenario: 未知或已失效 provider 回退为体面字母方块
- **WHEN** DSH 目录中出现注册表未覆盖的自定义 provider，或已选自定义模型失效后触发条传入未知 provider id
- **THEN** 触发条与 provider 图标栏均渲染同一确定性首字母方块回退（取 provider 名称首字母、空值兜底为 M），不出现破图、空图标或布局错位

#### Scenario: 浅色主题与窄侧栏下图标底板保持可读且不破坏排版
- **WHEN** 在浅色 DSH 主题变量或约 340px 窄右栏下打开选择器并切换 provider
- **THEN** 品牌标识与底板保持可见对比，选中角标不遮挡图标，触发条保持单行省略，卡片、分组标题与模型列表均不新增横向溢出

### Requirement: Worktree 同色桌系视觉、抽屉顶栏作用域开关与零越界 PM 面板
像素办公室顶栏 MUST 保持极简且不得堆叠状态图例说明，工位 MUST NOT 使用虚线外框包裹；共享同一 Worktree 的多个工位 SHALL 采用一致的低饱和桌面配色与极小分叉桌面微标，未分配独立 Worktree 的主工作区会话 SHALL 明确展示「主工作区」标识而不误标为纯文档任务；像素小人完成态 MUST 统一采用与报错 `!`、待确认 `?` 一致的 `7×7` 正方形极简翠绿白对勾徽标而不添加冗余阴影或气泡尾巴；PM 插件 MUST NOT 劫持或魔改其他插件的 `Git` 面板，Worktree 分支合并决策 MUST 回归 PM `对话` 流内的「分支验收卡」与输入框正上方的待合并轻提醒条；底部任务抽屉 MUST 将「全部项目 / 当前项目」开关直接集成于抽屉顶栏；选中 PM 时右侧顶栏 SHALL 仅保留 `对话` 与人话活白板 `项目状态` 两个标签，且 `项目状态` MUST NOT 向用户暴露冷热记忆、Pin 锁定区或裁决优先级等后台工程黑话。

#### Scenario: Worktree 任务标为已读后分支验收卡仍留在 PM 对话待用户决定合并
- **WHEN** 某 Worktree 下的任务已完成且用户在底部任务抽屉点击「已读」收起小人
- **THEN** 像素办公室中该工位恢复空闲，且 PM 对话流中的「分支验收卡」与输入框正上方的待合并轻提醒条保持可见，无需跳转或劫持其他插件的 `Git` 面板即可由用户独立决定「合并到 main」或「暂不合并」

### Requirement: PM 本轮图片与文件附件自动透传至工位会话
当 PM 通过 `pixel_pm_studio` 执行 `dispatch_desk`、`followup_desk`（含自动工位交接）、`start_quick_qa` 或 `promote_quick_qa` 且 `forwardAttachments !== false` 时，Host SHALL 优先透传当前开放人类用户轮次的图片与文件附件；若当前人类轮无新附件，MUST 沿同一 PM 对话历史及轮换血缘/持久化批次跨多轮回溯最近一次人类用户单批附件。后续新附件 MUST 整批替换旧批次而不混合；MUST 忽略非人类消息、系统自动回传唤醒轮次与 `forwardAttachments === false`，严禁跨工作区或跨无关历史 PM 会话泄漏；路径缺失/不可读/越界或模型不支持图片时 MUST 安全跳过或降级并如实回报 `forwardedAttachments` 计数与溯源。

#### Scenario: 多轮纯文本派发沿同一 PM 对话历史继承最近一次用户附件批次
- **WHEN** 用户在第 1 轮向 PM 发送图片或文件附件并完成对话（产生 `turn/end`），随后在第 2 轮或间隔多轮后以纯文本要求 PM 调用 `dispatch_desk`、`followup_desk`（含自动工位交接）、`start_quick_qa` 或 `promote_quick_qa`
- **THEN** Host 检测到当前人类用户轮次无新附件，沿同一 PM 历史回溯并透传第 1 轮的单个用户附件批次至目标会话，并在 `forwardedAttachments` 中如实回报数量与 `source: 'prior_turn'`、来源会话/轮次/序号及偏移

#### Scenario: 后续轮次上传新附件时以最新批次替换旧批次且不混合
- **WHEN** 第 1 轮用户曾上传旧附件批次，第 3 轮用户上传新附件批次，随后在第 3 轮或第 4 轮纯文本派发任务
- **THEN** Host 仅透传第 3 轮的新附件批次，严禁将第 1 轮旧附件混入或重复转发

#### Scenario: 忽略非人类事件、自动回传唤醒与显式关闭转发且不跨会话泄漏
- **WHEN** 当前开放轮次仅由 `pixel-pm-worker-settled` 等系统自动回传唤醒（无人类消息），或历史中夹杂 `assistant/message`、`tool/result`、`time-context` 与伪造附件，或显式传 `forwardAttachments: false`，或切换到另一工作区/无关历史 PM 会话
- **THEN** 自动回传轮次与 `forwardAttachments: false` 严格仅发纯文本；非人类事件附件被彻底忽略；跨工作区及手动切换至无关历史 PM 会话绝不泄漏其它会话的附件

#### Scenario: 重启重载切段轮换与路径缺失时可靠恢复或安全跳过
- **WHEN** PM 会话发生切段轮换（`commitPmRotation`）、Host 重启/插件热重载或归档软解绑后重绑，或宿主附件底层文件缺失、不可读或路径越界
- **THEN** 切段轮换、重启重载与归档恢复后仍可经冷会话日志或持久化批次恢复最近用户附件并标注 `source: 'prior_segment'` 或 `'prior_turn'`；底层文件缺失、不可读或超出 DSH 受信任目录时安全跳过、计入 `skippedImages`/`skippedFiles` 并附明确 `warning`，绝不编造附件或中断任务派发

#### Scenario: 目标模型不支持图片输入时安全降级为文本加文件
- **WHEN** PM 附带图片（本轮或继承自前序轮次）向工位派发任务，但目标工位模型不支持图片输入（`MODEL_DOES_NOT_SUPPORT_IMAGES`）或触发图片附件限制
- **THEN** Host 自动剥离图片块并保留文本与已暂存文件附件重新送达目标会话，派发正常成功且不归档新会话，并在工具返回中附带明确的附件降级提醒

### Requirement: PM 异步派发即止与等待期轮询硬护栏
当 PM 通过 `pixel_pm_studio` 成功执行 `dispatch_desk`、`followup_desk` 或 `start_quick_qa` 后，引擎 MUST 立即封口该 PM 的当前对话轮次并登记目标会话至等待回传集合。同轮内任何后续工具调用（含 `snapshot`、`read_file`、`write_file`、`add_pending_note`、`rebind_archive` 或再次派发）MUST 在工具体执行前被护栏硬拒绝并返回稳定错误码 `PM_TURN_DISPATCH_SEALED`；等待期新轮次中调用 `snapshot` / `read_file` 轮询 MUST 返回 `PM_AWAITING_WORKER_RETURN` 且不实际执行，同指纹重复派发 MUST 返回 `PM_DUPLICATE_AWAITING_DISPATCH`，但用户主动发起的新任务派发与无待回传任务轮次的管理读取 MUST 保持可用。

#### Scenario: 异步派发成功后同轮内禁止任何后续工具调用
- **WHEN** PM 在当前轮次成功调用 `dispatch_desk`、`followup_desk` 或 `start_quick_qa`，随后在同一轮（同批次或下一步）尝试调用 `snapshot`、`read_file`、`write_file` 或再次派发
- **THEN** 引擎护栏在工具体执行前直接硬拒绝并返回错误码 `PM_TURN_DISPATCH_SEALED`、已派发的 `sessionId` 与「已派出，等待自动回传，不要轮询或重复派发」提示，后续工具体零执行

#### Scenario: 等待自动回传期间追问进度禁止轮询但允许用户新任务派发
- **WHEN** 某 PM 已派发任务 `W1` 且尚未收到自动回传，用户在新轮次追问进度或发起新任务
- **THEN** 若 PM 尝试调用 `snapshot` 或 `read_file` 查状态，引擎返回 `PM_AWAITING_WORKER_RETURN` 与 `W1` 等待事实并拒绝实际执行；若用户发起的是新任务且 PM 调用 `dispatch_desk` / `followup_desk` / `start_quick_qa`，引擎允许派发并将新会话 `W2` 纳入等待集合后封口本新轮次

### Requirement: PM 等待回传精确解锁与防死锁可观测性
等待回传状态 MUST 按 `(archiveId, sessionId)` 维度独立追踪，对应目标会话自动回传到达后 MUST 精确清除其等待态并正常开启总结轮次，多任务并行与多工作区 PM 之间 MUST NOT 串台或提前解锁。派发失败、待确认阻断、目标会话 `error`、中止/移除归档、超过等待超时阈值或宿主重启后目标已非运行态时，系统 MUST 自动清理等待态与持久化 `awaitingReport` 标记，绝不永久锁死；工具返回值、`PmLeader.awaitingDispatches` 与护栏日志 MUST 清晰暴露当前等待的会话标识。

#### Scenario: 多任务并行按目标会话精确解锁不串台不提前解锁
- **WHEN** 同一 PM 并行等待 `W1` 与 `W2` 两个已派发会话，期间 `W1` 完成并触发自动回传而 `W2` 仍在运行
- **THEN** 系统仅清除 `W1` 的等待态并正常唤醒 PM 总结 `W1`，`W2` 仍保留在等待集合中继续阻止轮询，直至 `W2` 也回传或终止后才完全解除该 PM 的等待约束，且其他工作区 PM 的状态互不串台

#### Scenario: 派发失败、目标异常、超时与重启恢复正确清理不永久锁死
- **WHEN** 派发返回失败或待确认（`ok: false`）、目标会话进入 `error` 或被中止/移除、等待超过超时阈值，或宿主重启后发现持久化待回传会话已不在运行
- **THEN** 派发失败路径不封口当前轮次亦不写入等待态；其余异常/超时/重启恢复路径均精确清除对应等待态与持久化 `awaitingReport` 标记，确保 PM 不会永久锁死且非派发轮次可恢复正常管理操作

### Requirement: PM 工具权限默认完全开放与显式授权边界
插件层 MUST 遵循「未经用户授权即为完全权限」原则：默认配置（`pmToolPolicy: 'full_access'`）下不得向 PM 会话注入插件级工具白名单/黑名单（`tools.restrict`）或未经授权的工具拒绝拦截，PM 继承 DSH 平台完整工具集并保留平台原有沙箱与审批边界（仅保留已授权的派发后防轮询等待护栏）。任何 PM 工具收窄（如 `dispatcher_only`）MUST 默认关闭、经 `PmPreferences.pmToolPolicy` 两级偏好由用户显式开启并在变更时热重绑活跃 PM 会话，拒绝提示 MUST 透明标明对应偏好与恢复路径。已获 ADR-0003 §3 授权的 Quick Q&A 只读边界 SHALL 仅作用于 `qa` 会话并在「转入工位」时解除，不得影响普通工作区会话与其他插件。

#### Scenario: 默认全权限下 PM 会话可自由调用完整 DSH 工具且无插件级权限拦截
- **WHEN** 工作区使用默认配置（未显式开启 `pmToolPolicy = 'dispatcher_only'`）创建、恢复或接管 PM 会话
- **THEN** 插件层不向该 PM 会话注册任何 `tools.restrict` 白名单或工具禁用拒绝逻辑，PM 在正常及等待轮次均可直接调用 `cua_run_code`、`pwsh`、`read`、`write`、会话管理/归档工具及 `pixel_pm_studio`，仅遵循 DSH 平台自身沙箱与审批策略

#### Scenario: 旧偏好文件缺失 pmToolPolicy 字段时平滑迁移为默认全权限
- **WHEN** 读取历史遗留的 `global-preferences.json` 或单项目 `preferences.json` 且其中不含 `pmToolPolicy` 字段
- **THEN** 系统自动将其迁移为 `pmToolPolicy: 'full_access'`，不触发校验失败且不默认启用任何插件级工具限制

#### Scenario: 用户显式开启仅调度模式并可实时恢复完全权限
- **WHEN** 用户在「项目状态 → PM 协作偏好」中显式将「PM 工具权限」切换为「仅调度」（`dispatcher_only`），随后再切回「完全权限」（`full_access`）或点击「还原默认」
- **THEN** 开启期间活跃 PM 会话即时生效 `pixel_pm_studio` 限制与透明拒绝提示（明确指出该开关来源与切回方式）；切回「完全权限」或还原默认后，活跃 PM 会话立即解除该工具权限限制恢复全部工具可用，无需重启宿主

#### Scenario: Quick Q&A 保留已授权只读边界并在转入工位时解除且不影响普通会话
- **WHEN** PM 通过 `start_quick_qa` 启动只读调研会话，随后用户触发「转入工位」升格为正式开发会话；同时工作区内存在普通开发工位会话
- **THEN** Quick Q&A 会话在调研阶段仅保留已授权的写类工具只读边界（允许读/检索工具），「转入工位」后立即解除该限制；普通工作区开发会话与其他插件全程不附带任何 PM/QA 工具限制

### Requirement: PM 嵌入对话稳定隐藏左侧原生 TurnNavigator 且隔离无残留
在 PM 嵌入对话（`.pm-studio-native-conv[data-pixel-studio-role="pm"]`）中，客户端 MUST 通过作用域限定的语义 CSS 与增量 DOM 清洗双重机制稳定隐藏 DSH 原生左侧 `TurnNavigator` 轮次跳转条（包括初始未挂载、延迟挂载空 `<nav>` 及 `@tanstack/react-virtual` 异步插入 `button[data-index]` 的全生命周期），使其完全不可见、不占布局宽度且无透明可点击/可聚焦区域；隐藏规则 MUST NOT 依赖易变的 CSS Module 哈希类名，MUST 完整保留右侧 PM 自有 `PmTimelineMinimap` 及其悬停/点击跳转交互，MUST NOT 误隐藏非 PM 嵌入会话（工位/快速问答）、普通 DSH 原生会话的 `TurnNavigator` 或其他导航元素（如会话层级面包屑），且在视图切换、会话切换、流式渲染、工作台关闭重开或组件卸载/角色变更时 MUST 正确清理附加隐藏标记、不残留全局隐藏。

#### Scenario: 宽屏 PM 对话延迟挂载与异步虚拟按钮渲染下左侧原生跳转条完全隐藏且右侧保留
- **WHEN** 用户在宽屏视口打开 PM 嵌入对话，DSH `ChatView` 在 `scroll.initialized` 后延迟挂载原生 `TurnNavigator` 的 `div.slot > nav`，随后虚拟列表异步向其内部插入多个 `button[data-index]` 节点（数量低于全量重扫阈值）
- **THEN** 原生 `TurnNavigator` 槽位与 `<nav>` 全程保持 `display: none`、宽高为 `0` 且无透明命中/可点击区域；右侧 PM 自有 `PmTimelineMinimap` 正常显示，悬停展开列表与点击平滑跳转功能不受影响

#### Scenario: 非 PM 工位、普通 DSH 原生会话与卸载或切换后不误隐藏且无残留
- **WHEN** 用户打开非 PM 嵌入会话（`role !== 'pm'`）或普通 DSH 全屏原生会话，或在 PM 对话中执行工作台关闭重开、切换会话、卸载组件或将容器角色切离 `'pm'`
- **THEN** 非 PM 嵌入会话与普通 DSH 原生会话的原生 `TurnNavigator` 保持可见可用，PM 隐藏样式仅作用于 `[data-pixel-studio-role="pm"]` 内部；PM 对话关闭重开或切换会话后左栏仍稳定隐藏、右栏正常；组件卸载或角色离开 `'pm'` 时已附加的 `data-pm-native-turn-nav` 与对应 `aria-hidden` 标记被清理恢复，不残留全局隐藏

### Requirement: PM 对话历史分段提示条可理解、可永久关闭与可恢复
PM 嵌入对话顶部的历史分段衔接提示条（`.pm-studio-seg-divider`）MUST 用通俗文案说明其为自动分段衔接的上一段摘要，保留「展开摘要 / 收起摘要」并提供独立的 Crisp SVG 关闭按钮（无 Emoji，支持键盘与 `focus-visible`）。点击关闭后整条 MUST 立即移出 DOM 且不占高度，不影响对话流、历史消息、右侧微缩时间轴与上下文恢复；关闭态 MUST 持久化至 `dsh.pixel-studio.ui-state`，刷新、切换、重载、重启及新增历史段均不复活，且支持在「设置 → 虚拟工作室」与「项目状态 → 历史 PM 分段」随时恢复，双主题与宽窄屏无硬编码色值或溢出遮挡。

#### Scenario: 默认显示通俗文案与展开摘要，点击关闭后彻底消失且持久不复活
- **WHEN** 用户在 PM 嵌入对话中看到包含通俗分段说明、展开摘要按钮与 Crisp SVG 关闭按钮的历史分段提示条，验证「展开摘要 / 收起摘要」正常后点击关闭按钮，随后执行页面刷新、切换会话、重挂载、插件热重载/Host 重启，或 PM 新增一段历史切段
- **THEN** 关闭后提示条整条从 DOM 移除且不占垂直高度，对话流、历史消息与右侧微缩时间轴保持完整正常；在上述刷新、切换、重载、重启与新增历史段场景中提示条均保持隐藏不会重新弹出

#### Scenario: 通过设置偏好或项目状态历史区重新开启后实时恢复并支持双主题与无障碍键盘操作
- **WHEN** 用户在已关闭提示条后，前往「设置 → 虚拟工作室 → PM 自身行为」将「PM 历史分段提示条」切回「显示」（或在「项目状态 → 历史 PM 分段」点击「重新显示提示条」），并在暗色/亮色主题及宽屏/窄屏下使用键盘 Tab/Enter 操作展开摘要与关闭按钮
- **THEN** 提示条立即恢复显示且持久化状态同步更新，暗亮双主题对比清晰、宽窄屏无横向溢出与按钮遮挡，键盘聚焦环与 `aria-expanded` / `aria-label` 均符合无障碍规范；同时非 PM 嵌入会话（工位/快速问答）与普通 DSH 原生会话不受影响

### Requirement: 旧会话建议归档提示持久忽略、安全采纳与零僵尸横幅
工作区旧会话建议归档摘要卡（`.pm-studio-digest-card`）的忽略态 MUST 以完整 `sessionId` 持久化于 `meta.json`（`dismissedArchiveSuggestionIds` 与 `suggestionDismissedAt`）。单条按钮为「归档」，右下角提供「关闭」及左侧「全部归档」（有建议项时展示），MUST NOT 展示「一键回滚本次存量迁移」。「关闭」MUST 在归档锁内持久忽略本批建议且跨重启/换轮不复现；「归档」与「全部归档」MUST 校验受保护会话与 6 类安全欠账后软归档，成功项移出、失败项保留并显式提示，清空时自动收敛。

#### Scenario: 点击右下角「关闭」后同一批旧会话跨刷新、重载、重启、切工作区、PM 轮换与新轮次永不复活，仅新候选可提示
- **WHEN** 摘要卡列出若干待建议归档的旧会话，用户点击右下角「关闭」，随后经历页面刷新、插件热重载、Host 重启、切换工作区/会话、PM 切段轮换、同轮其他任务自动归档及下一轮开工满 30 分钟清扫；再于更后续轮次出现一个全新的未忽略手开旧会话
- **THEN** 点击「关闭」后摘要卡立即从 DOM 移除且不占高度，本批已忽略的旧会话在所有上述生命周期与后续轮次中均不再弹出；当新的未忽略旧会话满足建议条件时，仅提示该新候选，绝不夹带任何先前已忽略的旧会话

#### Scenario: 点击「归档」与「全部归档」安全归档、实时更新计数并在失败或受保护时显式报错不假成功
- **WHEN** 摘要卡列出多条旧会话候选（含超出首屏展示条数的隐藏候选），其中包含普通无欠账旧会话、受保护/有安全欠账（如运行中或未合并 Worktree）会话及模拟底层归档失败的会话，用户点击单条「归档」或右下角「关闭」左侧的「全部归档」
- **THEN** 普通无欠账会话真实调用 `archiveSession` 软归档后立即从列表移除且计数递减，重启/新一轮后不再出现；受保护/有欠账或底层失败的会话被安全拒绝，卡片内展示明确原因且该条目保留可重试、不假移除不误归档；当所有剩余建议处理完毕且无其他摘要条目时卡片自动消失不残留僵尸横幅，且卡片内不展示「一键回滚本次存量迁移」按钮，暗/亮双主题下文字与错误提示清晰协调

### Requirement: 归档建议摘要卡快照实时过滤与后台对账自愈
Host 在生成 `leader.archiveDigest` 快照及执行 `sweepArchive` 时，SHALL 按 DSH 实时归档集、`sessionLifecycles.archivedAt`、工作区现存会话集与已忽略记录剔除失效的建议项与已归档欠账项；可见条目归零时快照 MUST 收起不展示幽灵卡片，清扫 MUST 落盘并写入 `dismissedAt` 且广播变更；手动「归档」/「全部归档」遇陈旧已归档项 MUST 幂等移出不报错。

#### Scenario: 全量或部分已归档陈旧建议在快照期实时过滤，且无新扫出条目时后台/启动清扫自动自愈落盘
- **WHEN** 磁盘 `meta.json` 存在未关闭的 `archiveDigest`，其中全部建议条目（如 `Kanghong` 场景）或部分建议条目（如 `BMW-Insurance` 场景）已在 DSH `workspace.json` 实时归档集归档（无论 `sessionLifecycles[sid].archivedAt` 是否已写入）、已被忽略或已在 DSH 中不存在，且随后执行快照输出与本轮未扫出任何新候选的 `sweepArchive`
- **THEN** 快照输出的 `leader.archiveDigest` 立即剔除全部已归档/已忽略/不存在条目：全量失效时输出态自动收起（`dismissedAt` 非空、零可见条目，前端不展示幽灵卡片），部分失效时仅保留真正未归档条目；`sweepArchive` 即使未扫出新候选也主动落盘清理 `meta.json` 中的陈旧建议与已归档欠账，并在全部可见条目归零时写入 `dismissedAt` 且通知 `onDigestOrArchiveChanged`

#### Scenario: 手动触发单条「归档」或「全部归档」遇到已归档陈旧条目时幂等清理不报异常
- **WHEN** 用户对已归档（仅存在于 DSH 实时归档集或 `sessionLifecycles.archivedAt` 非空）或已在 DSH 中消失的陈旧建议条目执行 `archiveSuggestedSession` 或 `archiveAllSuggestedSessions`
- **THEN** 两条链路均幂等将其从 `archiveDigest` 中移除并视剩余可见条目决定是否自动收起 `dismissedAt`，不重复调用失败路径、不抛出异常，并保留其余未归档或带安全欠账的合法条目

### Requirement: 自动收纳回执提示持久关闭、静默安全归档与随时可恢复
PM 对话顶部「已自动收纳」回执卡的显示开关 MUST 持久化于 `global-preferences.json`（`autoArchiveDigestNotice`，首次无忽略记录默认 `'show'`）与 `meta.json`（`autoArchiveDigestDismissedAt`），并兼容旧版已关闭自动收纳回执。点击含自动收纳条目的回执卡「知道了」后 MUST 永久关闭该类回执提示且跨刷新、切工作区/会话、热重载、重启、PM 轮换与后续自动归档不再重弹；后台自动软归档与安全保护 MUST 照常执行，记录留存于 `recentAutoArchivedItems`，并支持在设置与「项目状态 → 最近自动归档」重新开启提示或恢复会话。

#### Scenario: 首次显示正常，点击「知道了」后跨刷新、重载、重启、切工作区、PM 轮换及后续多批自动归档不再弹卡，且后台自动归档与恢复持续有效
- **WHEN** 全新无忽略记录状态下自动归档产生首张「已自动收纳 N 个旧会话进归档」回执卡，用户验证卡片内「恢复」按钮可用后点击「知道了」，随后经历刷新、插件热重载、Host 重启、切换至其他工作区/会话、PM 切段轮换，并在后续同轮及新一轮开工中先后触发新的使命结束（`merged` / `qa_done`）与轮次自动归档（同时存在受保护会话与欠账会话）
- **THEN** 首次回执卡正常展示，点击「恢复」真实调用 `unarchiveSession` 并移出条目；点击「知道了」后卡片立即移出 DOM，上述所有生命周期与后续多批自动归档均不再弹出「已自动收纳」回执卡；与此同时新的合规旧会话仍被后台真实软归档并记入 `recentAutoArchivedItems`，受保护与欠账会话绝不误收，且用户在「项目状态 → 最近自动归档」可随时查看并恢复这些会话

#### Scenario: 通过设置或项目状态重新开启提示后可恢复展示，且不破坏建议归档持久忽略与历史分段提示条
- **WHEN** 用户在自动收纳回执提示已关闭的状态下，既存在先前已忽略的旧会话建议与新出现的未忽略建议，又前往「设置 → 虚拟工作室 → 会话管理」或「项目状态 → 最近自动归档」将「自动收纳回执提示」重新切回「显示」，随后触发新一轮自动归档
- **THEN** 关闭期间仅新出现的未忽略建议项仍按建议归档规则正常提示而不夹带自动收纳回执；切回「显示」后持久化偏好更新为 `'show'`，新一轮自动归档产生的新回执卡重新展示且旧已关闭回执不会复活；同时建议归档持久忽略、已读状态与 PM 历史分段提示条均保持原有行为不回归

### Requirement: 画布小人离场、单会话完结自动归档与 PM 换段作息解耦及外部合并补标
系统 SHALL 将「虚拟工作室」（画布停留）、「会话管理」、「PM 自身行为」与「上班作息」拆为清晰独立板块：`deskIdleOffMinutes` 支持 `0`（立即撤下）至 `240` 分钟，仅控制画布停留；`archivePolicy: 'rounds'` 下所有 PM 派出、已收悉且无 6 类欠账的完结会话 MUST 按单会话闲置满 `roundSweepGraceMinutes`（默认 30 分钟）自动软归档，不受连续对话或休息日阻塞；外部合并对账、GC 与工位结算检测到分支已合入主分支时 MUST 补标 `missionEnded: 'merged'`；手开会话、受保护 PM 会话与欠账会话继续免于自动归档，`workRoundGapHours` 归属 PM 自身行为，工作日与上下班排班独立成「上班作息」板块服务 PM 收工换段与休息日建议停表。

#### Scenario: 持续与 PM 对话期间，外部合并工位与无分支合并的完结 PM 工位均按单会话独立倒计时自动归档，手开会话与欠账会话受保护
- **WHEN** 用户在工作日或休息日持续与 PM 对话（从未产生 5 小时断档），期间既有经外部 Git CLI 合入主分支并被 `reconcileCommittedWorktrees`/`WorktreeGC` 同步为 `merged` 的改码工位，也有无 Worktree 分支的纯设计/调研已收悉 PM 工位，同时存在用户手开会话、未合并 Worktree 欠账会话、报错会话与 PM 隐藏主会话
- **THEN** 外部合并对账同步后自动补标对应工位 `missionEnded: 'merged'`；上述已合并工位与普通已收悉无欠账 PM 工位在各自最后互动满 `roundSweepGraceMinutes` 后即在同轮自动软归档并同步退出画布，而用户手开会话、未合并欠账、报错会话与受保护 PM 主会话均不被自动归档

#### Scenario: 设置页清晰拆分独立板块且支持画布小人立即撤下与归档延迟独立配置
- **WHEN** 用户打开「设置 → 虚拟工作室」，分别查看「虚拟工作室」、「会话管理」、「PM 自身行为」与独立的「上班作息」板块，将工位小人停留时长设为「立即撤下（0 分钟）」、将完结后自动归档设为「15 分钟」、在 PM 自身行为中调整「离岗多久算收工换段」并在独立「上班作息」板块调整工作日与开工/收工时间
- **THEN** 各板块职责边界明确互不混放；`deskIdleOffMinutes: 0` 持久化后已完成已读工位立即离开画布而不立即归档；单条完结无欠账 PM 会话满 15 分钟自动软归档且 `workRoundGapHours` 与独立「上班作息」排班生效且不阻断完结工位自动归档

### Requirement: 无文本转正严格禁止自造提示词并区分纯转正与带指令续跑
`PmEngine.promoteQuickQaToDesk`、`POST /quick-qa/promote` 与 `pixel_pm_studio(action: "promote_quick_qa")` MUST 遵循「无文本不发送」：未提供 `text` 或仅空白时执行纯转正（`promptSent: false`），严禁自造或发送任何模板提示词、严禁无显式 `title` 时改写原会话标题、严禁置为运行态或封口等待护栏，原子落盘为安静待命工位并解除只读；对已转正同 `sessionId` 重复纯转正 MUST 幂等成功。仅在显式提供非空 `text` 时沿用既有转正续跑与等待回传语义。

#### Scenario: 未提供 text 或仅传空白调用 promote_quick_qa 绝不自造提示词且不锁死 PM
- **WHEN** 通过 HTTP `/quick-qa/promote` 或 PM 工具 `pixel_pm_studio(action: "promote_quick_qa")` 触发转正且 `text` 缺失或仅含空白字符
- **THEN** Host 仅完成原子角色切换、Worktree 隔离与只读解除，返回 `promptSent: false`，零调用 `sessionController.prompt`，不改写原会话标题，不标记工位为 `running`，不封口 PM 等待护栏且不挂起 `awaitingReport`；刷新或重启后仍保持为工位且无伪造 prompt 记录

#### Scenario: 显式传入非空 text 的 promote_quick_qa 与 followup_desk 保留既有转正续跑语义
- **WHEN** PM 调用 `pixel_pm_studio(action: "promote_quick_qa", text: "按调研结论修复该问题")` 或对只读调研会话调用 `followup_desk`
- **THEN** 系统原位转正同一会话、解除只读并按既有续跑语义发送该非空指令（`promptSent: true`），工位进入运行态并纳入 PM 等待回传与完成汇报链路

### Requirement: 外部 Agent 桥接型反代单一权威识别与纯 API 反代放行
系统 SHALL 在 `src/host/model-catalog.ts` 维护单一权威判定函数 `isExternalAgentBridgeProvider`（及上下文查询辅助），统一服务于 PM 初始默认模型避让、辅助标题路由避让与 PM 防失忆兜底通道，严禁在多处散落硬编码 `/antigravity|agy/i`。判定 MUST 准确识别外部 Agent / CLI 桥接型反代（如 `antigravity`、`agy`、`claude-code`、`codex-cli`、`cursor-agent`、`gemini-cli`、`gemini-app`、`*-acp`、`*-agent-bridge` 及显式桥接展示名元数据），同时 MUST 严格放行纯 LLM API 与 API 转发型反代（如 `dsh-connect-workbuddy`、`deepseek-official`、`aliyun`、`kimi-coding`、`minimax-cn`、OpenAI/Anthropic 兼容代理等），严禁误判。

#### Scenario: 精准区分桥接型反代与纯 LLM API 反代
- **WHEN** 依次对 `antigravity`、`agy`、`claude-code`、`codex-cli`、`cursor-agent`、`demo-acp`、`local-agent-bridge`、`{ id: 'x', name: 'Tool (ACP Bridge)' }` 与 `dsh-connect-workbuddy`、`deepseek-official`、`aliyun`、`kimi-coding`、`minimax-cn`、`openai-proxy`、`anthropic-relay` 调用 `isExternalAgentBridgeProvider`
- **THEN** 前一组外部 Agent 桥接型反代全部返回 `true`，后一组纯 LLM API 与 API 转发型反代全部返回 `false`

### Requirement: 桥接型反代 PM 防失忆轻量兜底与零气泡污染
当且仅当 PM 会话运行于桥接型反代（`isExternalAgentBridgeProvider` 为 `true`）且进入新轮次首步（`step === 1`）时，Host MUST 通过不会被 `forwardSystemPrompt=false` 丢弃的非人类消息通道（`agent/pre-step` 注入 `source.kind = 'pixel-pm-bridge-context'`、`form = 'notice'`）投递源自受控提示词 `prompts/system/pm-bridge-guard.md` 的 PM 身份红线与在岗状态摘要。同会话同桥接提供商下身份与在岗状态未变化且历史注入仍在当前会话表面保留时 MUST 零重复注入以保护缓存；仅状态变化时只发送极简状态更新；切换桥接提供商或压缩清理表面后自动补发；直连模型、纯 API 反代与普通编码工位 MUST 零注入。Client 侧 PM 嵌入对话、时间线微缩条与 Host 侧人类消息统计/附件转发 MUST 完全隔离隐藏该内部消息，严禁污染用户可见气泡。

#### Scenario: 桥接型反代 PM 首轮防失忆注入、次轮去重与直连零侵入
- **WHEN** PM 会话先后在 `antigravity`（`forwardSystemPrompt=false`）执行第 1 轮、状态不变的第 2 轮、活跃工位变化的第 3 轮，并对比运行在 `deepseek-official` 与 `dsh-connect-workbuddy` 的 PM 会话
- **THEN** `antigravity` 第 1 轮在用户消息前收到完整受控 `pm-bridge-guard` 身份与红线，第 2 轮零重复注入，第 3 轮仅附极简状态更新且不被桥接过滤器吞掉；`deepseek-official` 与 `dsh-connect-workbuddy` 零注入；PM 对话 UI 与时间线微缩条不露出任何 `pixel-pm-bridge-context` 气泡

### Requirement: auto_green 自动合并防误导回传与合入后收尾闭环
在 `mergePolicy === 'auto_green'` 模式下，工位在独立 Worktree 完成本轮并存在待自动合并变更时，Host 向 PM 投递的完成回传 MUST 明确告知已进入自动合并流程，严禁发出「提醒分支合并确认」误导文案，仅在非 `auto_green`（`confirm`）或自动合并失败/冲突耗尽重试/主分支脏阻断转人工时才向 PM 发出转人工确认提示。自动合并成功合入主分支后，若主工作区存在 `package.json`（含 `scripts.build`）与既有 `dist/` 目录，系统 MUST 自动触发受控的 `dist/` 重建以防旧产物滞留，并向 PM 投递权威合并与构建状态回传完成闭环（严禁诱导 PM 亲自执行 `git`/`build`/`plugin_manager`）。

#### Scenario: auto_green 正常结算不发合并确认并在自动合并后刷新已有 dist 与闭环通知
- **WHEN** 工作区偏好设为 `mergePolicy: 'auto_green'`，工位在 Worktree 提交代码并结算完成，随后自动合并进入已有 `dist/` 与 `scripts.build` 的主分支
- **THEN** 工位完成回传不包含「提醒分支合并确认」字样；自动合并成功后主目录 `dist/` 自动重建更新，并向 PM 投递 `[系统自动回传·自动合并已完成]` 权威状态；仅在 `confirm` 模式或自动合并遇脏主分支/连续冲突转人工时才向 PM 提醒分支合并确认

### Requirement: 历史 PM 分段单一权威视图、时间序与摘要消息严格对齐
系统 SHALL 将「历史分段只读回看抽屉」、「项目状态 → 历史 PM 分段表格」、顶部历史分段提示条/悬浮胶囊与右侧微缩时间轴切段节点收敛为单一权威历史分段模型（合并去重 `timeline` 历史段与非当前 `pmSessionHistory`），保证所有入口的数量、标题、摘要与归属口径完全一致。历史分段标题 MUST NOT 重复拼接日期前缀（如 `12/30 · 12/30 新时段`），同日同名分段 MUST 自动追加时段或原因消歧标识，存量迁移段 MUST 优先采用旧会话真实时间戳或稳定排序至非迁移段之前而不出现 `12/30` 排在 `12/29` 之前的倒序。`PmStore.commitPmRotation` 与 `appendPmMessage` 封存旧段时 MUST 将旧段摘要与换段原因严格写入被关闭的旧段自身而非新开段落；回看抽屉打开具体历史分段时 MUST 按需向 Host 请求该分段完整只读详情（优先读取绑定原生会话事件并按共享会话时间窗口裁剪，无绑定会话时读取未裁剪磁盘分段消息），严禁仅展示快照裁剪残留的单条系统合并消息或跨段错位摘要。

#### Scenario: 抽屉、表格、提示条与时间轴在混合逻辑切段与真实换段下数量标题摘要完全一致
- **WHEN** 某工作区同时存在存量迁移旧 PM 段（迁移日为 12/30、无或有更早真实时间）、12/29 逻辑工作流段、12/30 跨天逻辑切段与 12/30 收工真实换段，且 `pmSessionHistory` 含带真实标题的历史会话
- **THEN** 回看抽屉标签、「历史 PM 分段」表格行数与顶部胶囊计数完全一致；抽屉标签按真实时间升序（旧→新）、表格按倒序（新→旧）展示；所有标题均无重复日期前缀且同日多段互不同名；同一分段在抽屉与表格中的标题与摘要完全一致

#### Scenario: 封存旧段摘要严格归属旧段且回看抽屉加载准确历史消息不发生错位
- **WHEN** PM 先后经历跨天切段与收工自动换段，用户点击回看抽屉中的任一历史分段
- **THEN** 被关闭的旧段持久化其自身摘要与换段原因，新开启段落不盗用上一段摘要；抽屉展示的标题、换段原因、摘要与下方按需拉取的原生会话/磁盘消息严格归属同一历史分段，不再出现仅剩单条合并系统消息或摘要错位
