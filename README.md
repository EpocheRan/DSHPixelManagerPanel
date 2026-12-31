<h1 align="center">DSHPixelManagerPanel</h1>

<p align="center">挂载于 DeepSeek Harness（DSH）的虚拟工作室插件：像素工作室画布 × 任务面板 × PM（Leader）对话工作台</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MITNC-2f6fde.svg" alt="License: MITNC"></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22-5FA04E.svg" alt="Node >= 22">
  <img src="https://img.shields.io/badge/DSH-plugin%20bundle-4C8BF5.svg" alt="DSH plugin bundle">
  <img src="https://img.shields.io/badge/build-pnpm%20build-555555.svg" alt="build: pnpm build">
  <img src="https://img.shields.io/badge/gates-pnpm%20verify-8A2BE2.svg" alt="gates: pnpm verify">
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6.svg" alt="TypeScript strict">
</p>

<p align="center">
  <img src="docs/screenshots/01-studio-canvas.png" alt="虚拟工作室画布与任务面板" width="640">
</p>

<p align="center">虚拟工作室画布（上）与任务面板（下）：每个工作区一张项目组卡片，任务面板支持作用域切换、筛选与搜索。</p>

---

## 核心特性

- **虚拟工作室画布**：每个工作区一张项目组卡片（PM Leader + 桌旁只读问答 + 编码工位），按任务数与问答数在 1 列 / 2 列宽与多行高之间整数倍扩容；提供小 / 中 / 大三档画布缩放，点击卡片或小人可直达对应会话。
- **PM（Leader）调度与工位 / 只读调研**：1 个工作区 = 1 个常驻 PM。PM 通过 `pixel_pm_studio` 工具派发工位（`dispatch_desk` / `followup_desk`）、发起桌旁只读调研（`start_quick_qa`）、原位转正（`promote_quick_qa`），以及停止 / 撤销（`stop_session` / `revoke_desk`）。只读调研默认禁用写类工具，转正后解除；引擎侧带派发去重与重派门禁。
- **任务面板与项目状态**：底部任务抽屉支持「全部项目 / 当前项目」作用域切换、状态筛选、实时搜索与展开高度记忆；PM 工作台固定为「对话 | 项目状态」两个标签，项目状态内含记忆与规范、项目模型偏好、历史分段、最近自动归档等可折叠区块。
- **历史分段静态快照抽屉**：PM 对话过长或跨时段自动切段，旧段只读留存。点击「回看此段」打开离线静态快照抽屉：只读取一次落盘快照，不挂载原生会话、不开事件流、无输入与副作用；机制上线前的旧归档显示显式空态。
- **Worktree 隔离、自动合并与 agent 自主收口**：改码类任务在 Git 工作区默认进入独立 Worktree + 分支，只读调研与独立产物走主工作区。合并策略可选「每次问我」或「自动合并」（默认自动合并）：自动合并先做 Git 预检，遇冲突自动派工位解决；手动合并受阻时交由 agent 自主收口，需人工决策时上报。
- **插件形态**：以 DSH 插件 bundle 交付，宿主入口 `dist/host/index.js`，客户端入口 `dist/client/client.js`。PM 数据统一落在 `<DSH_HOME>/plugins/pixel-pm/`，不写入项目仓库。

更多背景：[设计思路](docs/architecture/DESIGN-PHILOSOPHY.md) · [文档总索引](docs/README.md)

---

## 截图展示

| 截图 | 展示内容 |
| :--- | :--- |
| [02-pm-chat.png](docs/screenshots/02-pm-chat.png) | PM 对话页：「对话 / 项目状态」双标签与原生风格输入框（截图为空对话状态） |
| [03-history-segments.png](docs/screenshots/03-history-segments.png) | 历史 PM 分段表：只读留存的分段、摘要说明与「回看此段」入口 |
| [04-snapshot-drawer.png](docs/screenshots/04-snapshot-drawer.png) | 历史分段静态快照抽屉：离线回看某一段的用户与 PM 对话 |

### PM 对话页

![PM 对话页](docs/screenshots/02-pm-chat.png)

