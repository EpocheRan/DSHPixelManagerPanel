# DSHPixelManagerPanel — 实施核心思路与 Spec 对齐总纲

> **适用阶段**：v0.7 设计定稿 → DSH 插件工程实施
> **设计基线**：[DESIGN-PHILOSOPHY.md](../architecture/DESIGN-PHILOSOPHY.md) · [v0.7 交互原型](../blueprints/v0.7/prototypes/dsh-pixel-office-pm.html) · [ADR-0001 ~ ADR-0007](../adr/)
> **规范源**：[pixel-office-pm](../../openspec/specs/pixel-office-pm/spec.md) · [pm-session-governance](../../openspec/specs/pm-session-governance/spec.md) · [prompt-governance](../../openspec/specs/prompt-governance/spec.md)

本文档仅定义**必须守住的产品契约、架构边界与工程红线**，**不约束具体编码实现路径**。实施阶段应以当前运行中 DSH 的真实 API（通过 `dsh-doc` 技能与 `cordis_inspect` 实时查证）为准，自主选择最稳健的工程落地方案。

---

## 一、核心定位与宿主零侵犯边界

1. **独立总控面板，绝不魔改 DSH 原生会话**：
   - 插件主视图作为独立面板注册于 DSH `main` 槽位；入口通过 `sidebar.session.action` HOC 槽位常驻在侧边栏「新会话」大按钮正下方（支持 56px 窄栏适配），避免被下方 `sidebar.panellist` 折叠隐藏。
   - 点击左侧边栏普通工作区开发会话（或在虚拟工作室工位预览点击「全屏打开」），必须切回 **100% 原生全宽 DSH 会话视图**；绝不魔改原生会话样式，绝不劫持或占用其他插件（如 `Git`）的面板。
2. **PM 自身会话彻底隐身于原生侧边栏**：
   - DSH 左侧边栏仅展示工作区一级开发会话（与可折叠只读归档），用户与 PM 的管理对话归插件受管空间，绝不混入原生会话树。

---

## 二、PM 运行时核心能力 Spec（不锁实现细节，锁行为契约）

1. **1 工作区 = 1 PM，调度工作区一级会话**：
   - 严禁回潮按前端/后端/QA 拆分的多角色群聊；PM 承接需求后调度的是工作区**一级开发会话**（复用/续接相关会话或新建会话），而非嵌套在 PM 内的子会话。
   - **管理态与只读问答正交切分**：PM 自身会话专注管理态交互；需要读取源码但不改文件的轻量问答隔离至桌旁站立小人（「简单问答」），支持「结束问答」或「转入工位」。
   - **工具权限「未授权=完全权限」原则**：未经用户显式授权的工具限制不得存在于插件层；PM 默认配置 `pmToolPolicy: 'full_access'`，不注入任何插件级 `tools.restrict` / `tools.guard`，继承 DSH 平台完整工具集（含 `cua_run_code`、`pwsh`、`read`/`write`、会话管理/归档工具与 `pixel_pm_studio`）并保持平台原有沙箱与审批策略；仅当用户在「PM 协作偏好 → PM 工具权限」显式开启「仅调度」（`dispatcher_only`）时生效受限边界且拒绝提示透明指明偏好开关与恢复路径；Quick Q&A 保留获 ADR-0003 §3 明确授权的只读限制并在「转入工位」时解除。
   - **任务标题多源优先级与防占位回落**：Host（`RuntimeHub`、`PmEngine`、`PmStore`、`WorktreeOrchestrator`）与 Client（`synthesizeDeskTasks`）共享 `src/contracts/session-title.ts`，统一按「当前轮次已生成任务名 > 真实 DSH 会话标题 > PM 派发持久化非占位标题 > 首条/最新用户请求摘要 > 安全短 ID（剥离 `session-` 前缀）」解析标题；`RuntimeHub` 同时从 `SessionSummary.projections.values.title` / `titleSnapshot` / `titleInput`、live `sessionProjections`、`session/title` 与按需 `sessionQuery.readTitleSnapshots` 恢复真实标题并在变更时即时广播，`followup_desk` / `trackDispatchedSession` / 分支验收卡严禁用 `会话 <短ID>` 或 `会话 session-` 覆写既有真实标题，确保任务抽屉、像素画布、详情顶栏、PM 活跃列表、归档摘要卡与分支验收卡一致。
   - **自动回传内部载荷与用户对话隔离**：工位或只读调研完成后，Host 侧通过非 `'user'` 来源（`Agent.followup` 搭配 `source.kind = 'pixel-pm-worker-settled'` 与一行 `summary`）唤醒 PM Agent 总结汇报；PM 嵌入对话视图内隐藏所有新旧自动回传原文（含历史 `[系统自动回传·...]` 气泡与原始时间线提示词预览），绝不向用户露出会话 ID、未渲染 Markdown 或大段原始报告，同时保留 PM 中文摘要、时间线锚点与普通 DSH 原生会话不受干扰。
   - **引擎级派发即止与等待回传护栏**：`dispatch_desk` / `followup_desk` / `start_quick_qa` 成功返回后，Host 侧 `PmDispatchWaitGuard` 通过 PM `tools.guard`、`pixel_pm_studio` 串行防御层与 `agent/pre-step` 失控熔断机制强制封口当前 PM 轮次（同轮内拒绝任何后续工具调用，返回 `PM_TURN_DISPATCH_SEALED`）；等待自动回传期间拒绝 `snapshot` / `read_file` 轮询（返回 `PM_AWAITING_WORKER_RETURN`）与同指纹重复派发（返回 `PM_DUPLICATE_AWAITING_DISPATCH`），但不阻断用户主动发起的新任务派发；按 `(archiveId, sessionId)` 精确对应多任务并行解锁，并在派发失败、目标异常/中止/移除、超时或重启恢复时自动清理，杜绝永久锁死。
