# Promptfoo 提示词防膨胀与 Lefthook 门禁运维手册

## 1. 为什么必须防提示词膨胀？

在 Agent 项目演进中，系统提示词极易因为“打补丁式追加”而失控膨胀，引发三大问题：
1. **指令稀释与注意力漂移**：提示词越长，核心路由与安全边界越容易被淹没。
2. **上下文与缓存成本攀升**：每次会话首轮都背负臃肿的 System Prompt。
3. **废弃范式回潮**：早已被否决的旧概念（如“多角色职能群聊”、“Emoji 装饰”）悄悄混回提示词。

## 2. 单源管理与预算硬上限

所有受控提示词统一存放在 `prompts/system/*.md`，并在 `src/prompts/registry.ts` 中通过 TypeBox 契约声明预算上限：

| 提示词 ID | 文件路径 | 字符硬上限 | 最大行数 | 核心必含约束 |
| :--- | :--- | :---: | :---: | :--- |
| `pm-leader` | `prompts/system/pm-leader.md` | `1400` | `55` | 工作连续性、简单问答、工位、上下文 |
| `quick-qa-router` | `prompts/system/quick-qa-router.md` | `850` | `35` | `quick_qa`、`coding_desk`、JSON 契约 |

## 3. 双层 Promptfoo 评测机制

### 第一层：本地确定性防膨胀门禁（Lefthook `pre-commit` 自动触发）
- 配置文件：`promptfooconfig.yaml`
- Provider：`prompts/evals/prompt-bloat-guard.mjs`（零 API Key、离线秒级运行）
- 执行命令：`pnpm prompt:eval`（自动接入 `lefthook.yml` 的 `pre-commit` 并发作业）
- 检查内容：
  - 每个提示词的字符数、行数、估算 Token 数不得突破注册表硬上限；
  - 所有提示词总字符数不得超过全局预算（`<= 2250`）；
  - 禁止出现重复段落、禁止出现 Emoji、禁止回潮旧墓碑词（如 `职能群聊`、`前端Agent`、`+1 扩展席`）；
  - 必须保留所有必需的语义锚点与契约字段。

### 第二层：真实模型路由行为回归（按需运行）
- 配置文件：`promptfoo.live.yaml`
- 当改动路由规则或升级模型时，配置 `OPENAI_API_KEY` / `DEEPSEEK_API_KEY` 后运行 `pnpm prompt:eval:live`，验证真实 LLM 对“简单问答 vs 重型编码工位”的路由准确率。

## 4. 新增或修改提示词的标准流程

1. 先在 `openspec/changes/` 声明变更动机（遵循 OpenSpec）。
2. 修改 `prompts/system/<name>.md`，严守“加一条必须精简一条”的零膨胀原则。
3. 若新增提示词，必须在 `src/prompts/registry.ts` 登记预算并在 `promptfooconfig.yaml` 增加评测用例。
4. 运行 `pnpm verify` 或直接 `git commit`，由 Lefthook 并发门禁自动放行或阻断。
