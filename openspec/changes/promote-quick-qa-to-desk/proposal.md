# Change Proposal: promote-quick-qa-to-desk

## 背景与目标
当前只读调研（`start_quick_qa` / 桌旁「小兄弟」）确认根因后若需改代码，PM 只能新开 `dispatch_desk` 工位，导致新会话没有原调研上下文、重复读码与论证。仓库虽已有 UI「转入工位」雏形，但存在四处缺口：
1. `pixel_pm_studio` 没有转正入口，PM 调度口径也没有要求优先原会话续跑；
2. 只读调研会话非 live 时会退化为新建空工位，违反「同一底层会话」；
3. `quickQa`、`quickQaSessionId`、`dispatchedSessions` 分多次写入，失败或重启可能出现双挂、漏计或已解除只读权限；
4. 转正后重启依赖易失运行时状态，工位可能从画布消失。

本次变更将「转为工位」落地为**原子、可回滚、同一 sessionId 的原位角色迁移**，并同时接通 PM 工具入口、`followup_desk` 自动升级、权限切换、Worktree 隔离、自动回流与重启恢复。

## 核心设计
1. **原子状态迁移**：在 `PmStore` 中以单次 `meta.json` 原子落盘（临时文件 + rename）完成角色迁移：清空 `quickQa` / `quickQaSessionId`（仅活跃调研目标）、把 `dispatchedSessions[sessionId]` 从 `qa` 改为 `desk`、清除该会话已读标记，并记录 `reportAfterUserSeq` 轮次基线；失败时恢复迁移前快照，任何时刻同一会话只归属「小兄弟」或「工位」之一。
2. **同会话权限切换**：转正前只读调研会话通过受控 guard 禁止写工具并注入只读提示；提交角色迁移后解除 guard、重命名去掉 `[调研]` 前缀，再把后续改造指令直接发入同一会话。发送失败则回滚元数据并重新挂回只读 guard。
3. **工位化流程**：转正复用 `followup_desk` 同一并行隔离策略与 Worktree 补建/复用逻辑；`ask` 遇其他在岗工位时 fail-closed 待确认；Worktree 创建失败不发送指令且保留只读调研身份。完成后沿用既有运行态、分支验收卡与合并提示。
4. **PM 与 UI 入口**：新增 `pixel_pm_studio(action: "promote_quick_qa", ...)`，支持可选 `sessionId` 与 `text`；对只读调研会话调用 `followup_desk` 时自动升级并发送原指令；`pm-leader` 调度口径要求调研确认需改代码后优先原位转正，不再新开 desk。UI「转入工位」走同一 Host 转正流程；Leader 快照通过 `quickQaSessionIds` 暴露全部已记录只读调研会话，使历史小兄弟不会被误计为工位。
5. **自动回流与恢复**：`reportAfterUserSeq` 防止转正时仍在收尾的旧调研轮次被误报为工位完成；启动水合依据持久化 `dispatchedSessions` 恢复未读工位，客户端合并 Host 持久化任务，避免重启后工位丢失。

## Capabilities

### Modified Capabilities

- `pm-session-governance`: 新增只读调研会话原位转正、同会话继续执行、权限与隔离一致性、失败回滚、轮次化自动回流及重启恢复要求与场景。
- `pixel-office-pm`: 新增桌旁「小兄弟」转正后角色互斥、计数唯一与界面迁移要求与场景。

## Impact

- 契约：`src/contracts/office-panel.schema.ts`（`PmDispatchedSessionRecordSchema.reportAfterUserSeq`）。
- Host：`src/storage/pm-store.ts`（原子落盘与迁移/回滚）、`src/host/pm-engine.ts`（转正状态机与 `followup_desk` 自动升级）、`src/host/index.ts`（工具动作、guard 绑定与恢复、HTTP 入口）、`src/host/runtime-hub.ts`（轮次基线、转正运行态与启动恢复）。
- Client：`src/client/api.ts`、`src/client/components/StudioMainPanel.ts`、`src/client/components/PmWorkbench.ts`。
- Prompt：`prompts/system/pm-leader.md`（受预算门禁约束）、`src/prompts/registry.ts` 与 `promptfooconfig.yaml` 增加 `promote_quick_qa` 语义锚点。
- 测试与入口：新增 `scripts/test-quick-qa-promotion.mjs` 与 `pnpm test:promotion`，覆盖同会话上下文、角色/计数、权限生效、Worktree/ask/fail-closed、失败回滚、旧轮次防误报、`followup_desk` 自动升级与重启恢复；`README.md` 增加验证入口说明。
