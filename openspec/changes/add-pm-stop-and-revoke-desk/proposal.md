# Change: PM 调度止损控制（stop_session 停止会话与 revoke_desk 撤销工位）

## Why

当前 PM 工具面（`pixel_pm_studio`）只有派发（`dispatch_desk`）、追加指令（`followup_desk`）、只读调研（`start_quick_qa` / `promote_quick_qa`）与档案读写，没有任何止损手段：工位跑偏、误派或需要紧急刹车时，PM 只能干等自动回传，无法让某个会话停下来，也无法把一个已派发工位连同其 Worktree 与本地分支干净地撤掉。这导致「误派即失控」与「撤销后残留僵尸 running / 残留画布条目」两类风险。

## What Changes

- **新增 `stop_session`（PM 停止会话）**：停止某个工位或只读调研会话正在执行的回合与后台任务（含该会话拥有的后台作业与运行中的子 Agent），并丢弃尚未处理的排队提示词以保证停止成立；**保留会话本身、保留 Worktree 与分支、保留已提交内容**，后续仍可用 `followup_desk` 继续。对已结束会话幂等返回「本已结束」，对不存在或非 PM 派发的会话返回明确错误，严禁静默成功或假成功。
- **新增 `revoke_desk`（PM 撤销工位）**：取消该工位当前任务并回收其 Worktree 与本地分支，随后归档会话并同步清理画布、任务面板、已读状态、等待回传记录与后台结构化回传动态。安全边界：
  - Worktree 存在未提交改动（含未跟踪文件）时 MUST 先停下并返回明确阻断信息等待人工决策，严禁擅自丢弃用户改动；
  - 分支存在未合入基线的提交时 MUST 先返回阻断并要求征询人工，确认后（`confirmUnmerged: true`）才允许回收；
  - 对已合并 / 已撤销 / 已清理的工位返回明确状态。
- **止损后的冻结语义**：`stop_session` 后该会话进入「PM 已停止」冻结态：不残留 running、不重复自动回传、不触发自动合并 / 自动续写 / Worktree GC 回收，直到下一次 `followup_desk` 解除冻结；`revoke_desk` 成功后该工位记入撤销墓碑，`followup_desk` MUST 明确拒绝复活。
- **契约先行**：`stop_session` / `revoke_desk` 的入参、返回结构与撤销墓碑统一定义在 `src/contracts/office-panel.schema.ts`（TypeBox），工具定义、action 枚举、描述与 PM 系统提示词同步更新；等待守卫放行这两个控制类 action。

## Impact

- Affected specs: `pm-session-governance`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/storage/pm-store.ts`, `src/host/dsh-types.ts`, `src/host/pm-session-control.ts`（新增）, `src/host/pm-dispatch-wait-guard.ts`, `src/host/message-engine.ts`, `src/host/runtime-hub.ts`, `src/host/worktree-orchestrator.ts`, `src/host/index.ts`, `prompts/system/pm-leader.md`, `scripts/test-pm-session-control.mjs`（新增）
