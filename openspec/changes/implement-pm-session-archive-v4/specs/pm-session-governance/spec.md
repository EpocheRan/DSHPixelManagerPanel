# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 职责切分与 PM 主会话原子 CAS 换段治理
系统 SHALL 将段内上下文压缩完全交由 DSH 原生压缩服务处理，插件 MUST NOT 主动调用 `compactNow`，压缩次数 MUST 从会话日志的压缩标记（`compaction/end` / `compact-checkpoint`）统计以保证重启一致。PM 主会话由独立 `PmSessionGovernor` 治理，仅在「收工满 5 小时且本段 >= 4 轮（`pmRollover='day_and_ctx'`）」「DSH 已压缩 >= 1 次且水位 >= 80%」「水位 >= 90% 且最近一次压缩失败或未降」三种条件触发换段；换段 MUST 经过 `PREPARING → CREATING_NEXT → VERIFYING_CAS → COMMITTING` 原子状态机，换段期间用户发言 MUST 中止换段且零丢消息，在途工位自动回传 MUST 投递至新段，创建失败 MUST 按 `2m / 10m / 30m` 退避且保持原 PM 正常。

#### Scenario: PM 段内由 DSH 压缩且压过仍高时原子换段
- **WHEN** PM 主会话已由 DSH 压缩至少 1 次且当前水位仍达 80% 以上，回合结束进入空闲
- **THEN** 插件不调用 `compactNow`，而是通过 CAS 状态机新建 `origin: 'side'` 隐藏新段、将交接简报写入动态 System Prompt、归档旧段至 `archivedPmSessions` 并在 30 秒后释放旧活体，同时磁盘 JSONL 保留不删

#### Scenario: 换段期间用户发言触发 CAS 中止零丢消息
- **WHEN** `PmSessionGovernor` 处于 `CREATING_NEXT` 阶段时用户在原 PM 发出了新消息
- **THEN** `VERIFYING_CAS` 检测到原会话状态变化并中止提交，销毁未使用的候选新段，原 PM 正常处理用户消息且零丢消息

### Requirement: 工位会话按需「标题（续）」交接与真实 Git 交接单
工作区开发会话在无人续聊时插件 MUST NOT 触发压缩或换新（零额外 Token）。仅当 DSH 已压缩 >= 1 次且当前水位 >= 80% 且 PM 发起续接（`followup_desk`）时，系统 SHALL 按四步执行换新：新建同工作区一级会话「原标题（续）」→ 在发送提示前经 `worktrees.enter` 接管原 Worktree 分支与未提交改动 → 发送包含真实 `git status`、`git diff --stat` 与结论的 <=1200 字交接单 → 将旧会话标记为 `missionEnded: 'handed_off'` 并记录 `handoffChildSessionId`。用户在原生窗口直接对话时插件 MUST NOT 拦截，仅在工位卡提示「建议开（续）」。

#### Scenario: 高水位已压工位续接时先接 Worktree 再发真实交接单
- **WHEN** 某绑定独立 Worktree 的工位会话已被 DSH 压缩至少 1 次且水位 >= 80%，PM 向该工位发起续接
- **THEN** 系统创建「原标题（续）」会话，先通过 `worktrees.enter` 接管原分支与未提交改动，再发送含真实 `git status` 与 `diff --stat` 的交接单，并将旧会话标记为 `handed_off`

### Requirement: 开工轮次下桌归档引擎、六类欠账保护与 DSH 原生钩子
工作区会话下桌与归档 SHALL 按「开工轮次」而非墙上时钟运行，默认策略为 `rounds`（旧 `on_read` / `3d` 自动迁移为 `rounds`），且仅自动管理 `dispatchedSessionIds` 登记的 PM 派出会话，用户手开会话 MUST NOT 被自动归档。点已读/点开/PM 回传视为收悉，点已读仅清绿勾不下桌不归档，收悉后 20 分钟无互动自动下桌并保留在侧栏；连续 5 小时无用户消息后下次开口开启新一轮，满 30 分钟时将上一轮未碰且无欠账的 PM 会话软归档并生成开工摘要卡（`ArchiveDigest`），使命结束（已合并/已接棒）的会话本轮 30 分钟无互动即软归档。在跑、待审批、报错、未合并或脏 Worktree、置顶、结果未收悉 6 类欠账 MUST 永不自动归档，并经 `workspace/session-activity`、`workspace/session-unarchiving`、`workspace/session-archived` 接入 DSH 原生归档链路。

#### Scenario: 周末不误收且新一轮开工 30 分钟后归档并出摘要卡
- **WHEN** 用户周五 18:00 收工离开超过 60 小时，周一 9:00 发消息开启新一轮并满 30 分钟
- **THEN** 周末期间零自动归档；周一 9:30 将上一轮未碰且无欠账的 PM 派出会话软归档并写入开工摘要卡，用户手开会话仅列为建议而不自动收，所有 6 类欠账会话完整保留

### Requirement: 存量旧会话首次启用幂等迁移、备份与一键回滚
功能首次启用时系统 SHALL 对未迁移工作区自动执行一次幂等存量迁移：交叉扫描体检 → 将 `meta.json` 与 `history/` 备份至 `backups/pre-archive-<ts>/` 并写 `migration-plan.json` → 持锁复核欠账后按「空壳 → PM 旧工位 → 旧 PM 隐藏段」顺序软归档（不动手开会话、不动 `readyWorktrees`、不删 Worktree、不删磁盘日志）→ 写 `migration-receipt.json` 并展示含一键回滚入口的开工摘要卡；执行回滚 MUST 逐个调用 `unarchiveSession` 并还原备份文件至迁移前完整状态。

#### Scenario: 首次迁移幂等执行并支持一键完整回滚
- **WHEN** 存在存量空壳、已完结 PM 旧工位、旧 PM 隐藏段与用户手开会话，触发首次存量迁移并随后执行一键回滚
- **THEN** 迁移前生成备份与计划，仅软归档空壳、无欠账 PM 旧工位与旧 PM（手开会话零改动且重复执行幂等）；一键回滚后所有已归档工作区会话恢复至侧栏且 `meta.json` 与历史段完整还原
