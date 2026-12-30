# Change: 将 PM 协作偏好迁移至 DSH 全局设置并重绘插件图标

## Why
1. 此前「PM 协作偏好」折叠在单个项目的「项目状态」页签中，并附带「本项目已覆盖 / 设为全局 / 还原默认」等逐项目覆盖操作，用户更希望将其统一放到 DSH 原生「设置」页面，作为清晰、统一的全局偏好入口。
2. 原有插件图标 `icon.svg` 色彩偏灰暗且细节在列表行尺寸下辨识度不足，需要按 DSH `artwork` 规范重绘一个在深浅色主题及 16px–36px 尺寸下都清晰、美观的 Bento 像素工作室图标，并同步用于 DSH 设置侧栏导航。

## What Changes
- **DSH 全局设置页**：通过 `settings.section` 与 `settings.section.icon` 槽位在 DSH 原生设置中注册「虚拟工作室」分组页，完整承接 4 大分组偏好（开发与代码管理、上班作息与 996 一键预设、旧会话下桌与自动归档、PM 自身行为）与新任务默认模型选择器，提供「恢复默认」并自动同步清除旧项目覆盖项以保证全局设置立即对全部工作区生效。
- **精简项目状态页**：移除 `PmWorkbench` 中原内嵌的「PM 协作偏好」整块折叠面板，并在客户端 API/Host 路由补充全局重置与全项目覆盖清理能力。
- **重绘插件图标**：按 DSH `36×36` 无底框规范重绘 `icon.svg`（非对称四格 Bento 像素工作室徽标：PM 指挥屏、任务调度星芒、绿勾验收、Worktree 分支），在 `package.json` 补充 `"icon": "./icon.svg"`，并在设置侧栏导航图标复用同源视觉。

## Impact
- Affected specs: `pixel-office-pm`
- Affected code: `package.json`, `icon.svg`, `src/host/index.ts`, `src/client/types.ts`, `src/client/api.ts`, `src/client/index.ts`, `src/client/components/PixelSettingsSection.ts`, `src/client/components/PmWorkbench.ts`, `src/client/components/StudioMainPanel.ts`, `src/client/styles.ts`, `scripts/build-bundle.mjs`
