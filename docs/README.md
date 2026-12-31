# docs 文档总索引与导航

本目录遵循清晰的生命周期与职责分层，用于沉淀 **DSHPixelManagerPanel** 的架构思路、不可变决策账本（ADR）、交互原型蓝图、现行专题设计报告、独立审阅记录、运维治理规范、交付验收标准及过程台账。

> **唯一文档治理标准**：新增、移动或归档任何文档前，请先阅读 [DOCS-STANDARD.md](operations/DOCS-STANDARD.md)。
> **设计资产零删除红线**：所有原型 HTML、设计报告、ADR 与审阅报告均属永久工程资产，被取代或否决后统一迁入 `docs/archive/` 或 `docs/blueprints/`，严禁无故物理删除。

---

## 一、目录结构总览

```text
docs/
├── README.md                              # 本文件：文档总索引（全量登记，零孤儿文档）
├── architecture/                          # 现行活文档：系统设计思路与核心架构
│   └── DESIGN-PHILOSOPHY.md               # 核心设计思路与架构基线
├── adr/                                   # 不可变架构决策记录（ADR-0001 ~ ADR-0010）
│   ├── 0001-pm-continuity-over-role-chat.md
│   ├── 0002-bento-pixel-office-and-overlay-drawer.md
│   ├── 0003-pm-session-governance-and-worktree.md
│   ├── 0004-context-handoff-memory-tiers-and-live-canvas.md
│   ├── 0005-pm-zero-burden-autonomy-seamless-history-and-worktree-palette.md
│   ├── 0006-single-source-of-truth-and-zero-workspace-pollution.md
│   ├── 0007-pm-project-file-and-recoverable-storage.md
│   ├── 0008-pm-core-kernel-message-resource-contract-and-task-facade.md
│   ├── 0009-agent-owned-merge-closure.md
│   └── 0010-engine-enforced-dispatch-dedup-and-redispatch-gate.md
├── blueprints/                            # 历代冻结视觉蓝图与交互原型（v0.1 ~ v0.7）
│   ├── v0.1/prototypes/dsh-pixel-office-pm.html
│   ├── v0.2/prototypes/dsh-pixel-office-pm.html
│   ├── v0.3/prototypes/dsh-pixel-office-pm.html
│   ├── v0.4/prototypes/dsh-pixel-office-pm.html
│   ├── v0.5/prototypes/dsh-pixel-office-pm.html
│   ├── v0.6/prototypes/dsh-pixel-office-pm.html
│   └── v0.7/prototypes/dsh-pixel-office-pm.html
├── reports/                               # 现行与已落地专题设计报告（12 份，见下方状态表）
├── reviews/                               # 独立审阅与红蓝挑战报告（只读）
│   └── pm-session-archive-design-challenge-2026-12-30.html
├── operations/                            # 工程治理、文档规范与提示词防膨胀手册
│   ├── DOCS-STANDARD.md                   # docs/ 目录组织与生命周期规范
│   └── PROMPT-GOVERNANCE.md               # Promptfoo + Lefthook 提示词治理指南
├── delivery/                              # 交付验收清单与实施总纲
│   ├── ACCEPTANCE.md                      # 阶段验收清单
│   └── IMPLEMENTATION-GUIDE.md            # 实施核心思路与 Spec 对齐总纲
├── records/                               # 追加式过程台账与设计演进记录
│   └── DECISION-LOG.md                    # 设计迭代台账（Append-only）
└── archive/                               # 历史归档：被取代版本、否决草稿与一次性快照（7 份，只读）
```

---

## 二、快速入口

- **项目总览与规范源**：[仓库 README](../README.md) · [AGENTS.md](../AGENTS.md) · [OpenSpec 项目上下文](../openspec/project.md)
- **核心设计思路**：[DESIGN-PHILOSOPHY.md](architecture/DESIGN-PHILOSOPHY.md)
- **最新核心架构报告**：[2026-12-31 底层架构重构设计（已落地）](reports/pm-core-architecture-redesign-2026-12-31.html)
- **历代冻结交互原型**：[v0.7](blueprints/v0.7/prototypes/dsh-pixel-office-pm.html) · [v0.6](blueprints/v0.6/prototypes/dsh-pixel-office-pm.html) · [v0.5](blueprints/v0.5/prototypes/dsh-pixel-office-pm.html) · [v0.4](blueprints/v0.4/prototypes/dsh-pixel-office-pm.html) · [v0.3](blueprints/v0.3/prototypes/dsh-pixel-office-pm.html) · [v0.2](blueprints/v0.2/prototypes/dsh-pixel-office-pm.html) · [v0.1](blueprints/v0.1/prototypes/dsh-pixel-office-pm.html)
- **工程与提示词治理**：[docs 目录组织与治理标准](operations/DOCS-STANDARD.md) · [Promptfoo 提示词防膨胀与 Lefthook 门禁手册](operations/PROMPT-GOVERNANCE.md)
- **交付与台账**：[实施核心思路](delivery/IMPLEMENTATION-GUIDE.md) · [验收清单](delivery/ACCEPTANCE.md) · [演进台账](records/DECISION-LOG.md)

