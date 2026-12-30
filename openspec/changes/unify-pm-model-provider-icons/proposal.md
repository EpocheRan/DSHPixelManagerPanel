# Proposal

## Why

「新任务模型偏好」选择器当前在 `TaskModelPicker.ts` 内私自维护了一套 6 个手绘极简 inline SVG（蓝鱼、蓝绿折角、灰底 A 等）与首字母回退。它们既不是官方品牌标识，也与 DSH 官方 / model-manager 选择器（官方 DeepSeek 蓝鲸、Antigravity、Kimi、MiniMax、WorkBuddy 等）呈现两套图标；同时触发条与 provider 图标栏的底板尺寸、圆角、明暗对比不一致，monogram 尺寸参数失效且出现双层底板，难以随主题和窄侧栏稳定展示。需要把 provider 标识收口为仓库内单一、可复用、来源可追溯的注册表，彻底消除私有映射。

## What Changes

- 新增 `src/client/provider-icons.ts` 统一注册表与 `renderProviderIcon()`：集中维护 provider id / 名称 → 品牌 key 的精确与模糊匹配（含中文别名）、字母回退、尺寸与主题适配；所有 provider 图标位只消费该组件。
- 新增 `src/client/provider-icons.data.ts` 与 `src/client/provider-icons.mapping.ts`：以合规方式沉淀与 model-manager 同规格的品牌矢量与匹配表（DeepSeek 官方蓝鲸、Antigravity、Kimi、MiniMax、WorkBuddy 等），运行时不再依赖用户 profile 下的第三方插件文件。
- `TaskModelPicker.ts` 删除私有 `renderProviderEmblem()`；触发条、provider 图标栏与分组标题统一使用 `renderProviderIcon()`，未识别 / 已失效 provider 保留确定性首字母方块回退。
- 统一圆角底板与尺寸：触发条 18px、provider 图标栏 24px、分组标题 16px，使用中性半透明底板与主题变量，兼容深浅主题并避免双层底板、角标遮挡与横向溢出。
- 补充来源与许可说明（`THIRD_PARTY_NOTICES.md`）、可重复运行的维护脚本 `scripts/sync-provider-icons.mjs`、确定性 VDOM 测试与真实浏览器 E2E 图标断言。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pm-session-governance`: 新增「模型选择器 provider 标识统一注册表、品牌图形与可读回退」要求，约束触发条 / provider 图标栏 / 分组标题共用同一注册表、DeepSeek 与 model-manager 一致的蓝鲸、来源可追溯且不运行时依赖第三方插件、未知 provider 字母回退、主题与窄栏布局不回归。

## Impact

- 客户端展示层：`src/client/components/TaskModelPicker.ts`、`src/client/styles.ts`、新增 `src/client/provider-icons*.ts`、`scripts/build-bundle.mjs`；不改 Host 协议、TypeBox 契约、模型目录或派发逻辑。
- 构建产物增加约 70KB 内联矢量数据；无新增运行时依赖、无外部图片请求、无 Emoji 或原始 HTML 注入。
- 测试：新增 `scripts/test-provider-icons.mjs`，并扩展 `scripts/e2e-browser.mjs` 的真实浏览器图标断言；同步 OpenSpec canonical 与来源说明。
