# Change Proposal: pm-deliverable-cards-and-direct-open

## 背景与问题

当前当工位或只读调研会话产出用户可直接查阅的文件级产物（如 HTML 报告、图片、Office 文档、PDF、导出表格等）时：

1. `RuntimeHub.notifyDispatchedWorkerSettled` 仅提取工位最后一条纯文本回复并回传给 PM，未提取 DSH `deliverables/presented` 事件与内容产物元数据，导致 PM 对话流中没有任何直观的产物卡片，用户必须切回原工位会话中翻找文件。
2. 在虚拟工作室 PM 视图中点击 Markdown 文件路径默认走 DSH `sidebarRight` 预览（且在无挂载 session surface 时报错或必须切离工作室），无法实现用户期望的「左键单击直接用系统默认关联应用打开（HTML 用浏览器、图片用看图器、xlsx 用 Excel 等）」。

## 目标与方案

构建完整的「PM 对话产物投递引擎 + 左键默认应用直开」闭环：

1. **契约先行（TypeBox）**：在 `src/contracts/office-panel.schema.ts` 新增 `PmDeliverableCategorySchema` 与 `PmDeliverableItemSchema`，并在 `PmMetaSchema` 与 `PmLeaderSchema` 中以向后兼容的可选字段 `deliverables` 持久化与下发。
2. **精准产物识别与幂等持久化（Host `src/host/deliverable-engine.ts`）**：
   - **一级权威识别**：自动捕获工位/调研会话在完成轮次中的 DSH `deliverables/presented` 事件与成功 `present` 工具调用声明的常规文件。
   - **二级受控自动捕获**：当工位通过 `write`/`str_replace_editor(create)` 创建或于最终答复中显式产出非源码内容型文件（白名单扩展名：`.html/.htm`、图片、Office 文档、`.pdf`、`.csv/.tsv`、`.zip`）时自动识别，严格排除普通源码/配置/普通 Markdown/构建产物目录（`.git`、`node_modules`、`dist`、`openspec` 等），不把改动过的源码文件误判为交付物。
   - 所有产物均校验真实存在与工作区/Worktree 路径归属并读取真实文件大小，按 `(sourceSessionId, canonicalPath)` / `canonicalPath` 幂等去重并持久化至 `meta.json`，刷新/重启/切会话后稳定保留不重复。
3. **安全左键直开系统默认应用（不依赖 `sidebarRight`）**：
   - 新增 `POST /api/pixel-office-pm/deliverable/open` 与 `POST /api/pixel-office-pm/deliverable/dismiss`；客户端仅传受信任的 `deliverableId`，Host 回查持久化产物并二次校验存在性与工作区归属（防符号链接逃逸、防越权、防不存在路径）。
   - 优先调用 DSH 官方 Host 服务 `ctx.desktopFiles.open`，无该服务时走无 Shell 拼接的跨平台安全 `execFile`（Windows `explorer.exe` + 安全 `pathToFileURL` 编码、macOS `open`、Linux `xdg-open`），严禁 `cmd /c` / `shell: true` / 任意 URL。
4. **PM 对话产物卡片与失败兜底（Client）**：
   - 在 PM「对话」流内新增独立卡片区 `PmDeliverableTray`（与分支验收卡、自动回传隐藏、归档纪要及右键菜单零冲突），展示文件名、Crisp SVG 类型图标、路径、大小、来源工位与时间；支持多文件展开与收起。
   - 左键单击直接调起默认应用；打开失败时在卡片区显式展示错误原因并提供「复制路径」「内置预览」兜底动作，绝不静默无反应。