「对话 / 项目状态」双标签与原生风格输入框；截图为空对话状态。

### 历史 PM 分段

![历史 PM 分段表](docs/screenshots/03-history-segments.png)

项目状态中的历史分段表：分段只读留存，带摘要说明与「回看此段」入口。

### 历史分段静态快照抽屉

![历史分段静态快照抽屉](docs/screenshots/04-snapshot-drawer.png)

离线回看某一段的用户与 PM 对话，不恢复旧会话。

---

## 架构概览

插件分宿主与客户端两侧，通过 HTTP / SSE 通信；两侧共享同一份契约，宿主负责全部落盘。

```mermaid
flowchart LR
  UI["客户端 src/client"] <-->|"HTTP / SSE"| H["宿主 src/host"]
  UI --> C["契约 src/contracts"]
  H --> C
  H --> S["存储 src/storage"]
```

| 层 | 目录 | 职责 |
| :--- | :--- | :--- |
| 宿主 | `src/host/` | Node 侧插件入口（注入 `webServer`、`workspaceRegistry`）：PM 引擎、消息引擎 / 资源管家 / 契约中心 / 任务门面、SSE 广播、Worktree 编排、合并收口委派、上下文与会话归档治理、派发去重、输出截断治理 |
| 客户端 | `src/client/` | Web 侧插件入口（注入 `slots`）：侧边栏入口、工作室画布、任务抽屉、PM 工作台、历史快照抽屉、时间轴、设置区、图标与样式 |
| 契约 | `src/contracts/` | `office-panel.schema.ts` 集中定义 Leader / Task / QuickQa / BentoPodLayout / DrawerState / PromptBudget 等结构；`validator.ts` 做运行时校验；`snapshot-delta.ts` 计算快照增量 |
| 存储 | `src/storage/` | `PmStore` 负责 PM 档案、偏好与历史分段落盘；`pm-segment-snapshot.ts` 负责分段静态快照 |
| 布局 | `src/layout/` | Bento 网格布局计算 |
| 提示词 | `src/prompts/` + `prompts/system/` | 受控提示词的注册、加载与预算校验 |

<details>
<summary>目录树（精简）</summary>

```text
DSHPixelManagerPanel/
├── src/
│   ├── host/            # 宿主侧：PM 引擎、内核、Worktree 编排、合并收口、SSE
│   ├── client/          # 客户端侧：画布、任务抽屉、PM 工作台、快照抽屉、图标与样式
│   ├── contracts/       # TypeBox 契约单一事实源与校验
│   ├── layout/          # Bento 网格布局
│   ├── prompts/         # 受控提示词注册与加载
│   └── storage/         # PM 档案与历史分段落盘
├── prompts/system/      # 系统提示词（受预算与评测门禁约束）
├── scripts/             # 构建、契约校验、门禁与回归脚本
├── tools/               # 提示词预算检查与 ast-grep 规则
├── openspec/            # 需求与规范（OpenSpec）
├── docs/                # 设计思路、ADR、专题报告、原型与截图
├── locale/              # 插件文案（zh / en）
├── cordis.patch.yml     # DSH 插件装载补丁
├── AGENTS.md            # 协作契约与六条工程红线
└── LICENSE              # MITNC 许可
```

</details>

<details>
<summary>存储布局</summary>

```text
<DSH_HOME>/plugins/pixel-pm/
├── global-preferences.json
└── projects/<archiveId>/
    ├── project.md          # 项目档案
    ├── memory.md           # 磨合记忆
    ├── preferences.json    # 工作区覆盖偏好
    ├── meta.json           # 元信息
    └── history/            # 历史分段：索引、分段文件与 <segId>.messages.json 静态快照
```

</details>

---

## 快速开始

### 环境要求

| 项 | 要求 |
| :--- | :--- |
| Node.js | `>= 22`（`engines.node`） |
| pnpm | 仓库使用 `pnpm-lock.yaml` 与 `pnpm-workspace.yaml` |
| Git | Worktree 隔离与合并流程依赖 `git worktree` |
| DeepSeek Harness | `^0.4.0-rc.1`（`engines.dsh`，加载插件时需要） |

