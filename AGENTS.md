# AGENTS.md — DSHPixelManagerPanel 协作契约与工程红线

任何人类或 AI Agent 在本仓库修改代码、文档或提示词前，必须遵守以下六条硬约束：

1. **先立 Spec 再动代码（OpenSpec）**：新增或修改核心能力前，先在 `openspec/changes/` 或 `openspec/specs/` 对齐 `Requirement + Scenario`，并通过 `pnpm openspec:check`。
2. **契约先行（TypeBox）**：所有跨模块数据结构（Leader / Task / QuickQa / BentoPodLayout / DrawerState / PromptBudget）必须统一定义于 `src/contracts/office-panel.schema.ts`，禁止散落手写重复类型。
3. **结构红线（ast-grep）**：
   - UI 源码严禁硬编码 Emoji，统一使用 Crisp SVG 图标；
   - 严禁在业务 TS 源码中使用危险 `innerHTML` / `outerHTML` 裸写；
   - 严禁在 `src/` 业务代码中私写野生系统提示词，所有提示词统一受控于 `prompts/system/*.md` 并在 `src/prompts/registry.ts` 登记。
4. **零死代码（Knip）**：所有未消费的文件、导出与依赖必须在提交前清理，确保 `knip --production` 零报错。
5. **提示词防膨胀（Promptfoo）**：修改 `prompts/system/*.md` 必须严守字符与行数预算上限（“加一条须精简一条”），不得引入已被 ADR-0001 / ADR-0002 否决的旧范式词条。
6. **门禁不可绕过（Lefthook）**：禁止使用 `--no-verify` 跳过 `pre-commit` 检查；提交前请确保 `pnpm verify` 全绿。