2. **后台零负担自治（水位 + 记忆沉淀均静默完成）**：
   - 上下文水位（`75%` 预警 / `80%` 决策 / `90%` 硬熔断及四维 Compact vs 摘要交接判据，含连续 Compact `>= 2` 次强制转交接并保留旧会话只读归档）全部由 PM 后台静默执行，UI 不暴露水位条与手动压缩按钮。
   - 常规明确口径自动写入 `memory.md`，客观进展自动更新 `project.md`；仅 PM **拿不准边界**（如存记忆还是提正式 Spec 变更）时才上浮至「待定口径」，且**严禁绕过流程直接修改 `openspec/specs/`**（仅允许路由至 `memory.md`、`project.md` 或派发正式变更任务）。
3. **并行需求 Git Worktree 隔离与分级合并确认**：
   - 同工作区存在任意其他可见在岗工位（含 `running`、`confirm`、尚未标记已读的 `done`「待查阅」及 `error`）时，无论新建工位（`dispatch_desk`）还是续接已有工位（`followup_desk` / 只读调研升格），均按统一并行占用判定执行隔离策略：
     - `worktree`（默认）：新工位先创建并进入独立 Worktree 再下发编码提示；续接工位已有 Worktree 则复用，无 Worktree 则在追加提示前补建并绑定；
     - `shared`：显式在主工作区共享推进，不误触发隔离；
     - `ask`：未获显式确认前 fail-closed 返回待确认提示，不静默切主工作区也不静默强建。
   - 凡需隔离但 Worktree 申请/创建失败（如无初始提交、非 Git 仓库、服务不可用等），一律 **fail-closed**：严禁向主工作区下发/追加编码提示，清理未启动空白会话并向 PM 与用户返回明确原因与可操作建议；合并回 `main` 等高风险操作默认经由 PM `对话` 流内的「分支验收卡」+ 输入框正上方轻提醒条由用户拍板，完成后清理 Worktree。
   - **合并验收卡真实 Git 单一事实源对账与幂等语义**：预检、合并、启动预热、刷新快照与 `WorktreeGC` 均以真实 Git 状态（分支存在性、提交与 diff、Worktree 脏状态、祖先/合并父提交/`headCommit`/reflog 及 `merge-tree`/`git cherry` patch 等价性）为准：已合入（含重复点击、CLI、FF、squash/cherry-pick）幂等同步为 `merged` 并回收干净 Worktree/分支（刷新与重启不复活）；未合入的分支缺失与零差异自动清理过期 `pending` 卡并给出准确原因（绝不误导「请先提交工位改动」或假合并），其他活跃/脏/未合入工位受严密保护。
   - **Git 子进程 Node PATH 注入与 MERGE_HEAD 真实核验回滚**：所有 Git 子进程统一通过 `src/host/git-env.ts` 归一化 `PATH` 并补充经校验的 Node 运行时目录（不跳过 `--no-verify`、不修改用户 hook），确保 `#!/usr/bin/env node` 仓库 hook 在无全局 Node 的 Windows/DSH 环境下正常执行；合并失败时二次核验 `MERGE_HEAD` 与 `git merge --abort` 结果，安全保留无关改动并给出可读中文诊断，绝不误报「已自动回滚」。
