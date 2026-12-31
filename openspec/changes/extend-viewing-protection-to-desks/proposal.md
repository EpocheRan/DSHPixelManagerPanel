# Change: 「用户正在查看」保护从只读调研小兄弟扩展到工位

## Why

上一轮（`keep-viewed-quick-qa-and-restore-card`）只把「用户正在查看」纳入只读调研小兄弟的活动判定，工位被显式排除在外，以避免影响既有行为。老板拍板：工位同样需要「正在阅读」保护——正在阅读某个工位会话时，它不应被自动归档或从画布撤下。

## What Changes

- **查看信号扩展到工位**：客户端在工位对话面板（`role=desk`）与调研面板一样上报「打开/可见 + 滚动/滚轮/指针/键盘/聚焦」心跳；PM 对话面板不上报。
- **工位查看 = 一次真实会话 touch**：Host `RuntimeHub.reportSessionViewing()` 对 PM 派出的工位会话调用 `WorkspaceArchiveGovernor.recordSessionTouch()`，刷新 `sessionLifecycles[sessionId].lastTouchedAt`（及当前轮次标记）。由此一次性覆盖三条既有自动退场路径，且无需新增契约字段：
  - 单会话完结超期归档（Rule B）与使命结束归档（Rule A）的倒计时基准取 `max(lastTouchedAt, acknowledgedAt)`；
  - 新一轮清扫（Rule 3）按 `lastTouchedRoundId` 判断「本轮是否碰过」；
  - 画布 20 分钟落座（`isAcknowledgedDeskStillSeated` 与客户端同构判断）同样以 `lastTouchedAt` 为准。
- **严格边界**：PM 自身会话、子 Agent、非 PM 派出的手开会话与已归档会话一律忽略；查看不写 `acknowledgedAt`、不清已读/未读状态、不触发任何合并或回传；停止查看后既有节奏原样恢复。

## Impact

- Affected specs: `pm-session-governance`
- Affected code:
  - `src/host/runtime-hub.ts`
  - `src/host/index.ts`
  - `src/client/api.ts`
  - `src/client/session-viewing.ts`
  - `src/client/components/NativeConversationHost.ts`
  - `scripts/test-quick-qa-viewing-and-restore.mjs`
