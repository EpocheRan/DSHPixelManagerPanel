# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: PM 对话自动产物卡片投递与左键默认应用直开
当工位或只读调研会话在完成轮次产出内容型交付文件（优先识别 DSH `deliverables/presented` 与 `present` 声明，其次受控识别新建或答复声明的 HTML、图片、Office、PDF、数据表与压缩导出文件，严格排除普通源码与配置文件）时，Host SHALL 校验文件真实存在与工作区归属、提取真实元数据并幂等去重持久化至 `meta.deliverables`，Client MUST 在 PM「对话」流内自动展示产物卡片（不与分支验收卡、自动回传隐藏和右键菜单冲突）；左键单击产物项 MUST 通过 Host 经受信任 ID 二次校验后调用 DSH `desktopFiles.open` 或无 Shell 跨平台原生命令直接以系统默认关联应用打开（不依赖 `sidebarRight` session surface），失败时 MUST 显示明确错误并提供复制路径或内置预览回退。

#### Scenario: 工位完成并产出 HTML、图片或 Office 交付物后自动在 PM 对话展示卡片
- **WHEN** PM 派发的工位或只读调研会话调用 `present` 声明或新建产出 `.html`、`.png`、`.xlsx` 等交付文件并完成本轮执行，同时编辑了若干 `.ts` 源码文件
- **THEN** Host 仅采集校验通过的交付物（不把普通 `.ts` 源码当交付物），写入 `meta.deliverables` 并推送快照，PM「对话」流自动展示包含真实文件名、类型图标、路径、大小、来源工位与时间的产物卡片，支持多文件与历史留存

#### Scenario: 重复完成事件、重放与重启后产物卡片幂等去重且持久化恢复
- **WHEN** 同一工位完成事件被重复触发、同一产物文件在后续轮次被更新，或用户刷新页面、切换会话、重启 DSH
- **THEN** 相同规范路径的产物原地更新而非重复叠加卡片；已持久化产物在刷新与重启后完整恢复；无产物的旧档案与旧消息正常兼容展示且不泄漏原始回传载荷

#### Scenario: 在 PM 视图无活跃 Session Surface 时左键单击直接调用系统默认应用打开
- **WHEN** 用户位于虚拟工作室 PM 对话视图且 `sidebarRight.mounted` 为 `undefined`，左键单击产物卡片中的文件项
- **THEN** Client 请求 Host `/api/pixel-office-pm/deliverable/open`（仅传受信任 `deliverableId`），Host 二次校验文件存在与工作区归属后直接调用 DSH `desktopFiles.open` 或无 Shell 跨平台原生打开命令调起对应默认应用，不切换至原生会话且不弹出 `sidebarRight` 报错

#### Scenario: 越权路径、缺失文件或系统打开失败时安全拒绝并给出明确错误与回退
- **WHEN** 请求打开的产物 ID 不存在、目标文件已被删除、路径指向工作区外或经符号链接逃逸，或系统默认应用调用失败
- **THEN** Host 严格拒绝打开且不执行任何 Shell 拼接命令，返回结构化错误原因；Client 在卡片区显式呈现错误信息并提供「复制路径」与可选内置预览回退，不静默无反应且不影响已有普通文件链接与右键菜单
