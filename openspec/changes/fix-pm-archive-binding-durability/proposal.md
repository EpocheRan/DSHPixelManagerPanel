# Change: 修复 PM 档案绑定在 DSH 重启后失效及重启后元数据被覆盖

## Why
1. DSH 关闭或重载服务时，`WorkspaceRegistry` 的 Cordis fiber 先离开 `ACTIVE`（`UNLOADING`），本插件通过默认 strict 的 `ctx.get('workspaceRegistry')` 读取时立即得到 `undefined`，但依赖插件的在途 HTTP/SSE 回调与迟到 promise 仍可能执行。`RuntimeHub.listWorkspaces()` 将“服务不可用”折叠为 `[]`，`buildSnapshot()` 又将空数组直接传给 `syncSoftUnbinds()`，把全部活跃档案误写成 `workspaceId: null, unboundAt: now`。
2. 下次启动时，所有档案都因找不到活跃绑定而进入 `ensureProjectArchive()` 新建分支；旧版 `archiveId` 以 `${workspaceId}:${path}:${repoRootCommit ?? ''}` 为 SHA1 种子，仓库首个 commit 后 `repoRootCommit` 从空变为具体提交，导致旧档 `DSHPixelManagerPanel--c335f53c` 被留在已解绑区，同时生成新的 `DSHPixelManagerPanel--8f8a84e7`。其它工作区因 root commit 未变而算出同名目录，`saveMeta()` 静默覆盖 `meta.json`，重置 `createdAt` 并丢失当时未为空的会话字段。
3. 本机取证确认：`57b3b177-990a-4a47-9cd2-3edc3b2ca4b3` 在事故前后始终存在于 registry；旧档保存 13 条时间线消息、15 个已派发会话、6 个验收分支与真实 `project.md`/`memory.md`；新档在 13.4 秒后创建为空白模板，随后又写入了重启后的新会话、QA 与已读状态。因此修复不能只回绑旧档或删除新档，必须同时防止再次误判、稳定档案主键、拒绝静默覆盖，并对既有错档状态做无损迁移。

## What Changes
- **RuntimeHub 服务可用性边界**：将“registry 不可用/路径解析不完整”与“registry 权威空列表”分离；服务不可用、fiber 已卸载或工作区路径无法确认时，跳过所有软解绑与档案新建/锚点写回，不再把 `undefined` 当 `[]`。
- **权威删除确认**：监听 `domain/changed` 中 `domain=workspace / table=workspaces / operation=deleted` 的确认删除事件；快照对账同时要求 `list()` 缺失且 `get(workspaceId)` 不再返回实体才允许软解绑，避免把删除进行中或回滚中的工作区提前解绑。
- **稳定 archiveId 与禁止覆盖**：新档 `archiveId` 使用稳定的 workspace 身份（不含可变 path/root commit）；既有活跃绑定始终按 `workspaceId` 复用原目录。`saveMeta()` 校验已有 `meta.json` 的 `createdAt` 与绑定身份，拒绝创建式覆盖、跨工作区抢占及损坏元数据覆盖，并改为原子写。
- **旧档无损迁移**：启动/对账时识别哈希种子为旧公式（兼容空 root commit 与已回填 root commit）的确定性旧档；空替换档直接回绑旧档，任一侧已有新数据时以当前活跃绑定为会话连续性锚点，双向无损合并时间线、派发/待办/验收/已读、QA、偏好与受管文件（或将已合并备份保留为只读证据），不静默丢弃任一侧数据；同时兼容“旧档已被手动回绑、新档留在未绑定区”的状态。已合并的重复备份不得再次触发自动建议。
- **PM 隐藏会话历史可访问**：档案迁移把另一份档案的 `pmSessionId` 记入 `previousPmSessionIds` 后，快照暴露 `pmSessionHistory`；PM 工作台展示“当前会话 / 历史会话”切换入口，切换只更新该档案的活跃 `pmSessionId` 并复用已有 DSH 原生会话，不改变 `archiveId`、任务、`readyWorktrees` 或分支记录；被替换会话保留在历史列表可随时切回，原生的“刚才会话”不再因恢复档案而从界面消失。
- **合并前真实提交门禁**：Worktree 合并预检必须拒绝相对基线零提交/零文件差异的分支，避免“改动尚未提交却把分支标记为 merged”的假成功。
- **回归验证**：新增 `scripts/test-pm-archive-durability.mjs`，覆盖卸载期 registry 不可用、重启、首个 commit 前后锚点变化、多工作区、旧档/错档迁移、删除确认/进行中保护、saveMeta 覆盖拒绝与建议兜底；同步更新 `scripts/check-contracts.mjs` 的存储契约验证。

## Impact
- Affected specs: `pm-session-governance`
- Affected code: `src/storage/pm-store.ts`, `src/contracts/office-panel.schema.ts`, `src/host/runtime-hub.ts`, `src/host/index.ts`, `src/host/worktree-orchestrator.ts`, `src/client/api.ts`, `src/client/components/PmWorkbench.ts`, `src/client/components/StudioMainPanel.ts`, `src/client/styles.ts`, `scripts/test-pm-archive-durability.mjs`, `scripts/check-contracts.mjs`, `package.json`
- 宿主侧边界：DSH 0.4.0-rc.1 的 `ctx.get` strict 可用性语义、无 workspace 级删除事件、正常关闭无最终快照保证均不可在本仓库修改；本仓库以“不可用不写 + 权威确认删除 + 自身墓碑/迁移”加固，不改宿主。
