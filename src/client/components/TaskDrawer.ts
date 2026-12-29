import type {
  OfficeTask,
  PmLeader,
  TaskStatus
} from '../../contracts/office-panel.schema.js';
import { renderIcon, type IconName } from '../icons.js';
import {
  compareTasksByStableSeatOrder,
  type DismissingReadTaskEntry
} from '../desk-lifecycle.js';
import type { ReactElementLike, ReactRuntime } from '../types.js';

const DRAWER_MIN = 44;
const DRAWER_DEFAULT_OPEN = 250;
const DRAWER_FALLBACK_MAX = 480;
const STORAGE_KEY_HEIGHT = 'dsh-pixel-pm-drawer-height';
const SCOPE_WORKSPACE_MAX_CHARS = 10;
const SCOPE_WORKSPACE_TRUNCATION_MARKS = /[~…]+$/u;

/**
 * 作用域胶囊专用紧凑工作区名：最多保留 10 个可见字符（含末尾省略号）。
 * 先剥离全局短名已有的 `~` / `…`，避免二次截断出现重复省略标记；
 * 完整工作区名仍由按钮原生 title 悬浮提示保留。
 */
function formatScopeWorkspaceName(shortName: string, fullName: string): string {
  const short = shortName.trim().replace(SCOPE_WORKSPACE_TRUNCATION_MARKS, '').trim();
  const source = short || fullName.trim();
  const chars = Array.from(source);
  if (chars.length <= SCOPE_WORKSPACE_MAX_CHARS) return source;
  return `${chars.slice(0, SCOPE_WORKSPACE_MAX_CHARS - 1).join('')}…`;
}

const STATUS_META: Record<
  TaskStatus,
  { readonly label: string; readonly iconName: IconName; readonly color: string }
> = {
  error: { label: '报错', iconName: 'alert', color: '#f87171' },
  confirm: { label: '待确认', iconName: 'help', color: '#facc15' },
  done: { label: '刚完成', iconName: 'checkCircle', color: '#34d399' },
  running: { label: '工作中', iconName: 'activity', color: '#5b8def' }
};

const FILTER_DEFS: readonly {
  readonly key: 'all' | TaskStatus;
  readonly label: string;
  readonly iconName: IconName | null;
  readonly color: string;
}[] = [
  { key: 'all', label: '全部', iconName: null, color: '#9b9ba8' },
  { key: 'error', label: '报错', iconName: 'alert', color: '#f87171' },
  { key: 'confirm', label: '待确认', iconName: 'help', color: '#facc15' },
  { key: 'done', label: '刚完成', iconName: 'checkCircle', color: '#34d399' },
  { key: 'running', label: '工作中', iconName: 'activity', color: '#5b8def' }
];

const WT_PALETTES: readonly { readonly body: string; readonly badge: string }[] = [
  { body: '#24414f', badge: '#38bdf8' },
  { body: '#352b4f', badge: '#a78bfa' },
  { body: '#1e4037', badge: '#34d399' },
  { body: '#4a3a22', badge: '#fbbf24' }
];

function getWorktreePalette(branch: string): { readonly body: string; readonly badge: string } {
  let h = 0;
  for (let i = 0; i < branch.length; i++) {
    h = (h * 33 + branch.charCodeAt(i)) >>> 0;
  }
  return WT_PALETTES[h % WT_PALETTES.length] ?? WT_PALETTES[0]!;
}

export interface TaskDrawerProps {
  readonly leaders: readonly PmLeader[];
  readonly tasks: readonly OfficeTask[];
  readonly activePmId: string | null;
  readonly markingReadIds?: readonly string[];
  readonly dismissingReadTasks?: Readonly<Record<string, DismissingReadTaskEntry>>;
  readonly actionError?: string | null;
  readonly onDismissActionError?: () => void;
  readonly onSelectTask: (task: OfficeTask) => void;
  readonly onOpenNativeSession: (sessionId: string) => void;
  readonly onMarkRead: (pmId: string, taskId: string) => void;
  readonly onRetryTask: (taskId: string) => void;
  readonly onFocusMergeBranch: (pmId: string, branch: string) => void;
}