4. **双层活状态数据防漂移**：
   - 底层会话增删、状态、水位与 Git Worktree 拓扑由运行时事件事实层自动同步，确保用户绕过 PM 直接操作工位会话时状态不漂移。

---

## 三、存储与容灾 Spec（零工作区污染硬红线）

1. **严禁向用户项目文件夹写入任何 `.xxx` 隐藏文件或缓存目录**，绝不强迫用户修改 `.gitignore`。
2. **DSH 根目录按工作区名受管存储**：
   - 路径范式：`~/.dsh/plugins/pixel-pm/projects/<WorkspaceName>--<shortHash>/`
   - 核心文件分工：
     - `project.md`：项目客观档案（定位与技术栈、当前主线与活跃分支、核心模块地图、近期交付摘要）；
     - `memory.md`：PM 长期磨合记忆（已自动沉淀口径、避坑经验、协作习惯与冷历史线索，支持用户直接内联编辑/清空以排查深层提示词污染）；
     - `preferences.json`：当前项目对 DSH 根目录 `global-preferences.json` 的两级覆盖配置（协作偏好含「PM 工具权限」与「新任务模型偏好」，支持一键还原默认）；
     - `meta.json`：三锚点恢复指纹（`gitRemoteUrl / repoRootCommit`、`lastPath`、`workspaceName`、`unboundAt`）；
     - `history/`：PM 隐身对话历史分段归档。
3. **删工作区不删 PM 档案**：
   - 工作区被删除或移动时仅软解绑保留档案，重建工作区时按三锚点自动识别提示，并在 UI 提供「恢复档案」手动入口。

---

## 四、视觉与交互 Spec（以 v0.7 原型为准）

1. **像素虚拟工作室**：
   - 顶栏极致简洁零图例；Bento 网格整数倍动态扩容（`1×1 / 2×1 / 1×2 / 2×2`），严禁回退 `+1` 溢出盒；
   - **无虚线外框与全局不撞色 Worktree 桌系**：通过共享调色模块（`src/client/worktree-palette.ts`）为页面内全部可见 Worktree 统一分配低饱和桌面配色 + 桌角极小同色分叉像素点，同 Worktree 多会话保持同色，不同 Worktree 强制不撞色（两阶段确定性哈希冲突消解 + 超容量动态合成且满足 WCAG AA 芯片对比度），画布、悬停卡与任务抽屉完全一致；非 Worktree 文档/调研工位采用暖胡桃木桌 + 极小文档纸页微标；
   - 完成态统一为与报错 `!`、待确认 `?` 同家族的 **`7×7` 正方形极简翠绿白对勾**，与分支合并决策彻底解耦。
