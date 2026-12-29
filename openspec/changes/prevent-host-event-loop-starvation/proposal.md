# Change Proposal: prevent-host-event-loop-starvation

## 背景与问题
1. 在多工位并行（4~13 个活跃或待查阅 Worktree 会话）运行期间，多个基于 `dsh-agy-link`（`dsh-tools-<port>`）的工位会话反复爆发 `calling "tools/call": unknown tool: <tool> (no-step-binding)`，导致 `grep` / `read` / `glob` / `pwsh` 等 MCP 工具调用全面失败（例如工位 `4ab423e3` 全部工具调用失败；此前端口 `59757` 亦出现波及 8 个会话的同因故障）。
2. 根因取证表明故障并非端口轮换，而是**宿主事件循环饥饿 × 桥接步骤重绑窗口（1,500ms）**耦合触发：
   - `RuntimeHub` 订阅高频 `api-session/activity` 事件并按 120ms 防抖触发 `notifyChanged()` → `buildSnapshot()`；
   - `buildSnapshot()` 在 DSH Host 主事件循环上同步遍历全部可见工位并调用 `WorktreeOrchestrator.inspectSessionWorktree()`；
   - `inspectSessionWorktree()` / `resolveActiveBinding()` / `isBindingMergedOrGone()` / `detectDefaultBaseBranch()` 在无缓存状态下为每个 Worktree 同步派发 7~10 次 `execFileSync('git', ...)`（Windows 下单工位约 425ms）；
   - 当存在 4~13 个 Worktree 工位时，单次 `buildSnapshot()` 同步阻塞 DSH Host 主线程 1,700ms~5,600ms（叠加广播可达 14.9s），远超 `dsh-agy-link` 桥接进程 `bridge.mjs` 在 `agy_tool` 步骤切换期等待 `lease.resume()` 的默认 `STEP_WAIT_MS = 1,500ms` 上限，引发全链路 `no-step-binding` 级联失效。
3. 此外，`ContextGovernor` 的 `readGitRefAnchor()` 与 `WorktreeOrchestrator` 的异步建树链路内部仍存在同步 `execFileSync('git', ...)` 调用，亦会在高并发阶段额外拉长宿主事件循环毛刺。

## 目标与方案
1. **快照构建零同步 Git 阻塞（`WorktreeOrchestrator` + `RuntimeHub`）**：
   - 为 `WorktreeOrchestrator` 新增非阻塞异步 Git 检测链路（`inspectSessionWorktreeAsync`）与基于 `stale-while-revalidate` 策略的快照缓存读取接口（`getCachedSessionWorktree`），并缓存仓库默认主干分支探测结果（`detectDefaultBaseBranch`）；
   - `RuntimeHub.buildSnapshot()` 仅读取缓存/内存状态（零 `execFileSync`），缓存未命中或过期时去重触发后台异步刷新，刷新结果变化时再异步调度快照广播；
   - 会话结束（`onSessionTurnSettled` / `notifyDispatchedWorkerSettled`）、派单续接（`PmEngine`）及本地 Worktree 创建均切换至异步 Git 调用，并在 Worktree 状态变更/合并/保留/会话移除时主动失效对应缓存。
2. **高频活动事件广播节流（`RuntimeHub`）**：
   - 将仅更新 `updatedAt` 的 `api-session/activity` 广播从 120ms 高频全量快照节流至低频窗口（≥ 1,500ms），状态跃迁事件（running/idle/error/paused/worktree/domain/title）保持 120ms 即时广播。
3. **辅助链路去同步化（`ContextGovernor`）**：
   - 将 `readGitRefAnchor()` 改为异步 `execFile`，消除回合结束后台巡检期间的同步子进程阻塞。
4. **验证**：
   - 新增宿主快照非阻塞事件循环基准与回归测试（`scripts/test-host-nonblocking-snapshot.mjs`），验证多 Worktree 并发下 `buildSnapshot()` 同步耗时 `< 50ms`、不阻塞并发定时器/微任务，且后台异步刷新后准确反映变更文件数与合并状态；
   - 保持现有 `scripts/test-worktree-isolation.mjs` 与 `pnpm verify` 全绿。
