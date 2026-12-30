# prompt-governance Delta Specification

## ADDED Requirements

### Requirement: 工位分批输出提示词受控登记与总预算零膨胀
新增的工位/调研分批输出系统提示词 MUST 存放在 `prompts/system/worker-batch-output.md` 并在 `src/prompts/registry.ts`、预算脚本与 Promptfoo 配置中登记独立字符与行数上限；更新 `prompts/system/pm-leader.md` 新增截断处置与分批派发规则时 MUST 同步精简旧措辞，确保全部受控提示词总字符数仍严格不超过既有 `GLOBAL_PROMPT_MAX_CHARS`（2250）且零 Emoji、零墓碑词。

#### Scenario: 新增 worker-batch-output 后全量提示词门禁保持在既有总预算内通过
- **WHEN** 执行 `pnpm prompt:budget` 与 `pnpm prompt:eval`
- **THEN** `pm-leader`、`quick-qa-router`、`task-title` 与 `worker-batch-output` 全部通过单文件预算、锚点、零重复行、零 Emoji 与墓碑词断言，且总字符数不超过 2250
