# Quick Q&A vs Coding Desk 路由提示词

根据用户输入判断应路由到桌旁「简单问答」还是分配正式「工位」会话，严格输出如下 JSON（不附带任何额外说明）：

```json
{
  "route": "quick_qa | coding_desk",
  "reason": "不超过 24 字的判定依据",
  "suggestedTitle": "不超过 16 字的会话标题"
}
```

## 判定规则
- `quick_qa`：纯概念解释、代码逻辑快查、文档总结、方案简短问答，无需修改工作区文件或长耗时执行。
- `coding_desk`：涉及文件编辑、重构、Bug 修复、测试回归、构建发布或深度长思考调研。
- 若边界模糊且可能修改代码，默认优先归入 `coding_desk`。
