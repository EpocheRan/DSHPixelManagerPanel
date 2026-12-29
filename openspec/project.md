# DSHPixelManagerPanel — OpenSpec 项目上下文

## 项目定位

DSHPixelManagerPanel 是挂载于 DeepSeek Harness（DSH）左侧边栏右侧的可视化项目管理插件，围绕「工作连续性 PM」范式统一管理多个工作区的重型编码/长思考会话与轻量简单问答会话。

## 核心技术栈与治理套件

- **语言与运行时**：TypeScript (ES2023 / NodeNext)、Node.js >= 22
- **需求规范**：OpenSpec (`openspec/specs/`)
- **契约校验**：TypeBox (`@sinclair/typebox`)
- **结构审计**：ast-grep (`tools/ast-rules/*.yml`)
- **死代码治理**：Knip (`knip.json`)
- **提示词防膨胀**：Promptfoo (`promptfooconfig.yaml`)
- **提交门禁**：Lefthook (`lefthook.yml`)

## 不可变设计红线

- 拒绝按职能拆分多 Agent 群聊，坚持「1 工作区 = 1 PM Leader」。
- 取消 `+1` 溢出盒，项目组卡片采用 Bento 网格整数倍动态扩容（`1×1 / 2×1 / 1×2 / 2×2`）并保持像素级对齐。
- 底部任务抽屉为覆盖层且具备高度记忆，严禁挤压上方画布。
- 全界面严禁使用 Emoji，统一使用 Crisp SVG 图标。
