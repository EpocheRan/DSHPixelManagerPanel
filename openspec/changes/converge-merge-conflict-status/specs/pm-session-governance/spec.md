# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 同一分支同一时刻只允许一个冲突处理流程
`PmEngine.dispatchConflictResolution` MUST 对同一 `archiveId + branch` 实施单飞：派发仍在进行、收口 agent 仍在运行、或提示词已发出但 agent 尚未进入运行态的启动窗口内，再次触发 MUST 幂等返回「已在处理中」（`alreadyResolving`）且 MUST NOT 再发送提示词；agent 回合落定后 MUST 清除守卫并允许再次派发。自动合并、手动合并收口与 `POST /worktree/resolve-conflict` MUST 共用该守卫。

#### Scenario: 启动窗口内重复触发只派发一次
- **WHEN** 自动合并检测到冲突并派发解冲突 agent，在 agent 尚未进入运行态的窗口内用户再次触发合并或解冲突
- **THEN** 第二次触发返回已在处理中且不发送第二条提示词，该分支始终只有一个冲突处理流程

#### Scenario: agent 落定后可再次派发
- **WHEN** 收口 agent 回合落定后宿主重试合并仍检测到冲突
- **THEN** 守卫已清除，宿主可以再次派发解冲突 agent
