# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 虚拟工作室无挂载右侧栏 Surface 时的文件与资源打开兼容治理
当用户位于虚拟工作室（`activePanelId === 'pixel-studio'`）且 DSH `sidebarRight` 当前无已挂载 session surface 时，系统 SHALL 在内嵌对话触发右侧栏资源或标签打开前先确保并挂载可用的原生 session surface，再按 DSH 语义执行原始打开动作，绝不再抛出 `sidebarRight: no session surface is mounted` 或弹出「无法打开文件」错误框；无法挂载 surface 时 MUST 在经宿主路径与权限校验后安全回退系统默认程序或新标签页；在正常原生会话及其他插件主面板下 MUST 100% 透传原生行为且卸载时完整还原。

#### Scenario: 在虚拟工作室 PM 对话中点击生成的文件链接成功打开且不弹错
- **WHEN** 用户位于虚拟工作室（`activePanelId === 'pixel-studio'`），`sidebarRight.mounted` 为 `undefined`，用户点击 PM 对话中的文件链接（如 `D:\DSHPixelManagerPanel\docs\reports\reboot-session-audit-2026-12-29.html`）
- **THEN** 兼容桥接层先解析并挂载可用的原生 session surface（优先复用已有原生会话或同工作区普通会话而非强行暴露隐藏 PM 会话），待右侧栏 surface 就绪后调用 DSH 原始 `openResource` 预览该文件，不抛出 `sidebarRight: no session surface is mounted`，亦不弹出「无法打开文件」对话框

#### Scenario: 重启后无活跃原生会话选中时点击文件仍能自动挂载 Surface 并打开
- **WHEN** DSH 重启后尚未选中任何原生会话（无 `mainView` 会话、`sidebarRight.mounted === undefined`），用户直接在虚拟工作室 PM 对话或工位预览中点击文件链接、交付卡片或工具调用文件路径
- **THEN** 系统自动从目标工作区挑选可用普通会话或连接工作区空白会话以挂载 `sidebarRight` surface，并在 surface 采纳完成后正常打开目标文件预览

#### Scenario: 无法挂载 Session Surface 时按权限校验后安全回退系统默认程序或新标签
- **WHEN** 用户在虚拟工作室点击本地文件链接或外链，但 `uiWorkspace` 不可用或右侧栏 surface 挂载超时失败
- **THEN** 本地文件先经 `workspaceFiles.stat` 校验通过后通过 `desktopFiles.open` 在系统默认程序打开（权限或路径校验拒绝时不执行打开），`browser` 外链仅对 `http:` / `https:` 回退 `window.open`，且不弹出 `sidebarRight: no session surface is mounted` 错误框

#### Scenario: 正常原生会话与其他插件面板中打开文件保持零回归零劫持
- **WHEN** 用户位于正常 DSH 原生会话（`activePanelId === null` 且 `sidebarRight.mounted` 已挂载）或其他插件注册的主面板中点击文件链接或调用 `sidebarRight` API
- **THEN** 桥接层直接透传调用 DSH 原始 `sidebarRight` 方法，不拦截、不切换面板、不改变其他插件的侧栏与文件预览行为；插件卸载或热重载后 `sidebarRight` 原始方法完全还原
