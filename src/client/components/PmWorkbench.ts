import type {
  AvailableModelOption,
  OfficeTask,
  PendingNoteTarget,
  PmLeader,
  PmPreferenceOverrides,
  PmPreferences,
  TaskModelPreference,
  UnboundArchiveSummary
} from '../../contracts/office-panel.schema.js';
import { renderIcon } from '../icons.js';
import type {
  ActiveTarget,
  ClientContext,
  ReactElementLike,
  ReactRuntime,
  RenderSlotFn,
  SessionProviderComponent
} from '../types.js';
import { createNativeSessionPane } from './NativeConversationHost.js';
import { createTaskModelPicker } from './TaskModelPicker.js';

export interface PmWorkbenchProps {
  readonly leader: PmLeader | null;
  readonly tasks: readonly OfficeTask[];
  readonly activeTarget: ActiveTarget | null;
  readonly globalPreferences: PmPreferences;
  readonly availableModels?: readonly AvailableModelOption[];
  readonly unboundArchives: readonly UnboundArchiveSummary[];
  readonly busy: boolean;
  readonly markingReadIds?: readonly string[];
  readonly dismissingReadIds?: readonly string[];
  readonly statusMessage: string | null;
  readonly pendingBranchAction?: {
    readonly pmId: string;
    readonly branch: string;
    readonly kind: 'merge' | 'keep' | 'resolve_conflict';
  } | null;
  readonly verifiedPmSessionId?: string | null;
  readonly verifiedQaSessionId?: string | null;
  readonly SessionProvider?: SessionProviderComponent;
  readonly renderSlot?: RenderSlotFn;
  readonly onSelectTarget: (target: ActiveTarget) => void;
  readonly onOpenNativeSession: (sessionId: string) => void;
  readonly onSwitchPmSession?: (pmId: string, sessionId: string) => void;
  readonly onRecoverPmSession: (pmId: string) => void;
  readonly onRecoverQaSession: (pmId: string, sessionId?: string) => void;
  readonly onCloseQuickQa: (pmId: string, sessionId?: string) => void;
  readonly onPromoteQuickQa: (pmId: string, sessionId?: string) => void;
  readonly onSaveManagedFile: (pmId: string, fileName: 'project.md' | 'memory.md', content: string) => void;
  readonly onClearMemory: (pmId: string) => void;
  readonly onAddPendingNote: (pmId: string, text: string, target: PendingNoteTarget) => void;
  readonly onChangePendingTarget: (pmId: string, noteId: string, target: PendingNoteTarget) => void;
  readonly onCommitPendingNote: (pmId: string, noteId: string, target: PendingNoteTarget) => void;
  readonly onDismissPendingNote: (pmId: string, noteId: string) => void;
  readonly onAddRepoSource: (pmId: string, relPath: string) => void;
  readonly onRemoveRepoSource: (pmId: string, relPath: string) => void;
  readonly onSetPref: <K extends keyof PmPreferences>(pmId: string, key: K, value: PmPreferences[K]) => void;
  readonly onSetPrefs?: (pmId: string, patch: PmPreferenceOverrides) => void;
  readonly onSaveGlobalPrefs?: (pmId: string) => void;
  readonly onResetPrefs: (pmId: string) => void;
  readonly onRefreshModels?: () => void;
  readonly onRebindArchive: (pmId: string, archiveId: string) => void;
  readonly onMergeBranch: (pmId: string, branch: string) => void;
  readonly onKeepBranch: (pmId: string, branch: string) => void;
  readonly onResolveConflictBranch: (pmId: string, branch: string) => void;
  readonly onMarkTaskRead: (pmId: string, taskId: string) => void;
  readonly onRetryTask: (taskId: string) => void;
  readonly onRestoreArchivedSession?: (pmId: string, sessionId: string) => void;
  readonly onArchiveSuggestedSession?: (pmId: string, sessionId: string) => void;
  readonly onDismissArchiveDigest?: (pmId: string) => void;
  readonly onRollbackLegacyMigration?: (pmId: string, backupId?: string) => void;
  readonly onHandoffTask?: (pmId: string, sessionId: string, title?: string) => void;
}

type ScalarPrefKey = Exclude<keyof PmPreferences, 'taskModel' | 'workDays' | 'workStartHour' | 'workEndHour'>;

type PrefGroupId = 'coding' | 'archive' | 'pm';

interface PrefControlDef {
  readonly group: PrefGroupId;
  readonly key: ScalarPrefKey;
  readonly label: string;
  readonly hint?: string;
  readonly control: 'segmented' | 'select';
  readonly defaultValue?: string | number;
  readonly options: readonly { readonly value: string | number; readonly label: string }[];
}

const PREF_CONTROLS: readonly PrefControlDef[] = [
  // Group 1: 开发与代码管理
  {
    group: 'coding',
    key: 'isolation',
    label: '多任务隔离代码',
    hint: '同时改代码时是否自动开独立 Worktree 分支',
    control: 'segmented',
    options: [
      { value: 'worktree', label: '各自独立分支' },
      { value: 'shared', label: '共用主目录' },
      { value: 'ask', label: '每次问我' }
    ]
  },
  {
    group: 'coding',
    key: 'mergePolicy',
    label: '分支合并方式',
    hint: '独立分支开发完后如何合回主分支',
    control: 'segmented',
    options: [
      { value: 'confirm', label: '我确认再合' },
      { value: 'auto_green', label: '测试通过自动合' }
    ]
  },
  // Group 3: 旧会话下桌与自动归档
  {
    group: 'archive',
    key: 'archivePolicy',
    label: '旧会话自动整理',
    hint: '只管 PM 派出的会话；你手开的会话只给建议不自动收',
    control: 'segmented',
    options: [
      { value: 'rounds', label: '按开工轮次收' },
      { value: 'manual', label: '全手动' }
    ]
  },
  {
    group: 'archive',
    key: 'deskIdleOffMinutes',
    label: '看完后留在工位多久',
    hint: '点已读只消绿勾，超过这段时间没人碰再自动下桌（仍留侧栏）',
    control: 'segmented',
    defaultValue: 20,
    options: [
      { value: 10, label: '10 分钟' },
      { value: 20, label: '20 分钟' },
      { value: 30, label: '30 分钟' },
      { value: 60, label: '60 分钟' }
    ]
  },
  {
    group: 'archive',
    key: 'workRoundGapHours',
    label: '多久没消息算新一轮',
    hint: '工作时间内离开超过这个时长，下次开口也算新一轮开工',
    control: 'segmented',
    defaultValue: 5,
    options: [
      { value: 3, label: '3 小时' },
      { value: 5, label: '5 小时' },
      { value: 8, label: '8 小时' },
      { value: 12, label: '12 小时' }
    ]
  },
  {
    group: 'archive',
    key: 'roundSweepGraceMinutes',
    label: '新一轮开工后多久收旧会话',
    hint: '新一轮开始后的缓冲期，给你留出瞄一眼上一轮会话的时间',
    control: 'segmented',
    defaultValue: 30,
    options: [
      { value: 15, label: '15 分钟' },
      { value: 30, label: '30 分钟' },
      { value: 60, label: '60 分钟' }
    ]
  },
  // Group 4: PM 自身行为
  {
    group: 'pm',
    key: 'contextPolicy',
    label: '工位聊满时怎么接棒',
    hint: 'DSH 已压过且水位 ≥80% 时，PM 派续接的处理方式',
    control: 'segmented',
    options: [
      { value: 'auto', label: '自动开（续）接棒' },
      { value: 'notify', label: '提醒我再开' }
    ]
  },
  {
    group: 'pm',
    key: 'pmRollover',
    label: 'PM 自动换新段',
    hint: '后台悄悄换新隐藏段，对话不断流；压缩由 DSH 自动完成',
    control: 'segmented',
    options: [
      { value: 'day_and_ctx', label: '下班+聊满都换' },
      { value: 'ctx_only', label: '只看聊满' }
    ]
  },
  {
    group: 'pm',
    key: 'reportStyle',
    label: 'PM 主动汇报时机',
    control: 'segmented',
    options: [
      { value: 'urgent', label: '仅完成或出错' },
      { value: 'milestone', label: '关键节点也报' }
    ]
  },
  {
    group: 'pm',
    key: 'pmToolPolicy',
    label: 'PM 工具权限',
    control: 'segmented',
    options: [
      { value: 'full_access', label: '完全权限' },
      { value: 'dispatcher_only', label: '仅调度' }
    ]
  }
];

