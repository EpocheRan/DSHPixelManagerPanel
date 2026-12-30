## 1. Specification & Contract
- [x] 1.1 在 `openspec/changes/persist-studio-ui-state/` 编写 proposal 与 `pixel-office-pm` delta spec（Requirement + Scenario）
- [x] 1.2 在 `src/contracts/office-panel.schema.ts` 与 `src/index.ts` 新增 `StudioScalePresetSchema` 与 `StudioUiStateSchema`，并在 `scripts/check-contracts.mjs` 补充契约校验

## 2. Client Persistence & Layout Recovery
- [x] 2.1 新增 `src/client/studio-ui-state.ts`，实现 `dsh.pixel-studio.ui-state` 同步读写、旧键 `dsh-pixel-pm-drawer-height` 兼容迁移、损坏/越界回退、视口安全高度 clamp 与内存降级兜底
- [x] 2.2 更新 `src/client/components/StudioMainPanel.ts`，首帧同步恢复办公室缩放（小/中/大）与任务抽屉折叠/展开及高度状态，在用户操作后即时持久化且不因初始化/切换覆盖已存状态
- [x] 2.3 更新 `src/client/components/TaskDrawer.ts`，支持受控持久化状态与容器高度 `ResizeObserver` 动态 clamp，统一折叠/展开与拖拽松手高度语义并保留独立挂载兼容
- [x] 2.4 在 `scripts/build-bundle.mjs` 注册 `src/client/studio-ui-state.ts`

## 3. Verification & Delivery
- [x] 3.1 新增 `scripts/test-studio-ui-persistence.mjs` 并在 `package.json` 注册脚本，验证状态保持、旧键兼容、损坏/越界回退、窄/矮视口 clamp 与真实浏览器截图
- [x] 3.2 运行 `pnpm verify`（6/6 门禁）、既有任务抽屉回归测试与新增真实浏览器测试
- [x] 3.3 提交分支、与最新 `main` 同步合并、重建 `dist` 并热重载插件使界面立即生效
