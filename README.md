# DSHPixelManagerPanel

挂载于 **DeepSeek Harness（DSH）** 左侧边栏右侧的 **像素虚拟工作室 × 悬浮任务抽屉 × 1:1 原生 DSH 对话工作台**。

## 核心设计理念

- **工作连续性 PM 范式**：以「1 工作区 = 1 PM Leader」替代职能型多 Agent 群聊；重型编码 / 长思考分配工位，轻量「简单问答」由 PM 桌旁站立小人承载。
- **Bento 网格倍增扩容**：取消 `+1` 溢出盒，项目组卡片按 `1×1 / 2×1 / 1×2 / 2×2` 严格像素对齐动态扩容，所有活跃 Agent 均可直接点击穿透。
- **覆盖式任务抽屉 + 原生 DSH 对话**：底部抽屉悬浮覆盖永不挤压画布，带表头筛选、实时搜索与展开高度记忆；右侧 1:1 复刻 DSH 原生炭黑对话框。

详见：[设计思路文档](docs/architecture/DESIGN-PHILOSOPHY.md) · [文档总索引](docs/README.md) · [v0.7 最新交互原型](docs/blueprints/v0.7/prototypes/dsh-pixel-office-pm.html)

## 六道自动化治理门禁

| 阶段 | 工具 | 命令 |
| :--- | :--- | :--- |
| 1. 立需求 | **OpenSpec** | `pnpm openspec:check` |
| 2. 定契约 | **TypeBox** | `pnpm build` & `pnpm contracts:check` |
| 3. 查结构 | **ast-grep** | `pnpm lint:ast` |
| 4. 清垃圾 | **Knip** | `pnpm lint:deadcode` |
| 5. 控提示词 | **Promptfoo** | `pnpm prompt:budget` & `pnpm prompt:eval` |
| 6. 守大门 | **Lefthook** | `git commit` 自动并发触发以上全部检查 |

## 快速验证

```bash
pnpm verify
pnpm test:promotion
pnpm test:pm-archive
```

`test:promotion` 覆盖桌旁只读调研原位转正为工位的专项回归：同一 `sessionId` 上下文延续、只读/可写权限切换、Worktree 隔离与验收卡、失败回滚、自动回流轮次边界以及重启恢复。