const WEEKDAY_ITEMS: readonly { readonly day: number; readonly short: string; readonly full: string }[] = [
  { day: 1, short: '一', full: '周一' },
  { day: 2, short: '二', full: '周二' },
  { day: 3, short: '三', full: '周三' },
  { day: 4, short: '四', full: '周四' },
  { day: 5, short: '五', full: '周五' },
  { day: 6, short: '六', full: '周六' },
  { day: 7, short: '日', full: '周日' }
];

function formatHourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

function summarizeWorkSchedule(workDays: readonly number[], startHour: number, endHour: number): string {
  const sorted = [...new Set(workDays)].sort((a, b) => a - b);
  const restDays = WEEKDAY_ITEMS.filter((w) => !sorted.includes(w.day)).map((w) => w.full);
  let dayDesc: string;
  if (sorted.join(',') === '1,2,3,4,5') dayDesc = '周一至周五';
  else if (sorted.join(',') === '1,2,3,4,5,6') dayDesc = '周一至周六（996）';
  else if (sorted.length === 7) dayDesc = '每天';
  else dayDesc = sorted.map((d) => WEEKDAY_ITEMS.find((w) => w.day === d)?.full ?? '').filter(Boolean).join('、');
  const restText = restDays.length > 0 ? `${restDays.join('/')}休息 · 休息日与下班后不自动收会话` : '全周排班 · 下班后不自动收会话';
  return `当前作息：${dayDesc} ${formatHourLabel(startHour)}–${formatHourLabel(endHour)}（${restText}）`;
}

