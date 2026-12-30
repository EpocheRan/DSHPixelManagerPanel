# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 卸载期服务不可用不得触发软解绑
当 `workspaceRegistry` 离开 `ACTIVE`（strict `ctx.get` 返回 `undefined`）或工作区路径无法解析时，`RuntimeHub` MUST 将工作区集合视为未知，MUST NOT 执行软解绑、档案新建或锚点写回；只有 registry 处于 `ACTIVE` 且列表完整时，才 SHALL 对权威确认已删除的工作区执行软解绑。

#### Scenario: 宿主卸载窗口 registry 不可用时不误软解绑
- **WHEN** 两个工作区已建立 PM 档案并写入会话字段与历史，随后模拟 DSH 关闭/服务卸载使 `ctx.get('workspaceRegistry')` 返回 `undefined`，期间触发 `buildSnapshot()`、`notifyChanged()` 或迟到的 SSE/定时器回调
- **THEN** 所有活跃档案的 `workspaceId`、`unboundAt`、`createdAt` 与历史文件保持原样，不产生任何新建目录或覆盖写入；再次启动且 registry 恢复后，原绑定、会话字段与历史逐项保持不变

#### Scenario: 删除进行中或服务暂时缺项时不误解绑
- **WHEN** 某工作区在 registry 列表中暂时缺失但 `get(workspaceId)` 仍返回实体（删除进行中/可回滚），或工作区路径解析抛出异常
- **THEN** 系统保留该档案的活跃绑定，不提前标记 `unboundAt`，也不以 `process.cwd()` 等假路径覆盖 `lastPath`

### Requirement: 权威确认删除后才软解绑并保留恢复兜底
系统 SHALL 仅在 registry 处于 `ACTIVE` 且 `list()` 缺失、`get(workspaceId)` 不再返回实体，或收到 `domain/changed` 的 workspace 表 `deleted` 确认事件时，才把对应活跃档案标记为 `workspaceId: null, unboundAt`；档案目录、历史与受管文件 MUST NOT 被销毁，真正的未绑定档案仍 SHALL 支持 Git/路径/名称匹配与「恢复档案」一键恢复。用户手动回绑时被替换下来的档案 MUST 标记为 `unboundBy: manual` 并保留手动恢复资格，MUST NOT 在随后快照中被自动迁移反向合并或弹回。

#### Scenario: 真实删除后软解绑且新工作区可一键恢复
- **WHEN** registry 处于 ACTIVE，某工作区已从列表和 `get()` 中删除（或收到 `workspaces` 表 `deleted` 事件），且后续以新 `workspaceId` 重新打开同一路径/仓库
- **THEN** 原档案仅被标记解绑且目录、历史与受管文件不删除；新工作区不会误复用或覆盖旧档，`suggestedRecovery`/「恢复档案」仍按 Git/路径/名称匹配提供一键恢复

#### Scenario: 手动恢复档案后不被自动迁移反向弹回
- **WHEN** 用户通过「恢复档案」把当前工作区切换到另一份历史档案，且被替换下来的旧活跃档仍能按旧公式确定归属
- **THEN** 被替换档仅标记 `unboundBy: manual` 并留在手动恢复列表，目标档案保持当前活跃；随后快照与重启不得因确定性哈希把旧档自动合并或把绑定弹回旧档

### Requirement: 稳定 archiveId 与禁止静默覆盖档案元数据
新建档案的 `archiveId` MUST 由稳定的 `workspaceId` 身份派生，不得依赖 `repoRootCommit`、路径或工作区名等可变锚点；既有活跃档案 MUST 继续复用原 `archiveId` 与目录。`saveMeta()` MUST 拒绝以新 `createdAt` 覆盖既有 `meta.json`、拒绝跨工作区抢占活跃档案、拒绝覆盖无法解析的元数据，并 SHALL 采用原子替换写入。

#### Scenario: 首个 commit 前后绑定不变且历史完整保留
- **WHEN** 某工作区在仓库首个 commit 之前已建立档案，随后完成首个 commit 使 `repoRootCommit` 从空变为具体值，再发生 DSH 重启
- **THEN** 重启前后 `archiveId`、目录、`createdAt`、`pmSessionId`、`dispatchedSessions`、`pendingNotes`、`readyWorktrees`、`readCompletedSessionIds` 与历史文件保持一致，不新建第二份档案

#### Scenario: 已有档案元数据不会被创建分支静默覆盖
- **WHEN** 某次新建档案计算出的目标目录已存在 `meta.json`（含不同 `workspaceId`、不同 `createdAt`，或文件损坏不可解析）
- **THEN** `saveMeta()` 拒绝写入并保留原文件，不再重置 `createdAt` 或清空会话字段；调用方改为复用可证明归属的旧档或选择全新目录

### Requirement: 历史错档与首 commit 前旧档的无损迁移
当既有档案因旧版卸载期误判处于 `workspaceId: null/unboundAt`，且其 `archiveId` 可由旧公式（兼容空 root commit 与已回填 root commit）确定性判定属于当前工作区时，系统 MUST 自动迁移或无损回绑，不得把旧档长期留在已解绑区。空替换档 SHALL 直接回绑旧档并保留旧 `archiveId`/`createdAt`/会话字段；替换档已产生新数据时，迁移 MUST 先无损合并或保留可恢复备份，不得静默丢弃任一侧数据，并 SHALL 兼容“旧档已活跃、替换档已解绑”的手动恢复状态。仅有确定性旧档归属被迁移后，才 SHALL 抑制对应自动恢复横幅。

