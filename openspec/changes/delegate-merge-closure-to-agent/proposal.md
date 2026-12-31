# Change Proposal: delegate-merge-closure-to-agent

## 背景与问题

1. 任务抽屉「去合并」按钮不是合并按钮：`TaskDrawer` 只调 `onFocusMergeBranch(pmId, branch)`，`StudioMainPanel.handleFocusMergeBranch` 把 `branch` 丢掉且只切换视图，点击后零请求、零反馈。
2. 真实合并被阻断时（主工作区未提交改动、合并冲突、门禁不通过、工位未提交等）宿主只返回 409 文案，把收口丢回人类；`pm/pm-pm-6gewf0` 即因主工作区未提交改动被拦下。
3. 早期讨论过的「按文件路径/类型白名单自动提交」方案已被否决：任何按路径或文件类型的特例分支都不允许存在。

## 目标与方案

1. **点击即真实合并**：`handleFocusMergeBranch(pmId, branch)` 把 `branch` 传下去并调用宿主既有 `POST /worktree/merge`；按钮进入「合并中…」pending 态，成功/失败/已交 agent 处理均有可见反馈。
2. **阻断即交给 agent 自主收口**：新增 `MergeClosureDelegate`。手动合并返回可收口阻断（`conflict` / `dirty_main` / `worktree_dirty` / `gate_failed` / `unknown`）时，自动派发合并收口 agent（冲突沿用分支 Worktree 解冲突链路，主工作区阻断派主目录工位），把阻断原因与边界写入指令；agent 回合落定后宿主自动重试合并并回传结果。
3. **边界与升级**：agent 严禁 `--no-verify`、严禁 `git push`、不得丢弃用户未提交改动（必须丢弃时停下征询）、解冲突保留双方完整功能；agent 以 `【需人工决策】` 标记回报或连续收口未果时，宿主升级人工并在卡片与 PM 对话给出明确提示。
4. **状态可见**：`WorktreeAcceptanceCard` 新增可选 `mergeClosure`（`agent_working` / `needs_human`），抽屉与工作台据此展示状态；不改动「自动合并窗口期不闪现去合并」的显示条件。

## Impact

- Affected specs: `pm-session-governance`, `pixel-office-pm`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/host/merge-closure-delegate.ts`, `src/host/worktree-orchestrator.ts`, `src/host/pm-engine.ts`, `src/host/runtime-hub.ts`, `src/host/index.ts`, `src/index.ts`, `src/client/api.ts`, `src/client/components/TaskDrawer.ts`, `src/client/components/PmWorkbench.ts`, `src/client/components/StudioMainPanel.ts`, `src/client/styles.ts`, `scripts/test-merge-closure-delegation.mjs`