### 安装、构建与校验

```bash
pnpm install          # 按锁文件安装依赖
pnpm hooks:install    # 安装 Lefthook pre-commit 门禁
pnpm build            # 编译宿主到 dist/，并打包单文件客户端 dist/client/client.js
pnpm verify           # 依次执行 6 道治理门禁
```

### 作为 DSH 插件加载

1. 先执行 `pnpm build`：`package.json` 的 `exports` 指向 `dist/host/index.js` 与 `dist/client/client.js`，未构建的目录无法加载。
2. 在 DSH 的插件（Plugins）页面通过「添加插件」（Add plugin）选择本仓库目录安装。本包为私有包（`private: true`），未发布到 npm。
3. 安装后在侧边栏出现「虚拟工作室」入口，点击进入工作室主面板。

<details>
<summary>常用回归脚本（节选）</summary>

```bash
pnpm test:smoke            # 冒烟：性能健康、宿主非阻塞快照、渲染性能、多问答调度、归档、派发等待守卫、PM 会话控制
pnpm test:promotion        # 只读调研原位转正专项回归
pnpm test:history-snapshot # 历史分段静态快照
pnpm test:merge-closure    # 合并收口委派
pnpm test:30-session       # 30 会话性能与健康
```

</details>

---

## 目录结构

| 路径 | 说明 |
| :--- | :--- |
| `src/` | 插件源码：宿主、客户端、契约、布局、提示词、存储 |
| `prompts/system/` | 受控系统提示词，受预算与评测门禁约束 |
| `scripts/` | 构建、契约校验、门禁与回归脚本 |
| `tools/` | 提示词预算检查与 ast-grep 规则（`tools/ast-rules/`） |
| `openspec/` | 需求与规范（OpenSpec 变更与规格） |
| `docs/` | 设计思路、ADR、专题报告、原型与截图（`docs/screenshots/`） |
| `locale/` | 插件文案（`zh.json` / `en.json`） |
| `cordis.patch.yml` | DSH 插件装载补丁 |
| `AGENTS.md` | 协作契约与六条工程红线 |
| `THIRD_PARTY_NOTICES.md` | 第三方来源与许可说明 |
| `LICENSE` | MITNC 许可 |

---

## 开发约定

任何人类或 AI Agent 在本仓库修改代码、文档或提示词前，必须遵守 [AGENTS.md](AGENTS.md) 的六条红线：

| # | 红线 | 对应门禁 |
| :--- | :--- | :--- |
| 1 | 先立 Spec 再动代码（OpenSpec） | `pnpm openspec:check` |
| 2 | 契约先行（TypeBox） | `pnpm build`、`pnpm contracts:check` |
| 3 | 结构红线（ast-grep）：UI 禁硬编码 Emoji、禁危险 `innerHTML` / `outerHTML` 裸写、禁私写野生系统提示词 | `pnpm lint:ast` |
| 4 | 零死代码（Knip） | `pnpm lint:deadcode` |
| 5 | 提示词防膨胀（Promptfoo） | `pnpm prompt:budget`、`pnpm prompt:eval` |
| 6 | 门禁不可绕过（Lefthook） | `git commit` 自动触发，禁止 `--no-verify` |

`pnpm verify` 会依次执行 OpenSpec 校验、TypeScript 类型检查、TypeBox 契约校验、ast-grep 扫描、Knip 死代码检查与 Promptfoo 评测，提交前请确保全绿。仅文档或素材类变更不涉及核心能力时，无需新增 OpenSpec 变更。

---

## 许可证

本仓库采用 **MITNC** 许可：MIT 许可全文 + 「仅限非商业用途」附加限制。允许使用、复制、修改、合并、发布与分发，但禁止任何商业用途；**商业使用需另行授权**。全文见 [LICENSE](LICENSE)。

第三方来源与许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

> 命名提示：`THIRD_PARTY_NOTICES.md` 中第三方作品适用的 `MITNC-1.0` 是另一份独立条款，与本仓库许可无关。
