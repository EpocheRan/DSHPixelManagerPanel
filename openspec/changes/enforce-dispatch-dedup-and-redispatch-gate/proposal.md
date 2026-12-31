# Change: 引擎级派发去重与重派前置门禁（防重复派发不再靠 PM 自觉）

## Why

PM 侧的「防重复派发」此前只是提示词约束与等待守卫的同文本指纹去重（仅覆盖同轮/等待期同文本），调度引擎本身不做任何去重与重派校验。真实事故：原型任务先上报一次异常，PM 误判失败后重派第二个工位，随后第一个工位自己完成，导致两个工位都交付同一产物。重派也缺少「同名产物/分支是否已存在」「上次失败是否可自愈」「重派次数上限」等前置校验，全靠 PM 自觉。

## What Changes

- **派发去重（硬拦截）**：每条新工位派发在引擎内计算任务指纹（显式 `taskKey` 优先，否则「标题 + 变更级别 + 产物路径/目标分支」）；同一指纹已有在跑工位（含排队中）或未收尾工位（已产出但分支/产物/验收卡仍在）时 MUST 硬拦截并返回明确原因与 `duplicateOf`，严禁并行再开一个；旧工位已被 `stop_session` 停止时 MUST 提示改用 `followup_desk` 或先 `revoke_desk`。
- **重派前置校验**：派发前 MUST 检查同名产物或目标分支是否已存在（硬拦截）；上一次失败原因 MUST 分类为「可自愈 / 不可自愈 / 未知」——可自愈类（模型或账号池冷却、限流配额、网络抖动、上游 5xx/超时）MUST 转人工、不得自动重派；仅当「确认无产出 + 底层会话已结束 + 原因不可自愈」同时成立才允许重派。
- **异常不等于失败**：单次异常通知 MUST NOT 作为任务失败判据；引擎以「是否已产出 / 底层会话是否已结束」为准重新判定——异常后仍产出或会话仍在跑均不算失败。
- **派发文本自动注入防重提示**：每条派发与续接指令自动附加「若发现同名产物或分支已存在，先停下汇报，不要覆盖或重复产出」。
- **重派台账与次数上限**：持久化每次重派（任务指纹、原 sessionId、原因、时间），同一任务重派次数上限默认 1 次，超限 MUST 转人工确认（`confirmRedispatch`）。
- **与 stop/revoke 打通**：重派前若旧工位仍在跑，引擎 MUST 返回明确阻断信息要求先 `stop_session` / `revoke_desk`。

## Impact

- Affected specs: `pm-session-governance`
- Affected code: `src/contracts/office-panel.schema.ts`, `src/host/dispatch-dedup-governor.ts`（新增）, `src/host/pm-engine.ts`, `src/host/index.ts`, `src/host/runtime-hub.ts`, `src/host/pm-session-control.ts`, `src/host/worktree-orchestrator.ts`, `src/storage/pm-store.ts`, `src/index.ts`, `scripts/check-contracts.mjs`, `scripts/test-dispatch-dedup-gate.mjs`（新增）, `docs/adr/0010-engine-enforced-dispatch-dedup-and-redispatch-gate.md`（新增）
