# Third-Party Notices / 第三方来源与许可说明

本文件记录 `src/client/provider-icons.data.ts` 与 `src/client/provider-icons.mapping.ts` 中沉淀的 provider 品牌图形与匹配表的来源、版权与许可。运行时（`dist/client/client.js`）只读取本仓库内的内联矢量数据，不读取用户 `~/.dsh/profiles/*/node_modules/@local/model-manager` 下的任何文件。

## 总声明 / Trademark notice

All third-party names, logos and marks are trademarks of their respective owners. Provider marks in this repository are used solely to identify the corresponding model provider in the PM panel's model picker. No affiliation, sponsorship, or endorsement by any provider is implied.

所有第三方名称、标识与商标均归其各自权利人所有。本仓库中的 provider 图标仅用于在 PM 面板模型选择器中识别对应的模型提供方，不表示任何关联、赞助或背书。

品牌图形不是「官方认证」或「官方合作」证明；各 provider 的真实使用权仍以其品牌规范为准。

## 1. 来源总览 / Provenance

`src/client/provider-icons.data.ts`（56 个矢量图形）与 `src/client/provider-icons.mapping.ts`（46 条精确别名 + 137 条模糊匹配）由 `scripts/sync-provider-icons.mjs` 从本机已安装的 `@local/model-manager@1.6.2` 的 `client.js`（sha256 `f020ad656f110360...`）图标表提取，用于对齐该插件在 DSH 对话输入框中呈现的 provider 图标。`@local/model-manager` 的包版本、图标数据与来源分类如下：

