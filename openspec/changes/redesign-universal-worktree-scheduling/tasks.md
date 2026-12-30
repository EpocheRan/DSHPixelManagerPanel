# Tasks: PM Worktree 通用调度重构（V2）

- [x] 1. 在 `openspec/changes/redesign-universal-worktree-scheduling/` 完成规范提案与 Delta Spec
- [x] 2. 扩展 `src/contracts/office-panel.schema.ts` 与 `src/storage/pm-store.ts`（`WorkspaceGitCapability`、`TaskMutationClass`、`IsolationMode`、`conflictFiles`、`dirtyBlockers`）
- [x] 3. 升级 `src/host/worktree-orchestrator.ts`（能力探测缓存、路径求交预检、防假合并硬校验、多分支串行队列、退目录解锁清理与 `WorktreeGC`）
- [x] 4. 升级 `src/host/pm-engine.ts`（纯净主仓调度、三级变更分流、精确活跃代码写冲突判定与一键解冲突回派）
- [x] 5. 接入 `src/host/index.ts`、`src/host/runtime-hub.ts`、`src/client/api.ts`、`src/client/components/PmWorkbench.ts`、`src/client/components/StudioMainPanel.ts` 与 `prompts/system/pm-leader.md`
- [x] 6. 新增 `scripts/test-universal-worktree-scheduling.mjs`（覆盖 U-01~U-08、一键解冲突与 GC 保护）并同步相关回归测试
- [x] 7. 运行 `pnpm verify`、全部 Worktree/合并/快速问答回归测试及产线构建
