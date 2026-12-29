# Change Proposal: new-task-model-preference

## 背景与目标
目前「PM 协作偏好」包含 6 项工作区协作偏好，尚无法配置 PM 派发新编码工位时使用的模型与推理强度。本次变更在「PM 协作偏好」第 7 行新增「新任务模型偏好」，支持默认「沿用 PM 的模型」或从 DSH 实时可用模型目录中选择具体模型与推理档位，并完整打通 TypeBox 契约、两级继承持久化、旧配置平滑迁移、派发期动态解析与失效安全回退。

## 核心设计
1. **TypeBox 统一契约**：在 `src/contracts/office-panel.schema.ts` 新增 `TaskModelPreferenceSchema`（`follow_pm` | `custom`）与 `AvailableModelOptionSchema`，扩展 `PmPreferencesSchema` 与 `StudioSnapshotSchema`。
2. **实时模型目录与派发期动态解析**：Host 从 DSH `llm.listProviders / listModels / resolveModelInfo` 实时拉取可用模型及推理档位，禁止硬编码模型列表。`follow_pm` 在每次新建编码工位时动态解析 PM 当前实际 `provider/model/reasoningEffort`；`custom` 在派发前校验模型与推理档位可用性，仅通过新建工位会话的 `agent.model.select` 应用（不改 PM 自身会话、不改全局默认模型、`followup_desk`/`promoteQuickQaToDesk` 复用会话与 `start_quick_qa` 均不受影响）；失效时给出明确提示并安全回退至 PM 当前模型。
3. **两级偏好与紧凑 UI**：在 `PM 协作偏好` 第 7 行渲染模型与推理强度选择器（无推理档位时隐藏推理选择），支持「全局默认 / 本项目覆盖 / 设为全局 / 还原默认」与保存反馈，并在所选模型或推理档位失效时清晰提示。
