# Tasks

- [x] 加固 RuntimeHub：区分 registry 不可用/不完整与权威空列表，卸载期不写软解绑；权威确认删除并对账。
- [x] 加固 PmStore：稳定 archiveId、按 workspaceId 复用既有目录、saveMeta 覆盖保护与原子写。
- [x] 实现旧版误解绑/首 commit 前旧档的自动识别与无损迁移（兼容替换档新数据与手动回绑状态）。
- [x] 保持 Git/路径/名称建议兜底可用且对已迁移重复档不误触发。
- [x] 新增自动化回归测试并运行 build/typecheck/openspec/contracts/相关测试。
- [x] 暴露并切换 PM 历史隐藏会话（迁移后“刚才会话”可查看），切换不改变任务/验收/档案。
- [x] 修复 Worktree 合并零提交假成功门禁，并补充验证。
