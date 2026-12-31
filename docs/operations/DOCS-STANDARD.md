# `docs/` 目录组织、命名与生命周期治理标准

## 1. 分层边界（单一职责）

| 子目录 | 文档性质 | 准入内容 | 变更规则 |
| :--- | :--- | :--- | :--- |
| `docs/architecture/` | 活文档（Living） | 系统设计思路、核心模块架构与数据流 | 随当前主版本同步更新 |
| `docs/adr/` | 不可变账本（Immutable） | `NNNN-kebab-case.md` 架构决策记录 | 编号连续递增；推翻旧决策时新建 ADR，不篡改旧文 |
| `docs/blueprints/` | 版本化蓝图（Versioned） | `v<major>.<minor>/prototypes/` 交互原型 HTML 与设计配图 | 每次里程碑冻结保留，不覆盖历史代际 |
| `docs/operations/` | 运维与治理规范（Living） | 文档规范、Prompt 治理、开发与门禁手册 | 随工程基础设施同步演进 |
| `docs/delivery/` | 交付与验收（Living / Snapshot） | 验收清单、发布核验报告 | 每个迭代更新验收证据 |
| `docs/records/` | 追加式台账（Append-only） | 决策台账、问题日志、演进记录 | 仅追加，不回删历史条目 |
| `docs/reports/` | 专题分析与方案报告（Active / Reference） | `<topic>-YYYY-MM-DD.html` 现行架构方案、专题设计与性能审计 | 随版本维护状态标注；被新版取代、被否决或一次性体检快照迁入 `docs/archive/` |
| `docs/reviews/` | 审阅快照（Immutable） | `YYYY-MM-DD-<topic>-review.md` 或 `*-challenge-YYYY-MM-DD.html` 审阅与挑战报告 | 归档只读 |
| `docs/archive/` | 历史归档（Read-only） | 退役文档、被取代的早期版本、被否决的原型草稿与一次性历史快照 | 只读保留，不物理删除，不纳入活跃契约 |

## 2. 命名规范

- 活文档与运维标准：全大写短横线（如 `DESIGN-PHILOSOPHY.md`、`DOCS-STANDARD.md`）。
- ADR：`4 位补零编号 + 小写短横线`（如 `0001-pm-continuity-over-role-chat.md`）。
- 专题报告：`<topic>-YYYY-MM-DD.html`（或 `.md`），保留在 `docs/reports/` 并于 `docs/README.md` 标明状态（已落地 / 部分落地 / 待定 / 参考）。
- 审阅报告：`YYYY-MM-DD-主题.md` 或 `<topic>-challenge-YYYY-MM-DD.html`，统一置于 `docs/reviews/`。
- 原型 HTML：置于 `docs/blueprints/v<x.y>/prototypes/` 下，使用小写短横线命名；未采纳或中间探索草稿迁入 `docs/archive/`。

## 3. 索引同步原则

任何新增、迁移或归档于 `docs/` 的正式文档、专题报告、审阅报告与原型文件，都必须在 [docs/README.md](../README.md) 中登记对应条目与当前状态，避免出现不可发现的孤儿文档。
