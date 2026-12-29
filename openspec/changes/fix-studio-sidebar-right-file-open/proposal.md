# Change Proposal: fix-studio-sidebar-right-file-open

## 背景与问题

在虚拟工作室（`main` 槽位 `pixel-studio`）内嵌的原生 DSH 对话流（PM 对话、简单问答、工位预览）中，用户点击消息里的文件链接/路径（例如 `D:\DSHPixelManagerPanel\docs\reports\reboot-session-audit-2026-12-29.html`）、交付卡片、工具调用文件行、文件引用胶囊或变更审阅入口时，界面弹出「无法打开文件 / `sidebarRight: no session surface is mounted`」错误对话框。

经源码定位，该异常由 DSH 客户端核心 `@deepseek-ai/dsh-client-ui-sidebar-right/src/client/service.ts`（`SidebarRightController.require()`）抛出：

1. `@deepseek-ai/dsh-client-ui-sidebar-right` 将当前挂载的右侧栏 session surface 严格绑定到 `layout.panelInfo.activePanelId === null` 且存在选中原生会话的状态；只要当前停留在全局面板 `pixel-studio`（`activePanelId !== null`），`sidebarRight.mounted` 恒为 `undefined` 且 `RightbarRoot` 保持隐藏。
2. DSH 重启后若尚未选中原生会话，或当前对话为隐藏的 PM 会话（`origin: 'side'`，仅以 `controllerOperation` retain 而非 `mainView` 挂载），`sidebarRight` 同样没有已挂载/已采纳（adopted）的 session surface。
3. `@deepseek-ai/dsh-client-ui-chat`、`deliverables`、`tool`、`reference`、`plan`、`skill`、`subagent` 等入口均直接调用 `ctx.sidebarRight.openResource` / `openTab` / `openContent`，在无挂载 surface 时同步抛出 `sidebarRight: no session surface is mounted`，并被 `ChatView` 捕获为「无法打开文件」阻断弹窗。

## 目标与方案

在插件客户端引入严格受限于虚拟工作室作用域的兼容桥接层 `src/client/sidebar-right-bridge.ts`，并在 `src/client/index.ts` 生命周期内安装与卸载：

1. **严格作用域守卫（零劫持、零回归）**：仅当 `layout.panelInfo.activePanelId === 'pixel-studio'` 且 `sidebarRight.mounted.getSnapshot() === undefined` 时生效；在正常原生会话（`activePanelId === null`）或其他插件全局面板中 100% 透传原方法，插件卸载或热重载时完整还原。
2. **先确保可用原生 Session Surface 再执行 DSH 原生右侧栏打开**：
   - 若资源来源于普通工作区一级会话（如工位预览或非 `side` 调研会话），通过 `uiWorkspace.openSession(originSessionId)` 挂载该会话的原生视图与右侧栏 surface；
   - 若资源来源于隐藏 PM 会话（`origin: 'side'`）或地址未携带会话 ID，则优先复用已由 `mainView` 保留的普通原生会话（仅 `layout.selectPanel(null)` 显露其 surface），否则选择同工作区或最近活跃的非归档普通会话，必要时通过 `uiWorkspace.openWorkspace(workspaceId)` 连接工作区空白会话（仅在完全无工作区时才回退到源会话本身），避免将隐藏 PM 会话误曝光为主视图默认选择；
   - 通过 `sidebarRight.retain(targetSessionId, signal)`（并立即在打开后释放临时 hold）及 `sidebarRight.mounted` 订阅等待 surface 完成挂载与 store 采纳，再调用原始 `openResource` / `openTab` / `openContent`，完整保留 DSH 原生文档预览、行号跳转、变更审阅与权限校验。
3. **合规二次兜底（不绕过路径与权限校验）**：若因宿主状态（如 `uiWorkspace` 不可用、会话已失效或挂载超时）无法挂载 session surface，对本地 `dsh-resource://file/...` 资源先通过 `remote.workspaceFiles.stat` 完成宿主侧路径与权限校验，再在 `remote.desktopFiles.canOpen()` 允许时调用 `remote.desktopFiles.open({ path })` 使用系统默认程序打开；对 `browser` 外链标签在校验 `http:` / `https:` 后回退 `window.open(..., '_blank', 'noopener,noreferrer')`；绝不再向用户弹出 `sidebarRight: no session surface is mounted`。
4. **最小改动与防冲突边界**：仅新增独立模块、回归测试与 OpenSpec 变更，只在 `src/client/index.ts`、`package.json`、`scripts/build-bundle.mjs` 做极小接入，不改动其他并行工位正在修改的画布与组件文件。
