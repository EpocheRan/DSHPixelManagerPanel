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
| `docs/reviews/` | 审阅快照（Immutable） | `YYYY-MM-DD-<topic>-review.md` 审阅与挑战报告 | 归档只读 |
| `docs/archive/` | 历史归档（Read-only） | 退役文档与历史草稿 | 只读保留，不纳入活跃契约 |

## 2. 命名规范

- 活文档与运维标准：全大写短横线（如 `DESIGN-PHILOSOPHY.md`、`DOCS-STANDARD.md`）。
- ADR：`4 位补零编号 + 小写短横线`（如 `0001-pm-continuity-over-role-chat.md`）。
- 审阅报告：`YYYY-MM-DD-主题.md`。
- 原型 HTML：置于 `docs/blueprints/v<x.y>/prototypes/` 下，使用小写短横线命名。

## 3. 索引同步原则

任何新增于 `docs/` 的正式文档或原型文件，都必须在 [docs/README.md](../README.md) 中登记对应条目，避免出现不可发现的孤儿文档。
