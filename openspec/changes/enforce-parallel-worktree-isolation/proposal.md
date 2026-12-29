# Proposal

## Why

当前并行代码任务的 Git Worktree 隔离存在三处缺陷，导致多个任务可能同时改写主工作区引发冲突：
1. `dispatchCodingSession` 仅把 `running` / `confirm` 计入并行占用，漏掉了已完成但仍在「待你查阅」（`done`）的工位，旧工位刚跑完时派发新任务不会建 Worktree；
2. `followup_desk` 续接已有工位时完全未检查或补建 Worktree，当同工作区存在其他在岗工位时仍直接在主工作区继续改代码；
3. `requestIsolatedWorktreeForSession` 将失败 catch 成 `false` 后调用方继续执行 `prompt`，静默降级至主工作区，且未区分新建空会话（`request`）与已启动会话（`create`）。

## What Changes

- 统一「存在其他在岗工位」判定：将同工作区所有仍可见的在岗工位（`running` / `confirm` / `done` / `error`，排除目标会话自身）计入并行占用，并按工作区串行化派发/续接临界区消除并发竞态。
- `dispatch_desk` 与 `followup_desk`（及由只读调研转入工位的编码续接）共享同一隔离策略：
  - `isolation === 'worktree'`（默认）且存在其他在岗工位时，必须先确保目标会话处于独立 Worktree（已有则复用，无则优先通过 `worktrees.create(agent)` 立即创建并校验结果）后才允许发送编码 `prompt`；
  - `isolation === 'shared'` 显式保留共享主工作区语义，不强行隔离；
  - `isolation === 'ask'` 遇其他在岗工位且调用方未携带本次显式 `isolationMode` 确认时，fail-closed 返回待确认提示（`needsConfirmation: true`），绝不静默降级到主工作区或私自强制建 Worktree。
- 所有需要隔离的路径严格 fail-closed：Worktree 申请/创建失败时禁止发送编码 `prompt`、禁止登记为已派发运行任务、对新建未使用空白会话做归档清理，并向上返回明确原因与可操作建议（如先完成首个提交或改用 `shared`）。

## Capabilities

### Modified Capabilities

- `pm-session-governance`: 补齐并行占用判定（含 `done` 待查阅）、`followup_desk` 补建/复用 Worktree、`ask` 显式确认与 fail-closed 禁止静默降级主工作区要求及场景。

## Impact

- 仅修改 Host 侧隔离编排与契约（`src/host/dsh-types.ts`、`src/host/worktree-orchestrator.ts`、`src/host/pm-engine.ts`、`src/host/index.ts`），不触碰无关 UI 组件。
- 新增自动化验证脚本覆盖全部 5+1 类隔离与 fail-closed 场景。
