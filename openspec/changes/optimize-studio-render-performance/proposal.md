# Change Proposal: optimize-studio-render-performance

## 背景与问题
1. `PixelStudioCanvas` 当前以不受限的 60~144 FPS `requestAnimationFrame` 死循环每帧全量重绘高 DPI 像素办公室画布（含每帧重算 Bento 布局、重创绘制闭包、数千次地板/后墙 `fillRect` 调用与全量 GPU 纹理提交），且在窗口隐藏或画布不可见时仍持续空转，导致 DSH `renderer` 与 `gpu-process` 在静止空载状态下持续占用约 70% 单核 CPU 与持续 3D GPU 负载，并在老旧核显驱动或高内存压力下诱发 DWM/显卡花屏崩溃。
2. `NativeConversationHost` 在 PM 嵌入对话视图上挂载了无节流且监听 `characterData: true` 的全子树 `MutationObserver`，每次流式输出单 token 都会同步全量扫描整个对话历史的 `[data-chat-flow-kind]`、`[role="tooltip"]` 与所有 `<li>` 的 `.textContent`；同时 `props.useSession((s) => s)` 全量订阅整个会话对象，导致流式推理期间主线程严重卡顿。

## 目标与方案
1. **像素画布低负载渲染管线（`PixelStudioCanvas`）**：
   - 将像素动画节流至约 8 FPS（基于时间戳步进保持原动画视觉节奏一致），避免 60~144Hz 无效 VSync 唤醒与 GPU 轰炸；
   - 对用户交互（悬停目标切换、点击选中、缩放调整、尺寸变化、快照更新）触发即时单帧重绘，确保零交互延迟；
   - 当 `document.hidden` 为真或画布容器不可见/尺寸为 0 时完全暂停渲染调度，恢复可见后立即重绘并恢复节流动画；
   - 将静态木地板与后墙缓存至离屏 Canvas（仅在画布像素尺寸、缩放比或 DPR 变化时重建），并在组件卸载时释放离屏缓冲；
   - 将绘制函数与 Bento 布局/任务分组排序移出每帧热路径，仅在依赖数据或视口尺寸变化时重算。
2. **PM 嵌入对话增量观察与精准订阅（`NativeConversationHost`）**：
   - 将 `props.useSession((s) => s)` 收窄为仅返回 `settling` 布尔值的精准 selector，避免流式输出触发外层组件无效重渲染；
   - `MutationObserver` 对非目标对话流节点（如 `assistant` 流式内容区）在回调入口 O(1) 剪枝跳过，并对受影响的目标节点按帧合批增量处理（大批量首次载入时合并为单次全量扫描），在完整保持自动回传隐身能力的前提下消除流式输出期间的 DOM 扫描风暴。
