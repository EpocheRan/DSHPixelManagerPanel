# Tasks

- [x] 对齐 OpenSpec 需求与场景（pm-session-governance / pixel-office-pm）。
- [x] 扩展 TypeBox 契约：派发记录支持转正轮次基线 `reportAfterUserSeq`，Leader 快照暴露全部只读调研会话以隐藏历史小兄弟。
- [x] `PmStore` 实现原子 `meta.json` 落盘、转正迁移与失败回滚。
- [x] `PmEngine` 实现同会话转正状态机、隔离/Worktree、权限切换顺序、`followup_desk` 自动升级。
- [x] `pixel_pm_studio` 新增 `promote_quick_qa` 动作与结构化返回；HTTP「转入工位」复用同一流程。
- [x] 只读 guard 绑定可恢复：转正解除、失败重挂、重启不误挂。
- [x] `RuntimeHub` 记录轮次基线防旧调研完成误报，并恢复重启后的未读工位；客户端合并持久化任务。
- [x] 更新 PM 调度提示词与工具说明，确保调研确认后优先原会话转正。
- [x] 新增 `scripts/test-quick-qa-promotion.mjs`（`pnpm test:promotion`），并完成 typecheck、build、全量回归与 `pnpm verify`。
