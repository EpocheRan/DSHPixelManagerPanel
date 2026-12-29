# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: PM 工具权限默认完全开放与显式授权边界
插件层 MUST 遵循「未经用户授权即为完全权限」原则：默认配置（`pmToolPolicy: 'full_access'`）下不得向 PM 会话注入插件级工具白名单/黑名单（`tools.restrict`）或未经授权的工具拒绝拦截，PM 继承 DSH 平台完整工具集并保留平台原有沙箱与审批边界（仅保留已授权的派发后防轮询等待护栏）。任何 PM 工具收窄（如 `dispatcher_only`）MUST 默认关闭、经 `PmPreferences.pmToolPolicy` 两级偏好由用户显式开启并在变更时热重绑活跃 PM 会话，拒绝提示 MUST 透明标明对应偏好与恢复路径。已获 ADR-0003 §3 授权的 Quick Q&A 只读边界 SHALL 仅作用于 `qa` 会话并在「转入工位」时解除，不得影响普通工作区会话与其他插件。

#### Scenario: 默认全权限下 PM 会话可自由调用完整 DSH 工具且无插件级权限拦截
- **WHEN** 工作区使用默认配置（未显式开启 `pmToolPolicy = 'dispatcher_only'`）创建、恢复或接管 PM 会话
- **THEN** 插件层不向该 PM 会话注册任何 `tools.restrict` 白名单或工具禁用拒绝逻辑，PM 在正常及等待轮次均可直接调用 `cua_run_code`、`pwsh`、`read`、`write`、会话管理/归档工具及 `pixel_pm_studio`，仅遵循 DSH 平台自身沙箱与审批策略

#### Scenario: 旧偏好文件缺失 pmToolPolicy 字段时平滑迁移为默认全权限
- **WHEN** 读取历史遗留的 `global-preferences.json` 或单项目 `preferences.json` 且其中不含 `pmToolPolicy` 字段
- **THEN** 系统自动将其迁移为 `pmToolPolicy: 'full_access'`，不触发校验失败且不默认启用任何插件级工具限制

#### Scenario: 用户显式开启仅调度模式并可实时恢复完全权限
- **WHEN** 用户在「项目状态 → PM 协作偏好」中显式将「PM 工具权限」切换为「仅调度」（`dispatcher_only`），随后再切回「完全权限」（`full_access`）或点击「还原默认」
- **THEN** 开启期间活跃 PM 会话即时生效 `pixel_pm_studio` 限制与透明拒绝提示（明确指出该开关来源与切回方式）；切回「完全权限」或还原默认后，活跃 PM 会话立即解除该工具权限限制恢复全部工具可用，无需重启宿主

#### Scenario: Quick Q&A 保留已授权只读边界并在转入工位时解除且不影响普通会话
- **WHEN** PM 通过 `start_quick_qa` 启动只读调研会话，随后用户触发「转入工位」升格为正式开发会话；同时工作区内存在普通开发工位会话
- **THEN** Quick Q&A 会话在调研阶段仅保留已授权的写类工具只读边界（允许读/检索工具），「转入工位」后立即解除该限制；普通工作区开发会话与其他插件全程不附带任何 PM/QA 工具限制