---

## 三、关键架构决策账本（ADR）

| 编号 | 日期 | 主题 |
| :--- | :--- | :--- |
| [ADR-0001](adr/0001-pm-continuity-over-role-chat.md) | 2026-12-28 | 以工作连续性 PM 替代职能型多 Agent 群聊 |
| [ADR-0002](adr/0002-bento-pixel-office-and-overlay-drawer.md) | 2026-12-29 | Bento 网格倍增扩容、站立简单问答与覆盖式任务抽屉 |
| [ADR-0003](adr/0003-pm-session-governance-and-worktree.md) | 2026-12-29 | PM 一级会话调度、Worktree 隔离合并、隐身自治与双层活画布 |
| [ADR-0004](adr/0004-context-handoff-memory-tiers-and-live-canvas.md) | 2026-12-29 | 上下文 80% 混合判据、Worktree 像素视觉、冷热记忆防坑与活画布双视角 |
| [ADR-0005](adr/0005-pm-zero-burden-autonomy-seamless-history-and-worktree-palette.md) | 2026-12-29 | PM 后台零负担自治、无感连续历史流、抽屉作用域开关与 Worktree 同色桌系 |
| [ADR-0006](adr/0006-single-source-of-truth-and-zero-workspace-pollution.md) | 2026-12-29 | 规范单一事实源边界、待沉淀口径中转站与零工作区污染存储红线 |
| [ADR-0007](adr/0007-pm-project-file-and-recoverable-storage.md) | 2026-12-29 | PM 双文件档案（`project.md` / `memory.md`）、按工作区名可恢复存储与待沉淀合规路由 |
| [ADR-0008](adr/0008-pm-core-kernel-message-resource-contract-and-task-facade.md) | 2026-12-31 | PM 五大底层内核解耦（消息引擎 / 资源管家 / 契约中心 / 任务门面 / 冷热分离）与用户 UI 主权 |
| [ADR-0009](adr/0009-agent-owned-merge-closure.md) | 2026-12-31 | 手动合并受阻时交由 agent 自主收口（零文件类型特例） |
| [ADR-0010](adr/0010-engine-enforced-dispatch-dedup-and-redispatch-gate.md) | 2026-12-31 | 引擎级派发去重与重派前置门禁（防重复派发不再靠 PM 自觉） |

---

## 四、现行专题设计报告（`docs/reports/`）

