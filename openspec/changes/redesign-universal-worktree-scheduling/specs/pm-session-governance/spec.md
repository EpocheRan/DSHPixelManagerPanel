# pm-session-governance Delta Specification

## ADDED Requirements

### Requirement: 工作区能力探测、通用变更分级与纯净主仓调度
调度编码或续接任务时，系统 SHALL 按工作区 Git 能力（`git_ready | git_empty | non_git`）、任务变更分级（`readonly | independent_artifact | repo_mutation`）与隔离模式（`auto | shared | worktree`）决策，不得硬编码项目路径：`non_git` 默认共享跳过 Worktree；`git_ready` 下策略为 `worktree` 且 `auto` 时采用纯净主仓（`repo_mutation` 自第 1 个起进 Worktree，`readonly` 与 `independent_artifact` 走共享）；活跃写冲突仅计入其他 `running` 或 `confirm` 的 `repo_mutation` 工位。

#### Scenario: 非 Git 工作区并发任务自动跳过 Worktree 零报错
- **WHEN** 用户在 `non_git` 普通文件夹工作区并发派发多个任务且未显式传 `isolationMode="worktree"`
- **THEN** 系统探测工作区为 `non_git`，直接共享工作区执行全部任务，不调用 Git Worktree 且不报 `WORKTREE_NOT_A_GIT_REPO`

#### Scenario: Git 仓库采用纯净主仓策略隔离全部 repo_mutation 任务
- **WHEN** 在 `git_ready` 仓库且隔离策略为 `worktree` 下，PM 依次或并发派发第 1 个及第 2 个 `repo_mutation` 编码任务
- **THEN** 两个任务均在发送编码指令前绑定各自独立的 Git Worktree，主仓保持纯净，后启动分支先完工时可直接合入主分支而不被首个任务阻塞

#### Scenario: 只读分析与独立新产物任务不占用 Worktree
- **WHEN** `git_ready` 仓库已有活跃 `repo_mutation` 工位，PM 以 `mutationClass="independent_artifact"` 或 `mutationClass="readonly"` 派发或续接任务（且未显式指定 `isolationMode="worktree"`）
- **THEN** 系统不创建新 Worktree，直接在共享主工作区执行，且不生成分支合并验收卡

#### Scenario: 仅存在 done 或 error 工位时不触发 ask 确认阻断
- **WHEN** `git_ready` 仓库策略为 `ask`，工作区仅有已结束的 `done` 或 `error` 工位而无其他活跃 `repo_mutation` 工位
- **THEN** PM 派发或续接任务时不被误判为活跃代码写冲突，不触发无意义确认阻断

### Requirement: 主仓路径求交合并预检、防假合并与串行队列
合并已验收 Worktree 分支前，系统 SHALL 执行主仓路径求交预检与防假合并硬校验：解析 `git status --porcelain=v1 -z -uall`，仅当存在已跟踪脏改动或未跟踪文件路径与待合并分支改动集合存在交集时才判 `dirtyMain=true` 并返回阻断清单 `dirtyBlockers`，无关未跟踪文件 MUST 放行；合并前 MUST 校验 `aheadCommits > 0`、`changedFiles > 0` 且 Worktree 无未提交改动；同分支并发合并点击去重，不同分支按工作区串行排队执行并在合并后刷新其余待验收卡。

#### Scenario: 主仓存在无关未跟踪文件时路径求交放行合并
- **WHEN** 主仓存在任意未跟踪新文件（如独立报告或笔记），且这些路径不在待合并分支改动文件集合内
- **THEN** 预检判定 `dirtyMain=false` 并成功合并分支到目标基线，所有无关未跟踪文件保持完整不受影响

#### Scenario: 主仓存在同名未跟踪文件或已跟踪修改时精准拦截并列清单
- **WHEN** 主仓存在与待合并分支同路径的未跟踪文件，或存在已跟踪文件的未提交修改
- **THEN** 预检精准拒绝合并并返回包含具体阻断文件名的 `dirtyBlockers` 与清晰提示，绝不覆盖用户本地改动

#### Scenario: 含未提交改动或零提交分支禁止假合并
- **WHEN** Worktree 存在未提交改动（`dirty > 0`）或相对基线无新增提交（`ahead === 0`）
- **THEN** 系统拒绝执行合并且绝不将卡片状态改写为 `merged`

### Requirement: Worktree 全生命周期垃圾回收与安全保护
系统 SHALL 提供常驻非阻塞 `WorktreeGC`，在启动、合并后、工位闲置与低频周期巡检时扫描 `.agents/worktrees/pm/` 与失败重试队列：清理前先释放非活跃会话目录锁（`worktrees.exit` / 切回主仓根目录），失败自动登记重试队列；仅自动回收「已合入且干净（含外部 CLI 合并同步）」「超冷却期 0 提交 0 改动空壳」与「无用户文件的空/纯 `node_modules` 孤儿目录」；任何含脏改动、未合入提交、活跃会话或 `kept` 标记的隔间 MUST 严守只读保护、绝不自动删除。

#### Scenario: 合并后或外部 CLI 合入的干净隔间自动回收且失败可重试
- **WHEN** 某 Worktree 分支已合入主线且工作树干净（无论通过 UI 还是外部 git CLI 合并），或首次清理因 Windows 文件锁失败
- **THEN** 系统先退出会话目录锁并清理隔间与本地分支；若首次失败则进入重试队列并在后续 GC 巡检中彻底清理并同步卡片状态

#### Scenario: 超冷却期零改动空壳自动回收且有脏改动绝对保护
- **WHEN** 工作区同时存在「0 提交 0 改动且空闲超过冷却期」的空壳隔间与「含未提交改动或未合入提交」的隔间
- **THEN** `WorktreeGC` 仅回收零改动空壳，含脏改动或未合入提交的隔间被标为受保护且原样保留
