import type {
  OfficeTask,
  PmLeader,
  PmPreferences,
  TaskStatus
} from '../../contracts/office-panel.schema.js';
import { renderIcon, type IconName } from '../icons.js';
import { resolveTaskMergeUiPhase } from '../merge-ui-state.js';
import {
  compareTasksByStableSeatOrder,
  type DismissingReadTaskEntry
} from '../desk-lifecycle.js';
import type { ReactElementLike, ReactRuntime } from '../types.js';
import {
  buildWorktreePaletteMap,
  getWorktreeChipPresentation,
  resolveWorktreePalette,
  type WorktreePaletteMap
} from '../worktree-palette.js';
import {
  DRAWER_FILTERS_COLLAPSE_MAX_WIDTH,
  DRAWER_SEARCH_ICON_MAX_WIDTH
} from '../task-drawer-layout.js';
import {
  clampDrawerExpandedHeight,
  computeDrawerMaxExpandedHeight,
  DRAWER_DEFAULT_EXPANDED_HEIGHT,
  DRAWER_MIN_HEIGHT,
  loadLegacyDrawerHeight,
  saveLegacyDrawerHeight
} from '../studio-ui-state.js';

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
  running: { label: '工作中', iconName: 'activity', color: '#5b8def' },
  queued: { label: '排队中', iconName: 'clock', color: '#fb923c' }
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
  { key: 'running', label: '工作中', iconName: 'activity', color: '#5b8def' },
  { key: 'queued', label: '排队中', iconName: 'clock', color: '#fb923c' }
];

export interface TaskDrawerProps {
  readonly leaders: readonly PmLeader[];
  readonly tasks: readonly OfficeTask[];
  readonly globalPreferences?: PmPreferences;
  readonly worktreePalettes?: WorktreePaletteMap;
  readonly activePmId: string | null;
  readonly drawerExpanded?: boolean;
  readonly drawerExpandedHeight?: number;
  readonly onDrawerLayoutChange?: (next: {
    readonly expanded: boolean;
    readonly expandedHeight: number;
  }) => void;
  readonly markingReadIds?: readonly string[];
  readonly dismissingReadTasks?: Readonly<Record<string, DismissingReadTaskEntry>>;
  readonly retryingTaskIds?: readonly string[];
  readonly actionError?: string | null;
  readonly onDismissActionError?: () => void;
  /** Manual merge request currently in flight for a branch (drives the row pending state). */
  readonly pendingMerge?: { readonly pmId: string; readonly branch: string } | null;
  /** Drawer-level feedback for the last manual merge attempt (in-flight result / delegated / failed). */
  readonly mergeFeedback?: {
    readonly kind: 'info' | 'success' | 'error';
    readonly message: string;
  } | null;
  readonly onDismissMergeFeedback?: () => void;
  readonly onSelectTask: (task: OfficeTask) => void;
  readonly onOpenNativeSession: (sessionId: string) => void;
  readonly onMarkRead: (pmId: string, taskId: string) => void;
  readonly onRetryTask: (taskId: string) => void;
  readonly onFocusMergeBranch: (pmId: string, branch: string) => void;
}

function readViewportHeightFallback(): number | null {
  if (
    typeof window !== 'undefined' &&
    Number.isFinite(window.innerHeight) &&
    window.innerHeight > DRAWER_MIN_HEIGHT
  ) {
    return window.innerHeight;
  }
  return null;
}

