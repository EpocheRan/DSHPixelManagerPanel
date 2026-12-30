# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: Git 子进程跨平台 Node PATH 注入与门禁合规
插件内所有调用 `git` 的子进程（含 `merge`、`commit`、`worktree`、对账、GC 与锚点查询）MUST 通过统一环境构造器规范化 `PATH`（Windows 下合并大小写变体 `Path`/`PATH` 为单一键），并在宿主环境缺失可用 `node` 时自动补充经校验真实存在的 Node 可执行目录（覆盖 `process.execPath`、`DSH_DESKTOP_NODE_EXECUTABLE` 及 DSH 运行时 `dependencies/node/bin`）。系统 MUST 保留用户仓库 Git hook 的真实执行，严禁使用 `--no-verify` 绕过门禁或修改用户仓库 hook。

#### Scenario: 宿主 PATH 不含 node 时带 env-node hook 的仓库仍可正常合并
- **WHEN** 宿主进程 `PATH` 中不包含 `node`，而目标仓库配置了含 `#!/usr/bin/env node` 的 `prepare-commit-msg` 或 `pre-merge-commit` hook，用户触发「合并到 main」
- **THEN** 插件为 `git` 子进程注入真实可用的 Node bin 目录，仓库 hook 正常执行通过（不跳过 hook），分支成功合入 `main` 且不报 `/usr/bin/env: 'node': No such file or directory`

#### Scenario: Windows Path 与 PATH 大小写变体及 POSIX 分隔符正确归一化
- **WHEN** Windows 环境变量使用 `Path`（而非 `PATH`）或 POSIX 使用 `:` 分隔符构造子进程环境
- **THEN** 环境构造器仅输出单一规范路径键、按平台分隔符去重拼接，既不丢失原有系统路径，又在已有可用 `node` 时保持用户路径优先

### Requirement: 合并失败后的 MERGE_HEAD 真实核验回滚与可读诊断
当 `git merge` 因冲突或 Git hook 失败时，引擎 MUST 先检测 `MERGE_HEAD` 是否存在，仅在存在未完成合并时执行安全 `git merge --abort`（严禁使用破坏性 `git reset --hard` 销毁无关未提交改动），并在 abort 后二次核验 `MERGE_HEAD` 是否真正清除。若回滚成功 MUST 返回可读中文原因（区分代码冲突、Git hook 阻断与 hook 缺少 node）并确认已清理；若回滚失败导致仓库仍停留在 `MERGE_HEAD`，MUST 明确告知未回滚成功并保留现场及手动恢复命令，严禁误报「已自动回滚」。

#### Scenario: Git hook 失败留下 MERGE_HEAD 时安全回滚并给出可读提示
- **WHEN** 仓库 `pre-merge-commit` 或 `prepare-commit-msg` hook 返回非零退出码并留下 `MERGE_HEAD`，同时主工作区存在无关未跟踪文件
- **THEN** 引擎执行 `git merge --abort` 并核验 `MERGE_HEAD` 已彻底清除，保留无关未跟踪文件不受损，不将卡片标记为 `merged`，并返回明确指明「被仓库 Git hook 阻断且已清理未完成合并」的可读提示

#### Scenario: merge abort 失败时如实报告 MERGE_HEAD 残留而不误报已回滚
- **WHEN** `git merge` 失败留下 `MERGE_HEAD` 且 `git merge --abort` 因工作区锁定或脏改动未能清除 `MERGE_HEAD`
- **THEN** 引擎保留现场不执行破坏性重置，返回明确包含「自动回滚失败 / 仍处于 MERGE_HEAD / 手动执行 git merge --abort」的错误提示，绝不误报「已自动回滚」