function loadSavedHeight(): number {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HEIGHT);
    const val = raw ? Number(raw) : NaN;
    if (Number.isFinite(val) && val >= 120 && val <= 900) return val;
  } catch {
    // ignore storage restriction
  }
  return DRAWER_DEFAULT_OPEN;
}

export function createTaskDrawer(React: ReactRuntime) {
  const h = React.createElement;

  return function TaskDrawer(props: TaskDrawerProps): ReactElementLike {
    const drawerRef = React.useRef<HTMLDivElement>(null);
    const searchInputRef = React.useRef<HTMLInputElement>(null);
    const [height, setHeight] = React.useState<number>(DRAWER_MIN);
    const [lastExpandedHeight, setLastExpandedHeight] = React.useState<number>(() => loadSavedHeight());
    const [dragging, setDragging] = React.useState<boolean>(false);
    const [scope, setScope] = React.useState<'all' | 'current'>('all');
    const [statusFilter, setStatusFilter] = React.useState<'all' | TaskStatus>('all');
    const [search, setSearch] = React.useState<string>('');

    const expanded = height > DRAWER_MIN + 14;
    const activeLeader = props.leaders.find((l) => l.id === props.activePmId) ?? props.leaders[0] ?? null;

    const getMaxHeight = (): number => {
      const parentH = drawerRef.current?.parentElement?.clientHeight ?? 0;
      if (parentH > 120) {
        return Math.max(180, Math.round((parentH - DRAWER_MIN) * 0.85));
      }
      return DRAWER_FALLBACK_MAX;
    };

    const clampExpanded = (nextH: number): number => {
      return Math.max(120, Math.min(getMaxHeight(), Math.round(nextH)));
    };

    const persistExpanded = (nextH: number) => {
      const clamped = clampExpanded(nextH);
      setLastExpandedHeight(clamped);
      try {
        localStorage.setItem(STORAGE_KEY_HEIGHT, String(clamped));
      } catch {
        // ignore
      }
    };

    const toggleExpand = () => {
      if (expanded) {
        persistExpanded(height);
        setHeight(DRAWER_MIN);
      } else {
        setHeight(clampExpanded(lastExpandedHeight));
      }
    };

    const selectScope = (nextScope: 'all' | 'current') => {
      setScope(nextScope);
      if (!expanded) {
        setHeight(clampExpanded(lastExpandedHeight));
      }
    };

    const handleDragStart = (ev: MouseEvent) => {
      ev.preventDefault();
      const startY = ev.clientY;
      const startH = height;
      const maxH = getMaxHeight();
      let latestH = startH;
      setDragging(true);

      const onMove = (moveEv: MouseEvent) => {
        const delta = startY - moveEv.clientY;
        latestH = Math.max(DRAWER_MIN, Math.min(maxH, Math.round(startH + delta)));
        setHeight(latestH);
      };
      const onUp = () => {
        setDragging(false);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (latestH > DRAWER_MIN + 28) {
          persistExpanded(latestH);
        } else {
          setHeight(DRAWER_MIN);
        }
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };

    const activePmTasks = activeLeader
      ? props.tasks.filter((t) => t.pmId === activeLeader.id)
      : [];
    const scopedTasks = scope === 'current' && activeLeader ? activePmTasks : props.tasks;

    const dismissingMap = props.dismissingReadTasks ?? {};
    const leaderIndexById = new Map(props.leaders.map((l, idx) => [l.id, idx]));

    const counts: Record<'all' | TaskStatus, number> = {
      all: scopedTasks.length,
      error: scopedTasks.filter((t) => t.status === 'error').length,
      confirm: scopedTasks.filter((t) => t.status === 'confirm').length,
      done: scopedTasks.filter((t) => t.status === 'done' && !dismissingMap[t.id]).length,
      running: scopedTasks.filter((t) => t.status === 'running').length
    };

    const q = search.trim().toLowerCase();
    const filteredTasks = scopedTasks
      .filter((t) => statusFilter === 'all' || t.status === statusFilter)
      .filter((t) => {
        if (!q) return true;
        const leader = props.leaders.find((l) => l.id === t.pmId);
        const haystack = [
          t.title,
          t.progress,
          t.question ?? '',
          t.errorMsg ?? '',
          t.worktree?.branch ?? '',
          leader?.name ?? '',
          leader?.short ?? ''
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      })
      .sort((a, b) => compareTasksByStableSeatOrder(a, b, leaderIndexById));

    const countWorktreePeers = (pmId: string, branch: string): number =>
      props.tasks.filter((t) => t.pmId === pmId && t.worktree?.branch === branch).length;

    return h(
      'div',
      {
        ref: drawerRef,
        className: `pm-studio-drawer${expanded ? '' : ' collapsed'}${dragging ? ' dragging' : ''}`,
        style: { height: `${height}px` }
      },
      h('div', {
        className: 'pm-studio-drawer-drag',
        title: '向上拖动自由调整任务抽屉高度',
        onMouseDown: handleDragStart
      }),
      h(
        'div',
        {
          className: 'pm-studio-drawer-head',
          onClick: toggleExpand
        },
        h(
          'div',
          { className: 'pm-studio-drawer-head-left' },
          h(
            'div',
            {
              className: 'pm-studio-scope-switch',
              onClick: (ev: MouseEvent) => ev.stopPropagation()
            },
            h(
              'button',
              {
                type: 'button',
                className: `pm-studio-scope-btn${scope === 'all' ? ' active' : ''}`,
                onClick: () => selectScope('all')
              },
              h('span', null, '全部项目'),
              h('span', { className: 'pm-studio-scope-cnt' }, String(props.tasks.length))
            ),
            h(
              'button',
              {
                type: 'button',
                className: `pm-studio-scope-btn${scope === 'current' ? ' active' : ''}`,
                title: activeLeader ? activeLeader.name : '当前项目',
                onClick: () => selectScope('current')
              },
              activeLeader
                ? h('span', {
                    className: 'pm-studio-dot',
                    style: { background: activeLeader.accent }
                  })
                : null,
              h(
                'span',
                { className: 'pm-studio-scope-label' },
                activeLeader ? '当前 · ' : '当前项目',
                activeLeader
                  ? h(
                      'span',
                      { className: 'pm-studio-scope-name' },
                      formatScopeWorkspaceName(activeLeader.short, activeLeader.name)
                    )
                  : null
              ),
              h('span', { className: 'pm-studio-scope-cnt' }, String(activePmTasks.length))
            )
          )
        ),
        h(
          'div',
          {
            className: 'pm-studio-drawer-head-right',
            onClick: (ev: MouseEvent) => ev.stopPropagation()
          },
          h(
            'button',
            {
              type: 'button',
              className: 'pm-studio-drawer-action-btn',
              onClick: toggleExpand
            },
            renderIcon(React, expanded ? 'chevDown' : 'chevUp', 13),
            h('span', null, expanded ? '收起' : '展开')
          )
        )
      ),
      expanded
        ? h(
            React.Fragment,
            null,
            h(
              'div',
              { className: 'pm-studio-drawer-toolbar' },
              h(
                'div',
                { className: 'pm-studio-drawer-filters' },
                ...FILTER_DEFS.map((item) =>
                  h(
                    'button',
                    {
                      key: item.key,
                      type: 'button',
                      className: `pm-studio-st-tab${statusFilter === item.key ? ' active' : ''}`,
                      onClick: () => setStatusFilter(item.key)
                    },
                    item.iconName ? renderIcon(React, item.iconName, 12, item.color) : null,
                    h('span', null, item.label),
                    h('span', { className: 'pm-studio-st-cnt' }, String(counts[item.key]))
                  )
                )
              ),
              h(
                'div',
                { className: 'pm-studio-search' },
                renderIcon(React, 'search', 12, '#686876'),
                h('input', {
                  ref: searchInputRef,
                  type: 'text',
                  value: search,
                  placeholder: '搜索任务或项目...',
                  onChange: (ev: { target: { value: string } }) => setSearch(ev.target.value),
                  onKeyDown: (ev: KeyboardEvent) => {
                    if (ev.key === 'Escape' && search) {
                      setSearch('');
                    }
                  }
                }),
                search
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'pm-studio-search-clear',
                        title: '清空搜索',
                        onClick: () => {
                          setSearch('');
                          searchInputRef.current?.focus();
                        }
                      },
                      renderIcon(React, 'close', 11)
                    )
                  : null
              )
            ),
            props.actionError
              ? h(
                  'div',
                  { className: 'pm-studio-drawer-error', role: 'alert' },
                  h(
                    'span',
                    { className: 'pm-studio-drawer-error-text' },
                    renderIcon(React, 'alert', 12, '#f87171'),
                    h('span', null, props.actionError)
                  ),
                  props.onDismissActionError
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'pm-studio-drawer-error-close',
                          title: '关闭提示',
                          onClick: (ev: MouseEvent) => {
                            ev.stopPropagation();
                            props.onDismissActionError?.();
                          }
                        },
                        renderIcon(React, 'close', 11)
                      )
                    : null
                )
              : null,
            h(
              'div',
              { className: 'pm-studio-drawer-col-head' },
              h(
                'div',
                { className: 'pm-studio-drawer-col-left' },
                h('span', { style: { width: '18px', textAlign: 'center', flexShrink: 0 } }, '态'),
                h('span', { style: { width: '96px', flexShrink: 0 } }, '工作区'),
                h('span', null, '任务与进展')
              ),
              h('span', null, '操作')
            ),
            h(
              'div',
              { className: 'pm-studio-drawer-body' },
              filteredTasks.length === 0
                ? h(
                    'div',
                    { className: 'pm-studio-drawer-empty' },
                    '没有符合当前筛选条件的任务'
                  )
                : filteredTasks.map((task) => {
                    const leader = props.leaders.find((l) => l.id === task.pmId);
                    const sm = STATUS_META[task.status];
                    const detailClass =
                      task.status === 'error'
                        ? ' err'
                        : task.status === 'confirm'
                          ? ' warn'
                          : task.status === 'done'
                            ? ' ok'
                            : '';
                    const detailText = task.errorMsg || task.question || task.progress;
                    const wtPal = task.worktree ? getWorktreePalette(task.worktree.branch) : null;
                    const peers = task.worktree ? countWorktreePeers(task.pmId, task.worktree.branch) : 0;
                    const wtChipClass = task.worktree
                      ? `pm-studio-drawer-wt-chip${
                          task.worktree.conflicts
                            ? ' conflict'
                            : task.worktree.waitingMerge
                              ? ' merge'
                              : ''
                        }`
                      : '';
                    const wtInlineStyle =
                      task.worktree && !task.worktree.conflicts && !task.worktree.waitingMerge && wtPal
                        ? {
                            borderColor: `${wtPal.badge}55`,
                            color: wtPal.badge,
                            background: `${wtPal.body}88`
                          }
                        : undefined;

                    const isDismissing = Boolean(dismissingMap[task.id]);
                    const isMarkingRead = Boolean(props.markingReadIds?.includes(task.id));
                    const effectiveDetailClass = isDismissing ? '' : detailClass;
                    const effectiveDetailText = isDismissing ? '已读，即将离开工位...' : detailText;

                    return h(
                      'div',
                      {
                        key: task.id,
                        'data-task-id': task.id,
                        'data-seat-order': task.seatOrder !== undefined ? String(task.seatOrder) : '',
                        'data-dismissing': isDismissing ? 'true' : 'false',
                        className: `pm-studio-task-row${
                          isDismissing ? ' row-dismissing' : task.status === 'done' ? ' row-done' : ''
                        }`,
                        onClick: () => {
                          if (!isDismissing) props.onSelectTask(task);
                        }
                      },
                      h(
                        'div',
                        { className: 'pm-studio-tl-left' },
                        h(
                          'span',
                          {
                            className: 'pm-studio-tl-status',
                            title: isDismissing ? '已读退场中' : sm.label
                          },
                          isDismissing
                            ? renderIcon(React, 'check', 14, '#6b7280')
                            : renderIcon(React, sm.iconName, 14, sm.color)
                        ),
                        h(
                          'span',
                          { className: 'pm-studio-tl-pm', title: leader?.name ?? '' },
                          h('span', {
                            className: 'pm-studio-dot',
                            style: { background: leader?.accent ?? '#5b8def' }
                          }),
                          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, leader?.short ?? '')
                        ),
                        h(
                          'div',
                          { className: 'pm-studio-tl-text' },
                          h('span', { className: 'pm-studio-tl-title' }, task.title),
                          task.worktree
                            ? h(
                                'span',
                                {
                                  className: wtChipClass,
                                  style: wtInlineStyle,
                                  title: peers > 1 ? `${peers} 个会话共享同一 Worktree` : '独立 Git Worktree'
                                },
                                renderIcon(React, 'branch', 10),
                                h('span', null, task.worktree.branch)
                              )
                            : h(
                                'span',
                                {
                                  className: 'pm-studio-doc-chip',
                                  title: '主工作区运行（未开独立 Worktree）'
                                },
                                renderIcon(React, 'folder', 10),
                                h('span', null, '主工作区')
                              ),
                          h('span', { className: `pm-studio-tl-detail${effectiveDetailClass}` }, effectiveDetailText)
                        )
                      ),
                      h(
                        'div',
                        {
                          className: 'pm-studio-tl-right',
                          onClick: (ev: MouseEvent) => ev.stopPropagation()
                        },
                        task.subagents > 0
                          ? h(
                              'span',
                              {
                                className: 'pm-studio-sub-pill',
                                title: `已派生 ${task.subagents} 个子 Agent`
                              },
                              renderIcon(React, 'layers', 11, '#a5b4fc'),
                              h('span', null, String(task.subagents))
                            )
                          : null,
                        task.status === 'error'
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-row-btn danger',
                                onClick: (ev: MouseEvent) => {
                                  ev.stopPropagation();
                                  props.onRetryTask(task.id);
                                }
                              },
                              renderIcon(React, 'refresh', 11, '#fca5a5'),
                              h('span', null, '重试')
                            )
                          : null,
                        task.status === 'done' && task.worktree
                          ? h(
                              React.Fragment,
                              null,
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'pm-studio-row-btn read-btn',
                                  onClick: (ev: MouseEvent) => {
                                    ev.stopPropagation();
                                    props.onFocusMergeBranch(task.pmId, task.worktree!.branch);
                                  }
                                },
                                renderIcon(React, 'gitMerge', 12, '#34d399'),
                                h('span', null, '去合并')
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'pm-studio-row-btn',
                                  disabled: isMarkingRead || isDismissing,
                                  title: '收起已完成任务，分支仍保留在 PM 对话中待你决定合并',
                                  onClick: (ev: MouseEvent) => {
                                    ev.stopPropagation();
                                    if (!isDismissing) props.onMarkRead(task.pmId, task.id);
                                  }
                                },
                                renderIcon(React, 'check', 11, '#9b9ba8'),
                                h('span', null, isDismissing ? '已读中' : '已读')
                              )
                            )
                          : task.status === 'done'
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  className: isDismissing ? 'pm-studio-row-btn' : 'pm-studio-row-btn read-btn',
                                  disabled: isMarkingRead || isDismissing,
                                  onClick: (ev: MouseEvent) => {
                                    ev.stopPropagation();
                                    if (!isDismissing) props.onMarkRead(task.pmId, task.id);
                                  }
                                },
                                renderIcon(React, 'check', 12, isDismissing ? '#9b9ba8' : '#34d399'),
                                h('span', null, isDismissing ? '已读中' : '已读')
                              )
                            : null,
                        task.sessionId
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-row-btn',
                                title: '切回原生全宽 DSH 会话',
                                onClick: (ev: MouseEvent) => {
                                  ev.stopPropagation();
                                  props.onOpenNativeSession(task.sessionId!);
                                }
                              },
                              renderIcon(React, 'external', 11),
                              h('span', null, '全屏')
                            )
                          : null
                      )
                    );
                  })
            )
          )
        : null
    );
  };
}
