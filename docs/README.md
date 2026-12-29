# docs 文档总索引与导航

本目录遵循清晰的生命周期与职责分层，用于沉淀 **DSHPixelManagerPanel** 的架构思路、不可变决策账本（ADR）、交互原型蓝图、运维治理规范、交付验收标准及过程台账。

> **唯一文档治理标准**：新增、移动或归档任何文档前，请先阅读 [DOCS-STANDARD.md](operations/DOCS-STANDARD.md)。
> **设计资产零删除红线**：所有原型 HTML、设计思路文档、ADR 与审阅报告均属永久工程资产，封版后统一迁入 `docs/archive/` 或 `docs/blueprints/`，严禁无故物理删除。

---

## 一、目录结构总览

```text
docs/
├── README.md                              # 本文件：文档总索引
├── architecture/                          # 现行活文档：系统设计思路与核心架构
│   └── DESIGN-PHILOSOPHY.md               # 核心设计思路与架构定稿（v0.1）
├── adr/                                   # 不可变架构决策记录（ADR-0001 起连续编号）
│   ├── 0001-pm-continuity-over-role-chat.md
│   ├── 0002-bento-pixel-office-and-overlay-drawer.md
│   ├── 0003-pm-session-governance-and-worktree.md
│   ├── 0004-context-handoff-memory-tiers-and-live-canvas.md
│   ├── 0005-pm-zero-burden-autonomy-seamless-history-and-worktree-palette.md
│   ├── 0006-single-source-of-truth-and-zero-workspace-pollution.md
│   └── 0007-pm-project-file-and-recoverable-storage.md
├── blueprints/                            # 历代视觉蓝图与交互原型（按版本号分桶）
│   ├── v0.1/
│   │   └── prototypes/
│   │       └── dsh-pixel-office-pm.html   # v0.1 冻结交互原型
│   ├── v0.2/
│   │   └── prototypes/
│   │       └── dsh-pixel-office-pm.html   # v0.2 冻结原型
│   ├── v0.3/
│   │   └── prototypes/
│   │       └── dsh-pixel-office-pm.html   # v0.3 冻结原型
│   ├── v0.4/
│   │   └── prototypes/
│   │       └── dsh-pixel-office-pm.html   # v0.4 冻结原型
│   ├── v0.5/
│   │   └── prototypes/
│   │       └── dsh-pixel-office-pm.html   # v0.5 冻结原型
│   ├── v0.6/
│   │   └── prototypes/
│   │       └── dsh-pixel-office-pm.html   # v0.6 冻结原型
│   └── v0.7/
│       └── prototypes/
│           └── dsh-pixel-office-pm.html   # v0.7 最新原型（侧边微缩条 + PM 自动静默沉淀 + 原生全宽会话自由切换）
├── operations/                            # 工程治理、文档规范与提示词防膨胀手册
│   ├── DOCS-STANDARD.md                   # docs/ 目录组织与生命周期规范
│   └── PROMPT-GOVERNANCE.md               # Promptfoo + Lefthook 提示词治理指南
├── delivery/                              # 交付验收清单与里程碑报告
│   ├── ACCEPTANCE.md                      # 阶段验收清单
│   └── IMPLEMENTATION-GUIDE.md            # 实施核心思路与 Spec 对齐总纲
├── records/                               # 追加式过程台账与设计演进记录
│   └── DECISION-LOG.md                    # 设计迭代台账
├── reviews/                               # 独立审阅与挑战报告归档
└── archive/                               # 历史封版文档只读归档
```

---

## 二、快速入口

- **项目总览与规范源**：[仓库 README](../README.md) · [AGENTS.md](../AGENTS.md) · [OpenSpec 项目上下文](../openspec/project.md)
- **核心设计思路**：[DESIGN-PHILOSOPHY.md](architecture/DESIGN-PHILOSOPHY.md)
- **最新交互原型**：[v0.7 像素虚拟工作室原型 HTML](blueprints/v0.7/prototypes/dsh-pixel-office-pm.html) · [v0.6 冻结](blueprints/v0.6/prototypes/dsh-pixel-office-pm.html) · [v0.5 冻结](blueprints/v0.5/prototypes/dsh-pixel-office-pm.html) · [v0.4 冻结](blueprints/v0.4/prototypes/dsh-pixel-office-pm.html) · [v0.3 冻结](blueprints/v0.3/prototypes/dsh-pixel-office-pm.html) · [v0.2 冻结](blueprints/v0.2/prototypes/dsh-pixel-office-pm.html) · [v0.1 冻结](blueprints/v0.1/prototypes/dsh-pixel-office-pm.html)
- **关键架构决策（ADR）**：
  - [ADR-0001：以工作连续性 PM 替代职能型多 Agent 群聊](adr/0001-pm-continuity-over-role-chat.md)
  - [ADR-0002：Bento 网格倍增扩容、站立简单问答与覆盖式任务抽屉](adr/0002-bento-pixel-office-and-overlay-drawer.md)
  - [ADR-0003：PM 一级会话调度、Worktree 隔离合并、隐身自治与双层活画布](adr/0003-pm-session-governance-and-worktree.md)
  - [ADR-0004：上下文 80% 混合判据、Worktree 像素视觉、冷热记忆防坑与活画布双视角](adr/0004-context-handoff-memory-tiers-and-live-canvas.md)
  - [ADR-0005：PM 后台零负担自治、无感连续历史流、抽屉作用域开关与 Worktree 同色桌系](adr/0005-pm-zero-burden-autonomy-seamless-history-and-worktree-palette.md)
  - [ADR-0006：规范单一事实源边界、待沉淀口径中转站与零工作区污染存储红线](adr/0006-single-source-of-truth-and-zero-workspace-pollution.md)
  - [ADR-0007：PM 双文件档案（project.md / memory.md）、按工作区名可恢复存储与待沉淀合规路由](adr/0007-pm-project-file-and-recoverable-storage.md)
- **工程与提示词治理**：
  - [docs 目录组织与治理标准](operations/DOCS-STANDARD.md)
  - [Promptfoo 提示词防膨胀与 Lefthook 门禁手册](operations/PROMPT-GOVERNANCE.md)
- **交付与台账**：[实施核心思路](delivery/IMPLEMENTATION-GUIDE.md) · [验收清单](delivery/ACCEPTANCE.md) · [演进台账](records/DECISION-LOG.md)
