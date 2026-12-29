# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 新任务模型偏好配置与动态调度解析
「PM 协作偏好」MUST 在现有 6 项下方提供第 7 项「新任务模型偏好」，包含「同 PM 模型」是/否开关（默认「是」即 `follow_pm` 并隐藏自定义选择区；切「否」时优先恢复上次有效自定义选择，否则预选 PM 当前模型与推理强度）。自定义区 MUST 提供 DSH 风格可搜索、按 provider 分组展示完整模型名与勾选、且底部带推理强度滑块（无推理档位则隐藏）的选择器，选项来自 DSH 实时可用目录且不得硬编码。偏好沿用全局/单项目覆盖并平滑迁移旧配置；仅作用于新建编码工位（`dispatch_desk`），不得修改 PM、`followup_desk` 或只读调研模型；配置失效时 UI 明确提示且派发安全回退至 PM 当前模型。

#### Scenario: 默认沿用 PM 模型时随 PM 当前实际模型动态派发
- **WHEN** 「同 PM 模型」开关为「是」（`follow_pm`）且 PM 会话当前切换了驱动模型或推理强度
- **THEN** 自定义模型选择区隐藏，PM 执行 `dispatch_desk` 新建编码工位时动态解析 PM 当前实际 `provider / model / reasoningEffort` 并应用于新工位，不固化旧值

#### Scenario: 关闭同 PM 模型开关后通过 DSH 风格选择器配置模型与推理强度
- **WHEN** 用户将「同 PM 模型」切为「否」，在 DSH 风格选择器中搜索或按 provider 分组勾选可用模型并拖动底部推理强度滑块
- **THEN** 偏好持久化且重开面板保持选择；切回「是」再切「否」可恢复上次有效自定义选择（无记录则预选 PM 当前模型）；新建编码工位应用该配置，而 PM 自身会话、`followup_desk` 与 `start_quick_qa` 不被篡改

#### Scenario: 旧偏好文件平滑迁移与失效模型安全回退
- **WHEN** 读取缺少 `taskModel` 字段的旧偏好文件，或已配置的自定义模型/推理档位在派发时已从 DSH 目录中移除
- **THEN** 旧配置自动迁移为「同 PM 模型 = 是」（`follow_pm`）；已失效配置在 UI 明确标注不可用状态，派发时不崩溃亦不静默错用，而是给出明确提示并安全回退到 PM 当前模型