#### Scenario: 首 commit 前旧档自动回绑且不再弹横幅
- **WHEN** 旧档建立于首个 commit 之前（旧 `archiveId` 种子中 root commit 为空，之后 meta 回填了 root commit），重启后已生成新空档并把旧档标成已解绑
- **THEN** 系统按旧公式候选识别旧档并自动恢复 `workspaceId` 与 `unboundAt: null` 绑定，继续使用旧 `archiveId` 与历史数据；`suggestedRecovery` 为空，不再出现「发现历史档案」横幅

#### Scenario: 替换档已有新数据时迁移保留两侧历史与会话字段
- **WHEN** 旧档含时间线消息、已派发会话、验收分支与真实受管文件，而重启后新建的替换档又写入了新的派发会话、QA 状态与已读标记
- **THEN** 迁移以当前活跃替换档为会话连续性锚点，保留其 `archiveId` 与当前 PM/QA 会话，同时把旧档历史、受管文件与偏好无损并入当前绑定，把旧档时间线与派发/验收/待办/已读状态按 sessionId/branch/note id 去重合并，两侧数据均不丢失且旧档标记 `mergedIntoArchiveId`，不产生重复横幅或覆盖写入

#### Scenario: 升级时旧档已活跃而替换档仍解绑的历史状态继续完成无损合并
- **WHEN** 升级前用户已用旧版代码将旧档回绑为当前活跃档案，重启后创建的替换档仍带着新派发会话、QA、已读与 PM 会话引用留在已解绑区且没有 `unboundBy: manual` 标记
- **THEN** 系统识别该未绑定档为同一 `workspaceId` 的确定性替换档，把新档时间线/会话/QA/已读并入当前活跃旧档，保留旧档活跃身份与当前 PM 会话，新 PM 会话 ID 记入 `previousPmSessionIds`，替换档标记 `mergedIntoArchiveId` 并退出恢复候选与横幅

#### Scenario: 多工作区与同名/同仓库锚点不互相抢占
- **WHEN** 同一 DSH 中存在多个工作区（含同名或共享同一 Git root commit 的工作区），其中仅一个出现旧档误解绑或删除重建
- **THEN** 迁移与软解绑只作用于可被当前 `workspaceId` 确定性证明归属的档案，其它工作区的绑定、字段与历史保持不变；无法证明归属的候选仅作为兜底建议，不自动绑定

### Requirement: PM 多隐藏会话历史可访问与安全切换
当档案迁移或历史切段把其他 PM 原生会话记入 `previousPmSessionIds` 时，快照 MUST 暴露该档案的 `pmSessionHistory`（含当前与历史 `sessionId`、可选标题/更新时间）；PM 工作台 MUST 提供“当前会话 / 历史会话”切换入口，让用户查看并继续任意已保留的 PM 原生会话。切换 MUST 只更新该档案的 `pmSessionId` 与历史引用，MUST NOT 改变 `archiveId`、`workspaceId`、任务、`readyWorktrees`、分支合并记录、受管文件或 `history/`；被替换会话 MUST 保留在历史列表供切回；宿主 MUST 复用已有 DSH 原生会话，禁止新建空白会话覆盖，目标不可恢复时 MUST 回滚并保持原绑定。

#### Scenario: 迁移保留缺失的刚才会话并可切换查看
- **WHEN** 当前档案绑定的 PM 会话是 A，而迁移合并进的历史档案带有更近的 PM 会话 B（如 `e8f211b8…` 对应的 14 轮“刚才”对话）
- **THEN** 迁移保留 A 为当前 `pmSessionId`、把 B 记入 `previousPmSessionIds`，`pmSessionHistory` 同时列出 A/B；用户点击历史会话 B 后，PM 对话加载 B 的原生完整记录，而当前档案、任务与验收分支不变；重新切回 A 后 A 的记录仍完整

#### Scenario: 历史会话目标不可恢复时保持原绑定
- **WHEN** 用户尝试切换到已删除或无法 resume 的历史 PM 会话
- **THEN** 宿主拒绝切换或恢复失败后回滚 `pmSessionId`/`previousPmSessionIds`，当前 PM 会话与所有任务状态保持原样并返回明确错误

### Requirement: Worktree 合并只接受真实提交变更
`preflightMerge()` / `mergeApprovedBranch()` MUST 在特性分支相对基线无提交差异（`changedFiles === 0`）时 fail-closed 拒绝合并，并提示先提交未提交改动；严禁在零差异分支上执行 no-op merge 后标记 `readyWorktrees.merged`、清理分支或写入“已合并”时间线。

#### Scenario: 零提交工位不能被标记为已合并
- **WHEN** 某 `pm/*` 分支与 `main` 指向同一提交（修复改动只存在于未提交工作区），用户/PM 触发“合并到 main”
- **THEN** 预检返回失败并说明没有可合并提交，不动 `main`、不删除 Worktree、不把对应验收卡改为 merged，也不追加“已将分支合并”的系统消息
