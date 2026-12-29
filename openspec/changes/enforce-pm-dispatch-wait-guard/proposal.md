# Change Proposal: enforce-pm-dispatch-wait-guard

## 背景与问题
1. 尽管 `prompts/system/pm-leader.md` 与 `pixel_pm_studio` 工具返回中的 `nextStep` 已要求 PM「异步派发后立刻结束本轮，严禁轮询 `snapshot`，等待系统自动回传」，但该规则此前仅停留在系统提示词软约束层，缺少引擎级强制保障。
2. 在真实运行中，PM 在成功调用 `dispatch_desk` / `followup_desk` / `start_quick_qa` 后，仍可能在同一轮（同批次或下一步）继续调用 `snapshot` / `read_file` / `write_file` 或重复派发；或在等待工位回传期间（尤其当用户追问 loading 进度时）悄悄调用 `snapshot` / `read_file` 轮询状态，造成多余模型步数、重复派活风险与不良体验。
3. 经查证当前运行的 DSH（`0.4.0-rc.1`）`dsh-agent-loop` 与 `dsh-tools` 源码：
   - `ToolRunContext.concludeTurn()` 会在工具批次结束后立即跳过后续模型步，导致 PM 无法输出简短确认回复或附带模型/附件降级提醒；
   - `tools.guard` 在 `ToolExecutionPipeline.prepare()` 阶段（即 `tool.execute()` 之前）同步执行，且接收完整 `execution`（含 `name`、`arguments`、`agent`），可返回带结构化 `info.code` 的 `ToolGuardDenial`；同时 `pixel_pm_studio` 默认按 `exclusive` 串行批次执行，且 `agent/pre-step` waterfall 可作为失控重试熔断阀。

## 目标与方案
1. **独立引擎状态机（`src/host/pm-dispatch-wait-guard.ts`）**：
   - 按 `archiveId` / `pmSessionId` 维护 **当前轮次派发封口态**（`sealedByDispatch`）与 **按目标 `workerSessionId` 维度的等待回传集合**（`awaitingSessions`），与 `PmStore.dispatchedSessions` 对齐以支持重启恢复与防死锁清理。
2. **双层硬拒绝防线**：
   - **同轮派发即止（`PM_TURN_DISPATCH_SEALED`）**：`dispatch_desk` / `followup_desk` / `start_quick_qa` 成功返回后立即封口当前 PM 轮次；同轮内后续任何工具调用（含 `snapshot`、`read_file`、`write_file`、`add_pending_note`、`rebind_archive` 或再次派发）在 `agentTools.guard`（`prepare` 阶段）与 `pixel_pm_studio.execute` 防御层均被硬拒绝且**不实际执行**；返回明确稳定错误码与当前等待的 `sessionId`，避免模型误判失败而重派；连续多次撞墙时由 `agent/pre-step` 熔断终止失控轮次。
   - **等待期禁轮询（`PM_AWAITING_WORKER_RETURN`）**：当该 PM 存在未回传会话且进入新轮次（如用户追问 loading 进度）时，硬拒绝 `snapshot` 与 `read_file` 轮询调用，并返回正在等待的 `sessionId` 列表，要求 PM 仅基于已知派发事实说明正在等待自动回传；对与当前等待任务完全同指纹的重复派发返回 `PM_DUPLICATE_AWAITING_DISPATCH` 防呆拒绝。
   - **不破坏正常能力**：用户在新轮次发起新任务/续接/调研时允许正常派发（并行多任务）；非派发且无待回传任务轮次的 `snapshot` / `read_file` / `write_file` 管理能力不受影响；已有 `[系统自动回传]` 注入与总结流程保持完整可用。
3. **全路径解锁与防死锁**：
   - 按 `workerSessionId` 精确解锁：多任务并行时 A 回传仅解除 A，B 仍保持等待不串台、不提前解锁；
   - 派发失败（`ok: false` / 抛错 / 待确认）绝不封口、绝不挂起等待；
   - 目标会话进入 `error`、异常/中止 `turn/end`、被移除/归档/删除、超过等待超时阈值或非运行态陈旧窗口、以及宿主重启恢复校验时，均自动清理等待态与持久化 `awaitingReport`，绝不永久锁死。
4. **可观测性与契约对齐**：
   - 在 `src/contracts/office-panel.schema.ts` 为 `PmLeaderSchema` 补充可选 `awaitingDispatches` 契约，在 `RuntimeHub.buildSnapshot()`、PM 系统提示词动态上下文块、工具返回值与结构化护栏日志中统一暴露当前等待的 `sessionId` 列表。
5. **自动化验证**：
   - 新增引擎级测试脚本 `scripts/test-pm-dispatch-wait-guard.mjs`，覆盖同轮派发后立即调用 `snapshot`/`read_file`/`write_file`/重复派发被硬拒且不执行、等待期追问进度禁轮询、自动回传精准解锁、派发失败/目标 `error`/中止/移除/超时/重启恢复解锁、多任务并行与跨工作区不串台、用户新任务可派发、非派发轮次不受影响、以及失控重试 `agent/pre-step` 熔断；并确保既有测试与 `pnpm verify` 全绿。
