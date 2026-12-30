# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: PM 微缩时间轴滚底对齐与全场景活动节点同步
在 PM 嵌入对话中，右侧自有 `PmTimelineMinimap`（`data-pm-minimap="true"`）的活动节点判定 MUST 兼顾滚动边界与视口几何：当滚动容器滚至底部（`scrollTop > 0` 且剩余距底 `<= 阈值`）或内容未溢出时，MUST 判定最后一个有效节点为活动节点；滚至顶部时 MUST 判定首个节点为活动节点；滚动至中间区域时 MUST 按视口焦点高亮对应节点。长对话可滚动轨道与弹层 MUST 精确贴合首末视觉位置且不留末尾死区；内容增高、窗口缩放、隐藏回传、切段、局部重建、会话切换与 keep-alive 恢复 MUST 正确同步，卸载时 MUST 完整清理监听与 Observer 且不退化流式性能。

#### Scenario: 短对话与长对话滚轮滚至底部时活动标记到达最后节点且轨道视觉贴底
- **WHEN** 用户在 3 轮短对话、单轮对话或 30+ 轮长对话（含隐藏 `[系统自动回传...]` 行、历史切段或 `compaction` 节点）中通过滚轮或平滑滚动滚至对话最底部（含 1~2px 亚像素缩放偏差）
- **THEN** `PmTimelineMinimap` 最后一个节点标记为 `aria-current="true"`（`.active`），30+ 轮可滚动轨道的 `scrollTop` 贴合最大可滚动偏移使最底枚高亮短横线完全可见于底端；向上滚回中间或顶部时，活动高亮同步准确切换至对应中间节点或首个节点

#### Scenario: 点击跳转、流式增高、缩放、切换与显隐恢复后活动同步准确且无泄漏
- **WHEN** 用户点击微缩条跳转至顶部或中间节点后再滚回底部，或对话区发生流式助手内容增高、容器窗口缩放、节点 DOM 局部替换、会话切换、`display: none` keep-alive 显隐恢复，随后卸载组件
- **THEN** 上述所有场景中微缩条均能准确重算活动节点并保持滚底命中最后节点，悬停展开、点击平滑定位与闪烁高亮及左侧原生 `TurnNavigator` 隐藏隔离均不受破坏，卸载后所有事件监听与 `MutationObserver`/`ResizeObserver` 完整释放且流式输出期间不触发全量节点重扫
