# Change: Persist Virtual Studio UI Layout State

## Why

用户反馈每次点击左侧栏「虚拟工作室」进入面板、切到原生 DSH 会话再返回、触发页面刷新、或插件热重载/重启后，虚拟工作室的布局偏好都会重置：

1. **办公室缩放比例（小 / 中 / 大）**：`StudioMainPanel` 将 `pixelScale` 保存在纯 React 内存态（`useState(1.75)`），从未读写 `localStorage`，组件一旦卸载重挂载即回退到默认「中（`1.75`）」。
2. **底部任务抽屉折叠 / 展开状态与高度**：`TaskDrawer` 虽然在 `localStorage` 的 `dsh-pixel-pm-drawer-height` 中保存了上次展开高度，但初始高度仍硬编码为 `DRAWER_MIN`（`44px`），且从未持久化折叠/展开布尔态；每次重挂载都会强制重置为折叠态，且拖拽到 `72px–120px` 区间释放时视觉高度与持久化高度可能不一致；小视口下 `getMaxHeight()` 存在 `Math.max(180, ...)` 下限，可能挤压上方画布甚至遮挡顶栏。

## What Changes

- **统一契约（TypeBox）**：在 `src/contracts/office-panel.schema.ts` 新增 `StudioScalePresetSchema`（`1.45 | 1.75 | 2.15`）与 `StudioUiStateSchema`（`version: 1`、`pixelScale`、`drawerExpanded`、`drawerExpandedHeight`），并导出至 `src/index.ts`。
- **同步持久化与兼容迁移模块**：新增 `src/client/studio-ui-state.ts`，以工作室级全局偏好键 `dsh.pixel-studio.ui-state`（与既有 `dsh.pixel-studio.wb-width` 一致，跨工作区共享）同步读写 `localStorage`，并在缺失或字段损坏时兼容迁移旧键 `dsh-pixel-pm-drawer-height`；仅在用户主动操作时写入，绝不在首次挂载、默认初始化或临时窗口缩放 clamp 时覆盖已保存偏好；同步写回 `dsh-pixel-pm-drawer-height` 时严格保持 `[120, 900]` 合法整数，不写坏旧键。
- **同步无闪烁恢复与视口安全 Clamp**：
  - `StudioMainPanel` 通过 `useState(() => loadStudioUiState())` 在首帧同步恢复 `pixelScale`、`drawerExpanded`、`drawerExpandedHeight`，并透传给 `PixelStudioCanvas` 与 `TaskDrawer`。
  - `TaskDrawer` 支持受控持久化布局属性（兼容既有独立挂载的非受控模式），在首帧与容器 `ResizeObserver` 变化时基于容器/视口高度动态 clamp 展开高度，保证不越过顶栏且保留上方像素画布可见区域；拖拽松手、点击展开/收起、折叠态点击作用域胶囊展开后即时保存，且折叠前记住的展开高度在拖拽收起或按钮收起时完整保留。
- **测试与验证**：新增自动化与真实浏览器端到端回归测试 `scripts/test-studio-ui-persistence.mjs`，覆盖大中小切换、展开/折叠、高度拖拽、卸载重挂载、页面重载、旧键迁移、损坏/越界值回退、小视口 clamp 及真实截图核对。

## Impact

- Affected specs: `pixel-office-pm`
- Affected code:
  - `src/contracts/office-panel.schema.ts`
  - `src/index.ts`
  - `src/client/studio-ui-state.ts`
  - `src/client/components/StudioMainPanel.ts`
  - `src/client/components/TaskDrawer.ts`
  - `scripts/build-bundle.mjs`
  - `scripts/check-contracts.mjs`
  - `scripts/test-studio-ui-persistence.mjs`
  - `package.json`