export function createTaskDrawer(React: ReactRuntime) {
  const h = React.createElement;

  return function TaskDrawer(props: TaskDrawerProps): ReactElementLike {
    const drawerRef = React.useRef<HTMLDivElement>(null);
    const searchInputRef = React.useRef<HTMLInputElement>(null);
    const searchShellRef = React.useRef<HTMLDivElement>(null);
    const searchIconRef = React.useRef<HTMLButtonElement>(null);
    const filterToggleRef = React.useRef<HTMLButtonElement>(null);
    const filterMenuRef = React.useRef<HTMLDivElement>(null);
    const filterRegionRef = React.useRef<HTMLDivElement>(null);
    const pendingSearchFocusRef = React.useRef<boolean>(false);
    const dragCleanupRef = React.useRef<(() => void) | null>(null);
    const isControlledExpanded = typeof props.drawerExpanded === 'boolean';
    const isControlledHeight = typeof props.drawerExpandedHeight === 'number';
    const [internalExpanded, setInternalExpanded] = React.useState<boolean>(false);
    const [internalLastExpandedHeight, setInternalLastExpandedHeight] = React.useState<number>(() =>
      isControlledHeight ? props.drawerExpandedHeight! : loadLegacyDrawerHeight()
    );
    const [dragHeight, setDragHeight] = React.useState<number | null>(null);
    const [dragging, setDragging] = React.useState<boolean>(false);
    const [containerHeight, setContainerHeight] = React.useState<number | null>(() =>
      readViewportHeightFallback()
    );
    const [scope, setScope] = React.useState<'all' | 'current'>('all');
    const [statusFilter, setStatusFilter] = React.useState<'all' | TaskStatus>('all');
    const [search, setSearch] = React.useState<string>('');
    const [filtersOpen, setFiltersOpen] = React.useState<boolean>(false);
    const [searchOpen, setSearchOpen] = React.useState<boolean>(false);

    const savedExpanded = isControlledExpanded ? props.drawerExpanded! : internalExpanded;
    const savedExpandedHeight = isControlledHeight
      ? props.drawerExpandedHeight!
      : internalLastExpandedHeight;
    const effectiveMaxHeight = computeDrawerMaxExpandedHeight(containerHeight);
    const clampedExpandedHeight = clampDrawerExpandedHeight(savedExpandedHeight, containerHeight);
    const height =
      dragHeight !== null
        ? Math.max(DRAWER_MIN_HEIGHT, Math.min(effectiveMaxHeight, Math.round(dragHeight)))
        : savedExpanded
          ? clampedExpandedHeight
          : DRAWER_MIN_HEIGHT;
    const expanded = dragHeight !== null ? height > DRAWER_MIN_HEIGHT + 14 : savedExpanded;

    React.useEffect(() => {
      return () => {
        dragCleanupRef.current?.();
        dragCleanupRef.current = null;
      };
    }, []);

    // 折叠抽屉时收起所有浮层，避免再次展开时旧浮层突然弹出。
    React.useEffect(() => {
      if (expanded) return;
      setFiltersOpen(false);
      setSearchOpen(false);
    }, [expanded]);

    const measureContainerHeight = (): number | null => {
      const parentH = drawerRef.current?.parentElement?.clientHeight ?? 0;
      if (parentH > DRAWER_MIN_HEIGHT) return parentH;
      return readViewportHeightFallback();
    };

    // 宽度跨过断点（拖拽分栏 / 窗口缩放）时，收起不再适用的浮层，并同步父容器高度以便动态 clamp 展开高度。
    React.useEffect(() => {
      const el = drawerRef.current;
      const syncContainerHeight = () => {
        const nextH = measureContainerHeight();
        setContainerHeight((prev) => (prev === nextH ? prev : nextH));
      };
      syncContainerHeight();

      if (typeof window !== 'undefined') {
        window.addEventListener('resize', syncContainerHeight);
      }
      if (!el || typeof ResizeObserver === 'undefined') {
        return () => {
          if (typeof window !== 'undefined') {
            window.removeEventListener('resize', syncContainerHeight);
          }
        };
      }
      // 抽屉以 left/right 0 贴合左侧工作室容器，容器宽高即抽屉可用区域；
      // 观察持久存在的父容器，拖拽分栏 / 窗口缩放时都能可靠收到回调。
      const observed = el.parentElement ?? el;
      const observer = new ResizeObserver(() => {
        syncContainerHeight();
        // 用浮点宽度与 CSS 容器查询的 used width 对齐，避免 0.x 像素断点带上 JS/CSS 判断不一致。
        const width =
          drawerRef.current?.getBoundingClientRect().width ?? observed.getBoundingClientRect().width;
        if (width > DRAWER_FILTERS_COLLAPSE_MAX_WIDTH) {
          const active = document.activeElement as Node | null;
          const region = filterRegionRef.current;
          setFiltersOpen(false);
          // 拉宽后「筛选」按钮与菜单都会隐藏；若焦点仍在筛选区域内（按钮或菜单项），
          // 交给当前可见的选中筛选标签，避免焦点掉到 body。
          if (region && active && region.contains(active)) {
            drawerRef.current?.querySelector<HTMLButtonElement>('.pm-studio-st-tab.active')?.focus();
          }
        }
        if (width > DRAWER_SEARCH_ICON_MAX_WIDTH) setSearchOpen(false);
      });
      observer.observe(observed);
      return () => {
        observer.disconnect();
        if (typeof window !== 'undefined') {
          window.removeEventListener('resize', syncContainerHeight);
        }
      };
    }, []);

    // 窄屏搜索 icon 展开后聚焦输入框；清空 / Escape 收起后把焦点还给 icon。
    React.useEffect(() => {
      if (searchOpen) {
        const input = searchInputRef.current;
        if (!input) return;
        input.focus();
        try {
          input.setSelectionRange(input.value.length, input.value.length);
        } catch {
          // ignore non-text selection restriction
        }
        return;
      }
      if (!pendingSearchFocusRef.current) return;
      pendingSearchFocusRef.current = false;
      searchIconRef.current?.focus();
    }, [searchOpen]);

    // 筛选菜单打开时聚焦当前选中项，保证键盘用户可直接用方向键切换。
    React.useEffect(() => {
      if (!filtersOpen) return;
      const menu = filterMenuRef.current;
      const target =
        menu?.querySelector<HTMLButtonElement>('.pm-studio-filter-option.active') ??
        menu?.querySelector<HTMLButtonElement>('.pm-studio-filter-option');
      target?.focus();
    }, [filtersOpen]);

    // 点击工具栏筛选区域之外时收起菜单（不抢走目标元素的焦点）。
    React.useEffect(() => {
      if (!filtersOpen) return;
      const onMouseDown = (ev: MouseEvent) => {
        const region = filterRegionRef.current;
        const target = ev.target as Node | null;
        if (region && target && !region.contains(target)) setFiltersOpen(false);
      };
      document.addEventListener('mousedown', onMouseDown);
      return () => document.removeEventListener('mousedown', onMouseDown);
    }, [filtersOpen]);

    const activeLeader = props.leaders.find((l) => l.id === props.activePmId) ?? props.leaders[0] ?? null;
    const worktreePalettes = React.useMemo(
      () => props.worktreePalettes ?? buildWorktreePaletteMap(props.tasks),
      [props.worktreePalettes, props.tasks]
    );

    const commitDrawerLayout = (
      nextExpanded: boolean,
      nextExpandedHeight: number,
      persistLegacyInUncontrolled: boolean
    ) => {
      if (!isControlledExpanded) {
        setInternalExpanded(nextExpanded);
      }
      if (!isControlledHeight) {
        setInternalLastExpandedHeight(nextExpandedHeight);
      }
      if (props.onDrawerLayoutChange) {
        props.onDrawerLayoutChange({
          expanded: nextExpanded,
          expandedHeight: nextExpandedHeight
        });
      } else if (persistLegacyInUncontrolled) {
        saveLegacyDrawerHeight(nextExpandedHeight);
      }
    };

    const toggleExpand = () => {
      if (expanded) {
        commitDrawerLayout(false, savedExpandedHeight, true);
      } else {
        commitDrawerLayout(true, savedExpandedHeight, false);
      }
    };

    const selectScope = (nextScope: 'all' | 'current') => {
      setScope(nextScope);
      if (!expanded) {
        commitDrawerLayout(true, savedExpandedHeight, false);
      }
    };

    const handleDragStart = (ev: MouseEvent) => {
      ev.preventDefault();
      dragCleanupRef.current?.();
      const startY = ev.clientY;
      const startH = height;
      const measuredContainerH = measureContainerHeight();
      const maxH = computeDrawerMaxExpandedHeight(measuredContainerH);
      let latestH = startH;
      let moved = false;
      setDragging(true);
      setDragHeight(startH);

      const onMove = (moveEv: MouseEvent) => {
        const delta = startY - moveEv.clientY;
        if (delta !== 0) moved = true;
        latestH = Math.max(DRAWER_MIN_HEIGHT, Math.min(maxH, Math.round(startH + delta)));
        setDragHeight(latestH);
      };
      const cleanup = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
      };
      const onUp = () => {
        cleanup();
        setDragging(false);
        setDragHeight(null);
        if (!moved) return;
        if (latestH > DRAWER_MIN_HEIGHT + 28) {
          const snapped = clampDrawerExpandedHeight(latestH, measureContainerHeight());
          commitDrawerLayout(true, snapped, true);
        } else {
          commitDrawerLayout(false, savedExpandedHeight, false);
        }
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };

    const activeTasks = props.tasks.filter((task) => task.read !== true);
    const activePmTasks = activeLeader
      ? activeTasks.filter((t) => t.pmId === activeLeader.id)
      : [];
    const visibleTasks = scope === 'current' && activeLeader ? activePmTasks : activeTasks;

    const dismissingMap = props.dismissingReadTasks ?? {};
    const leaderIndexById = new Map(props.leaders.map((l, idx) => [l.id, idx]));

    const counts: Record<'all' | TaskStatus, number> = {
      all: visibleTasks.length,
      error: visibleTasks.filter((t) => t.status === 'error').length,
      confirm: visibleTasks.filter((t) => t.status === 'confirm').length,
      done: visibleTasks.filter((t) => t.status === 'done' && !dismissingMap[t.id]).length,
      running: visibleTasks.filter((t) => t.status === 'running').length,
      queued: visibleTasks.filter((t) => t.status === 'queued').length
    };

    const q = search.trim().toLowerCase();
    const filteredTasks = visibleTasks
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

    const activeFilterLabel = statusFilter === 'all' ? '全部' : STATUS_META[statusFilter].label;
    const activeFilterColor = statusFilter === 'all' ? '#9b9ba8' : STATUS_META[statusFilter].color;
    const activeFilterIcon = statusFilter === 'all' ? null : STATUS_META[statusFilter].iconName;
    const filterToggleLabel =
      statusFilter === 'all' ? '筛选' : `筛选（当前：${activeFilterLabel}，${counts[statusFilter]} 项）`;
    // 默认展开高度 250px 下菜单向下完整容纳于抽屉内；高度低于默认值时改为向上展开，
    // 避免菜单越过抽屉底边被左侧容器裁切。
    const filterMenuOpensUp = height < DRAWER_DEFAULT_EXPANDED_HEIGHT;

    const trimmedSearch = search.trim();
    const trimmedSearchChars = Array.from(trimmedSearch);
    const searchShort = trimmedSearchChars.length > 18
      ? `${trimmedSearchChars.slice(0, 18).join('')}…`
      : trimmedSearch;
    const searchIconTitle = trimmedSearch ? `搜索任务或项目（当前关键词：${searchShort}）` : '搜索任务或项目';
    const searchIconAriaLabel = searchIconTitle;

    // 与 CSS 容器查询共用 task-drawer-layout.ts 的断点；事件发生时实时读取抽屉宽度。
    const isSearchIconLayout = (): boolean => {
      const width = drawerRef.current?.getBoundingClientRect().width ?? 0;
      return width > 0 && width <= DRAWER_SEARCH_ICON_MAX_WIDTH;
    };

    const closeFilters = (restoreFocus: boolean) => {
      setFiltersOpen(false);
      if (restoreFocus) filterToggleRef.current?.focus();
    };

    // 焦点在「筛选」按钮与菜单项之间移动（Tab / Shift+Tab / 方向键）时保持菜单打开；
    // 只有焦点真正离开整个筛选区域才关闭，避免 Shift+Tab 回到按钮后菜单残留。
    const handleFilterRegionBlur = (ev: FocusEvent) => {
      if (!filtersOpen) return;
      const next = ev.relatedTarget as Node | null;
      if (next && filterRegionRef.current?.contains(next)) return;
      setFiltersOpen(false);
    };

    const handleFilterToggleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !filtersOpen) return;
      ev.preventDefault();
      ev.stopPropagation();
      closeFilters(true);
    };

    const selectFilter = (key: 'all' | TaskStatus) => {
      setStatusFilter(key);
      closeFilters(true);
    };

    const handleFilterMenuKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeFilters(true);
        return;
      }
      if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp' && ev.key !== 'Home' && ev.key !== 'End') return;
      const menu = filterMenuRef.current;
      if (!menu) return;
      const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('.pm-studio-filter-option'));
      if (items.length === 0) return;
      ev.preventDefault();
      const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
      let nextIndex = 0;
      if (ev.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
      else if (ev.key === 'ArrowUp') nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
      else if (ev.key === 'End') nextIndex = items.length - 1;
      items[nextIndex]?.focus();
    };

    // IME 组合输入期间 Escape 用于取消候选词，不得清空查询或收起搜索浮层。
    const isImeComposing = (ev: KeyboardEvent): boolean => {
      const nativeEvent = (ev as KeyboardEvent & { readonly nativeEvent?: KeyboardEvent }).nativeEvent ?? ev;
      return nativeEvent.isComposing === true || nativeEvent.keyCode === 229;
    };

    const handleSearchKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      if (isImeComposing(ev)) {
        // IME 取消候选的 Escape 交给输入法处理；仅阻止冒泡，避免宿主全局 Escape 同时响应。
        ev.stopPropagation();
        return;
      }
      if (isSearchIconLayout()) {
        ev.preventDefault();
        ev.stopPropagation();
        setSearch('');
        pendingSearchFocusRef.current = true;
        setSearchOpen(false);
        return;
      }
      if (search) {
        setSearch('');
        searchInputRef.current?.focus();
      }
    };

    // 焦点在搜索框与清空按钮之间移动时保持浮层展开；离开整个搜索区域才收起。
    const handleSearchBlur = (ev: FocusEvent) => {
      const next = ev.relatedTarget as Node | null;
      if (next && searchShellRef.current?.contains(next)) return;
      setSearchOpen(false);
    };

    // 点击搜索框的非输入区域（图标 / 内边距）时聚焦输入框，不让浮动输入框被误收起。
    const handleSearchShellMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Element | null;
      if (!target) return;
      if (target === searchInputRef.current || target.closest('.pm-studio-search-clear')) return;
      ev.preventDefault();
      searchInputRef.current?.focus();
    };

    const clearSearch = () => {
      setSearch('');
      if (isSearchIconLayout()) {
        pendingSearchFocusRef.current = true;
        setSearchOpen(false);
      } else {
        searchInputRef.current?.focus();
      }
    };

    const worktreePeerCounts = React.useMemo(() => {
      const counts = new Map<string, number>();
      for (const t of props.tasks) {
        if (t.read || !t.worktree?.branch) continue;
        const key = `${t.pmId}\0${t.worktree.branch}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return counts;
    }, [props.tasks]);

    const countWorktreePeers = (pmId: string, branch: string): number =>
      worktreePeerCounts.get(`${pmId}\0${branch}`) ?? 0;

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
              h('span', { className: 'pm-studio-scope-cnt' }, String(activeTasks.length))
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
              {
                className: 'pm-studio-drawer-toolbar',
                'data-search-open': searchOpen ? 'true' : 'false'
              },
              h(
                'div',
                { className: 'pm-studio-drawer-filters', ref: filterRegionRef },
                h(
                  'button',
                  {
                    type: 'button',
                    ref: filterToggleRef,
                    className: `pm-studio-filter-toggle${filtersOpen ? ' open' : ''}${
                      statusFilter !== 'all' ? ' active' : ''
                    }`,
                    title: filterToggleLabel,
                    'aria-label': filterToggleLabel,
                    'aria-haspopup': 'menu',
                    'aria-expanded': filtersOpen ? 'true' : 'false',
                    'aria-controls': 'pm-studio-filter-menu',
                    onKeyDown: handleFilterToggleKeyDown,
                    onBlur: handleFilterRegionBlur,
                    onClick: () => setFiltersOpen((open) => !open)
                  },
                  renderIcon(React, 'filter', 12),
                  h('span', { className: 'pm-studio-filter-toggle-label' }, '筛选'),
                  activeFilterIcon
                    ? h(
                        'span',
                        { className: 'pm-studio-filter-toggle-chip' },
                        renderIcon(React, activeFilterIcon, 11, activeFilterColor),
                        h('span', { className: 'pm-studio-filter-toggle-chip-name' }, activeFilterLabel),
                        h(
                          'span',
                          { className: 'pm-studio-filter-toggle-chip-cnt' },
                          String(counts[statusFilter])
                        )
                      )
                    : null
                ),
                h(
                  'div',
                  { className: 'pm-studio-drawer-filter-tabs' },
                  ...FILTER_DEFS.map((item) =>
                    h(
                      'button',
                      {
                        key: item.key,
                        type: 'button',
                        className: `pm-studio-st-tab${statusFilter === item.key ? ' active' : ''}`,
                        'aria-pressed': statusFilter === item.key ? 'true' : 'false',
                        onClick: () => setStatusFilter(item.key)
                      },
                      item.iconName ? renderIcon(React, item.iconName, 12, item.color) : null,
                      h('span', null, item.label),
                      h('span', { className: 'pm-studio-st-cnt' }, String(counts[item.key]))
                    )
                  )
                ),
                filtersOpen
                  ? h(
                      'div',
                      {
                        className: `pm-studio-filter-menu${filterMenuOpensUp ? ' open-up' : ''}`,
                        id: 'pm-studio-filter-menu',
                        role: 'menu',
                        'aria-label': '按状态筛选',
                        ref: filterMenuRef,
                        onKeyDown: handleFilterMenuKeyDown
                      },
                      ...FILTER_DEFS.map((item) =>
                        h(
                          'button',
                          {
                            key: item.key,
                            type: 'button',
                            role: 'menuitemradio',
                            'aria-checked': statusFilter === item.key ? 'true' : 'false',
                            tabIndex: statusFilter === item.key ? 0 : -1,
                            className: `pm-studio-filter-option${statusFilter === item.key ? ' active' : ''}`,
                            onClick: () => selectFilter(item.key),
                            onBlur: handleFilterRegionBlur
                          },
                          item.iconName
                            ? renderIcon(React, item.iconName, 12, item.color)
                            : h('span', {
                                className: 'pm-studio-filter-option-icon-spacer',
                                'aria-hidden': 'true'
                              }),
                          h('span', { className: 'pm-studio-filter-option-label' }, item.label),
                          h('span', { className: 'pm-studio-st-cnt' }, String(counts[item.key])),
                          h(
                            'span',
                            { className: 'pm-studio-filter-option-check', 'aria-hidden': 'true' },
                            statusFilter === item.key ? renderIcon(React, 'check', 11, '#9bb8ff') : null
                          )
                        )
                      )
                    )
                  : null
              ),
              h(
                'div',
                { className: 'pm-studio-search-area' },
                h(
                  'div',
                  {
                    className: 'pm-studio-search',
                    role: 'search',
                    ref: searchShellRef,
                    onMouseDown: handleSearchShellMouseDown,
                    onKeyDown: handleSearchKeyDown
                  },
                  renderIcon(React, 'search', 12, '#686876'),
                  h('input', {
                    id: 'pm-studio-task-search-input',
                    ref: searchInputRef,
                    type: 'text',
                    value: search,
                    placeholder: '搜索任务或项目...',
                    'aria-label': '搜索任务或项目',
                    autoComplete: 'off',
                    spellCheck: false,
                    onChange: (ev: { target: { value: string } }) => setSearch(ev.target.value),
                    onBlur: handleSearchBlur
                  }),
                  search
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'pm-studio-search-clear',
                          title: '清空搜索',
                          'aria-label': '清空搜索',
                          onMouseDown: (ev: MouseEvent) => ev.preventDefault(),
                          onBlur: handleSearchBlur,
                          onClick: clearSearch
                        },
                        renderIcon(React, 'close', 11)
                      )
                    : null
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    ref: searchIconRef,
                    className: `pm-studio-search-icon${trimmedSearch ? ' active' : ''}`,
                    title: searchIconTitle,
                    'aria-label': searchIconAriaLabel,
                    'aria-expanded': searchOpen ? 'true' : 'false',
                    'aria-controls': 'pm-studio-task-search-input',
                    onClick: () => setSearchOpen(true)
                  },
                  renderIcon(React, 'search', 13),
                  trimmedSearch
                    ? h('span', { className: 'pm-studio-search-icon-dot', 'aria-hidden': 'true' })
                    : null
                )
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
            props.mergeFeedback
              ? h(
                  'div',
                  {
                    className: `pm-studio-drawer-error ${props.mergeFeedback.kind}`,
                    role: props.mergeFeedback.kind === 'error' ? 'alert' : 'status',
                    'data-pm-merge-feedback': props.mergeFeedback.kind
                  },
                  h(
                    'span',
                    { className: 'pm-studio-drawer-error-text' },
                    renderIcon(
                      React,
                      props.mergeFeedback.kind === 'error'
                        ? 'alert'
                        : props.mergeFeedback.kind === 'success'
                          ? 'checkCircle'
                          : 'gitMerge',
                      12,
                      props.mergeFeedback.kind === 'error'
                        ? '#f87171'
                        : props.mergeFeedback.kind === 'success'
                          ? '#34d399'
                          : '#a78bfa'
                    ),
                    h('span', null, props.mergeFeedback.message)
                  ),
                  props.onDismissMergeFeedback
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'pm-studio-drawer-error-close',
                          title: '关闭提示',
                          onClick: (ev: MouseEvent) => {
                            ev.stopPropagation();
                            props.onDismissMergeFeedback?.();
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
                          : task.status === 'done' && !task.read
                            ? ' ok'
                            : '';
                    const detailText = task.errorMsg || task.question || task.progress;
                    const wtPal = task.worktree
                      ? resolveWorktreePalette(worktreePalettes, task.pmId, task.worktree.branch)
                      : null;
                    const peers = task.worktree ? countWorktreePeers(task.pmId, task.worktree.branch) : 0;
                    const wtChip =
                      task.worktree && wtPal ? getWorktreeChipPresentation(wtPal, task.worktree) : null;
                    const wtChipClass = wtChip?.className ?? '';
                    const wtInlineStyle = wtChip?.style;

                    const hasActiveChildren =
                      task.status === 'running' &&
                      (task.subagents > 0 ||
                        (task.childActivity?.activeSubagents ?? 0) > 0 ||
                        (task.childActivity?.activeJobs ?? 0) > 0 ||
                        Boolean(task.childActivity?.awaitingParentWake));
                    const isDismissing = Boolean(dismissingMap[task.id]);
                    const isMarkingRead = Boolean(props.markingReadIds?.includes(task.id));
                    const mergeUiPhase = resolveTaskMergeUiPhase(task, leader, props.globalPreferences);
                    const mergeClosure = task.worktree
                      ? leader?.readyWorktrees?.find((card) => card.branch === task.worktree?.branch)?.mergeClosure
                      : undefined;
                    const isMergePending =
                      props.pendingMerge?.pmId === task.pmId && props.pendingMerge?.branch === task.worktree?.branch;
                    const effectiveDetailClass = isDismissing ? '' : detailClass;
                    const effectiveDetailText = isDismissing ? '已读，即将离开工位...' : detailText;

                    return h(
                      'div',
                      {
                        key: task.id,
                        'data-task-id': task.id,
                        'data-task-status': task.status,
                        'data-child-running': hasActiveChildren ? 'true' : 'false',
                        'data-seat-order': task.seatOrder !== undefined ? String(task.seatOrder) : '',
                        'data-dismissing': isDismissing ? 'true' : 'false',
                        className: `pm-studio-task-row${
                          isDismissing
                            ? ' row-dismissing'
                            : task.status === 'done' && !task.read
                              ? ' row-done'
                              : ''
                        }`,
                        onClick: () => {
                          if (!isDismissing && task.status !== 'queued') props.onSelectTask(task);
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
                          task.truncation?.truncated
                            ? h(
                                'span',
                                {
                                  className: `pm-studio-trunc-chip${task.truncation.phase === 'continuing' ? ' continuing' : ''}`,
                                  'data-truncation-phase': task.truncation.phase,
                                  title:
                                    task.truncation.phase === 'continuing'
                                      ? `输出达到 token 上限，正在自动续写（第 ${task.truncation.continuationCount}/${task.truncation.maxContinuations} 次）`
                                      : `输出达到 token 上限被截断（已自动续写 ${task.truncation.continuationCount}/${task.truncation.maxContinuations} 次）`
                                },
                                task.truncation.phase === 'continuing'
                                  ? `自动续写 ${task.truncation.continuationCount}/${task.truncation.maxContinuations}`
                                  : '输出截断'
                              )
                            : null,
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
                            : task.status === 'queued'
                              ? h(
                                  'span',
                                  {
                                    className: 'pm-studio-doc-chip',
                                    title: '已达到项目并发上限，有空席后自动拉起'
                                  },
                                  renderIcon(React, 'clock', 10, '#fb923c'),
                                  h('span', null, `排队 #${task.queuePosition ?? 1}`)
                                )
                              : task.kind === 'qa'
                              ? h(
                                  'span',
                                  {
                                    className: 'pm-studio-qa-chip',
                                    title: '桌旁只读调研助手（可在工作台转入工位）'
                                  },
                                  renderIcon(React, 'message', 10, '#38bdf8'),
                                  h('span', null, '只读调研')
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
                        task.subagents > 0 || (task.childActivity?.activeJobs ?? 0) > 0
                          ? h(
                              'span',
                              {
                                className: 'pm-studio-sub-pill',
                                title:
                                  (task.childActivity?.pausedSubagents ?? 0) > 0
                                    ? `${task.subagents} 个子 Agent 运行中（含待确认）`
                                    : task.subagents > 0 && (task.childActivity?.activeJobs ?? 0) > 0
                                      ? `${task.subagents} 个子 Agent 与 ${task.childActivity?.activeJobs ?? 0} 个后台任务运行中`
                                      : task.subagents > 0
                                        ? `${task.subagents} 个子 Agent 运行中`
                                        : `${task.childActivity?.activeJobs ?? 0} 个后台任务运行中`
                              },
                              renderIcon(React, 'layers', 11, '#a5b4fc'),
                              h(
                                'span',
                                null,
                                task.subagents > 0
                                  ? `${task.subagents} 子任务`
                                  : `${task.childActivity?.activeJobs ?? 0} 后台`
                              )
                            )
                          : null,
                        task.status === 'error' && !props.retryingTaskIds?.includes(task.id)
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-row-btn danger',
                                'data-pm-task-retry-btn': 'true',
                                disabled: Boolean(props.retryingTaskIds?.includes(task.id)),
                                onClick: (ev: MouseEvent) => {
                                  ev.stopPropagation();
                                  props.onRetryTask(task.id);
                                }
                              },
                              renderIcon(React, 'refresh', 11, '#fca5a5'),
                              h('span', null, task.truncation?.truncated ? '继续输出' : '重试')
                            )
                          : null,
                        mergeUiPhase === 'manual_merge' && task.worktree
                          ? h(
                              React.Fragment,
                              null,
                              mergeClosure?.state === 'agent_working'
                                ? h(
                                    'span',
                                    {
                                      className: 'pm-studio-row-status merging',
                                      'data-pm-merge-closure': 'agent_working',
                                      title: `agent 自主收口中（第 ${mergeClosure.attempts} 次）：${mergeClosure.blocker}`
                                    },
                                    renderIcon(React, 'gitMerge', 11, '#a78bfa'),
                                    h('span', null, 'agent 收口中…')
                                  )
                                : h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'pm-studio-row-btn read-btn',
                                      disabled: isMergePending,
                                      'aria-busy': isMergePending ? 'true' : undefined,
                                      'data-pm-merge-go': 'true',
                                      onClick: (ev: MouseEvent) => {
                                        ev.stopPropagation();
                                        props.onFocusMergeBranch(task.pmId, task.worktree!.branch);
                                      }
                                    },
                                    renderIcon(React, 'gitMerge', 12, '#34d399'),
                                    h('span', null, isMergePending ? '合并中…' : '去合并')
                                  ),
                              mergeClosure?.state === 'needs_human'
                                ? h(
                                    'span',
                                    {
                                      className: 'pm-studio-row-status warn',
                                      'data-pm-merge-closure': 'needs_human',
                                      title: `需人工决策：${mergeClosure.reason ?? mergeClosure.blocker}`
                                    },
                                    renderIcon(React, 'alert', 11, '#facc15'),
                                    h('span', null, '需人工决策')
                                  )
                                : null,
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
                          : mergeUiPhase === 'auto_merging'
                            ? h(
                                React.Fragment,
                                null,
                                h(
                                  'span',
                                  {
                                    className: 'pm-studio-row-status merging',
                                    'data-pm-auto-merging': 'true',
                                    title: '已开启自动合并，正在执行预检与自动合并'
                                  },
                                  renderIcon(React, 'gitMerge', 11, '#a78bfa'),
                                  h('span', null, '自动合并中…')
                                ),
                                h(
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
                              )
                            : task.status === 'done' && !task.read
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
