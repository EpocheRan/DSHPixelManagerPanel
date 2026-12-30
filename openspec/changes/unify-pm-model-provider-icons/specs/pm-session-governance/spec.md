# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 模型选择器 provider 标识统一注册表、品牌图形与可读回退
PM 主面板模型选择器（`TaskModelPicker`）的触发条、provider 图标栏与分组标题 MUST 共用同一套 provider 标识组件与统一圆角底板，并按实时 provider id 与名称解析品牌图形；已知 provider SHALL 渲染与 model-manager 选择器一致的品牌标识（标准品牌来自 Simple Icons / LobeHub，扩展标识为 model-manager 近似稿），未知或已失效 provider MUST 回退为确定性首字母徽标且不得空白。标识 MUST `aria-hidden` 且保留既有 provider 文本与 `title`；品牌矢量资源 MUST 沉淀于本仓库并保留来源与许可说明，MUST NOT 运行时依赖用户 profile 内第三方插件文件或外部图片；底板 MUST 兼容深浅主题，尺寸与圆角 MUST 适配触发条 20px 槽位、46px rail / 34px tab 与分组标题，不得溢出或挤压模型名、推理强度与失效徽标；MUST NOT 引入 Emoji。

#### Scenario: DeepSeek 等已识别 provider 在三处图标位呈现一致官方标识
- **WHEN** 用户将「同 PM 模型」切为「否」打开选择器并选中 DeepSeek、Antigravity、Kimi、MiniMax 或 WorkBuddy 等已识别 provider 的模型
- **THEN** 触发条、provider 图标栏与分组标题均渲染同一注册表提供的品牌标识（DeepSeek 为与 model-manager 一致的 Simple Icons 蓝鲸而非手绘蓝鱼），三处底板尺寸、圆角与明暗适配一致且不产生横向溢出

#### Scenario: 未知或已失效 provider 回退为体面字母方块
- **WHEN** DSH 目录中出现注册表未覆盖的自定义 provider，或已选自定义模型失效后触发条传入未知 provider id
- **THEN** 触发条与 provider 图标栏均渲染同一确定性首字母方块回退（取 provider 名称首字母、空值兜底为 M），不出现破图、空图标或布局错位

#### Scenario: 浅色主题与窄侧栏下图标底板保持可读且不破坏排版
- **WHEN** 在浅色 DSH 主题变量或约 340px 窄右栏下打开选择器并切换 provider
- **THEN** 品牌标识与底板保持可见对比，选中角标不遮挡图标，触发条保持单行省略，卡片、分组标题与模型列表均不新增横向溢出
