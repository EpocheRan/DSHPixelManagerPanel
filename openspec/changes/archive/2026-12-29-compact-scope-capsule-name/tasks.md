# Tasks

## 1. 作用域胶囊紧凑工作区名

- [x] 1.1 在 `TaskDrawer.ts` 增加胶囊专用工作区名格式化：剥离末尾 `~` / `…`，最多 10 个可见字符（含 `…`），长名 `DSHPixelManagerPanel` 输出 `DSHPixelM…`
- [x] 1.2 保持右侧按钮 `title = activeLeader.name`，完整工作区名通过原生悬浮提示保留
- [x] 1.3 保持左侧「全部项目」文案、左右计数、`active` 选中态与右侧「展开 / 收起」按钮语义不变

## 2. 胶囊单行与溢出兜底

- [x] 2.1 在 `styles.ts` 为作用域胶囊与名称容器添加单行、最大宽度、溢出隐藏兜底，确保不挤压「展开 / 收起」按钮

## 3. OpenSpec 与文档同步

- [x] 3.1 创建 `compact-scope-capsule-name` change，编写 proposal 与 `pixel-office-pm` delta spec
- [x] 3.2 合并 delta 至 `openspec/specs/pixel-office-pm/spec.md` 并归档 change
- [x] 3.3 同步 `docs/delivery/IMPLEMENTATION-GUIDE.md`、`docs/architecture/DESIGN-PHILOSOPHY.md`、`docs/records/DECISION-LOG.md`

## 4. 验证

- [x] 4.1 运行 `openspec validate --all --strict --no-interactive` 通过
