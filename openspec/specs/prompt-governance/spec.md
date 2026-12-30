# prompt-governance Specification

## Purpose

定义系统提示词的单一事实源管理、字符与行数防膨胀硬预算、墓碑词拦截及 Lefthook 自动门禁要求，防止提示词在多轮迭代中无限膨胀或回潮已否决范式。

## Requirements

### Requirement: 提示词单源注册与硬预算防膨胀
所有运行期系统提示词 SHALL 统一存放于 `prompts/system/*.md` 并在 `src/prompts/registry.ts` 中通过 TypeBox 契约声明 `maxChars`、`maxLines` 与必含语义锚点；任何提示词文件 MUST NOT 超出登记预算，且业务源码 `src/**/*.ts` MUST NOT 私自硬编码野生系统提示词。

#### Scenario: 提示词膨胀超出字符上限被门禁拦截
- **WHEN** 某次改动使 `prompts/system/pm-leader.md` 字符数超过注册表声明的 `maxChars` 上限并触发 `promptfoo eval`
- **THEN** Promptfoo 防膨胀断言返回失败，Lefthook 阻断本次 Git 提交

### Requirement: 废弃范式墓碑词与零 Emoji 守卫
受控系统提示词与 UI 源码 SHALL 禁止出现已被架构决策否决的旧概念（如多职能角色扮演群聊、`+1 扩展席`）以及硬编码 Emoji；该约束 MUST 同时由 Promptfoo 评测断言与 ast-grep 语法树规则强制执行。

#### Scenario: 提示词引入已否决的职能群聊表述
- **WHEN** 在 `prompts/system/*.md` 中写入“前端Agent”或“职能群聊”字样并执行 `promptfoo eval`
- **THEN** Promptfoo 墓碑断言失败并返回非零退出码

### Requirement: PM 防越界硬红线与桥接兜底提示词受控登记
`prompts/system/pm-leader.md` MUST 明确规定 PM 严禁亲自修改仓库文件、严禁亲自运行构建/`git commit`/`git merge` 或调用 `plugin_manager`，且同一工位/分支的后续收尾（含补建 `dist`、热重载、修遗漏）一律 `followup_desk` 交给原工位、新独立改动一律 `dispatch_desk`。新增的桥接型反代 PM 防失忆提示词 MUST 存放在 `prompts/system/pm-bridge-guard.md` 并在 `src/prompts/registry.ts`、`src/prompts/loader.ts`、`tools/prompt-budget-check.mjs` 与 `promptfooconfig.yaml` 同步登记预算与语义锚点，严禁在 `src/` 业务代码中私写野生系统提示词；全量提示词总字符数 MUST 保持在既有 `GLOBAL_PROMPT_MAX_CHARS`（2250）以内且零 Emoji、零重复行、零墓碑词。

#### Scenario: 更新 pm-leader 并新增 pm-bridge-guard 后全量提示词门禁保持在总预算内全绿
- **WHEN** 执行 `pnpm prompt:budget` 与 `pnpm prompt:eval`
- **THEN** `pm-leader`、`pm-bridge-guard`、`quick-qa-router`、`task-title` 与 `worker-batch-output` 全部通过单文件预算、核心锚点、零重复行、零 Emoji 与墓碑词检查，且总字符数不超过 2250
