# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 新任务模型偏好配置与动态调度解析
「PM 协作偏好」MUST 在现有 6 项下方提供第 7 项「新任务模型偏好」，默认值为「沿用 PM 的模型」（`follow_pm`），并允许从 DSH 实时可用模型目录中选择具体模型及该模型支持的推理强度（无推理档位时隐藏或禁用推理选择），严禁硬编码模型列表。偏好 MUST 沿用「全局默认 / 单项目覆盖」两级持久化并平滑迁移缺失新字段的旧配置；派发新建编码工位（`dispatch_desk`）时，`follow_pm` MUST 动态解析 PM 当前实际模型与推理强度，`custom` MUST 应用所选模型与推理强度而不篡改 PM 自身会话或全局默认模型；`followup_desk`、只读调研升格复用会话及 `start_quick_qa` MUST NOT 被该偏好篡改模型；所选模型或推理档位失效时，派发 MUST 给出明确提示并安全回退至 PM 当前模型，UI 亦须清晰展示不可用状态。

#### Scenario: 默认沿用 PM 模型时随 PM 当前实际模型动态派发
- **WHEN** 新任务模型偏好为默认「沿用 PM 的模型」且 PM 会话当前切换了驱动模型或推理强度
- **THEN** PM 执行 `dispatch_desk` 新建编码工位时动态解析 PM 当前实际 `provider / model / reasoningEffort` 并应用于新工位，不固化旧值

#### Scenario: 选择自定义模型与推理强度后仅作用于新建编码工位
- **WHEN** 用户在「PM 协作偏好」将「新任务模型偏好」设为某可用模型与推理档位并派发新任务
- **THEN** 新建编码工位应用该模型与推理档位，持久化后重开面板仍保持选择；PM 自身会话模型、`followup_desk` 续接会话与 `start_quick_qa` 只读调研均不被篡改

#### Scenario: 旧偏好文件平滑迁移与失效模型安全回退
- **WHEN** 读取缺少 `taskModel` 字段的旧偏好文件，或已配置的自定义模型/推理档位在派发时已从 DSH 目录中移除
- **THEN** 旧配置自动迁移为「沿用 PM 的模型」；已失效配置在 UI 明确标注不可用状态，派发时不崩溃亦不静默错用，而是给出明确提示并安全回退到 PM 当前模型
