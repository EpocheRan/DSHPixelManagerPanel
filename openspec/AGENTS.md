# OpenSpec 变更与归档契约

1. 所有影响交互范式、TypeBox 数据契约、Bento 排布规则或系统提示词预算的修改，MUST 先在 `openspec/changes/<change-id>/` 起草变更提案，确认后再合并回 `openspec/specs/`。
2. 每个 `spec.md` MUST 包含 `## Purpose`、`## Requirements`、至少一条带 `SHALL` 或 `MUST` 的 `### Requirement:` 以及至少一条带 `- **WHEN**` / `- **THEN**` 的 `#### Scenario:`。
3. 每次提交前由 Lefthook 自动执行 `openspec validate --all --strict --no-interactive`，严禁跳过。
