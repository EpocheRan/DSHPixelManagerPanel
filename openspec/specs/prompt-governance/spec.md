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
