# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 启动恢复与周期全链路生命周期对账（根治僵尸 running 与子任务滞留）
Host MUST 在插件启动/热重载恢复及运行期周期对账中，将所有在跑工位、持久化的 `running` 只读调研与 `awaitingReport=true` 会话逐一核对宿主底层 DSH `agents` / `sessionController` 真实运行态与子任务状态；一旦底层会话已进入空闲终态且无活跃子任务或续写流程，Host MUST 立即将其状态收敛推进至 `done`（或对应失败终态）并停止画布计时器，同时对 `turn/end` 补充兜底空闲核验并在 `ChildActivityTracker.reconcileStaleRuns` 中立即回收已转为 `idle` 的本地子 Agent，严禁遗留僵尸 `[running]` 状态。

#### Scenario: 重启或热重载后僵尸 running 工位与只读调研自动收敛为 done 并停表
- **WHEN** 某工位或只读调研在插件重载或状态事件丢失期间已完成底层回合（宿主 `agent.status` 已为 `idle` 且会话日志已落盘 `turn/end`），但内存态或持久化状态仍为 `running`
- **THEN** 启动恢复或周期对账立即清除其运行态并停止画布计时器，将工位收敛至 `done`、将只读调研更新为 `done`，不再永久滞留 `[running]`

#### Scenario: 本地子 Agent 已结束转为 idle 时周期对账立即回收而非等待 30 分钟超时
- **WHEN** 父工位挂载的本地 subagent 已结束并处于 `idle` 状态，但因事件丢失仍残留在 `ChildActivityTracker` 活跃表中
- **THEN** `reconcileStaleRuns` 在下一次对账时立即终结该子任务并释放父工位结算，无需等待 30 分钟孤儿超时

#### Scenario: 已完工工位残留超时或脱离后台 shell 任务时重载与对账自动剔除且不重置计时器
- **WHEN** 某工位早先执行 `pwsh`/shell 命令超时遗留一个仍在宿主 `jobs` 列表中的后台任务，随后工位继续完成后续步骤并已 `turn/end` 完工（或已读/已合并），之后触发插件热重载或周期对账
- **THEN** `ChildActivityTracker` 识别该残留/已脱离/超期无活动的后台任务为非阻塞孤儿并从 `sessionChildActivities` 清理，工位立即收敛为 `done` 且绝不触发 `handleChildActivated` 从重载时刻 `00:00` 重新起表计时；真正仍在执行的活跃子任务在重载后亦须回溯真实启动时间续计而非归零重算

### Requirement: 持久化水位防重的幂等回传补发、直聊后自动合并与稳健串行合并队列
Host MUST 在 `PmDispatchedSessionRecord` 与 `PmMeta` 契约中持久化回传水位（`lastReportedSeq`、`reportAfterUserSeq`、`lastMergedCommit`、`lastUserDirectSeq`）及未消费消息信封（`pendingMessageEnvelopes`）；在状态对账收敛为 `done`、`followup_desk` 续接完工或用户在工位直接对话并产出新 commit 后，Host MUST 基于持久化水位幂等补发缺失的 PM 回传并补触发 `auto_green` 自动合并，确保重复对账或再次重启绝不重复回传或重复合并；所有 PM 派发/追问入口 MUST 在发出 `prompt` 前完成回声打标以防 `followup_desk` 被误判为老板直聊；并发自动合并串行锁 MUST 将 `dist` 重建移出临界区且单个分支失败不阻塞队列后续分支，脏改动无法自动合并时 MUST 给出明确转人工回退状态而非静默卡死。

#### Scenario: 重启恢复先补发未回传结果与自动合并，重复对账严格幂等防重
- **WHEN** 某 `auto_green` 工位已产出干净 commit 并在重启前尚未完成 PM 回传与自动合并，随后插件重启并连续执行多次启动/周期对账
- **THEN** 首次对账在解锁 `waitGuard` 前完成该工位的 PM 回传补发并触发分支自动合并，同时持久化 `lastReportedSeq` 与 `lastMergedCommit`；后续再次对账或重启均不会重复发送回传或重复触发合并

#### Scenario: followup_desk 与老板工位直聊产出新提交后正确回传并自动合入主分支
- **WHEN** PM 调用 `followup_desk` 向既有工位追加任务，或老板直接在该工位对话并产出新的 Git 提交
- **THEN** `followup_desk` 不会被误判为 `user_direct` 导致静默降级或中止合并；老板真实直聊完工后也会解除运行期直聊刹停、按策略记录直聊抄送并对新 commit 幂等触发 `auto_green` 自动合并

#### Scenario: 并发多分支自动合并单支异常或脏改动阻断时不阻塞后续分支且状态可见
- **WHEN** 同一项目并发触发多个分支自动合并，其中分支 A 合并异常或残留无法提交的脏改动，分支 B 为干净可合并分支
- **THEN** 分支 A 立即释放串行锁并向 PM 与 UI 明确标记 `autoMergeFallback` 阻断原因（不静默吞掉），分支 B 正常通过串行队列完成合并，且 `dist` 构建不阻塞后续分支的 git 合并锁
