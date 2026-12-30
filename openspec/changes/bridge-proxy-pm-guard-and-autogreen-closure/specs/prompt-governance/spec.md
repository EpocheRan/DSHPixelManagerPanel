# prompt-governance Delta Specification

## ADDED Requirements

### Requirement: PM 防越界硬红线与桥接兜底提示词受控登记
`prompts/system/pm-leader.md` MUST 明确规定 PM 严禁亲自修改仓库文件、严禁亲自运行构建/`git commit`/`git merge` 或调用 `plugin_manager`，且同一工位/分支的后续收尾（含补建 `dist`、热重载、修遗漏）一律 `followup_desk` 交给原工位、新独立改动一律 `dispatch_desk`。新增的桥接型反代 PM 防失忆提示词 MUST 存放在 `prompts/system/pm-bridge-guard.md` 并在 `src/prompts/registry.ts`、`src/prompts/loader.ts`、`tools/prompt-budget-check.mjs` 与 `promptfooconfig.yaml` 同步登记预算与语义锚点，严禁在 `src/` 业务代码中私写野生系统提示词；全量提示词总字符数 MUST 保持在既有 `GLOBAL_PROMPT_MAX_CHARS`（2250）以内且零 Emoji、零重复行、零墓碑词。

#### Scenario: 更新 pm-leader 并新增 pm-bridge-guard 后全量提示词门禁保持在总预算内全绿
- **WHEN** 执行 `pnpm prompt:budget` 与 `pnpm prompt:eval`
- **THEN** `pm-leader`、`pm-bridge-guard`、`quick-qa-router`、`task-title` 与 `worker-batch-output` 全部通过单文件预算、核心锚点、零重复行、零 Emoji 与墓碑词检查，且总字符数不超过 2250
