# 阶段验收清单（v0.1 基线）

- [x] 设计思路文档沉淀于 `docs/architecture/DESIGN-PHILOSOPHY.md`
- [x] 交互原型 HTML 迁移归档至 `docs/blueprints/v0.1/prototypes/dsh-pixel-office-pm.html`
- [x] `docs/` 分层目录结构完备并登记于 `docs/README.md`
- [x] OpenSpec 规范通过 `openspec validate --all --strict --no-interactive`
- [x] TypeBox Schema 契约与 Bento 网格纯函数通过 TypeScript 严格编译与运行时校验
- [x] ast-grep 静态规则通过 `ast-grep scan` 零报错
- [x] Knip 死代码与废导出检查通过 `knip --production`
- [x] Promptfoo 提示词防膨胀评测通过 `promptfoo eval`
- [x] Lefthook `pre-commit` 已安装并实测通过并发门禁
