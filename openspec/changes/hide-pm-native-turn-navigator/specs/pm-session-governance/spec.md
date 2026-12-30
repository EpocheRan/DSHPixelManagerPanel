# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: PM 嵌入对话稳定隐藏左侧原生 TurnNavigator 且隔离无残留
在 PM 嵌入对话（`.pm-studio-native-conv[data-pixel-studio-role="pm"]`）中，客户端 MUST 通过作用域限定的语义 CSS 与增量 DOM 清洗双重机制稳定隐藏 DSH 原生左侧 `TurnNavigator` 轮次跳转条（包括初始未挂载、延迟挂载空 `<nav>` 及 `@tanstack/react-virtual` 异步插入 `button[data-index]` 的全生命周期），使其完全不可见、不占布局宽度且无透明可点击/可聚焦区域；隐藏规则 MUST NOT 依赖易变的 CSS Module 哈希类名，MUST 完整保留右侧 PM 自有 `PmTimelineMinimap` 及其悬停/点击跳转交互，MUST NOT 误隐藏非 PM 嵌入会话（工位/快速问答）、普通 DSH 原生会话的 `TurnNavigator` 或其他导航元素（如会话层级面包屑），且在视图切换、会话切换、流式渲染、工作台关闭重开或组件卸载/角色变更时 MUST 正确清理附加隐藏标记、不残留全局隐藏。

#### Scenario: 宽屏 PM 对话延迟挂载与异步虚拟按钮渲染下左侧原生跳转条完全隐藏且右侧保留
- **WHEN** 用户在宽屏视口打开 PM 嵌入对话，DSH `ChatView` 在 `scroll.initialized` 后延迟挂载原生 `TurnNavigator` 的 `div.slot > nav`，随后虚拟列表异步向其内部插入多个 `button[data-index]` 节点（数量低于全量重扫阈值）
- **THEN** 原生 `TurnNavigator` 槽位与 `<nav>` 全程保持 `display: none`、宽高为 `0` 且无透明命中/可点击区域；右侧 PM 自有 `PmTimelineMinimap` 正常显示，悬停展开列表与点击平滑跳转功能不受影响

#### Scenario: 非 PM 工位、普通 DSH 原生会话与卸载或切换后不误隐藏且无残留
- **WHEN** 用户打开非 PM 嵌入会话（`role !== 'pm'`）或普通 DSH 全屏原生会话，或在 PM 对话中执行工作台关闭重开、切换会话、卸载组件或将容器角色切离 `'pm'`
- **THEN** 非 PM 嵌入会话与普通 DSH 原生会话的原生 `TurnNavigator` 保持可见可用，PM 隐藏样式仅作用于 `[data-pixel-studio-role="pm"]` 内部；PM 对话关闭重开或切换会话后左栏仍稳定隐藏、右栏正常；组件卸载或角色离开 `'pm'` 时已附加的 `data-pm-native-turn-nav` 与对应 `aria-hidden` 标记被清理恢复，不残留全局隐藏
