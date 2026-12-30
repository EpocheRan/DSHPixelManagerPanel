# Change Proposal: fix-read-state-rebound-v2

## 背景与根因

生产档案 `DSHPixelManagerPanel--c335f53c/meta.json`、DSH 会话日志与像素画布现场截图证实，已读工位会突然回弹为未读（绿勾重新亮起），由六条真实链路共同导致：

1. **Host 未订阅 DSH `sessionStatus.follow` 且重启水合盲目复活**：当用户在原生对话或右侧工作台查看已完成工位后，DSH 自身已将其标为已读（`readTurn >= completedTurn && !manualUnread`，客户端 `completionUnread=false`），但 Host 不知道该状态，因此未写入 `meta.readCompletedSessionIds`。插件热重载或 Host 重启时，`RuntimeHub.hydrateLiveSessions()` 遍历所有未归档的 `meta.dispatchedSessions`（`kind==='desk'`），只要不在 `readCompletedSessionIds` 就一律重新加入 `completedSessions`。
2. **20 分钟待命期满后客户端 Loop 2 复活陈旧 `hostTask`**：待命期内客户端 `synthesizeDeskTasks` 第一轮因 `isLifecycleAckStandby` 输出 `read: true` 掩盖了 Host 误标的未读任务；一旦 `lastTouchedAt + 20m` 到期，第一轮不再输出该工位，第二轮（`hostTasks` 保底合并）未校验 DSH 实时状态 `st.unread === false`，直接将 Host 的 `status: 'done'`（无 `read: true`）推回画布，导致已读工位在 20 分钟后突然弹出绿勾，点一次又安静 20 分钟，形成死循环。
3. **重启/热重载后未知 turn 写入伪 `readTurn=0` 引发历史回放反杀**：`markSessionReadInternal` 在 `completedTurns` 未水合（休眠会话不在 `sessions.list()`）时将 `readCompletedSessionTurns[sid]` 写成 `0` 并向 DSH 发送 `throughTurn: 0`；后续一旦触发 `captureSessionWorktreeHistory` 回放历史 `turn/end`（`turn=N>0`），快照过滤 `latestTurn <= readTurn`（`N <= 0`）立即把该已读 id 剔除并复活未读。
4. **`PmStore.flushDeferredWritesAsync()` 异步落盘竞态覆写同步已读**：`recordSessionTouch` / `updateWorkRound` 触发的 5 秒延迟异步落盘若与同步 `saveMeta`（如 `markSessionCompletedRead`）并发，旧快照 `rename` 完成后会把刚写入磁盘的 `readCompletedSessionIds` 覆盖回旧版；且档案合并/重绑定漏合并 `readCompletedSessionTurns`。
5. **`POST /task/touch` 误写 `acknowledgedAt`**：点击运行中或未读工位会调用 `recordSessionAcknowledged` 污染 `lifecycle.acknowledgedAt`，混淆「查看/触摸」与「完成已读」语义。
6. **客户端共享快照与已读点击版本号守卫缺口**：`api.ts` 的 `notifySnapshotSubscribers` 未校验单调版本，慢速 resync 响应可能倒退 `latestSharedSnapshot`；`StudioMainPanel` 确认已读后未把 `readClickRevisionRef` 推进到确认快照版本。

## 目标与方案

1. **Host 订阅 DSH `sessionStatus.follow(signal)` 作为权威阅读记录流**：启动水合前等待基线（带安全超时），将 DSH `completedTurn` 与 `readTurn` 实时对齐到 `completedTurns` 与 `meta.readCompletedSessionIds` / `meta.readCompletedSessionTurns`；DSH 已读立即收敛 `completedSessions` 并持久化；若 DSH 记录滞后于插件已读（同轮次未读），保持插件已读并幂等修复 DSH；仅在真正更高轮次完成（`completedTurn > readTurn`）或新 `turn/start` 时才重新标未读。
2. **杜绝伪 `readTurn=0`**：`markSessionReadInternal` 从 `completedTurns`、`dshReadStates`、实时会话事件日志多源解析真实 `completedTurn`；若仍不可观测则不写入伪 `0`，防止历史 `turn/end` 回放误杀已读。
3. **客户端合成器防复活**：`synthesizeDeskTasks` 合并 `hostTasks` 时，当 DSH 实时状态已明确报告该会话非未读（`st.unread === false` 且非 `running/confirm/error`）时，禁止将陈旧的 Host `done` 任务复活为未读绿勾。
4. **`PmStore` 消除异步延迟落盘覆写竞态**：为每个档案维护单调写入序号 `metaWriteSeq`，异步 flush 在 rename 前校验序号并在竞态发生时立即回写最新内存元数据；`mergeArchives` 与 `rebindArchive` 同步合并 `readCompletedSessionTurns`（同会话取较大轮次）。
5. **收敛 `/task/touch` 与客户端快照单调性**：`/task/touch` 仅刷新 `lastTouchedAt`（`recordSessionTouch`），不再对运行中/未读工位伪造 `acknowledgedAt`；`api.ts` 与 `StudioMainPanel` 强化版本单调与已读确认版本推进。