| 报告文件 | 日期 | 状态 | 核心主题 |
| :--- | :--- | :--- | :--- |
| [pm-core-architecture-redesign-2026-12-31.html](reports/pm-core-architecture-redesign-2026-12-31.html) | 2026-12-31 | 已落地 | 五大底层内核（`MessageEngine` / `ResourceGovernor` / `ContractRegistry` / `TaskFacade` / 冷热 SSE 分离）、`cc_only` 直聊抄送、`6B` 里程碑条与设置真实化 |
| [pm-chat-pane-analysis-and-redesign-2026-12-30.html](reports/pm-chat-pane-analysis-and-redesign-2026-12-30.html) | 2026-12-30 | 部分落地（插件侧已完成） | PM 聊天栏方案 B（单行顶栏、胶囊浮层、单 Observer、工作室内轻预览）；P2 依赖 DSH 宿主原生能力 |
| [pm-session-archive-design-2026-12-30.html](reports/pm-session-archive-design-2026-12-30.html) | 2026-12-30 | 已落地 | 会话管理方案 v4（DSH 管压缩 · 插件管换新 · 开工轮次管归档） |
| [pm-worktree-scheduling-v2-2026-12-30.html](reports/pm-worktree-scheduling-v2-2026-12-30.html) | 2026-12-30 | 已落地 | Worktree 通用调度 V2（改码隔离分支 / 只读与独立产物走主目录） |
| [dispatch-scheduling-pm-qa-desk-2026-12-30.html](reports/dispatch-scheduling-pm-qa-desk-2026-12-30.html) | 2026-12-30 | 已落地 | 增量调度方案 v2（无限小兄弟 · 同轮并行 · 对齐 v4 归档） |
| [quick-qa-design-2026-12-30.html](reports/quick-qa-design-2026-12-30.html) | 2026-12-30 | 已落地 | 小兄弟（Quick QA）触发边界与独立只读调研方案 |
| [worker-task-timer-design-2026-12-30.html](reports/worker-task-timer-design-2026-12-30.html) | 2026-12-30 | 已落地 | 马仔与小兄弟头顶任务执行计时器设计方案 |
| [pm-conversation-overreach-improvement-plan-2026-12-30.html](reports/pm-conversation-overreach-improvement-plan-2026-12-30.html) | 2026-12-30 | 已落地 | PM 对话越界治理、工具权限授权与桥接防失忆红线 |
| [code-health-and-30-session-perf-2026-12-30.html](reports/code-health-and-30-session-perf-2026-12-30.html) | 2026-12-30 | 主体已落地 | 代码健康度与 30+ 会话性能深度审计（冷热分离、增量 SSE、`characterData: false` 等已收敛） |
| [pm-session-message-management-2026-12-30.html](reports/pm-session-message-management-2026-12-30.html) | 2026-12-30 | 已吸收落地 | PM 会话消息管理图解（核心架构已由 `pm-core-architecture-redesign` 统一落地） |
| [engine-memory-and-conventions-2026-12-30.html](reports/engine-memory-and-conventions-2026-12-30.html) | 2026-12-30 | 现状参考 | 记忆与约定系统现状工作原理图解 |
| [memory-and-convention-system-design-v2-2026-12-30.html](reports/memory-and-convention-system-design-v2-2026-12-30.html) | 2026-12-30 | 待定（未开工） | 记忆与约定系统三层规矩演进备忘（暂不改动既有「项目状态」UI） |

---

## 五、审阅快照（`docs/reviews/`）与历史归档（`docs/archive/`）

### 审阅与挑战报告（`docs/reviews/`）
- [pm-session-archive-design-challenge-2026-12-30.html](reviews/pm-session-archive-design-challenge-2026-12-30.html) — 会话管理方案独立挑战评审（Opus）

### 只读历史归档（`docs/archive/`）
| 归档文件 | 归档原因 | 替代文档 |
| :--- | :--- | :--- |
| [pm-studio-bus-blackboard-redesign-2026-12-31.html](archive/pm-studio-bus-blackboard-redesign-2026-12-31.html) | 早期总线/黑板草案 v1，已收敛重构 | [pm-core-architecture-redesign-2026-12-31.html](reports/pm-core-architecture-redesign-2026-12-31.html) |
| [pm-studio-bus-blackboard-redesign-v2-2026-12-31.html](archive/pm-studio-bus-blackboard-redesign-v2-2026-12-31.html) | 红蓝对抗中间稿 v2，已收敛重构 | [pm-core-architecture-redesign-2026-12-31.html](reports/pm-core-architecture-redesign-2026-12-31.html) |
| [pm-studio-v04-ui-prototype-2026-12-31.html](archive/pm-studio-v04-ui-prototype-2026-12-31.html) | 未采纳的收官 UI 交互原型草案（保留原版任务表与既有状态页） | [ADR-0008](adr/0008-pm-core-kernel-message-resource-contract-and-task-facade.md) |
| [memory-and-convention-system-design-2026-12-30.html](archive/memory-and-convention-system-design-2026-12-30.html) | 早期记忆与约定改造方案 v1，已被 v2 取代 | [memory-and-convention-system-design-v2-2026-12-30.html](reports/memory-and-convention-system-design-v2-2026-12-30.html) |
| [worktree-over-isolation-solution-2026-12-30.html](archive/worktree-over-isolation-solution-2026-12-30.html) | 早期过度隔离专题分析，已被通用调度 V2 取代 | [pm-worktree-scheduling-v2-2026-12-30.html](reports/pm-worktree-scheduling-v2-2026-12-30.html) |
| [task-session-scheduling-2026-12-30.html](archive/task-session-scheduling-2026-12-30.html) | 早期任务/会话调度大白话稿，已被调度方案 v2 取代 | [dispatch-scheduling-pm-qa-desk-2026-12-30.html](reports/dispatch-scheduling-pm-qa-desk-2026-12-30.html) |
| [reboot-session-audit-2026-12-29.html](archive/reboot-session-audit-2026-12-29.html) | 2026-12-29 一次性重启全会话体检快照 | 仅作历史排查留档 |
