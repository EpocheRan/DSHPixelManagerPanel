# Change: 多小兄弟无限并行、同轮多任务派发与 v4 归档调度融合

## Why

会话管理与归档方案 v4（`implement-pm-session-archive-v4`）已开发落地，但对照真实运行代码审计出五处跨模块冲突与线上断层：
1. **小兄弟与 v4 归档脱节**：`trackDispatchedSession` 仅对 `desk` 写入 `dispatchedSessionIds` 与 `sessionLifecycles`，`WorkspaceArchiveGovernor` 又只排除单个 `quickQaSessionId`，导致撤下画布的历史小兄弟被 v4 误判为用户手开会话并在摘要卡反复提示“建议收”。
2. **「（续）」接棒在 `followup_desk` 断层**：`pm-engine.ts` 已在续接高水位工位时通过 `executeWorkerHandoff` 开了「（续）」新会话，但 `host/index.ts` 仍用旧 `targetSessionId` 注册 `waitGuard` 并返回给 PM，导致 PM 等待锁卡死在新旧会话错位上；且缺少沿 `handoffChildSessionId` 自动改投和已归档会话自动恢复。
3. **单槽位小兄弟硬编码**：契约、存储、回传、只读锁重建、座位过滤和前端交互全按单个 `quickQa` / `quickQaSessionId` 实现，不支持 PM 同时派出多名只读调研小兄弟且无上限展示。
4. **画布几何碰撞**：领队区虚线写死在 `bx + 47`，PM 桌右侧仅剩 `20px`，站 2 个及以上小兄弟会撞穿虚线踩进右侧马仔工位区。
5. **同轮硬封口阻断多任务并行**：`PmDispatchWaitGuard` 在同轮派完第一个任务后封死后续全部工具调用，用户一句“同时查 A/B/C”无法在同轮派出多个不同任务。

## What Changes

- **统一花名册与 v4 归档接管**：扩展 `WorkspaceSessionLifecycleSchema` 增加 `role?: 'desk' | 'qa'` 与 `missionEnded: 'merged' | 'handed_off' | 'qa_done' | null`；所有 `qa` 会话写入 `dispatchedSessionIds` 与 `sessionLifecycles`，完结/退出时统一交由 `WorkspaceArchiveGovernor` 按“使命结束 · 30 分钟无互动”软归档，并清零 `awaitingReport` 与等待锁；分座位循环排除全部 `qa` 与历史 PM 会话。
- **多小兄弟无上限存储与交互**：`QuickQaSessionSchema` 补 `sessionId`，`PmMeta` / `PmLeader` 增加 `quickQas` 数组（同时保持 `quickQa` / `quickQaSessionId` 镜像最新一项以向后兼容）；前端 `ActiveTarget`、悬停卡、工作台、关闭与转正均按 `sessionId` 精准操作。
- **同轮不同任务并行派发**：`PmDispatchWaitGuard` 在同轮派发后继续硬拦截 `snapshot`/`read_file`/`write_file` 轮询与同指纹重复派发，放行不同任务指纹的并发 `start_quick_qa`/`dispatch_desk`/`followup_desk`/`promote_quick_qa`。
- **修复 `followup_desk` 续接闭环**：支持沿 `handoffChildSessionId` 链自动改投、对已归档工位/小兄弟先自动 `unarchiveSession`、向 `waitGuard` 与工具返回值透传实际生效 `followed.sessionId` 及变更原因；小兄弟自动回传正文上限收敛至 `1200` 字。
- **弹性多小兄弟像素画布与 Bento 布局**：放宽 `BentoPodLayoutSchema.desksPerRow` 为正整数并补充 `qaCols`/`qaRows`/`dividerX`/`deskStartX`；小兄弟在 PM 右侧横排推进虚线与工位起点，挤不下时自动扩双列（`colSpan = 2`），超过单排上限再在 PM 右侧下方折第二排并联动 `rowSpan`。

## Impact

- Affected specs: `pm-session-governance`, `pixel-office-pm`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/storage/pm-store.ts`, `src/host/pm-dispatch-wait-guard.ts`, `src/host/pm-engine.ts`, `src/host/workspace-archive-governor.ts`, `src/host/runtime-hub.ts`, `src/host/index.ts`, `src/layout/bento-core.ts`, `src/layout/bento-grid.ts`, `src/client/types.ts`, `src/client/api.ts`, `src/client/task-synthesis.ts`, `src/client/components/PixelStudioCanvas.ts`, `src/client/components/PmWorkbench.ts`, `src/client/components/StudioMainPanel.ts`
