# pm-session-governance Delta Specification

## MODIFIED Requirements

### Requirement: PM 本轮图片与文件附件自动透传至工位会话
当 PM 通过 `pixel_pm_studio` 执行 `dispatch_desk`、`followup_desk`（含自动工位交接）、`start_quick_qa` 或 `promote_quick_qa` 且 `forwardAttachments !== false` 时，Host SHALL 优先透传当前开放人类用户轮次的图片与文件附件；若当前人类轮无新附件，MUST 沿同一 PM 对话历史及轮换血缘/持久化批次跨多轮回溯最近一次人类用户单批附件。后续新附件 MUST 整批替换旧批次而不混合；MUST 忽略非人类消息、系统自动回传唤醒轮次与 `forwardAttachments === false`，严禁跨工作区或跨无关历史 PM 会话泄漏；路径缺失/不可读/越界或模型不支持图片时 MUST 安全跳过或降级并如实回报 `forwardedAttachments` 计数与溯源。

#### Scenario: 多轮纯文本派发沿同一 PM 对话历史继承最近一次用户附件批次
- **WHEN** 用户在第 1 轮向 PM 发送图片或文件附件并完成对话（产生 `turn/end`），随后在第 2 轮或间隔多轮后以纯文本要求 PM 调用 `dispatch_desk`、`followup_desk`（含自动工位交接）、`start_quick_qa` 或 `promote_quick_qa`
- **THEN** Host 检测到当前人类用户轮次无新附件，沿同一 PM 历史回溯并透传第 1 轮的单个用户附件批次至目标会话，并在 `forwardedAttachments` 中如实回报数量与 `source: 'prior_turn'`、来源会话/轮次/序号及偏移

#### Scenario: 后续轮次上传新附件时以最新批次替换旧批次且不混合
- **WHEN** 第 1 轮用户曾上传旧附件批次，第 3 轮用户上传新附件批次，随后在第 3 轮或第 4 轮纯文本派发任务
- **THEN** Host 仅透传第 3 轮的新附件批次，严禁将第 1 轮旧附件混入或重复转发

#### Scenario: 忽略非人类事件、自动回传唤醒与显式关闭转发且不跨会话泄漏
- **WHEN** 当前开放轮次仅由 `pixel-pm-worker-settled` 等系统自动回传唤醒（无人类消息），或历史中夹杂 `assistant/message`、`tool/result`、`time-context` 与伪造附件，或显式传 `forwardAttachments: false`，或切换到另一工作区/无关历史 PM 会话
- **THEN** 自动回传轮次与 `forwardAttachments: false` 严格仅发纯文本；非人类事件附件被彻底忽略；跨工作区及手动切换至无关历史 PM 会话绝不泄漏其它会话的附件

#### Scenario: 重启重载切段轮换与路径缺失时可靠恢复或安全跳过
- **WHEN** PM 会话发生切段轮换（`commitPmRotation`）、Host 重启/插件热重载或归档软解绑后重绑，或宿主附件底层文件缺失、不可读或路径越界
- **THEN** 切段轮换、重启重载与归档恢复后仍可经冷会话日志或持久化批次恢复最近用户附件并标注 `source: 'prior_segment'` 或 `'prior_turn'`；底层文件缺失、不可读或超出 DSH 受信任目录时安全跳过、计入 `skippedImages`/`skippedFiles` 并附明确 `warning`，绝不编造附件或中断任务派发

#### Scenario: 目标模型不支持图片输入时安全降级为文本加文件
- **WHEN** PM 附带图片（本轮或继承自前序轮次）向工位派发任务，但目标工位模型不支持图片输入（`MODEL_DOES_NOT_SUPPORT_IMAGES`）或触发图片附件限制
- **THEN** Host 自动剥离图片块并保留文本与已暂存文件附件重新送达目标会话，派发正常成功且不归档新会话，并在工具返回中附带明确的附件降级提醒
