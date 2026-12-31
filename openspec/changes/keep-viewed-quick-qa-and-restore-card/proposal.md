# Change: 正在阅读的只读调研小兄弟不再被撤卡/归档，撤卡后继续对话自动恢复卡片

## Why

今天现场复现了一个真实缺陷：用户正在阅读并与桌旁只读调研小兄弟对话时，小兄弟被自动撤卡且重启会话后不再回来。根因有两条：

1. **活动判定完全不看「用户正在查看」**：`RuntimeHub.sweepIdleQuickQa()` 只认 `max(quickQa.updatedAt, sessionUpdatedAt)`（默认 10 分钟空闲即撤卡），而 `quickQa.updatedAt` 仅在派发/交卷/报错时更新、阅读与滚动不产生任何活动；`WorkspaceArchiveGovernor` 的 30 分钟使命结束归档（Rule A）同理只看 `lastTouchedAt` / `acknowledgedAt`，且调研交卷时自动补写 `acknowledgedAt`，「未收悉」保护对调研会话失效。结果是用户读得越久越容易被撤卡甚至归档。
2. **撤卡是破坏性的且无恢复路径**：`removeQuickQa()` 直接删卡片并落盘（不归档 DSH 会话、不写回执），卡片内容（标题/状态/日志）不可恢复；重启只恢复工位（`record.kind !== 'desk'` 直接跳过），于是小兄弟会话变成「孤立存在」，用户继续在会话里对话也不会让卡片回来。

## What Changes

- **新增「用户正在查看」活动信号（仅作用于只读调研小兄弟，不改变工位既有行为）**：
  - 客户端在只读调研面板内上报「打开/可见 + 滚动/聚焦/指针/键盘交互」心跳（`POST /quick-qa/viewing`，含打开即报、可见性恢复即报、交互节流上报与可见期定时心跳）；
  - Host 记录每个调研会话最近一次被查看的时间戳，`sweepIdleQuickQa()`（20 秒 keepAlive 与 `buildSnapshot()` 两条扫描路径共用同一实现）将其纳入活动判定；`WorkspaceArchiveGovernor` Rule A 通过 `WorkspaceRuntimeStateProvider.getSessionLastViewedAtMs` 对调研会话同等延长归档倒计时；
  - 工位 20 分钟落座、PM 换段、自动合并窗口期等既有行为一律不变（查看信号只对 `isQuickQaSession` 生效）。
- **撤卡后仍有用户侧对话活动时自动恢复卡片（幂等）**：
  - `PmStore` 新增 `restoreQuickQaCard()`：仅当目标会话仍是调研会话、当前没有卡片、未被用户显式关闭、且未被归档时，按 `sessionId` 幂等重建卡片并落盘（同一会话永远只有一张卡片）；
  - `RuntimeHub` 在检测到调研会话上的真实用户直聊/新消息（`user/message`，排除 PM 派发回声、自动续写、子 Agent 回传）时自动恢复卡片；
  - `removeQuickQa()` 新增 `closedByUser` 选项并落盘 `quickQaClosedSessionIds`，用户手动「结束问答」关闭的卡片永不被自动恢复。

## Impact

- Affected specs: `pm-session-governance`
- Affected code:
  - `src/contracts/office-panel.schema.ts`
  - `src/storage/pm-store.ts`
  - `src/host/runtime-hub.ts`
  - `src/host/workspace-archive-governor.ts`
  - `src/host/index.ts`
  - `src/client/api.ts`
  - `src/client/session-viewing.ts`
  - `src/client/components/NativeConversationHost.ts`
  - `scripts/build-bundle.mjs`
  - `scripts/test-quick-qa-viewing-and-restore.mjs`
  - `package.json`
