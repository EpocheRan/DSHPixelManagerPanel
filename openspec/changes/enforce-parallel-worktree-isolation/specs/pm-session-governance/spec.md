# pm-session-governance Delta Specification

## MODIFIED Requirements

### Requirement: 并行需求 Worktree 隔离与三级自治合并权限
同一工作区并行推进编码任务时，系统 SHALL 统一判定「存在其他在岗工位」（计入除目标自身外所有可见的 `running`、`confirm`、`done` 待查阅及 `error` 工位），并在新建工位（`dispatch_desk`）与续接工位（`followup_desk`）保持一致隔离保证：策略为 `worktree` 时 MUST 先绑定独立 Git Worktree 再发编码指令（已有则复用）；策略为 `shared` 时 MUST 不误建 Worktree；策略为 `ask` 且未显式确认时 MUST 阻断待确认；所有需隔离路径 MUST 严格 fail-closed，申请失败绝不降级主工作区并返回明确原因与可操作建议；高风险写主分支操作 MUST 上浮由用户拍板，禁止静默强行合并。

#### Scenario: 多需求并行自动创建 Worktree 并在合并前请求拍板
- **WHEN** 用户向同一 PM 同时下达 3 个可能修改共享模块的并行需求
- **THEN** PM 自动为并行会话分配独立 Git Worktree 执行开发，在任务完成后将合并请求上浮至「待确认」待用户批准后再合并与清理 Worktree

#### Scenario: 存在 done 待查阅工位时新派任务强制隔离
- **WHEN** 某工作区隔离策略为 `worktree`，存在已完成但仍处于「待你查阅」（`done`）状态的工位，PM 执行 `dispatch_desk`
- **THEN** 系统判定存在其他在岗工位，先为新会话创建独立 Git Worktree 后再发送编码指令，绝不直接在主工作区启动

#### Scenario: 存在其他在岗工位时 followup 无 Worktree 会话先补建隔离
- **WHEN** 某工作区隔离策略为 `worktree` 且存在其他在岗工位，PM 对无 Worktree 的已有会话执行 `followup_desk`
- **THEN** 系统在追加编码指令前先为目标会话创建并绑定独立 Worktree，成功后再发提示；目标已有 Worktree 则直接复用

#### Scenario: Worktree 创建失败时 fail-closed 禁止降级主工作区
- **WHEN** 需要 Worktree 隔离但底层创建失败（如仓库无初始提交、非 Git 仓库或服务不可用）
- **THEN** 系统 fail-closed 阻断派发或续接，绝不向主工作区发送编码指令，清理未使用的临时空白会话，并返回明确原因与可操作建议

#### Scenario: 隔离策略为 shared 时不误建 Worktree
- **WHEN** 某工作区隔离策略为 `shared` 且存在其他在岗工位，PM 执行 `dispatch_desk` 或 `followup_desk`
- **THEN** 系统保留用户显式共享语义，不触发 Worktree 创建而直接在主工作区执行

#### Scenario: 隔离策略为 ask 且未确认时阻断等待用户拍板
- **WHEN** 某工作区隔离策略为 `ask` 且存在其他在岗工位，PM 未传入本次显式隔离模式即派发或续接任务
- **THEN** 系统阻断派发并返回 `needsConfirmation`，不静默落入主工作区亦不静默强建 Worktree，直至用户明确选择 `worktree` 或 `shared`