| 数量 | 图标 key | 来源 / 版权 | 许可 |
|---:|---|---|---|
| 3 | `deepseek`, `moonshot`, `anthropic` | [Simple Icons](https://github.com/simple-icons/simple-icons) 标准结构（维护者逐路径核对 DeepSeek、Moonshot 与 Simple Icons `16.28.0` 一致；model-manager 未记录其锁定版本） | [CC0-1.0](https://creativecommons.org/publicdomain/zero/1.0/)（不要求署名，此处保留来源） |
| 27 | `openai`, `kimi`, `minimax`, `meta`, `mistral`, `qwen`, `zai`, `groq`, `cerebras`, `fireworks`, `together`, `openrouter`, `nvidia`, `huggingface`, `cloudflare`, `vertexai`, `azureai`, `bedrock`, `antgroup`, `ling`, `baseten`, `ollama`, `xiaomi`, `vercel`, `githubcopilot`, `opencode`, `xai` | [LobeHub Icons](https://github.com/lobehub/lobe-icons)，Copyright (c) 2023 LobeHub | [MIT](#mit-license--lobehub-icons)（全文见下） |
| 1 | `google` | Google 四色 G 标识，由 model-manager 内嵌；Google 及 Google G 标识是 Google LLC 的商标 | 未记录为任何开源图标集；仅按商标识别用途保留 |
| 25 | `antigravity`, `workbuddy`, `aliyun`, `tencent`, `volcengine`, `baidu`, `siliconflow`, `modelscope`, `stepfun`, `yi`, `baichuan`, `spark`, `sensetime`, `huawei`, `cohere`, `perplexity`, `deepinfra`, `replicate`, `novita`, `sambanova`, `lmstudio`, `vllm`, `cursor`, `poe`, `gateway` | [DSH Model Manager](https://github.com/EpocheRan/DSHModelManager)，Copyright (c) 2026 EpocheRan；该插件自绘的扩展品牌近似稿（其中 `antigravity`、`workbuddy` 并非厂商官方矢量文件） | [MITNC-1.0](#mitnc-10-license--dsh-model-manager)（全文见下） |

精确别名表、模糊匹配表与图标数据同源于 `@local/model-manager@1.6.2`，按 MITNC-1.0 随图标一并保留声明。

### 关于 DeepSeek 鲸鱼的说明

DSH 内置官方品牌组件 `@deepseek-ai/dsh-client-ui-primitives`（`0.4.0-rc.1`，MIT，Copyright (c) 2026 DeepSeek）的 `FishLogo.tsx` 是另一套官方鲸鱼矢量（`viewBox="0 0 23.16 17.04"`、`fill="currentColor"`）。本仓库选择的是与 **model-manager 对话输入框选择器一致的 Simple Icons 蓝鲸**（`viewBox="0 0 24 24"`、`#5786FE`），以保证 PM 面板与用户实际看到的 DSH 模型选择器呈现同一图标；未复制 DSH `FishLogo` 文件。两者只是描绘同一商标的不同矢量稿，本仓库不将其声称为 DSH 内置品牌资产。

### 关于 Antigravity / WorkBuddy

`antigravity`、`workbuddy` 等 25 个扩展图形来自 model-manager 自绘近似稿，用于与其选择器保持视觉一致；它们不是 Google / Tencent 官方发布的品牌矢量文件。若上游后续提供官方矢量或更改许可，请以 `THIRD_PARTY_NOTICES.md` 更新为准。

## 2. 维护与刷新 / Refresh

```powershell
# 维护者在本机已安装 model-manager 时执行（仅开发期读取第三方插件，运行时不依赖）
node scripts/sync-provider-icons.mjs --source <path-to>/@local/model-manager/client.js
```

刷新后重新核对本文件中的版本、图标数量、来源分类与许可文本。若 `@local/model-manager` 升级导致图标 key、来源或许可变化，必须同步更新本说明。

## MIT License — LobeHub Icons

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## MITNC-1.0 License — DSH Model Manager

MIT + NO CLAUDE License (MITNC-1.0)
SPDX-License-Identifier: LicenseRef-MITNC-1.0

Copyright (c) 2026 EpocheRan

Permission is hereby granted, free of charge, to any person or entity — EXCEPT any Excluded Party defined below — obtaining a copy of this software, source code, research, prose, documentation, benchmarks, datasets, weights, configurations, and associated files (the "Work"), to deal in the Work without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Work, and to permit persons to whom the Work is furnished to do so, subject to the following conditions:

1. NOTICE AND FLOW-DOWN. The above copyright notice, this permission notice, and Section 2 (NO CLAUDE EXCLUSION) shall be included in all copies or substantial portions of the Work. Any redistribution, sublicense, or derivative work (including trained weights, datasets, or benchmarks derived from the Work) must remain subject to Section 2. Any purported license or sublicense to an Excluded Party is void.

2. NO CLAUDE EXCLUSION AND RESERVATION OF RIGHTS. This Section 2 is a limitation on the scope of the license grant and an express reservation of all rights against Excluded Parties, including an express machine-readable and contractual opt-out from text and data mining (including under Article 4(3) of EU Directive 2019/790 and equivalent laws worldwide). No license, permission, or right of any kind under copyright, patent, or otherwise is granted to any Excluded Party.

(a) "Excluded Party" means:
(i) Anthropic, PBC, its successors and assigns, and any entity that controls, is controlled by, or is under common control with Anthropic, PBC ("Affiliate", where "control" means ownership of more than 50% of voting interests or the direct power to direct management or policies);
(ii) any officer, director, employee, contractor, or agent when acting for, on behalf of, or at the direction of Anthropic, PBC or its Affiliates; and
(iii) any web crawler, scraper, automated system, ingestion pipeline, training or evaluation pipeline, product, or model owned, operated, or controlled by or for Anthropic, PBC or its Affiliates (including without limitation Claude, Claude Code, ClaudeBot, and any successor or internal research models).

(b) Excluded Uses. All rights are reserved against any Excluded Party with respect to accessing, copying, crawling, scraping, indexing, ingesting, training on, fine-tuning on, evaluating on, generating outputs from, modifying, distributing, or otherwise using the Work — in whole or in part, directly or indirectly — for any purpose whatsoever.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Simple Icons — CC0-1.0

The Simple Icons artwork used here (DeepSeek, Moonshot AI, Anthropic) is released under CC0 1.0 Universal:
<https://creativecommons.org/publicdomain/zero/1.0/>. No attribution is required by CC0; the source is recorded for provenance and auditability. Trademark rights are not waived by CC0.

## Google G

Google and the Google G logo are trademarks of Google LLC. The four-color G artwork is mirrored from model-manager and used only to identify Google/Gemini provider routes. It is not covered by the LobeHub, Simple Icons, or MITNC notices above.