2. **覆盖式可拖拽任务抽屉**：
   - 绝对定位覆盖永不挤压画布，带展开高度记忆与无形顶边拖拽热区；
   - 抽屉顶栏直接集成 `全部项目 | 当前 · <工作区名>` 作用域开关（无冗余列表 icon、上下边距严格对称）；当前工作区显示名最多 10 个可见字符（含末尾省略号「…」），截短前先剥离全局短名末尾既有的 `~` / `…` 且只保留一个省略标记（如 `DSHPixelManagerPanel` 显示为 `当前 · DSHPixelM…`，9 字符的 `Downloads` 保持完整），完整工作区名通过按钮原生 `title` 悬浮提示保留，胶囊单行且不挤压右侧「展开 / 收起」按钮，左右计数与选中态语义不变。
   - **筛选/搜索单行响应式工具栏**：展开后的筛选与搜索始终同处一行（`flex-wrap: nowrap`），断点以抽屉自身宽度为准（CSS 容器查询，常量统一于 `src/client/task-drawer-layout.ts`）：宽度 `> 660px` 时「全部」+ 4 项状态筛选完整内联（状态项带彩色 SVG 图标，5 项均带实时计数；两位/三位计数下仍保留 ≥`150px` 搜索框），`≤ 660px` 时折叠为左置「筛选」按钮 + 左锚点浮层菜单，菜单项保留图标、计数与 `aria-checked` 选中态（「全部」留图标占位对齐），按钮以 `aria-label` + 选中条件 chip 反馈，不隐藏功能、不丢 `statusFilter` 与计数；搜索框动态宽度（`150–280px`），`≤ 360px` 时收成搜索 icon 并以覆盖工具栏整行的浮层展开，不把行撑成两行，失焦保留查询并在 icon 显示激活反馈（`title` 与 `aria-label` 同含关键词），清空 / `Escape` 收回并把焦点归还 icon；浮层内输入框与清空按钮间 `Tab` 保持展开、清空按钮可键盘触发、点击搜索框非输入区域聚焦输入框、IME 组合期间 `Escape` 忽略、纯空白查询不激活；跨断点缩放自动收起失效浮层（含 `0.5px` 浮点边界，JS 与 CSS 同用浮点宽度），筛选/查询/结果/计数保持，抽屉高度记忆（`250px ↔ 44px`）、拖拽、作用域胶囊与任务行语义均不变。
3. **PM 右侧工作台（仅 `对话 | 项目状态` 两标签）**：
   - `对话`：单一无缝连续历史流 + 低调人话切段分割线（可展开前文摘要）+ DSH 同款右侧悬浮一杠一杠微缩定位条 + 流内分支验收卡 + 输入框上方待合并轻提醒条；
   - `项目状态`：**全模块可折叠、零说明文字**（`当前进展`、`待定口径`、默认折叠的 `记忆与规范` 含可编辑 `project.md`/`memory.md` + 确定性白名单可手动增删且无数字角标的仓库规范引用 + `恢复档案`、`PM 协作偏好` 7 项两级覆盖控件，含第 7 行「新任务模型偏好」——带「同 PM 模型」是/否开关，关闭后展开 DSH 风格搜索+provider 分组+底部推理强度滑块选择器，支持恢复上次有效选择/预选 PM 模型、失效提示与安全回退）。
4. **全界面零 Emoji 红线**：所有图标统一使用 Crisp SVG 与宿主主题 Token（`--dsw-alias-*`）。

---

## 五、分阶段推进建议与工程门禁

1. **建议里程碑切片**（可按实测 API 灵活调整顺序）：
   - **M1 · DSH 插件骨架与存储底座**：基于 `dsh-doc` 校验当前 DSH 版本与可用 Host/Client Service，搭起插件包、`sidebar.session.action` 顶置入口、`main` 面板挂载，以及 DSH 根目录零污染存储 + 三锚点恢复模块；
   - **M2 · 像素工作室画布、抽屉与原生会话无缝切换**：把 `src/layout/bento-grid.ts` 与 `src/contracts/` 绑定真实 `workspaces / sessions` 运行时状态，落地像素画布、覆盖抽屉与原生全宽视图双向切换；
   - **M3 · PM 运行时大脑与 Worktree 编排**：接入受控提示词（`prompts/system/*.md`）、PM 隐身连续历史流、Worktree 隔离与流内验收合并、后台水位静默治理、`project.md`/`memory.md` 自动维护与 `项目状态` 面板。
2. **六道不可绕过门禁**：
   - 每次核心改动遵循 [AGENTS.md](../../AGENTS.md)：先对齐 OpenSpec，统一契约于 `src/contracts/office-panel.schema.ts`，提示词严守 `src/prompts/registry.ts` 预算与墓碑词红线，提交前跑通 `node scripts/verify.mjs`（OpenSpec + tsc + TypeBox + ast-grep + Knip + Promptfoo）。