export function createPmWorkbench(React: ReactRuntime, ctx: ClientContext) {
  const h = React.createElement;
  const NativeSessionPane = createNativeSessionPane(React, ctx);
  const TaskModelPicker = createTaskModelPicker(React);

  return function PmWorkbench(props: PmWorkbenchProps): ReactElementLike {
    const [tab, setTab] = React.useState<'chat' | 'status'>('chat');
    const [flashDomId, setFlashDomId] = React.useState<string | null>(null);
    const [prefSavedNotice, setPrefSavedNotice] = React.useState<string | null>(null);
    const prefSavedTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const onRefreshModelsRef = React.useRef(props.onRefreshModels);
    onRefreshModelsRef.current = props.onRefreshModels;

    const flashPrefSaved = React.useCallback((label = '已保存') => {
      setPrefSavedNotice(label);
      if (prefSavedTimerRef.current) clearTimeout(prefSavedTimerRef.current);
      prefSavedTimerRef.current = setTimeout(() => {
        setPrefSavedNotice(null);
        prefSavedTimerRef.current = null;
      }, 2200);
    }, []);

    React.useEffect(() => {
      return () => {
        if (prefSavedTimerRef.current) clearTimeout(prefSavedTimerRef.current);
      };
    }, []);

    React.useEffect(() => {
      if (tab === 'status') {
        onRefreshModelsRef.current?.();
      }
    }, [tab]);

    // Collapsible sections in 项目状态 (记忆与规范 & 历史分段 default collapsed per Spec)
    const [sections, setSections] = React.useState<{
      progress: boolean;
      inbox: boolean;
      files: boolean;
      history: boolean;
      prefs: boolean;
    }>({ progress: true, inbox: true, files: false, history: false, prefs: true });
    const [segDividerOpen, setSegDividerOpen] = React.useState<boolean>(false);

    const [openFile, setOpenFile] = React.useState<'project.md' | 'memory.md' | null>(null);
    const [fileDraft, setFileDraft] = React.useState<string>('');
    const [selectedRepoId, setSelectedRepoId] = React.useState<string | null>(null);
    const [showRecovery, setShowRecovery] = React.useState<boolean>(false);
    const [newRepoPath, setNewRepoPath] = React.useState<string>('');
    const [showAddRepo, setShowAddRepo] = React.useState<boolean>(false);
    const [newNoteText, setNewNoteText] = React.useState<string>('');
    const [showAddNote, setShowAddNote] = React.useState<boolean>(false);

    const leader = props.leader;
    const target = props.activeTarget;

    React.useEffect(() => {
      setOpenFile(null);
      setSelectedRepoId(null);
      setShowRecovery(false);
    }, [leader?.id]);

    const jumpToDomId = (domId: string) => {
      const el = document.getElementById(domId);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setFlashDomId(domId);
        setTimeout(() => setFlashDomId((cur) => (cur === domId ? null : cur)), 1200);
      }
    };

    if (!leader || !target) {
      return h(
        'div',
        { className: 'pm-studio-right' },
        h(
          'div',
          { style: { padding: '32px 18px', fontSize: '13px', opacity: 0.68 } },
          '选择左侧工作区 PM 或工位查看详情。'
        )
      );
    }

    // --- 1. Quick Q&A View (Standing side-figures, native read-only DSH sessions) ---
    if (target.type === 'qa') {
      const standingQas =
        leader.quickQas && leader.quickQas.length > 0
          ? leader.quickQas
          : leader.quickQa
            ? [
                {
                  ...leader.quickQa,
                  ...(leader.quickQa.sessionId
                    ? {}
                    : leader.quickQaSessionId
                      ? { sessionId: leader.quickQaSessionId }
                      : {})
                }
              ]
            : [];
      const qa =
        (target.sessionId
          ? standingQas.find((item) => item.sessionId === target.sessionId)
          : undefined) ??
        standingQas[standingQas.length - 1] ??
        leader.quickQa;
      const targetQaSid = target.sessionId ?? qa?.sessionId ?? leader.quickQaSessionId ?? undefined;
      const hasQaSession = Boolean(qa || targetQaSid);

      return h(
        'div',
        { className: 'pm-studio-right' },
        h(
          'div',
          { className: 'pm-studio-wb-head' },
          h(
            'div',
            { className: 'pm-studio-wb-top' },
            h(
              'button',
              {
                type: 'button',
                className: 'pm-studio-btn sm',
                style: { flexShrink: 0 },
                onClick: () => props.onSelectTarget({ type: 'leader', pmId: leader.id })
              },
              '返回 PM'
            ),
            h(
              'div',
              {
                title: qa?.title ?? '简单问答',
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: '7px',
                  fontWeight: 600,
                  fontSize: '13px',
                  minWidth: 0,
                  flex: 1
                }
              },
              h('span', { style: { display: 'inline-flex', flexShrink: 0 } }, renderIcon(React, 'message', 14, '#38bdf8')),
              h(
                'span',
                { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                qa?.title ?? '简单问答'
              )
            ),
            hasQaSession
              ? h(
                  'div',
                  { style: { display: 'inline-flex', gap: '6px', flexShrink: 0 } },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm primary',
                      disabled: props.busy,
                      onClick: () => props.onPromoteQuickQa(leader.id, targetQaSid)
                    },
                    '转入工位'
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm',
                      disabled: props.busy,
                      onClick: () => props.onCloseQuickQa(leader.id, targetQaSid)
                    },
                    '结束问答'
                  )
                )
              : null
          ),
          standingQas.length > 1
            ? h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    flexWrap: 'wrap',
                    marginTop: '6px'
                  }
                },
                ...standingQas.map((item, idx) => {
                  const isCurrent = item.sessionId
                    ? item.sessionId === targetQaSid
                    : item === qa;
                  return h(
                    'button',
                    {
                      key: item.sessionId ?? `qa-${idx}`,
                      type: 'button',
                      className: `pm-studio-btn sm${isCurrent ? ' primary' : ''}`,
                      onClick: () =>
                        props.onSelectTarget({
                          type: 'qa',
                          pmId: leader.id,
                          ...(item.sessionId ? { sessionId: item.sessionId } : {})
                        })
                    },
                    item.title.slice(0, 14)
                  );
                })
              )
            : null
        ),
        props.statusMessage
          ? h(
              'div',
              { style: { padding: '5px 12px', fontSize: '11.5px', color: 'var(--dsw-alias-state-warn-primary, #facc15)' } },
              props.statusMessage
            )
          : null,
        h(NativeSessionPane, {
          sessionId: props.verifiedQaSessionId !== undefined ? props.verifiedQaSessionId : (targetQaSid ?? null),
          headline: `${leader.name} · 简单问答（只读）`,
          role: 'qa',
          loadingText: '正在启动原生简单问答会话...',
          SessionProvider: props.SessionProvider,
          renderSlot: props.renderSlot,
          onOpenNativeSession: props.onOpenNativeSession,
          onRetryResolve: () => props.onRecoverQaSession(leader.id, targetQaSid),
          onSessionMissing: () => props.onRecoverQaSession(leader.id, targetQaSid)
        })
      );
    }

    // --- 2. Desk Task View -> Embedded Native DSH Conversation + Full-Width Handoff ---
    if (target.type === 'task') {
      const task = props.tasks.find((t) => t.id === target.taskId);
      if (!task) {
        return h(
          'div',
          { className: 'pm-studio-right' },
          h(
            'div',
            { style: { padding: '24px 16px' } },
            h(
              'button',
              {
                type: 'button',
                className: 'pm-studio-btn',
                onClick: () => props.onSelectTarget({ type: 'leader', pmId: leader.id })
              },
              `返回 ${leader.short}`
            )
          )
        );
      }

      const taskSessionId = task.sessionId ?? task.id;

      return h(
        'div',
        { className: 'pm-studio-right' },
        h(
          'div',
          { className: 'pm-studio-wb-head' },
          h(
            'div',
            { className: 'pm-studio-wb-top' },
            h(
              'button',
              {
                type: 'button',
                className: 'pm-studio-btn sm',
                style: { flexShrink: 0 },
                onClick: () => props.onSelectTarget({ type: 'leader', pmId: leader.id })
              },
              '返回 PM'
            ),
            h(
              'div',
              {
                title: task.title,
                style: { minWidth: 0, flex: 1, fontWeight: 600, fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
              },
              task.title
            ),
            h(
              'div',
              { style: { display: 'inline-flex', gap: '6px', flexShrink: 0 } },
              task.handoffSuggested
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm pm-studio-handoff-btn',
                      disabled: props.busy,
                      title: 'DSH 已压过且上下文水位仍在 80% 以上，点击开「（续）」带真实 git 变更接棒',
                      onClick: () => props.onHandoffTask?.(leader.id, taskSessionId, task.title)
                    },
                    '建议开（续）'
                  )
                : null,
              task.status === 'error'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm',
                      onClick: () => props.onRetryTask(task.id)
                    },
                    '重试'
                  )
                : null,
              task.status === 'done' && !task.read
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm',
                      disabled: Boolean(
                        props.markingReadIds?.includes(task.id) || props.dismissingReadIds?.includes(task.id)
                      ),
                      onClick: () => props.onMarkTaskRead(task.pmId, task.id)
                    },
                    props.dismissingReadIds?.includes(task.id) ? '已读中' : '已读'
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-btn sm primary',
                  onClick: () => props.onOpenNativeSession(taskSessionId)
                },
                renderIcon(React, 'external', 12, '#ffffff'),
                '全屏打开'
              )
            )
          )
        ),
        props.statusMessage
          ? h(
              'div',
              {
                role: 'alert',
                style: {
                  padding: '5px 12px',
                  fontSize: '11.5px',
                  color: 'var(--dsw-alias-state-warn-primary, #facc15)'
                }
              },
              props.statusMessage
            )
          : null,
        task.worktree
          ? h(
              'div',
              { className: 'pm-studio-merge-sticky' },
              h(
                'span',
                { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                renderIcon(React, 'branch', 13, 'var(--dsw-alias-state-business-primary, #4e8ef7)'),
                `${task.worktree.branch}（${task.worktree.changedFiles} 文件变更）`
              )
            )
          : null,
        h(NativeSessionPane, {
          sessionId: taskSessionId,
          headline: task.title,
          role: 'desk',
          loadingText: '正在载入工位原生会话...',
          SessionProvider: props.SessionProvider,
          renderSlot: props.renderSlot,
          onOpenNativeSession: props.onOpenNativeSession
        })
      );
    }

    // --- 3. PM Leader Workbench (Strictly 2 Tabs: 对话 | 项目状态, Native DSH Conversation) ---
    const leaderTasks = props.tasks.filter((t) => t.pmId === leader.id);
    // A pending card whose owner worktree session is still running is only a
    // provisional registration (e.g. after a hot reload/reconcile); keep it out
    // of the actionable merge banner until the session settles and acceptance
    // completes.
    const busySessionIds = new Set(
      leaderTasks
        .filter(
          (task) =>
            (task.status === 'running' || task.status === 'confirm' || task.status === 'error') &&
            task.sessionId
        )
        .map((task) => task.sessionId as string)
    );
    const busyBranches = new Set(
      leaderTasks
        .filter((task) => task.status === 'running' || task.status === 'confirm' || task.status === 'error')
        .map((task) => task.worktree?.branch)
        .filter((branch): branch is string => typeof branch === 'string' && branch.length > 0)
    );
    const pendingMerges = (leader.readyWorktrees ?? []).filter(
      (w) =>
        w.status === 'pending' &&
        w.inProgress !== true &&
        !busyBranches.has(w.branch) &&
        !(w.sourceSessionId !== undefined && busySessionIds.has(w.sourceSessionId))
    );
    const pendingNotes = leader.pendingNotes ?? [];
    const repoSources = leader.repoSources ?? [];
    const prefOverrides = leader.prefOverrides ?? {};
    const overrideCount = Object.keys(prefOverrides).length;

    const renderChatTab = () =>
      h(
        'div',
        { className: 'pm-studio-stream-wrap' },
        pendingMerges.length > 0
          ? h(
              'div',
              { className: 'pm-studio-merge-banner' },
              ...pendingMerges.map((card) => {
                const cardDomId = `pm-merge-${card.branch}`;
                const isMerging =
                  props.pendingBranchAction?.kind === 'merge' &&
                  props.pendingBranchAction.pmId === leader.id &&
                  props.pendingBranchAction.branch === card.branch;
                const isKeeping =
                  props.pendingBranchAction?.kind === 'keep' &&
                  props.pendingBranchAction.pmId === leader.id &&
                  props.pendingBranchAction.branch === card.branch;
                const isResolvingConflict =
                  props.pendingBranchAction?.kind === 'resolve_conflict' &&
                  props.pendingBranchAction.pmId === leader.id &&
                  props.pendingBranchAction.branch === card.branch;
                const isPending = isMerging || isKeeping || isResolvingConflict;
                const conflictFiles = card.conflictFiles ?? [];
                const conflictPreview =
                  conflictFiles.length > 0
                    ? `${conflictFiles.slice(0, 4).join('、')}${conflictFiles.length > 4 ? ` 等 ${conflictFiles.length} 个文件` : ''}`
                    : '';
                return h(
                  'div',
                  {
                    key: card.branch,
                    id: cardDomId,
                    className: 'pm-studio-merge-card',
                    style:
                      flashDomId === cardDomId
                        ? { marginTop: 0, outline: '2px solid var(--dsw-alias-state-business-primary, #4e8ef7)' }
                        : { marginTop: 0 }
                  },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', fontSize: '12px', fontWeight: 600 } },
                    h(
                      'span',
                      { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } },
                      renderIcon(React, 'branch', 13, 'var(--dsw-alias-state-business-primary, #4e8ef7)'),
                      `${card.branch} → ${card.baseBranch}`
                    ),
                    h(
                      'span',
                      { style: { fontSize: '11px', opacity: 0.72 } },
                      `${card.changedFiles} 文件 · ${card.conflicts === 0 ? '零冲突' : `${card.conflicts} 冲突`}`
                    )
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                    card.conflicts > 0
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'pm-studio-btn sm primary',
                            disabled: props.busy,
                            'aria-busy': isResolvingConflict ? 'true' : undefined,
                            'data-pm-resolve-conflict': 'true',
                            onClick: () => props.onResolveConflictBranch(leader.id, card.branch)
                          },
                          isResolvingConflict ? '派发中…' : `同步 ${card.baseBranch} 并解冲突`
                        )
                      : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: card.conflicts > 0 ? 'pm-studio-btn sm' : 'pm-studio-btn sm primary',
                        disabled: props.busy,
                        'aria-busy': isMerging ? 'true' : undefined,
                        'data-pm-merge-pending': isMerging ? 'true' : undefined,
                        onClick: () => props.onMergeBranch(leader.id, card.branch)
                      },
                      isMerging ? '合并中…' : `合并到 ${card.baseBranch}`
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pm-studio-btn sm',
                        disabled: props.busy,
                        'aria-busy': isKeeping ? 'true' : undefined,
                        'data-pm-keep-pending': isKeeping ? 'true' : undefined,
                        onClick: () => props.onKeepBranch(leader.id, card.branch)
                      },
                      isKeeping ? '处理中…' : '暂不合并'
                    )
                  ),
                  card.conflicts > 0 && !isPending
                    ? h(
                        'div',
                        { className: 'pm-studio-merge-conflict-hint', 'data-pm-merge-conflict': 'true' },
                        conflictPreview
                          ? `检测到 ${card.conflicts} 处冲突（${conflictPreview}）：点击「同步 ${card.baseBranch} 并解冲突」可回派工位自动对齐并校验。`
                          : `检测到 ${card.conflicts} 处冲突：点击「同步 ${card.baseBranch} 并解冲突」可回派工位自动对齐并校验。`
                      )
                    : null,
                  isPending
                    ? h(
                        'div',
                        { className: 'pm-studio-merge-progress', role: 'status', 'aria-live': 'polite' },
                        h('span', { className: 'pm-studio-merge-spinner', 'aria-hidden': 'true' }),
                        h(
                          'span',
                          null,
                          isMerging
                            ? '正在预检冲突并合并到目标分支，请稍候…'
                            : isResolvingConflict
                              ? `正在派发至工位同步 ${card.baseBranch} 并解冲突，请稍候…`
                              : '正在暂缓合并并保留 Worktree…'
                        )
                      )
                    : null
                );
              })
            )
          : null,
        props.statusMessage
          ? h(
              'div',
              { style: { padding: '5px 12px', fontSize: '11.5px', color: 'var(--dsw-alias-state-warn-primary, #facc15)' } },
              props.statusMessage
            )
          : null,
        (() => {
          const digest = leader.archiveDigest;
          if (!digest || digest.dismissedAt) return null;
          const archivedItems = digest.archivedItems ?? [];
          const suggestedItems = digest.suggestedItems ?? [];
          const debtItems = digest.debtItems ?? [];
          if (archivedItems.length === 0 && suggestedItems.length === 0 && debtItems.length === 0) {
            return null;
          }
          return h(
            'div',
            { className: 'pm-studio-digest-card', 'data-pm-archive-digest': 'true' },
            h(
              'div',
              { className: 'pm-studio-digest-head' },
              h(
                'span',
                null,
                archivedItems.length > 0
                  ? `已自动收纳 ${archivedItems.length} 个旧会话进归档`
                  : suggestedItems.length > 0
                    ? `有 ${suggestedItems.length} 个旧会话建议归档`
                    : `还有 ${debtItems.length} 个欠账待你处理`
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-btn sm',
                  disabled: props.busy,
                  onClick: () => props.onDismissArchiveDigest?.(leader.id)
                },
                '知道了'
              )
            ),
            archivedItems.length > 0
              ? h(
                  'ul',
                  { className: 'pm-studio-digest-list' },
                  ...archivedItems.slice(0, 6).map((item) =>
                    h(
                      'li',
                      { key: `arc-${item.sessionId}`, className: 'pm-studio-digest-item' },
                      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title),
                      h(
                        'span',
                        { className: 'pm-studio-digest-item-meta' },
                        h('span', null, item.reason),
                        item.kind !== 'pm'
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-btn sm',
                                disabled: props.busy,
                                onClick: () => props.onRestoreArchivedSession?.(leader.id, item.sessionId)
                              },
                              '恢复'
                            )
                          : null
                      )
                    )
                  )
                )
              : null,
            suggestedItems.length > 0
              ? h(
                  'ul',
                  { className: 'pm-studio-digest-list' },
                  ...suggestedItems.slice(0, 4).map((item) =>
                    h(
                      'li',
                      { key: `sug-${item.sessionId}`, className: 'pm-studio-digest-item' },
                      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title),
                      h(
                        'span',
                        { className: 'pm-studio-digest-item-meta' },
                        h('span', null, item.reason),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pm-studio-btn sm',
                            disabled: props.busy,
                            onClick: () => props.onArchiveSuggestedSession?.(leader.id, item.sessionId)
                          },
                          '建议收'
                        )
                      )
                    )
                  )
                )
              : null,
            debtItems.length > 0
              ? h(
                  'div',
                  { className: 'pm-studio-digest-debt' },
                  `还有 ${debtItems.length} 个欠账在等你：${debtItems
                    .slice(0, 3)
                    .map((d) => `${d.title}（${d.reason}）`)
                    .join('、')}`
                )
              : null,
            digest.backupId
              ? h(
                  'div',
                  { className: 'pm-studio-digest-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm',
                      disabled: props.busy,
                      onClick: () => props.onRollbackLegacyMigration?.(leader.id, digest.backupId ?? undefined)
                    },
                    '一键回滚本次存量迁移'
                  )
                )
              : null
          );
        })(),
        (() => {
          const priorSegments = (leader.timeline ?? []).slice(0, -1);
          if (priorSegments.length === 0) return null;
          const latestPrior = priorSegments[priorSegments.length - 1]!;
          return h(
            'div',
            { className: 'pm-studio-seg-divider', 'data-pm-segment-divider': 'true' },
            h(
              'button',
              {
                type: 'button',
                className: 'pm-studio-seg-divider-btn',
                'aria-expanded': segDividerOpen ? 'true' : 'false',
                onClick: () => setSegDividerOpen((v) => !v)
              },
              h(
                'span',
                null,
                `上一段 · ${latestPrior.dateLabel} ${latestPrior.title}（共 ${priorSegments.length} 段历史已自动衔接）`
              ),
              h('span', null, segDividerOpen ? '收起摘要' : '展开摘要')
            ),
            segDividerOpen
              ? h(
                  'div',
                  { className: 'pm-studio-seg-drawer' },
                  ...priorSegments.slice(-3).map((seg) =>
                    h(
                      'div',
                      { key: seg.id },
                      h('strong', null, `${seg.dateLabel} · ${seg.title}`),
                      seg.rolloverReason ? h('span', { style: { opacity: 0.72 } }, `（${seg.rolloverReason}）`) : null,
                      h('div', { style: { marginTop: '2px' } }, seg.summary || '前文已自动衔接并只读留存。')
                    )
                  )
                )
              : null
          );
        })(),
        h(NativeSessionPane, {
          sessionId: props.verifiedPmSessionId !== undefined ? props.verifiedPmSessionId : (leader.pmSessionId ?? null),
          headline: `${leader.name} · 项目经理`,
          role: 'pm',
          timeline: leader.timeline,
          loadingText: '正在初始化原生 PM 会话...',
          SessionProvider: props.SessionProvider,
          renderSlot: props.renderSlot,
          onOpenNativeSession: props.onOpenNativeSession,
          onRetryResolve: () => props.onRecoverPmSession(leader.id),
          onSessionMissing: () => props.onRecoverPmSession(leader.id)
        })
      );

    const renderStatusTab = () => {
      const activeRepo = repoSources.find((r) => r.id === selectedRepoId) ?? null;
      const openManagedFile = (fileName: 'project.md' | 'memory.md') => {
        if (openFile === fileName) {
          setOpenFile(null);
          return;
        }
        setOpenFile(fileName);
        setFileDraft(fileName === 'project.md' ? leader.projectFile ?? '' : leader.memoryFile ?? '');
      };

      const runningCount = leaderTasks.filter((t) => t.status === 'running').length;
      const urgentCount = leaderTasks.filter((t) => t.status === 'error' || t.status === 'confirm').length;
      const doneCount = leaderTasks.filter((t) => t.status === 'done' && !t.read).length;

      const summaryParts: string[] = [];
      if (runningCount > 0) summaryParts.push(`${runningCount} 进行中`);
      if (urgentCount > 0) summaryParts.push(`${urgentCount} 需处理`);
      if (doneCount > 0) summaryParts.push(`${doneCount} 待读`);
      const summaryBadge = summaryParts.length > 0 ? summaryParts.join(' · ') : '暂无进行中';

      const extractProjectGoalLine = (md: string | undefined): string | null => {
        if (!md) return null;
        const lines = md.split(/\r?\n/);
        const headingIdx = lines.findIndex((l) => /^##\s*当前主线\s*$/.test(l.trim()));
        if (headingIdx < 0) return null;
        for (let i = headingIdx + 1; i < lines.length; i += 1) {
          const line = (lines[i] ?? '').trim();
          if (line.startsWith('## ')) break;
          if (!line.startsWith('- ')) continue;
          const val = line.slice(2).trim();
          if (!val || /^(等待分配首个研发目标|暂无|待定|\(尚待扫描\)|无)$/.test(val)) {
            continue;
          }
          return val;
        }
        return null;
      };
      const goalLine = extractProjectGoalLine(leader.projectFile);

      const formatBytes = (text: string | undefined): string => {
        const len = (text ?? '').length;
        return len >= 1024 ? `${(len / 1024).toFixed(1)} KB` : `${len} 字`;
      };

      const storageDir = leader.archiveId || leader.name;

      return h(
        'div',
        { className: 'pm-studio-board' },
        h(
          'div',
          { className: 'pm-studio-board-inner' },

          // Compact inline recovery banner ONLY when a matching soft-unbound archive exists
          leader.suggestedRecovery
            ? h(
                'div',
                { className: 'pm-studio-recovery-row' },
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 } },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 500 } },
                    renderIcon(React, 'restore', 12, '#93c5fd'),
                    h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `发现历史档案：${leader.suggestedRecovery.workspaceName}`),
                    h('span', { className: 'pm-studio-match-tag' }, leader.suggestedRecovery.matchReason === 'git' ? 'Git 匹配' : '路径匹配')
                  ),
                  h(
                    'div',
                    { style: { fontSize: '10.5px', opacity: 0.65 } },
                    'project.md + memory.md 可无损重新绑定'
                  )
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'pm-studio-btn sm primary',
                    disabled: props.busy,
                    onClick: () => props.onRebindArchive(leader.id, leader.suggestedRecovery!.archiveId)
                  },
                  '一键恢复'
                )
              )
            : null,

          // 1. 当前进展 (Collapsible Overview Card)
          h(
            'div',
            { className: 'pm-studio-sec' },
            h(
              'div',
              {
                className: 'pm-studio-sec-head',
                onClick: () => setSections((s) => ({ ...s, progress: !s.progress }))
              },
              h(
                'span',
                { className: 'pm-studio-sec-title' },
                renderIcon(React, sections.progress ? 'chevDown' : 'chevRight', 12, '#787886'),
                h('span', null, '当前进展'),
                h('span', { className: 'pm-studio-sec-badge' }, summaryBadge)
              )
            ),
            sections.progress
              ? h(
                  'div',
                  { className: 'pm-studio-summary-box' },
                  goalLine ? h('div', { className: 'pm-studio-headline' }, goalLine) : null,
                  pendingMerges.length > 0 || leaderTasks.length > 0
                    ? h(
                        'div',
                        { className: 'pm-studio-stream-list' },
                        ...pendingMerges.map((w) =>
                          h(
                            'div',
                            { key: `merge-${w.branch}`, className: 'pm-studio-stream-row merge-ready' },
                            h(
                              'div',
                              { className: 'pm-studio-stream-row-left' },
                              h('span', {
                                style: {
                                  width: '7px',
                                  height: '7px',
                                  borderRadius: '50%',
                                  background: '#34d399',
                                  marginTop: '6px',
                                  flexShrink: 0
                                }
                              }),
                              h(
                                'div',
                                { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 } },
                                h(
                                  'div',
                                  { className: 'pm-studio-stream-row-title' },
                                  h(
                                    'span',
                                    { className: 'pm-studio-wt-chip' },
                                    renderIcon(React, 'branch', 10, '#6ee7b7'),
                                    w.branch
                                  )
                                ),
                                h(
                                  'div',
                                  { className: 'pm-studio-stream-row-desc' },
                                  `${w.changedFiles} 文件 · ${w.conflicts === 0 ? '无冲突' : `${w.conflicts} 冲突`} · 待合并到 ${w.baseBranch}`
                                )
                              )
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-btn sm ok',
                                onClick: () => {
                                  setTab('chat');
                                  setTimeout(() => jumpToDomId(`pm-merge-${w.branch}`), 60);
                                }
                              },
                              '去合并'
                            )
                          )
                        ),
                        ...leaderTasks
                          .filter((t) => t.read !== true)
                          .map((t) => {
                          const dotColor =
                            t.status === 'error'
                              ? '#f87171'
                              : t.status === 'confirm'
                                ? '#facc15'
                                : t.status === 'done' && !t.read
                                  ? '#34d399'
                                  : '#4e8ef7';
                          return h(
                            'div',
                            {
                              key: t.id,
                              className: 'pm-studio-stream-row',
                              style: { cursor: 'pointer' },
                              onClick: () => props.onSelectTarget({ type: 'task', taskId: t.id, pmId: leader.id })
                            },
                            h(
                              'div',
                              { className: 'pm-studio-stream-row-left' },
                              h('span', {
                                style: {
                                  width: '7px',
                                  height: '7px',
                                  borderRadius: '50%',
                                  background: dotColor,
                                  marginTop: '6px',
                                  flexShrink: 0
                                }
                              }),
                              h(
                                'div',
                                { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 } },
                                h(
                                  'div',
                                  { className: 'pm-studio-stream-row-title' },
                                  h('span', null, t.title),
                                  t.worktree
                                    ? h(
                                        'span',
                                        { className: 'pm-studio-wt-chip' },
                                        renderIcon(React, 'branch', 10, '#6ee7b7'),
                                        t.worktree.branch
                                      )
                                    : null
                                ),
                                h('div', { className: 'pm-studio-stream-row-desc' }, t.progress)
                              )
                            )
                          );
                        })
                      )
                    : !goalLine
                      ? h('div', { style: { fontSize: '12px', opacity: 0.52 } }, '暂无进行中的任务')
                      : null
                )
              : null
          ),

          // 2. 待定口径 (Target-Routed Inbox)
          h(
            'div',
            { className: 'pm-studio-sec' },
            h(
              'div',
              {
                className: 'pm-studio-sec-head',
                onClick: () => setSections((s) => ({ ...s, inbox: !s.inbox }))
              },
              h(
                'span',
                { className: 'pm-studio-sec-title' },
                renderIcon(React, sections.inbox ? 'chevDown' : 'chevRight', 12, '#787886'),
                h('span', null, '待定口径'),
                h('span', { className: 'pm-studio-sec-badge' }, String(pendingNotes.length))
              ),
              h(
                'div',
                { className: 'pm-studio-sec-right', onClick: (ev: MouseEvent) => ev.stopPropagation() },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'pm-studio-btn sm',
                    onClick: () => {
                      setSections((s) => ({ ...s, inbox: true }));
                      setShowAddNote((v) => !v);
                    }
                  },
                  renderIcon(React, 'plus', 11, '#93c5fd'),
                  '记一条'
                )
              )
            ),
            sections.inbox
              ? h(
                  'div',
                  { className: 'pm-studio-inbox-list' },
                  showAddNote
                    ? h(
                        'div',
                        { style: { display: 'flex', gap: '6px' } },
                        h('input', {
                          type: 'text',
                          value: newNoteText,
                          placeholder: '输入待定口径...',
                          style: {
                            flex: 1,
                            height: '26px',
                            padding: '0 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.14))',
                            background: 'var(--dsw-alias-bg-base, #16161b)',
                            color: 'var(--dsw-alias-label-primary, #ececec)',
                            fontSize: '12px',
                            outline: 'none'
                          },
                          onChange: (ev: { target: { value: string } }) => setNewNoteText(ev.target.value)
                        }),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pm-studio-btn sm primary',
                            onClick: () => {
                              if (!newNoteText.trim()) return;
                              props.onAddPendingNote(leader.id, newNoteText.trim(), 'memory.md');
                              setNewNoteText('');
                              setShowAddNote(false);
                            }
                          },
                          '添加'
                        )
                      )
                    : null,
                  pendingNotes.length === 0
                    ? h('div', { style: { fontSize: '11.5px', color: '#666674', padding: '2px 4px' } }, '暂无')
                    : pendingNotes.map((note) =>
                        h(
                          'div',
                          { key: note.id, className: 'pm-studio-inbox-row' },
                          h(
                            'div',
                            { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 } },
                            h('div', { className: 'pm-studio-inbox-text' }, note.text),
                            h('div', { className: 'pm-studio-inbox-meta' }, note.source)
                          ),
                          h(
                            'div',
                            { style: { display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0 } },
                            h(
                              'select',
                              {
                                className: 'pm-studio-select',
                                value: note.target,
                                onChange: (ev: { target: { value: string } }) =>
                                  props.onChangePendingTarget(leader.id, note.id, ev.target.value as PendingNoteTarget)
                              },
                              h('option', { value: 'memory.md' }, '→ memory.md'),
                              h('option', { value: 'project.md' }, '→ project.md'),
                              h('option', { value: 'change_task' }, '→ 建变更任务')
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-btn sm primary',
                                onClick: () => props.onCommitPendingNote(leader.id, note.id, note.target)
                              },
                              '沉淀'
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-btn sm',
                                style: { padding: '0 6px' },
                                title: '忽略',
                                onClick: () => props.onDismissPendingNote(leader.id, note.id)
                              },
                              renderIcon(React, 'close', 11, '#8c8c98')
                            )
                          )
                        )
                      )
                )
              : null
          ),

          // 3. 记忆与规范 (Default Collapsed, Managed Files + Clean Whitelist Repo Refs)
          h(
            'div',
            { className: 'pm-studio-sec' },
            h(
              'div',
              {
                className: 'pm-studio-sec-head',
                onClick: () => setSections((s) => ({ ...s, files: !s.files }))
              },
              h(
                'span',
                { className: 'pm-studio-sec-title' },
                renderIcon(React, sections.files ? 'chevDown' : 'chevRight', 12, '#787886'),
                h('span', null, '记忆与规范'),
                h('span', { className: 'pm-studio-sec-badge' }, 'project.md · memory.md')
              ),
              h(
                'div',
                { className: 'pm-studio-sec-right', onClick: (ev: MouseEvent) => ev.stopPropagation() },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'pm-studio-btn sm',
                    onClick: () => {
                      setSections((s) => ({ ...s, files: true }));
                      setShowRecovery((v) => !v);
                    }
                  },
                  renderIcon(React, 'restore', 11, '#93c5fd'),
                  '恢复档案'
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'pm-studio-btn sm',
                    onClick: () => {
                      setSections((s) => ({ ...s, files: true }));
                      setShowAddRepo((v) => !v);
                    }
                  },
                  renderIcon(React, 'plus', 11, '#93c5fd'),
                  '引用'
                )
              )
            ),
            sections.files
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '7px' } },
                  showRecovery
                    ? h(
                        'div',
                        { className: 'pm-studio-recovery-panel' },
                        props.unboundArchives.length === 0
                          ? h('div', { style: { fontSize: '11.5px', color: '#787e92' } }, '暂无已解绑的历史档案')
                          : props.unboundArchives.map((arch) =>
                              h(
                                'div',
                                { key: arch.archiveId, className: 'pm-studio-recovery-row' },
                                h(
                                  'div',
                                  { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 } },
                                  h(
                                    'div',
                                    { style: { fontSize: '11.5px', fontWeight: 500, display: 'flex', alignItems: 'center', gap: '6px' } },
                                    h('span', null, arch.workspaceName),
                                    arch.matchReason !== 'manual'
                                      ? h('span', { className: 'pm-studio-match-tag' }, arch.matchReason === 'git' ? 'Git 匹配' : '路径匹配')
                                      : null
                                  ),
                                  h(
                                    'div',
                                    { style: { fontSize: '10.5px', color: '#84899c', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                                    arch.lastPath
                                  )
                                ),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'pm-studio-btn sm primary',
                                    onClick: () => props.onRebindArchive(leader.id, arch.archiveId)
                                  },
                                  '恢复'
                                )
                              )
                            )
                      )
                    : null,

                  // Managed project.md row
                  h(
                    'div',
                    { className: 'pm-studio-file-row', onClick: () => openManagedFile('project.md') },
                    h(
                      'div',
                      { className: 'pm-studio-file-left' },
                      renderIcon(React, 'file', 13, '#7dd3fc'),
                      h('span', { className: 'pm-studio-file-name' }, 'project.md'),
                      h('span', { className: 'pm-studio-file-path' }, `~/.dsh/plugins/pixel-pm/projects/${storageDir}/project.md`)
                    ),
                    h(
                      'div',
                      { className: 'pm-studio-sec-right' },
                      h('span', { className: 'pm-studio-sec-badge' }, formatBytes(leader.projectFile)),
                      h('span', { style: { fontSize: '11px', color: '#93c5fd' } }, openFile === 'project.md' ? '收起' : '编辑')
                    )
                  ),
                  openFile === 'project.md'
                    ? h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                        h('textarea', {
                          className: 'pm-studio-editor',
                          value: fileDraft,
                          onChange: (ev: { target: { value: string } }) => setFileDraft(ev.target.value)
                        }),
                        h(
                          'div',
                          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '10.5px', color: '#747484' } },
                          h('span', null, `projects/${storageDir}/project.md`),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'pm-studio-btn sm primary',
                              onClick: () => props.onSaveManagedFile(leader.id, 'project.md', fileDraft)
                            },
                            '保存'
                          )
                        )
                      )
                    : null,

                  // Managed memory.md row
                  h(
                    'div',
                    { className: 'pm-studio-file-row', onClick: () => openManagedFile('memory.md') },
                    h(
                      'div',
                      { className: 'pm-studio-file-left' },
                      renderIcon(React, 'file', 13, '#facc15'),
                      h('span', { className: 'pm-studio-file-name' }, 'memory.md'),
                      h('span', { className: 'pm-studio-file-path' }, `~/.dsh/plugins/pixel-pm/projects/${storageDir}/memory.md`)
                    ),
                    h(
                      'div',
                      { className: 'pm-studio-sec-right' },
                      h('span', { className: 'pm-studio-sec-badge' }, formatBytes(leader.memoryFile)),
                      h('span', { style: { fontSize: '11px', color: '#93c5fd' } }, openFile === 'memory.md' ? '收起' : '编辑')
                    )
                  ),
                  openFile === 'memory.md'
                    ? h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                        h('textarea', {
                          className: 'pm-studio-editor',
                          value: fileDraft,
                          onChange: (ev: { target: { value: string } }) => setFileDraft(ev.target.value)
                        }),
                        h(
                          'div',
                          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '10.5px', color: '#747484' } },
                          h('span', null, `projects/${storageDir}/memory.md`),
                          h(
                            'div',
                            { style: { display: 'flex', gap: '6px' } },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-btn sm',
                                onClick: () => {
                                  props.onClearMemory(leader.id);
                                  setFileDraft(`# ${leader.name} Memory\n\n## 协作口径与长期习惯\n`);
                                }
                              },
                              renderIcon(React, 'trash', 11),
                              '清空'
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-btn sm primary',
                                onClick: () => props.onSaveManagedFile(leader.id, 'memory.md', fileDraft)
                              },
                              '保存'
                            )
                          )
                        )
                      )
                    : null,

                  showAddRepo
                    ? h(
                        'div',
                        { style: { display: 'flex', gap: '6px' } },
                        h('input', {
                          type: 'text',
                          value: newRepoPath,
                          placeholder: '相对路径，如 docs/spec.md',
                          style: {
                            flex: 1,
                            height: '26px',
                            padding: '0 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.14))',
                            background: 'var(--dsw-alias-bg-base, #16161b)',
                            color: 'var(--dsw-alias-label-primary, #ececec)',
                            fontSize: '12px',
                            outline: 'none'
                          },
                          onChange: (ev: { target: { value: string } }) => setNewRepoPath(ev.target.value)
                        }),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pm-studio-btn sm primary',
                            onClick: () => {
                              if (!newRepoPath.trim()) return;
                              props.onAddRepoSource(leader.id, newRepoPath.trim());
                              setNewRepoPath('');
                              setShowAddRepo(false);
                            }
                          },
                          '挂载'
                        )
                      )
                    : null,

                  // Clean whitelist repo reference pills (zero count badges!)
                  repoSources.length > 0
                    ? h(
                        'div',
                        { className: 'pm-studio-repo-grid' },
                        ...repoSources.map((src) => {
                          const isSelected = selectedRepoId === src.id;
                          return h(
                            'div',
                            {
                              key: src.id,
                              className: `pm-studio-repo-pill${isSelected ? ' active' : ''}`,
                              onClick: () => setSelectedRepoId((cur) => (cur === src.id ? null : src.id))
                            },
                            renderIcon(React, 'folder', 11, isSelected ? '#93c5fd' : '#8a8a98'),
                            h('span', null, src.path),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-repo-rm',
                                title: '取消引用',
                                onClick: (ev: MouseEvent) => {
                                  ev.stopPropagation();
                                  props.onRemoveRepoSource(leader.id, src.path);
                                }
                              },
                              renderIcon(React, 'close', 10)
                            )
                          );
                        })
                      )
                    : null,
                  activeRepo
                    ? h(
                        'div',
                        { className: 'pm-studio-repo-preview' },
                        h(
                          'div',
                          { style: { color: '#d8d8e4', fontFamily: 'ui-monospace, monospace', fontSize: '11px', marginBottom: '4px' } },
                          activeRepo.path
                        ),
                        activeRepo.preview
                      )
                    : null
                )
              : null
          ),

          // 4. PM 协作偏好 (v0.7 Card + Segmented Controls, 2-Tier Inheritance, 7 rows incl. New Task Model)
          (() => {
            const availableModels = props.availableModels ?? [];
            const effectiveTaskModel: TaskModelPreference =
              prefOverrides.taskModel ?? props.globalPreferences.taskModel ?? { mode: 'follow_pm' };

            return h(
              'div',
              { className: 'pm-studio-sec' },
              h(
                'div',
                {
                  className: 'pm-studio-sec-head',
                  onClick: () => setSections((s) => ({ ...s, prefs: !s.prefs }))
                },
                h(
                  'span',
                  { className: 'pm-studio-sec-title' },
                  renderIcon(React, sections.prefs ? 'chevDown' : 'chevRight', 12, '#787886'),
                  h('span', null, 'PM 协作偏好')
                ),
                h(
                  'div',
                  { className: 'pm-studio-sec-right', onClick: (ev: MouseEvent) => ev.stopPropagation() },
                  prefSavedNotice
                    ? h(
                        'span',
                        { className: 'pm-studio-saved-tag', 'data-pm-pref-saved': 'true' },
                        renderIcon(React, 'check', 11, '#34d399'),
                        prefSavedNotice
                      )
                    : null,
                  overrideCount > 0
                    ? h(
                        React.Fragment,
                        null,
                        h('span', { className: 'pm-studio-override-tag' }, '本项目已覆盖'),
                        props.onSaveGlobalPrefs
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-btn sm',
                                title: '将当前项目偏好保存为所有项目的全局默认',
                                onClick: () => {
                                  props.onSaveGlobalPrefs?.(leader.id);
                                  flashPrefSaved('已设为全局');
                                }
                              },
                              '设为全局'
                            )
                          : null,
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pm-studio-btn sm',
                            onClick: () => {
                              props.onResetPrefs(leader.id);
                              flashPrefSaved('已还原默认');
                            }
                          },
                          '还原默认'
                        )
                      )
                    : h('span', { className: 'pm-studio-default-tag' }, '全局默认')
                )
              ),
              sections.prefs
                ? (() => {
                    const effectiveWorkDays =
                      prefOverrides.workDays ?? props.globalPreferences.workDays ?? [1, 2, 3, 4, 5];
                    const effectiveStartHour =
                      prefOverrides.workStartHour ?? props.globalPreferences.workStartHour ?? 9;
                    const effectiveEndHour =
                      prefOverrides.workEndHour ?? props.globalPreferences.workEndHour ?? 18;
                    const applyPatch = (patch: PmPreferenceOverrides) => {
                      if (props.onSetPrefs) {
                        props.onSetPrefs(leader.id, patch);
                      } else {
                        for (const [k, v] of Object.entries(patch)) {
                          props.onSetPref(
                            leader.id,
                            k as keyof PmPreferences,
                            v as PmPreferences[keyof PmPreferences]
                          );
                        }
                      }
                      flashPrefSaved('已保存');
                    };
                    const renderPrefRow = (ctrl: PrefControlDef) => {
                      const effective =
                        prefOverrides[ctrl.key] ?? props.globalPreferences[ctrl.key] ?? ctrl.defaultValue;
                      return h(
                        'div',
                        { key: ctrl.key, className: 'pm-studio-pref-row' },
                        h(
                          'div',
                          { className: 'pm-studio-pref-label-col' },
                          h('span', { className: 'pm-studio-pref-name' }, ctrl.label),
                          ctrl.hint ? h('span', { className: 'pm-studio-pref-desc' }, ctrl.hint) : null
                        ),
                        ctrl.control === 'segmented'
                          ? h(
                              'div',
                              { className: 'pm-studio-pb-seg' },
                              ...ctrl.options.map((o) =>
                                h(
                                  'button',
                                  {
                                    key: String(o.value),
                                    type: 'button',
                                    className: `pm-studio-pb-seg-btn${effective === o.value ? ' active' : ''}`,
                                    onClick: () => {
                                      props.onSetPref(leader.id, ctrl.key, o.value as PmPreferences[typeof ctrl.key]);
                                      flashPrefSaved('已保存');
                                    }
                                  },
                                  o.label
                                )
                              )
                            )
                          : h(
                              'select',
                              {
                                className: 'pm-studio-select',
                                value: String(effective ?? ''),
                                onChange: (ev: { target: { value: string } }) => {
                                  props.onSetPref(leader.id, ctrl.key, ev.target.value as PmPreferences[typeof ctrl.key]);
                                  flashPrefSaved('已保存');
                                }
                              },
                              ...ctrl.options.map((o) => h('option', { key: String(o.value), value: String(o.value) }, o.label))
                            )
                      );
                    };

                    const codingControls = PREF_CONTROLS.filter((c) => c.group === 'coding');
                    const archiveControls = PREF_CONTROLS.filter((c) => c.group === 'archive');
                    const pmControls = PREF_CONTROLS.filter((c) => c.group === 'pm');

                    const isStandard5 =
                      effectiveWorkDays.join(',') === '1,2,3,4,5' &&
                      effectiveStartHour === 9 &&
                      effectiveEndHour === 18;
                    const is996 =
                      effectiveWorkDays.join(',') === '1,2,3,4,5,6' &&
                      effectiveStartHour === 9 &&
                      effectiveEndHour === 21;
                    const isAllWeek = effectiveWorkDays.length === 7;

                    return h(
                      'div',
                      { className: 'pm-studio-pref-groups' },
                      // 1. 开发与代码管理
                      h(
                        'div',
                        { className: 'pm-studio-pref-group', 'data-pref-group': 'coding' },
                        h(
                          'div',
                          { className: 'pm-studio-pref-group-hd' },
                          h('span', null, '开发与代码管理'),
                          h('span', { className: 'pm-studio-pref-group-sub' }, '工位怎么隔离代码、合分支、选模型')
                        ),
                        h(
                          'div',
                          { className: 'pm-studio-pref-list' },
                          ...codingControls.map(renderPrefRow),
                          h(TaskModelPicker, {
                            key: 'taskModel',
                            pmId: leader.id,
                            value: effectiveTaskModel,
                            availableModels,
                            pmModelSelection: leader.pmModelSelection ?? null,
                            onChange: (next) => {
                              props.onSetPref(leader.id, 'taskModel', next);
                              flashPrefSaved('已保存');
                            }
                          })
                        )
                      ),
                      // 2. 上班作息（打通工作日、开工/收工时间与新一轮判定）
                      h(
                        'div',
                        { className: 'pm-studio-pref-group', 'data-pref-group': 'schedule' },
                        h(
                          'div',
                          { className: 'pm-studio-pref-group-hd' },
                          h('span', null, '上班作息'),
                          h(
                            'div',
                            { className: 'pm-studio-pb-seg' },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: `pm-studio-pb-seg-btn${isStandard5 ? ' active' : ''}`,
                                onClick: () =>
                                  applyPatch({ workDays: [1, 2, 3, 4, 5], workStartHour: 9, workEndHour: 18 })
                              },
                              '双休 9-18'
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: `pm-studio-pb-seg-btn${is996 ? ' active' : ''}`,
                                onClick: () =>
                                  applyPatch({ workDays: [1, 2, 3, 4, 5, 6], workStartHour: 9, workEndHour: 21 })
                              },
                              '996 周日休'
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: `pm-studio-pb-seg-btn${isAllWeek ? ' active' : ''}`,
                                onClick: () =>
                                  applyPatch({ workDays: [1, 2, 3, 4, 5, 6, 7], workStartHour: effectiveStartHour, workEndHour: effectiveEndHour })
                              },
                              '全周'
                            )
                          )
                        ),
                        h(
                          'div',
                          { className: 'pm-studio-pref-list' },
                          h(
                            'div',
                            { className: 'pm-studio-pref-row' },
                            h(
                              'div',
                              { className: 'pm-studio-pref-label-col' },
                              h('span', { className: 'pm-studio-pref-name' }, '哪几天上班'),
                              h('span', { className: 'pm-studio-pref-desc' }, '未选中的休息日计时停止，绝不自动收会话')
                            ),
                            h(
                              'div',
                              { className: 'pm-studio-workdays', role: 'group', 'aria-label': '工作日选择' },
                              ...WEEKDAY_ITEMS.map((item) => {
                                const active = effectiveWorkDays.includes(item.day);
                                return h(
                                  'button',
                                  {
                                    key: item.day,
                                    type: 'button',
                                    className: `pm-studio-workday-pill${active ? ' active' : ''}`,
                                    'aria-pressed': active ? 'true' : 'false',
                                    title: active ? `${item.full}：上班（点击设为休息日）` : `${item.full}：休息日（点击设为上班）`,
                                    onClick: () => {
                                      const next = active
                                        ? effectiveWorkDays.filter((d) => d !== item.day)
                                        : [...effectiveWorkDays, item.day].sort((a, b) => a - b);
                                      if (next.length === 0) return;
                                      props.onSetPref(leader.id, 'workDays', next);
                                      flashPrefSaved('已保存');
                                    }
                                  },
                                  item.short
                                );
                              })
                            )
                          ),
                          h(
                            'div',
                            { className: 'pm-studio-pref-row' },
                            h(
                              'div',
                              { className: 'pm-studio-pref-label-col' },
                              h('span', { className: 'pm-studio-pref-name' }, '每天开工 / 收工时间'),
                              h('span', { className: 'pm-studio-pref-desc' }, '下班后 PM 后台换新段；次日开工起算新一轮')
                            ),
                            h(
                              'div',
                              { className: 'pm-studio-workhours' },
                              h(
                                'select',
                                {
                                  className: 'pm-studio-select',
                                  'aria-label': '开工时间',
                                  value: String(effectiveStartHour),
                                  onChange: (ev: { target: { value: string } }) => {
                                    const nextStart = Number(ev.target.value);
                                    const nextEnd = effectiveEndHour > nextStart ? effectiveEndHour : Math.min(24, nextStart + 1);
                                    applyPatch({ workStartHour: nextStart, workEndHour: nextEnd });
                                  }
                                },
                                ...Array.from({ length: 24 }, (_, hr) =>
                                  h('option', { key: hr, value: String(hr) }, formatHourLabel(hr))
                                )
                              ),
                              h('span', { className: 'pm-studio-workhours-sep' }, '～'),
                              h(
                                'select',
                                {
                                  className: 'pm-studio-select',
                                  'aria-label': '收工时间',
                                  value: String(effectiveEndHour),
                                  onChange: (ev: { target: { value: string } }) => {
                                    const nextEnd = Number(ev.target.value);
                                    const nextStart = nextEnd > effectiveStartHour ? effectiveStartHour : Math.max(0, nextEnd - 1);
                                    applyPatch({ workStartHour: nextStart, workEndHour: nextEnd });
                                  }
                                },
                                ...Array.from({ length: 24 }, (_, i) => i + 1).map((hr) =>
                                  h('option', { key: hr, value: String(hr) }, formatHourLabel(hr))
                                )
                              )
                            )
                          ),
                          h(
                            'div',
                            { className: 'pm-studio-pref-schedule-note' },
                            summarizeWorkSchedule(effectiveWorkDays, effectiveStartHour, effectiveEndHour)
                          )
                        )
                      ),
                      // 3. 旧会话下桌与自动归档
                      h(
                        'div',
                        { className: 'pm-studio-pref-group', 'data-pref-group': 'archive' },
                        h(
                          'div',
                          { className: 'pm-studio-pref-group-hd' },
                          h('span', null, '旧会话下桌与自动归档'),
                          h('span', { className: 'pm-studio-pref-group-sub' }, '管工位何时下桌、旧会话何时收进归档')
                        ),
                        h('div', { className: 'pm-studio-pref-list' }, ...archiveControls.map(renderPrefRow))
                      ),
                      // 4. PM 自身行为
                      h(
                        'div',
                        { className: 'pm-studio-pref-group', 'data-pref-group': 'pm' },
                        h(
                          'div',
                          { className: 'pm-studio-pref-group-hd' },
                          h('span', null, 'PM 自身行为'),
                          h('span', { className: 'pm-studio-pref-group-sub' }, '管 PM 怎么接棒、换段、汇报与工具权限')
                        ),
                        h('div', { className: 'pm-studio-pref-list' }, ...pmControls.map(renderPrefRow))
                      )
                    );
                  })()
                : null
            );
          })(),

          // Collapsible historical PM segments (replaces old top chip bar per ADR-0005 / G-03)
          (() => {
            const historyOptions = (leader.pmSessionHistory ?? []).filter((opt) => !opt.current);
            if (historyOptions.length === 0) return null;
            return h(
              'section',
              { className: 'pm-studio-sec', 'data-pm-history-fold': 'true' },
              h(
                'div',
                {
                  className: 'pm-studio-sec-hd',
                  onClick: () => setSections((s) => ({ ...s, history: !s.history }))
                },
                h(
                  'div',
                  { className: 'pm-studio-sec-title' },
                  renderIcon(React, sections.history ? 'chevDown' : 'chevRight', 12),
                  h('span', null, '历史 PM 分段')
                ),
                h('span', { className: 'pm-studio-sec-badge' }, `${historyOptions.length} 段只读留存`)
              ),
              sections.history
                ? h(
                    'div',
                    { className: 'pm-studio-sec-body' },
                    ...historyOptions.map((option) => {
                      const shortId = option.sessionId.replace(/^session-/, '').slice(0, 8);
                      return h(
                        'div',
                        { key: option.sessionId, className: 'pm-studio-digest-item' },
                        h(
                          'span',
                          { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                          option.title?.trim() || `历史分段 · ${shortId}`
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pm-studio-btn sm',
                            disabled: props.busy,
                            onClick: () => props.onSwitchPmSession?.(leader.id, option.sessionId)
                          },
                          '回看此段'
                        )
                      );
                    })
                  )
                : null
            );
          })()
        )
      );
    };

    return h(
      'div',
      { className: 'pm-studio-right' },
      h(
        'div',
        { className: 'pm-studio-wb-head' },
        h(
          'div',
          { className: 'pm-studio-wb-top' },
          h(
            'div',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '7px', fontWeight: 600, fontSize: '13.5px', minWidth: 0 } },
            h('span', {
              style: {
                width: '8px',
                height: '8px',
                borderRadius: '50%',
                background: leader.accent,
                flexShrink: 0
              }
            }),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, leader.name)
          ),
          leader.pmModelLabel
            ? h(
                'span',
                {
                  className: 'pm-studio-sec-badge',
                  title: `PM 驱动模型：${leader.pmModelLabel}`,
                  style: { maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
                },
                leader.pmModelLabel
              )
            : null
        ),
        h(
          'div',
          { className: 'pm-studio-wb-tabs' },
          h(
            'button',
            {
              type: 'button',
              className: `pm-studio-tab${tab === 'chat' ? ' active' : ''}`,
              onClick: () => setTab('chat')
            },
            '对话'
          ),
          h(
            'button',
            {
              type: 'button',
              className: `pm-studio-tab${tab === 'status' ? ' active' : ''}`,
              onClick: () => setTab('status')
            },
            '项目状态'
          )
        )
      ),
      tab === 'chat' ? renderChatTab() : renderStatusTab()
    );
  };
}
