# Change Proposal: worker-task-timer

## 背景与问题

在像素虚拟办公室中，当多个工位马仔（`OfficeTask`）与桌旁小兄弟（`QuickQaSession`）并发执行任务时，用户只能通过呼吸像素点或三点思考气泡判断“仍在运行”，无法直观感知每个正在执行任务的真实已运行时长，也难以在 30+ 并发会话中快速识别耗时过长或卡顿的任务。同时，DSH 原生 `session.createdAt` 代表会话创建时间、`session.updatedAt` 代表最近活跃心跳，均不能代表当前一轮任务的真实执行时长；若客户端为每个工位单独创建 `setInterval` 或每秒广播快照，还会破坏 30+ 并发下的渲染与事件循环性能防线。

## 目标与方案

1. **契约先行（TypeBox）**：
   - 在 `src/contracts/office-panel.schema.ts` 新增 `TaskTimerStateSchema`（`startedAtMs`、`runningSinceMs`、`accumulatedMs`、`endedAtMs`、`paused`、`source`），以可选字段挂载至 `OfficeTaskSchema.timer` 与 `QuickQaSessionSchema.timer`，向后兼容旧快照且无需修改磁盘持久化结构；
   - 在 `StudioSnapshotSchema` 新增可选 `serverTimeMs`，供客户端建立基于 `performance.now()` 的单调时钟锚点，免疫前后端时钟偏差与本地系统改时。
2. **Host 真实计时状态机与重启恢复**：
   - 新增纯状态机模块 `src/host/session-timer-tracker.ts` 并接入 `RuntimeHub`：以 `turn/start` 事件时间戳为唯一真实起点（衔接 Worktree 创建预热与派发锚点），Followup 再次提问或报错重试重置为 `00:00`，等待用户确认（`agent/paused` / `confirm`）暂停冻结并在 `agent/resumed` 后无缝续计，`turn/end` / `idle` / `error` 结算终值；
   - 插件热重载或 Host 重启后，`hydrateFromHost()` 对运行中会话尾扫 `session.snapshotEvents()` 定位当前未闭合的 `turn/start.time` 精确复原；会话移除、归档或关闭小兄弟时同步清理内存状态，防止泄漏。
3. **客户端单 RAF 视觉层渲染与零徽标冲突**：
   - 新增纯工具 `src/client/task-timer.ts`，客户端复用 `PixelStudioCanvas` 既有的单条 125ms RAF 循环，在叠加层为每个正在运行的工位马仔与小兄弟绘制深色半透明像素风计时胶囊（`mm:ss`、超 1h 自适应 `1:02:03` / `1h02m`、超 24h `1d02h`、长耗时温和变色），零额外 `setInterval`、零每秒 React 重渲染；
   - 运行态吸收工位 2×2 绿点与小兄弟三点气泡，多并发小兄弟自动启奇偶双层错位与紧凑格式避让 `QA_STEP_X=11` 与 PM 徽标；`confirm / error / done / read` 立即让位给现有 `? / ! / ✓` 徽标并在悬浮卡展示精确运行/暂停/完成耗时；提供顶栏 Crisp SVG 图标一键切换「常显 / 仅悬停 / 隐藏」。
