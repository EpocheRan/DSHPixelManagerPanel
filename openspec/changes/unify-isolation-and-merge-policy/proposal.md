# Change: 策略隔离代码精简与分支合并方式双模式真实落地

## Why

1. **「多任务隔离代码」与通用调度 V2 语义对齐**：通用调度 V2（Clean Main）已按 Git 能力与任务变更级别（`readonly` / `independent_artifact` / `repo_mutation`）自动决策是否隔离，不再需要单独的「每次问我（`ask`）」弹窗态；设置项标题与描述也应更名为「策略隔离代码」以准确表达 V2 策略调度。
2. **「分支合并方式」此前为空壳**：`mergePolicy`（`confirm` / `auto_green`）此前仅存在于 Schema、存储默认值与设置页 UI，Host 运行时从未消费；同时在「每次问我」模式下遇到合并冲突时仍需用户二次点击解冲突按钮，缺少自动派发与按钮全禁用 Loading 反馈。

## What Changes

- **隔离策略精简为二态（`worktree` | `shared`）与平滑迁移**：
  - `PmPreferencesSchema.isolation` 收敛为 `'worktree' | 'shared'`，移除 `'ask'`；存储层读取历史 `isolation: 'ask'` 时透明迁移为 `'worktree'`，确保旧配置零报错。
  - 设置页更名为「**策略隔离代码**」，描述明确指向通用调度 V2 策略，选项为「策略隔离」与「共用主目录」。
- **分支合并方式双模式真实落地（`confirm`「每次问我」 / `auto_green`「自动合并」）**：
  - **每次问我（`confirm`）**：分支完工后出验收卡等待用户在前端点击合并；点击合并若检测到冲突，Host 自动调用 `pmEngine.dispatchConflictResolution` 派发解冲突任务并标记卡片 `conflictResolving: true`；解冲突进行期间该验收卡保持可见且全部操作按钮呈 Loading 禁用态（`disabled`），直至冲突处理完毕重新就绪。
  - **自动合并（`auto_green`）**：派发 Worktree 任务时告知工位完成后需保证测试通过与干净提交；工位无报错落定后，若分支内有未提交改动（含需 `git commit` 才触发的 `pre-commit` 门禁测试），先执行不跳过钩子的 `git commit` 触发测试门禁（若提交门禁失败则中止合并并保留改动回派/提醒）；干净提交后自动执行合并回主分支；若预检/合并遇冲突，自动派发解冲突任务（单分支最多自动重试 2 次防死循环），解决并通过测试后继续自动合回主分支。

## Impact

- Affected specs: `pm-session-governance`, `pixel-office-pm`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/storage/pm-store.ts`, `src/host/pm-engine.ts`, `src/host/worktree-orchestrator.ts`, `src/host/runtime-hub.ts`, `src/host/index.ts`, `src/client/components/PixelSettingsSection.ts`, `src/client/components/PmWorkbench.ts`, `src/client/styles.ts`
