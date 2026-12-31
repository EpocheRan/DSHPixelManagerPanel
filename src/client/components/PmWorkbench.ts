import type {
  AvailableModelOption,
  DeliverablePreviewResponse,
  LeaderColdDataResponse,
  OfficeTask,
  PendingNoteTarget,
  PmAutoFeedbackEvent,
  PmDeliverableItem,
  PmLeader,
  PmPreferences,
  TaskModelPreference,
  UnboundArchiveSummary
} from '../../contracts/office-panel.schema.js';
import { fetchLeaderColdData, SSE_RETRY_STATUS_MESSAGE, type DeliverableOpenApiResponse } from '../api.js';
import { renderIcon, type IconName } from '../icons.js';
import { getLeaderStandingQuickQas } from '../task-synthesis.js';
import {
  loadStudioUiState,
  setPmHistorySegmentBannerDismissed,
  subscribeStudioUiState
} from '../studio-ui-state.js';
import {
  STATUS_TABLE_PAGE_SIZE,
  clampPage,
  classifyArchiveReasonTone,
  filterAutoArchiveItems,
  normalizeHistorySegmentRows,
  paginateItems,
  renderStatusTablePagination
} from '../status-record-table.js';
import type {
  ActiveTarget,
  ClientContext,
  ReactElementLike,
  ReactRuntime,
  RenderSlotFn,
  SessionProviderComponent
} from '../types.js';
import { createNativeSessionPane } from './NativeConversationHost.js';
import { createPmDeliverableTray } from './PmDeliverableTray.js';
import { createPmLightPreviewDrawer } from './PmLightPreviewDrawer.js';
import { createTaskModelPicker } from './TaskModelPicker.js';

export interface PmWorkbenchProps {
  readonly leader: PmLeader | null;
  readonly tasks: readonly OfficeTask[];
  readonly activeTarget: ActiveTarget | null;
  readonly globalPreferences?: PmPreferences;
  readonly availableModels?: readonly AvailableModelOption[];
  readonly unboundArchives: readonly UnboundArchiveSummary[];
  readonly busy: boolean;
  readonly markingReadIds?: readonly string[];
  readonly dismissingReadIds?: readonly string[];
  readonly retryingTaskIds?: readonly string[];
  readonly isPmSessionRunning?: boolean;
  readonly isQaSessionRunning?: boolean;
  readonly statusMessage: string | null;
  readonly statusKind?: 'sse' | 'error';
  readonly sseReconnecting?: boolean;
  readonly onDismissStatusMessage?: () => void;
  readonly onReconnectSse?: () => void;
  readonly pendingBranchAction?: {
    readonly pmId: string;
    readonly branch: string;
    readonly kind: 'merge' | 'keep' | 'resolve_conflict';
  } | null;
  readonly historySegmentBannerDismissed?: boolean;
  readonly onSetHistorySegmentBannerDismissed?: (dismissed: boolean) => void;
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
  readonly onSetProjectTaskModel?: (pmId: string, taskModel: TaskModelPreference | null) => void;
  readonly onRefreshModels?: () => void;
  readonly onRebindArchive: (pmId: string, archiveId: string) => void;
  readonly onMergeBranch: (pmId: string, branch: string) => void;
  readonly onKeepBranch: (pmId: string, branch: string) => void;
  readonly onResolveConflictBranch: (pmId: string, branch: string) => void;
  readonly onMarkTaskRead: (pmId: string, taskId: string) => void;
  readonly onRetryTask: (taskId: string) => void;
  readonly onContinueSession?: (sessionId: string, kind?: 'pm' | 'qa' | 'desk') => void;
  readonly onRestoreArchivedSession?: (
    pmId: string,
    sessionId: string
  ) => Promise<{ readonly ok: boolean; readonly error?: string } | void> | void;
  readonly onArchiveSuggestedSession?: (
    pmId: string,
    sessionId: string
  ) => Promise<{ readonly ok: boolean; readonly error?: string } | void> | void;
  readonly onArchiveAllSuggestedSessions?: (
    pmId: string
  ) => Promise<{ readonly ok: boolean; readonly error?: string } | void> | void;
  readonly onDismissArchiveDigest?: (
    pmId: string
  ) => Promise<{ readonly ok: boolean; readonly error?: string } | void> | void;
  readonly onSetAutoArchiveDigestNotice?: (
    notice: 'show' | 'hide'
  ) => Promise<{ readonly ok: boolean; readonly error?: string } | void> | void;
  readonly onHandoffTask?: (pmId: string, sessionId: string, title?: string) => void;
  readonly onOpenDeliverable?: (
    pmId: string,
    deliverableId: string,
    action?: 'open' | 'reveal'
  ) => Promise<DeliverableOpenApiResponse>;
  readonly onPreviewDeliverableContent?: (
    pmId: string,
    deliverableId: string
  ) => Promise<DeliverablePreviewResponse>;
  readonly onClearFeedbackEvents?: (pmId: string, sessionId?: string) => void;
  readonly onDismissDeliverable?: (pmId: string, deliverableId: string) => void;
  readonly onPreviewDeliverable?: (item: PmDeliverableItem) => void;
}

type NoticePopoverKind = 'merge' | 'deliverables' | 'digest' | 'truncation' | 'history' | 'feedback';

function feedbackKindMeta(kind: PmAutoFeedbackEvent['kind']): {
  readonly icon: IconName;
  readonly color: string;
  readonly label: string;
} {
  switch (kind) {
    case 'truncated':
      return { icon: 'alert', color: '#f59e0b', label: '输出截断' };
    case 'error':
      return { icon: 'alert', color: '#f87171', label: '执行异常' };
    case 'auto_merge':
      return { icon: 'gitMerge', color: '#a78bfa', label: '自动合并' };
    case 'qa_done':
      return { icon: 'message', color: '#38bdf8', label: '调研完成' };
    default:
      return { icon: 'checkCircle', color: '#34d399', label: '工位完成' };
  }
}

function formatEventTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function createPmWorkbench(React: ReactRuntime, ctx: ClientContext) {
  const h = React.createElement;
  const NativeSessionPane = createNativeSessionPane(React, ctx);
  const PmDeliverableTray = createPmDeliverableTray(React);
  const PmLightPreviewDrawer = createPmLightPreviewDrawer(React);
  const TaskModelPicker = createTaskModelPicker(React);

  return function PmWorkbench(props: PmWorkbenchProps): ReactElementLike {
    const [tab, setTab] = React.useState<'chat' | 'status'>('chat');
    const [flashDomId, setFlashDomId] = React.useState<string | null>(null);
    const [modelSavedNotice, setModelSavedNotice] = React.useState<string | null>(null);
    const modelSavedTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const onRefreshModelsRef = React.useRef(props.onRefreshModels);
    onRefreshModelsRef.current = props.onRefreshModels;

    const flashModelSaved = React.useCallback((label = '已保存') => {
      setModelSavedNotice(label);
      if (modelSavedTimerRef.current) clearTimeout(modelSavedTimerRef.current);
      modelSavedTimerRef.current = setTimeout(() => {
        setModelSavedNotice(null);
        modelSavedTimerRef.current = null;
      }, 2200);
    }, []);

    React.useEffect(() => {
      return () => {
        if (modelSavedTimerRef.current) clearTimeout(modelSavedTimerRef.current);
      };
    }, []);

    React.useEffect(() => {
      if (tab === 'status') {
        onRefreshModelsRef.current?.();
      }
    }, [tab]);

    // Collapsible sections in 项目状态 (记忆与规范、项目模型偏好、历史分段 & 最近自动归档 default collapsed)
    const [sections, setSections] = React.useState<{
      progress: boolean;
      inbox: boolean;
      files: boolean;
      model: boolean;
      history: boolean;
      autoArchive: boolean;
    }>({ progress: true, inbox: true, files: false, model: false, history: false, autoArchive: false });
    const [segDividerOpen, setSegDividerOpen] = React.useState<boolean>(false);
    const [uncontrolledHistoryBannerDismissed, setUncontrolledHistoryBannerDismissed] =
      React.useState<boolean>(() => Boolean(loadStudioUiState().pmHistorySegmentBannerDismissed));

    React.useEffect(() => {
      if (props.historySegmentBannerDismissed !== undefined) return;
      return subscribeStudioUiState((nextState) => {
        setUncontrolledHistoryBannerDismissed(Boolean(nextState.pmHistorySegmentBannerDismissed));
      });
    }, [props.historySegmentBannerDismissed]);

    const isHistoryBannerDismissed =
      props.historySegmentBannerDismissed !== undefined
        ? props.historySegmentBannerDismissed
        : uncontrolledHistoryBannerDismissed;

    const handleSetHistoryBannerDismissed = React.useCallback(
      (dismissed: boolean) => {
        if (dismissed) {
          setSegDividerOpen(false);
        }
        if (props.onSetHistorySegmentBannerDismissed) {
          props.onSetHistorySegmentBannerDismissed(dismissed);
          return;
        }
        const saved = setPmHistorySegmentBannerDismissed(dismissed);
        setUncontrolledHistoryBannerDismissed(Boolean(saved.pmHistorySegmentBannerDismissed));
      },
      [props.onSetHistorySegmentBannerDismissed]
    );

    const [openFile, setOpenFile] = React.useState<'project.md' | 'memory.md' | null>(null);
    const [fileDraft, setFileDraft] = React.useState<string>('');
    const [selectedRepoId, setSelectedRepoId] = React.useState<string | null>(null);
    const [showRecovery, setShowRecovery] = React.useState<boolean>(false);
    const [newRepoPath, setNewRepoPath] = React.useState<string>('');
    const [showAddRepo, setShowAddRepo] = React.useState<boolean>(false);
    const [newNoteText, setNewNoteText] = React.useState<string>('');
    const [showAddNote, setShowAddNote] = React.useState<boolean>(false);
    const [digestPendingSessionId, setDigestPendingSessionId] = React.useState<string | null>(null);
    const [digestArchivingAll, setDigestArchivingAll] = React.useState<boolean>(false);
    const [digestDismissing, setDigestDismissing] = React.useState<boolean>(false);
    const [digestError, setDigestError] = React.useState<string | null>(null);
    const [historyRestoringSessionId, setHistoryRestoringSessionId] = React.useState<string | null>(null);
    const [autoArchiveNoticeUpdating, setAutoArchiveNoticeUpdating] = React.useState<boolean>(false);
    const [historyPage, setHistoryPage] = React.useState<number>(1);
    const [archivePage, setArchivePage] = React.useState<number>(1);
    const [archiveQuery, setArchiveQuery] = React.useState<string>('');
    const [activeNoticePopover, setActiveNoticePopover] = React.useState<NoticePopoverKind | null>(null);
    const noticeStripAnchorRef = React.useRef<HTMLDivElement | null>(null);
    const [dismissedFeedbackIds, setDismissedFeedbackIds] = React.useState<readonly string[]>([]);
    const [historyDrawerSegmentId, setHistoryDrawerSegmentId] = React.useState<string | null>(null);
    const [lightPreviewItem, setLightPreviewItem] = React.useState<PmDeliverableItem | null>(null);
    const [coldLeader, setColdLeader] = React.useState<{
      readonly pmId: string;
      readonly contractRev?: number;
      readonly data: LeaderColdDataResponse;
    } | null>(null);

    React.useEffect(() => {
      if (typeof window === 'undefined' || (!activeNoticePopover && !historyDrawerSegmentId)) return;
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          if (historyDrawerSegmentId) setHistoryDrawerSegmentId(null);
          else if (activeNoticePopover) setActiveNoticePopover(null);
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [activeNoticePopover, historyDrawerSegmentId]);

    React.useEffect(() => {
      if (typeof document === 'undefined' || !activeNoticePopover) return;
      const onMouseDown = (ev: MouseEvent) => {
        const targetNode = ev.target as Node | null;
        if (targetNode && noticeStripAnchorRef.current?.contains(targetNode)) return;
        setActiveNoticePopover(null);
      };
      document.addEventListener('mousedown', onMouseDown);
      return () => document.removeEventListener('mousedown', onMouseDown);
    }, [activeNoticePopover]);

    const leader = props.leader;
    const target = props.activeTarget;

    const readSessionIds = React.useMemo(() => {
      const set = new Set<string>(leader?.readCompletedSessionIds ?? []);
      if (leader) {
        for (const t of props.tasks) {
          if (t.pmId !== leader.id || t.read !== true) continue;
          set.add(t.id);
          if (t.sessionId) set.add(t.sessionId);
        }
      }
      return set;
    }, [leader?.id, leader?.readCompletedSessionIds, props.tasks]);

    const visibleFeedbackEvents = React.useMemo(() => {
      const raw = leader?.recentFeedbackEvents ?? [];
      if (raw.length === 0) return raw;
      const dismissedSet = dismissedFeedbackIds.length > 0 ? new Set(dismissedFeedbackIds) : null;
      return raw.filter(
        (ev) =>
          !(dismissedSet && dismissedSet.has(ev.id)) &&
          (!ev.sessionId || !readSessionIds.has(ev.sessionId))
      );
    }, [leader?.recentFeedbackEvents, dismissedFeedbackIds, readSessionIds]);

    React.useEffect(() => {
      if (dismissedFeedbackIds.length === 0) return;
      const rawIds = new Set((leader?.recentFeedbackEvents ?? []).map((e) => e.id));
      const stillPresent = dismissedFeedbackIds.filter((id) => rawIds.has(id));
      if (stillPresent.length !== dismissedFeedbackIds.length) {
        setDismissedFeedbackIds(stillPresent);
      }
    }, [leader?.recentFeedbackEvents, dismissedFeedbackIds]);

    React.useEffect(() => {
      if (activeNoticePopover === 'feedback' && visibleFeedbackEvents.length === 0) {
        setActiveNoticePopover(null);
      }
    }, [activeNoticePopover, visibleFeedbackEvents.length]);

    // #10 Cold-Hot Snapshot Separation: lazy-hydrate projectFile/memoryFile/recentAutoArchivedItems
    // when hot SSE stripped them and the user opens 项目状态 or the history drawer.
    React.useEffect(() => {
      if (!leader) return;
      const needsColdView = tab === 'status' || Boolean(historyDrawerSegmentId);
      if (!needsColdView) return;
      const missingCold =
        leader.projectFile === undefined ||
        leader.memoryFile === undefined ||
        leader.recentAutoArchivedItems === undefined;
      if (!missingCold) return;
      if (coldLeader && coldLeader.pmId === leader.id && coldLeader.contractRev === leader.contractRev) {
        return;
      }
      let cancelled = false;
      void fetchLeaderColdData(leader.id)
        .then((data) => {
          if (cancelled) return;
          setColdLeader({ pmId: leader.id, contractRev: leader.contractRev, data });
        })
        .catch(() => {
          // Best-effort lazy hydration; keep UI responsive if offline
        });
      return () => {
        cancelled = true;
      };
    }, [
      leader?.id,
      leader?.contractRev,
      leader?.projectFile,
      leader?.memoryFile,
      leader?.recentAutoArchivedItems,
      tab,
      historyDrawerSegmentId,
      coldLeader
    ]);

    const hydratedCold = leader && coldLeader?.pmId === leader.id ? coldLeader.data : null;
    const effectiveProjectFile = leader?.projectFile ?? hydratedCold?.projectFile;
    const effectiveMemoryFile = leader?.memoryFile ?? hydratedCold?.memoryFile;
    const effectiveRecentAutoArchivedItems =
      leader?.recentAutoArchivedItems ?? hydratedCold?.recentAutoArchivedItems ?? [];

    const historySegmentRows = leader ? normalizeHistorySegmentRows(leader) : [];
    const recentAutoArchivedAll = effectiveRecentAutoArchivedItems.filter(
      (item) => item.kind !== 'pm'
    );
    const filteredAutoArchived = filterAutoArchiveItems(recentAutoArchivedAll, archiveQuery);

    React.useEffect(() => {
      setDigestPendingSessionId(null);
      setDigestArchivingAll(false);
      setDigestDismissing(false);
      setDigestError(null);
    }, [leader?.id, leader?.archiveDigest?.roundId, leader?.archiveDigest?.dismissedAt]);

    React.useEffect(() => {
      setOpenFile(null);
      setSelectedRepoId(null);
      setShowRecovery(false);
      setSegDividerOpen(false);
      setActiveNoticePopover(null);
      setDismissedFeedbackIds([]);
      setHistoryDrawerSegmentId(null);
      setLightPreviewItem(null);
      setHistoryRestoringSessionId(null);
      setHistoryPage(1);
      setArchivePage(1);
      setArchiveQuery('');
      setColdLeader(null);
    }, [leader?.id]);

    React.useEffect(() => {
      const safeHistoryPage = clampPage(historyPage, historySegmentRows.length, STATUS_TABLE_PAGE_SIZE);
      if (safeHistoryPage !== historyPage) {
        setHistoryPage(safeHistoryPage);
      }
    }, [historyPage, historySegmentRows.length]);

    React.useEffect(() => {
      const safeArchivePage = clampPage(archivePage, filteredAutoArchived.length, STATUS_TABLE_PAGE_SIZE);
      if (safeArchivePage !== archivePage) {
        setArchivePage(safeArchivePage);
      }
    }, [archivePage, filteredAutoArchived.length]);

    const jumpToDomId = (domId: string) => {
      const el = document.getElementById(domId);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setFlashDomId(domId);
        setTimeout(() => setFlashDomId((cur) => (cur === domId ? null : cur)), 1200);
      }
    };

    const isSseStatus =
      Boolean(props.statusMessage) &&
      (props.statusKind === 'sse' || props.statusMessage === SSE_RETRY_STATUS_MESSAGE);

    const renderStatusBanner = (): ReactElementLike | null => {
      if (!props.statusMessage) return null;
      const isReconnecting = Boolean(props.sseReconnecting);
      return h(
        'div',
        {
          className: `pm-studio-status-banner${isSseStatus ? ' is-sse' : ''}`,
          role: isSseStatus ? 'status' : 'alert',
          'aria-live': isSseStatus ? 'polite' : 'assertive',
          'data-pm-status-banner': isSseStatus ? 'sse' : 'notice'
        },
        h(
          'div',
          { className: 'pm-studio-status-banner-main' },
          h(
            'span',
            {
              className: `pm-studio-status-banner-icon${isSseStatus && isReconnecting ? ' spinning' : ''}`,
              'aria-hidden': 'true'
            },
            renderIcon(React, isSseStatus ? 'refresh' : 'alert', 13, 'currentColor')
          ),
          h(
            'span',
            { className: 'pm-studio-status-banner-text', title: props.statusMessage },
            props.statusMessage
          )
        ),
        h(
          'div',
          { className: 'pm-studio-status-banner-actions' },
          isSseStatus && props.onReconnectSse
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-status-banner-reconnect',
                  disabled: isReconnecting,
                  'aria-busy': isReconnecting ? 'true' : undefined,
                  'data-pm-status-reconnect': 'true',
                  onClick: () => props.onReconnectSse?.()
                },
                h(
                  'span',
                  {
                    className: `pm-studio-status-banner-reconnect-icon${isReconnecting ? ' spinning' : ''}`,
                    'aria-hidden': 'true'
                  },
                  renderIcon(React, 'refresh', 11, 'currentColor')
                ),
                h('span', null, isReconnecting ? '重连中…' : '立即重连')
              )
            : null,
          props.onDismissStatusMessage
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-status-banner-close',
                  'aria-label': '关闭提示',
                  title: '关闭提示',
                  'data-pm-status-dismiss': 'true',
                  onClick: () => props.onDismissStatusMessage?.()
                },
                renderIcon(React, 'close', 12, 'currentColor')
              )
            : null
        )
      );
    };

    if (!leader || !target) {
      return h(
        'div',
        { className: 'pm-studio-right' },
        renderStatusBanner(),
        h(
          'div',
          { style: { padding: '32px 18px', fontSize: '13px', opacity: 0.68 } },
          '选择左侧工作区 PM 或工位查看详情。'
        )
      );
    }

    // --- 1. Quick Q&A View (Standing side-figures, native read-only DSH sessions) ---
    if (target.type === 'qa') {
      const standingQas = getLeaderStandingQuickQas(leader);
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
                title: '返回 PM',
                'aria-label': '返回 PM',
                style: { flexShrink: 0, gap: '3px' },
                onClick: () => props.onSelectTarget({ type: 'leader', pmId: leader.id })
              },
              renderIcon(React, 'chevLeft', 12),
              '返回'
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
                  className: 'pm-studio-target-switcher',
                  'data-pm-qa-switcher': 'true'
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
                      title: item.title,
                      className: `pm-studio-switcher-pill${isCurrent ? ' active' : ''}`,
                      onClick: () =>
                        props.onSelectTarget({
                          type: 'qa',
                          pmId: leader.id,
                          ...(item.sessionId ? { sessionId: item.sessionId } : {})
                        })
                    },
                    h('span', { className: 'pm-studio-switcher-dot', style: { background: '#38bdf8' } }),
                    h('span', { className: 'pm-studio-switcher-label' }, item.title)
                  );
                })
              )
            : null
        ),
        renderStatusBanner(),
        qa?.truncation?.truncated
          ? h(
              'div',
              {
                className: `pm-studio-truncation-banner${qa.truncation.phase === 'continuing' ? ' continuing' : ''}`,
                role: 'status',
                'data-qa-truncation': qa.truncation.phase
              },
              h(
                'span',
                { className: 'pm-studio-truncation-banner-text' },
                renderIcon(
                  React,
                  qa.truncation.phase === 'continuing' ? 'refresh' : 'alert',
                  13,
                  qa.truncation.phase === 'continuing' ? '#60a5fa' : '#f59e0b'
                ),
                h(
                  'span',
                  null,
                  qa.truncation.phase === 'continuing'
                    ? `调研输出达上限，正在自动续写（第 ${qa.truncation.continuationCount}/${qa.truncation.maxContinuations} 次）...`
                    : `调研输出达到 token 上限被截断（已自动续写 ${qa.truncation.continuationCount}/${qa.truncation.maxContinuations} 次），已有内容已保留。`
                )
              ),
              qa.truncation.phase !== 'continuing' &&
              !props.isQaSessionRunning &&
              targetQaSid &&
              props.onContinueSession
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm',
                      'data-pm-task-retry-btn': 'true',
                      disabled: props.busy,
                      onClick: () => props.onContinueSession?.(targetQaSid, 'qa')
                    },
                    '继续输出'
                  )
                : null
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
                title: '返回 PM',
                'aria-label': '返回 PM',
                style: { flexShrink: 0, gap: '3px' },
                onClick: () => props.onSelectTarget({ type: 'leader', pmId: leader.id })
              },
              renderIcon(React, 'chevLeft', 12),
              '返回'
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
              task.status === 'error' && !props.retryingTaskIds?.includes(task.id)
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm',
                      'data-pm-task-retry-btn': 'true',
                      disabled: props.busy || Boolean(props.retryingTaskIds?.includes(task.id)),
                      onClick: () => props.onRetryTask(task.id)
                    },
                    task.truncation?.truncated ? '继续输出' : '重试'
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
                  title: '跳转至原生会话',
                  onClick: () => props.onOpenNativeSession(taskSessionId)
                },
                renderIcon(React, 'external', 12, '#ffffff'),
                '跳转至会话'
              )
            )
          )
        ),
        renderStatusBanner(),
        (() => {
          const siblingTasks = props.tasks.filter((t) => t.pmId === leader.id && t.kind !== 'qa');
          if (siblingTasks.length <= 1) return null;
          return h(
            'div',
            {
              className: 'pm-studio-target-switcher',
              'data-pm-desk-switcher': 'true',
              role: 'navigation',
              'aria-label': '同项目工位快速切换'
            },
            ...siblingTasks.map((item) => {
              const isCurrent = item.id === task.id;
              const dotColor =
                item.status === 'error'
                  ? '#f87171'
                  : item.status === 'confirm'
                    ? '#facc15'
                    : item.status === 'done'
                      ? '#34d399'
                      : '#4e8ef7';
              return h(
                'button',
                {
                  key: item.id,
                  type: 'button',
                  title: item.title,
                  className: `pm-studio-switcher-pill${isCurrent ? ' active' : ''}`,
                  'aria-current': isCurrent ? 'page' : undefined,
                  onClick: () => props.onSelectTarget({ type: 'task', taskId: item.id, pmId: leader.id })
                },
                h('span', { className: 'pm-studio-switcher-dot', style: { background: dotColor } }),
                h('span', { className: 'pm-studio-switcher-label' }, item.title)
              );
            })
          );
        })(),
        task.truncation?.truncated
          ? h(
              'div',
              {
                className: `pm-studio-truncation-banner${task.truncation.phase === 'continuing' ? ' continuing' : ''}`,
                role: 'status',
                'data-task-truncation': task.truncation.phase
              },
              h(
                'span',
                { className: 'pm-studio-truncation-banner-text' },
                renderIcon(
                  React,
                  task.truncation.phase === 'continuing' ? 'refresh' : 'alert',
                  13,
                  task.truncation.phase === 'continuing' ? '#60a5fa' : '#f59e0b'
                ),
                h(
                  'span',
                  null,
                  task.truncation.phase === 'continuing'
                    ? `输出达上限，正在自动续写（第 ${task.truncation.continuationCount}/${task.truncation.maxContinuations} 次）...`
                    : `输出达到 token 上限被截断（已自动续写 ${task.truncation.continuationCount}/${task.truncation.maxContinuations} 次），已有内容已保留。`
                )
              ),
              task.truncation.phase !== 'continuing' &&
              task.status === 'error' &&
              !props.retryingTaskIds?.includes(task.id)
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm',
                      'data-pm-task-retry-btn': 'true',
                      disabled: props.busy || Boolean(props.retryingTaskIds?.includes(task.id)),
                      onClick: () => props.onRetryTask(task.id)
                    },
                    '继续输出'
                  )
                : null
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
        (w.conflictResolving === true ||
          (w.inProgress !== true &&
            !busyBranches.has(w.branch) &&
            !(w.sourceSessionId !== undefined && busySessionIds.has(w.sourceSessionId))))
    );
    // #13 Mode-aware merge banner gating:
    // - Under auto_green (silent auto-merge), suppress clean zero-conflict banners in chat stream;
    //   only true conflicts / dirty blockers / in-progress conflict resolution surface for intervention.
    // - Under confirm (manual mode), keep full manual confirmation banners visible.
    const effectiveMergePolicy =
      leader.prefOverrides?.mergePolicy ?? props.globalPreferences?.mergePolicy ?? 'auto_green';
    const chatBannerPendingMerges =
      effectiveMergePolicy === 'auto_green'
        ? pendingMerges.filter(
            (w) =>
              w.conflicts > 0 ||
              (w.dirtyBlockers?.length ?? 0) > 0 ||
              w.conflictResolving === true
          )
        : pendingMerges;
    const pendingNotes = leader.pendingNotes ?? [];
    const repoSources = leader.repoSources ?? [];

    const renderChatTab = () => {
      const mergeBannerEl =
        chatBannerPendingMerges.length > 0
          ? h(
              'div',
              { className: 'pm-studio-merge-banner' },
              ...chatBannerPendingMerges.map((card) => {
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
                  card.conflictResolving === true ||
                  (props.pendingBranchAction?.kind === 'resolve_conflict' &&
                    props.pendingBranchAction.pmId === leader.id &&
                    props.pendingBranchAction.branch === card.branch);
                const isPending = isMerging || isKeeping || isResolvingConflict;
                const isButtonsDisabled = props.busy || isPending;
                const loadingCls = isPending ? ' is-loading' : '';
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
                    'data-pm-conflict-resolving': isResolvingConflict ? 'true' : undefined,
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
                      `${card.changedFiles} 文件 · ${
                        isResolvingConflict
                          ? '正在解冲突…'
                          : card.conflicts === 0
                            ? '零冲突'
                            : `${card.conflicts} 冲突`
                      }`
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
                            className: `pm-studio-btn sm primary${loadingCls}`,
                            disabled: isButtonsDisabled,
                            'aria-busy': isPending ? 'true' : undefined,
                            'data-pm-resolve-conflict': 'true',
                            onClick: () => props.onResolveConflictBranch(leader.id, card.branch)
                          },
                          isPending ? h('span', { className: 'pm-studio-merge-spinner', 'aria-hidden': 'true' }) : null,
                          isResolvingConflict ? '自动解冲突中…' : `同步 ${card.baseBranch} 并解冲突`
                        )
                      : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: `${card.conflicts > 0 ? 'pm-studio-btn sm' : 'pm-studio-btn sm primary'}${loadingCls}`,
                        disabled: isButtonsDisabled,
                        'aria-busy': isPending ? 'true' : undefined,
                        'data-pm-merge-pending': isMerging || isResolvingConflict ? 'true' : undefined,
                        onClick: () => props.onMergeBranch(leader.id, card.branch)
                      },
                      isPending ? h('span', { className: 'pm-studio-merge-spinner', 'aria-hidden': 'true' }) : null,
                      isResolvingConflict
                        ? '冲突处理中…'
                        : isMerging
                          ? '合并中…'
                          : `合并到 ${card.baseBranch}`
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: `pm-studio-btn sm${loadingCls}`,
                        disabled: isButtonsDisabled,
                        'aria-busy': isPending ? 'true' : undefined,
                        'data-pm-keep-pending': isKeeping ? 'true' : undefined,
                        onClick: () => props.onKeepBranch(leader.id, card.branch)
                      },
                      isPending ? h('span', { className: 'pm-studio-merge-spinner', 'aria-hidden': 'true' }) : null,
                      isResolvingConflict ? '冲突处理中…' : isKeeping ? '处理中…' : '暂不合并'
                    )
                  ),
                  card.conflicts > 0 && !isPending
                    ? h(
                        'div',
                        { className: 'pm-studio-merge-conflict-hint', 'data-pm-merge-conflict': 'true' },
                        conflictPreview
                          ? `检测到 ${card.conflicts} 处冲突（${conflictPreview}）：点击合并或「同步 ${card.baseBranch} 并解冲突」将由 PM 自动派发工位处理。`
                          : `检测到 ${card.conflicts} 处冲突：点击合并或「同步 ${card.baseBranch} 并解冲突」将由 PM 自动派发工位处理。`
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
                          isResolvingConflict
                            ? `检测到合并冲突，PM 已自动派发工位同步 ${card.baseBranch} 并解冲突，请稍候…`
                            : isMerging
                              ? '正在预检冲突并合并到目标分支，请稍候…'
                              : '正在暂缓合并并保留 Worktree…'
                        )
                      )
                    : null
                );
              })
            )
          : null;

      let digestTotalCount = 0;
      const digestCardEl = (() => {
          const digest = leader.archiveDigest;
          if (!digest || digest.dismissedAt) return null;
          const isAutoArchiveNoticeHidden =
            props.globalPreferences?.autoArchiveDigestNotice === 'hide' ||
            Boolean(leader.autoArchiveDigestDismissedAt);
          const archivedItems = isAutoArchiveNoticeHidden ? [] : (digest.archivedItems ?? []);
          const suggestedItems = digest.suggestedItems ?? [];
          const debtItems = digest.debtItems ?? [];
          digestTotalCount = archivedItems.length + suggestedItems.length + debtItems.length;
          if (archivedItems.length === 0 && suggestedItems.length === 0 && debtItems.length === 0) {
            return null;
          }
          const digestActionBusy =
            props.busy || digestDismissing || digestArchivingAll || Boolean(digestPendingSessionId);
          const digestHeadline =
            archivedItems.length > 0 && suggestedItems.length > 0
              ? `已自动收纳 ${archivedItems.length} 个旧会话进归档 · 另有 ${suggestedItems.length} 个建议归档`
              : archivedItems.length > 0
                ? `已自动收纳 ${archivedItems.length} 个旧会话进归档`
                : suggestedItems.length > 0
                  ? `有 ${suggestedItems.length} 个旧会话建议归档`
                  : `还有 ${debtItems.length} 个欠账待你处理`;
          const dismissAriaLabel =
            archivedItems.length > 0 && suggestedItems.length > 0
              ? '关闭自动收纳回执提示并忽略当前归档建议'
              : archivedItems.length > 0
                ? '关闭自动收纳回执提示（后台仍安全归档，可在设置或项目状态中恢复查看）'
                : '关闭当前归档建议且不再重复提示';
          const handleDismissDigestClick = () => {
            if (!props.onDismissArchiveDigest || digestActionBusy) return;
            setDigestError(null);
            setDigestDismissing(true);
            void Promise.resolve(props.onDismissArchiveDigest(leader.id))
              .then((res) => {
                if (res && res.ok === false && res.error) {
                  setDigestError(res.error);
                }
              })
              .catch((err: unknown) => {
                setDigestError(err instanceof Error ? err.message : String(err));
              })
              .finally(() => {
                setDigestDismissing(false);
              });
          };
          const handleRestoreArchivedClick = (sessionId: string) => {
            if (!props.onRestoreArchivedSession || digestActionBusy) return;
            setDigestError(null);
            setDigestPendingSessionId(sessionId);
            void Promise.resolve(props.onRestoreArchivedSession(leader.id, sessionId))
              .then((res) => {
                if (res && res.ok === false) {
                  setDigestError(res.error || '恢复归档会话失败，请稍后重试。');
                }
              })
              .catch((err: unknown) => {
                setDigestError(err instanceof Error ? err.message : String(err));
              })
              .finally(() => {
                setDigestPendingSessionId((cur) => (cur === sessionId ? null : cur));
              });
          };
          const handleApplySuggestedClick = (sessionId: string) => {
            if (!props.onArchiveSuggestedSession || digestActionBusy) return;
            setDigestError(null);
            setDigestPendingSessionId(sessionId);
            void Promise.resolve(props.onArchiveSuggestedSession(leader.id, sessionId))
              .then((res) => {
                if (res && res.ok === false) {
                  setDigestError(res.error || '归档失败，请检查会话状态后重试。');
                }
              })
              .catch((err: unknown) => {
                setDigestError(err instanceof Error ? err.message : String(err));
              })
              .finally(() => {
                setDigestPendingSessionId((cur) => (cur === sessionId ? null : cur));
              });
          };
          const handleApplyAllSuggestedClick = () => {
            if (!props.onArchiveAllSuggestedSessions || digestActionBusy) return;
            setDigestError(null);
            setDigestArchivingAll(true);
            void Promise.resolve(props.onArchiveAllSuggestedSessions(leader.id))
              .then((res) => {
                if (res && res.ok === false) {
                  setDigestError(res.error || '部分旧会话未能归档，请检查会话状态后重试。');
                }
              })
              .catch((err: unknown) => {
                setDigestError(err instanceof Error ? err.message : String(err));
              })
              .finally(() => {
                setDigestArchivingAll(false);
              });
          };
          return h(
            'div',
            {
              className: 'pm-studio-digest-card',
              'data-pm-archive-digest': 'true',
              'data-pm-digest-archived-count': String(archivedItems.length),
              'data-pm-digest-suggested-count': String(suggestedItems.length)
            },
            h(
              'div',
              { className: 'pm-studio-digest-head' },
              h('span', { className: 'pm-studio-digest-title' }, digestHeadline)
            ),
            digestError
              ? h(
                  'div',
                  {
                    className: 'pm-studio-digest-error',
                    role: 'alert',
                    'data-pm-archive-digest-error': 'true'
                  },
                  renderIcon(React, 'alert', 13, 'var(--dsw-alias-state-error-primary, #f87171)'),
                  h('span', null, digestError)
                )
              : null,
            archivedItems.length > 0
              ? h(
                  'ul',
                  { className: 'pm-studio-digest-list', 'data-pm-digest-archived-list': 'true' },
                  ...archivedItems.slice(0, 6).map((item) =>
                    h(
                      'li',
                      {
                        key: `arc-${item.sessionId}`,
                        className: 'pm-studio-digest-item',
                        'data-pm-digest-archived-item': item.sessionId
                      },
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
                                'data-pm-digest-restore-archived': item.sessionId,
                                disabled: digestActionBusy,
                                onClick: () => handleRestoreArchivedClick(item.sessionId)
                              },
                              digestPendingSessionId === item.sessionId ? '恢复中…' : '恢复'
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
                  { className: 'pm-studio-digest-list', 'data-pm-digest-suggested-list': 'true' },
                  ...suggestedItems.slice(0, 4).map((item) =>
                    h(
                      'li',
                      {
                        key: `sug-${item.sessionId}`,
                        className: 'pm-studio-digest-item',
                        'data-pm-digest-suggest-item': item.sessionId
                      },
                      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title),
                      h(
                        'span',
                        { className: 'pm-studio-digest-item-meta' },
                        h('span', null, item.reason.replace(/建议收/g, '建议归档')),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pm-studio-btn sm',
                            'data-pm-digest-apply-suggested': item.sessionId,
                            disabled: digestActionBusy,
                            onClick: () => handleApplySuggestedClick(item.sessionId)
                          },
                          digestPendingSessionId === item.sessionId ? '归档中…' : '归档'
                        )
                      )
                    )
                  )
                )
              : null,
            suggestedItems.length > 4
              ? h(
                  'div',
                  { className: 'pm-studio-digest-more', 'data-pm-digest-more': 'true' },
                  `其余 ${suggestedItems.length - 4} 个旧会话将在逐条处理后依次显示`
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
            h(
              'div',
              { className: 'pm-studio-digest-actions' },
              suggestedItems.length > 0
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm',
                      'data-pm-digest-apply-all-suggested': 'true',
                      disabled: digestActionBusy,
                      onClick: handleApplyAllSuggestedClick
                    },
                    digestArchivingAll ? '归档中…' : '全部归档'
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-btn sm',
                  'data-pm-digest-dismiss': 'true',
                  'aria-label': dismissAriaLabel,
                  disabled: digestActionBusy,
                  onClick: handleDismissDigestClick
                },
                digestDismissing ? '处理中…' : '关闭'
              )
            )
          );
        })();

      const truncationBannerEl = leader.pmTruncation?.truncated
          ? h(
              'div',
              {
                className: `pm-studio-truncation-banner${leader.pmTruncation.phase === 'continuing' ? ' continuing' : ''}`,
                role: 'status',
                'data-pm-truncation': leader.pmTruncation.phase
              },
              h(
                'span',
                { className: 'pm-studio-truncation-banner-text' },
                renderIcon(
                  React,
                  leader.pmTruncation.phase === 'continuing' ? 'refresh' : 'alert',
                  13,
                  leader.pmTruncation.phase === 'continuing' ? '#60a5fa' : '#f59e0b'
                ),
                h(
                  'span',
                  null,
                  leader.pmTruncation.phase === 'continuing'
                    ? `PM 输出达到 token 上限，正在自动续写（第 ${leader.pmTruncation.continuationCount}/${leader.pmTruncation.maxContinuations} 次）...`
                    : `PM 输出达到 token 上限被截断（已自动续写 ${leader.pmTruncation.continuationCount}/${leader.pmTruncation.maxContinuations} 次），已有内容已保留。`
                )
              ),
              leader.pmTruncation.phase !== 'continuing' &&
              !props.isPmSessionRunning &&
              leader.pmSessionId &&
              props.onContinueSession
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm',
                      'data-pm-task-retry-btn': 'true',
                      disabled: props.busy,
                      onClick: () => props.onContinueSession?.(leader.pmSessionId!, 'pm')
                    },
                    '继续输出'
                  )
                : null
            )
          : null;

      const visibleDeliverables = (leader.deliverables ?? []).filter((item) => !item.dismissedAt);
      const deliverableTrayEl =
        visibleDeliverables.length > 0 && props.onOpenDeliverable
          ? h(PmDeliverableTray, {
              leaderId: leader.id,
              deliverables: leader.deliverables ?? [],
              onOpenDeliverable: props.onOpenDeliverable,
              onDismissDeliverable: (pmId, deliverableId) => props.onDismissDeliverable?.(pmId, deliverableId),
              onPreviewDeliverable: props.onPreviewDeliverableContent
                ? (item) => {
                    setActiveNoticePopover(null);
                    setLightPreviewItem(item);
                  }
                : props.onPreviewDeliverable,
              onLightPreviewDeliverable: props.onPreviewDeliverableContent
                ? (item) => {
                    setActiveNoticePopover(null);
                    setLightPreviewItem(item);
                  }
                : undefined
            })
          : null;

      const priorSegments = (leader.timeline ?? []).slice(0, -1);
      const historyDividerEl = (() => {
          if (priorSegments.length === 0 || isHistoryBannerDismissed) return null;
          const latestPrior = priorSegments[priorSegments.length - 1]!;
          const segmentTitle = `上一段对话摘要 · ${latestPrior.dateLabel} ${latestPrior.title}`;
          const segmentHint = `对话过长自动分段，旧消息仍保留（共 ${priorSegments.length} 段）`;
          return h(
            'div',
            {
              className: 'pm-studio-seg-divider',
              'data-pm-segment-divider': 'true',
              role: 'region',
              'aria-label': '历史分段衔接提示'
            },
            h(
              'div',
              { className: 'pm-studio-seg-divider-bar' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-seg-divider-btn',
                  'data-pm-segment-toggle': 'true',
                  'aria-expanded': segDividerOpen ? 'true' : 'false',
                  title:
                    'PM 对话过长或跨时段会自动切分新段，旧对话仍保留在「项目状态 → 历史 PM 分段」与右侧时间轴中；点击展开或收起上一段摘要',
                  onClick: () => setSegDividerOpen((v) => !v)
                },
                h(
                  'span',
                  { className: 'pm-studio-seg-divider-main' },
                  h('span', { className: 'pm-studio-seg-divider-title' }, segmentTitle),
                  h('span', { className: 'pm-studio-seg-divider-hint' }, segmentHint)
                ),
                h('span', { className: 'pm-studio-seg-divider-action' }, segDividerOpen ? '收起摘要' : '展开摘要')
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-seg-divider-close',
                  'data-pm-segment-dismiss': 'true',
                  'aria-label': '关闭历史分段提示条（不再显示）',
                  title: '关闭提示条（不再显示，历史分段仍保留；可在「设置 → 虚拟工作室」或「项目状态 → 历史 PM 分段」重新开启）',
                  onClick: () => handleSetHistoryBannerDismissed(true)
                },
                renderIcon(React, 'close', 12)
              )
            ),
            segDividerOpen
              ? h(
                  'div',
                  { className: 'pm-studio-seg-drawer', 'data-pm-segment-drawer': 'true' },
                  ...priorSegments.slice(-3).map((seg) =>
                    h(
                      'div',
                      { key: seg.id, className: 'pm-studio-seg-drawer-row' },
                      h(
                        'div',
                        { className: 'pm-studio-seg-drawer-row-head' },
                        h(
                          'span',
                          null,
                          h('strong', null, `${seg.dateLabel} · ${seg.title}`),
                          seg.rolloverReason ? h('span', { style: { opacity: 0.72 } }, `（${seg.rolloverReason}）`) : null
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pm-studio-btn sm',
                            'data-pm-segment-open-drawer': seg.id,
                            onClick: () => {
                              setActiveNoticePopover(null);
                              setHistoryDrawerSegmentId(seg.id);
                            }
                          },
                          '查看全文'
                        )
                      ),
                      h('div', { style: { marginTop: '2px' } }, seg.summary || '前文已自动衔接并只读留存。')
                    )
                  )
                )
              : null
          );
        })();

      const feedbackEvents = visibleFeedbackEvents;
      const handleOpenFeedbackEvent = (ev: PmAutoFeedbackEvent) => {
        const sid = ev.sessionId?.trim();
        setActiveNoticePopover(null);
        if (!sid) return;

        const standingQas = getLeaderStandingQuickQas(leader);
        const matchedTask = props.tasks.find(
          (t) => t.pmId === leader.id && (t.id === sid || t.sessionId === sid)
        );
        const standingQa = standingQas.find((q) => q.sessionId === sid);
        const isQaTarget =
          Boolean(standingQa) ||
          leader.quickQaSessionId === sid ||
          matchedTask?.kind === 'qa';

        if (isQaTarget) {
          props.onSelectTarget({ type: 'qa', pmId: leader.id, sessionId: sid });
        } else if (matchedTask) {
          props.onSelectTarget({ type: 'task', pmId: leader.id, taskId: matchedTask.id });
        } else {
          props.onOpenNativeSession(sid);
        }

        if (matchedTask && matchedTask.status === 'done' && !matchedTask.read) {
          props.onMarkTaskRead(leader.id, matchedTask.id);
          return;
        }
        if (standingQa && standingQa.status === 'done' && !standingQa.read) {
          props.onMarkTaskRead(leader.id, sid);
          return;
        }
        if (ev.kind === 'desk_done' || ev.kind === 'qa_done' || ev.kind === 'auto_merge') {
          setDismissedFeedbackIds((cur) => (cur.includes(ev.id) ? cur : [...cur, ev.id]));
          props.onClearFeedbackEvents?.(leader.id, sid);
        }
      };

      const feedbackListEl =
        feedbackEvents.length > 0
          ? h(
              'div',
              { className: 'pm-studio-feedback-panel', 'data-pm-feedback-panel': 'true' },
              h(
                'div',
                { className: 'pm-studio-feedback-head' },
                h(
                  'span',
                  { className: 'pm-studio-feedback-title' },
                  renderIcon(React, 'bell', 13, 'var(--dsw-alias-state-business-primary, #4e8ef7)'),
                  `后台结构化回传动态（${feedbackEvents.length}）`
                ),
                props.onClearFeedbackEvents
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'pm-studio-btn sm',
                        'data-pm-feedback-clear': 'true',
                        disabled: props.busy,
                        onClick: () => {
                          const idsToClear = feedbackEvents.map((e) => e.id);
                          setDismissedFeedbackIds((cur) => {
                            const next = new Set(cur);
                            for (const id of idsToClear) next.add(id);
                            return [...next];
                          });
                          setActiveNoticePopover((cur) => (cur === 'feedback' ? null : cur));
                          props.onClearFeedbackEvents?.(leader.id);
                        }
                      },
                      '清空动态'
                    )
                  : null
              ),
              h(
                'div',
                { className: 'pm-studio-feedback-list' },
                ...feedbackEvents.map((ev) => {
                  const meta = feedbackKindMeta(ev.kind);
                  const rowContent = [
                    h('span', { key: 'icon', className: 'pm-studio-feedback-icon' }, renderIcon(React, meta.icon, 13, meta.color)),
                    h(
                      'div',
                      { key: 'body', className: 'pm-studio-feedback-body' },
                      h(
                        'div',
                        { className: 'pm-studio-feedback-row-top' },
                        h('span', { className: 'pm-studio-feedback-tag' }, meta.label),
                        h('span', { className: 'pm-studio-feedback-summary' }, ev.summary),
                        h('span', { className: 'pm-studio-feedback-time' }, formatEventTime(ev.createdAt))
                      ),
                      ev.worktreeBranch || (ev.deliverableCount && ev.deliverableCount > 0)
                        ? h(
                            'div',
                            { className: 'pm-studio-feedback-sub' },
                            [
                              ev.worktreeBranch ? `分支 ${ev.worktreeBranch}` : '',
                              ev.deliverableCount ? `附 ${ev.deliverableCount} 项产物` : ''
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          )
                        : null
                    )
                  ];
                  if (ev.sessionId) {
                    return h(
                      'button',
                      {
                        key: ev.id,
                        type: 'button',
                        className: 'pm-studio-feedback-row clickable',
                        'data-pm-feedback-kind': ev.kind,
                        'data-pm-feedback-session': ev.sessionId,
                        title: '点击进入对应会话并标记已读',
                        onClick: () => handleOpenFeedbackEvent(ev)
                      },
                      ...rowContent
                    );
                  }
                  return h(
                    'div',
                    { key: ev.id, className: 'pm-studio-feedback-row', 'data-pm-feedback-kind': ev.kind },
                    ...rowContent
                  );
                })
              )
            )
          : null;

      const heavyNoticeCount = [
        Boolean(mergeBannerEl),
        Boolean(digestCardEl),
        Boolean(truncationBannerEl),
        Boolean(deliverableTrayEl),
        Boolean(historyDividerEl)
      ].filter(Boolean).length;

      const useCompactCapsuleStrip = heavyNoticeCount >= 2;
      const togglePopover = (kind: NoticePopoverKind) => {
        setActiveNoticePopover((cur) => (cur === kind ? null : kind));
      };

      const renderPopoverContent = (): ReactElementLike | null => {
        if (!activeNoticePopover) return null;
        if (activeNoticePopover === 'merge') return mergeBannerEl;
        if (activeNoticePopover === 'digest') return digestCardEl;
        if (activeNoticePopover === 'truncation') return truncationBannerEl;
        if (activeNoticePopover === 'deliverables') return deliverableTrayEl;
        if (activeNoticePopover === 'feedback') return feedbackListEl;
        if (activeNoticePopover === 'history') {
          if (priorSegments.length === 0) return null;
          return h(
            'div',
            { className: 'pm-studio-seg-drawer', 'data-pm-segment-drawer': 'true' },
            ...priorSegments.slice(-4).map((seg) =>
              h(
                'div',
                { key: seg.id, className: 'pm-studio-seg-drawer-row' },
                h(
                  'div',
                  { className: 'pm-studio-seg-drawer-row-head' },
                  h(
                    'span',
                    null,
                    h('strong', null, `${seg.dateLabel} · ${seg.title}`),
                    seg.rolloverReason ? h('span', { style: { opacity: 0.72 } }, `（${seg.rolloverReason}）`) : null
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm primary',
                      'data-pm-segment-open-drawer': seg.id,
                      onClick: () => {
                        setActiveNoticePopover(null);
                        setHistoryDrawerSegmentId(seg.id);
                      }
                    },
                    '查看全文'
                  )
                ),
                h('div', { style: { marginTop: '2px' } }, seg.summary || '前文已自动衔接并只读留存。')
              )
            )
          );
        }
        return null;
      };

      const activePopoverBody = renderPopoverContent();
      const totalConflicts = chatBannerPendingMerges.reduce((sum, c) => sum + (c.conflicts > 0 ? c.conflicts : 0), 0);

      const renderHistoryReadonlyDrawer = (): ReactElementLike | null => {
        if (!historyDrawerSegmentId || priorSegments.length === 0) return null;
        const selected =
          priorSegments.find((s) => s.id === historyDrawerSegmentId) ??
          priorSegments[priorSegments.length - 1]!;
        const canSwitch = Boolean(
          selected.pmSessionId &&
            props.onSwitchPmSession &&
            selected.pmSessionId !== leader.pmSessionId
        );
        return h(
          'div',
          {
            className: 'pm-studio-history-drawer',
            role: 'dialog',
            'aria-label': `历史分段只读回看：${selected.title}`,
            'data-pm-history-drawer': 'true',
            'data-pm-history-segment-id': selected.id
          },
          h(
            'div',
            { className: 'pm-studio-history-drawer-head' },
            h(
              'div',
              { className: 'pm-studio-history-drawer-title' },
              renderIcon(React, 'clock', 13, 'var(--dsw-alias-state-business-primary, #4e8ef7)'),
              h('span', null, `历史分段只读回看 · ${selected.dateLabel} ${selected.title}`)
            ),
            h(
              'div',
              { className: 'pm-studio-history-drawer-actions' },
              canSwitch
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm primary',
                      disabled: props.busy,
                      'data-pm-history-switch-session': selected.pmSessionId,
                      onClick: () => {
                        if (selected.pmSessionId) {
                          props.onSwitchPmSession?.(leader.id, selected.pmSessionId);
                          setHistoryDrawerSegmentId(null);
                        }
                      }
                    },
                    '切换至该历史会话'
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-dlv-act-btn',
                  title: '关闭历史分段回看 (Esc)',
                  'aria-label': '关闭历史分段回看',
                  'data-pm-history-drawer-close': 'true',
                  onClick: () => setHistoryDrawerSegmentId(null)
                },
                renderIcon(React, 'close', 12, 'currentColor')
              )
            )
          ),
          priorSegments.length > 1
            ? h(
                'div',
                { className: 'pm-studio-history-drawer-tabs' },
                ...priorSegments.map((seg) =>
                  h(
                    'button',
                    {
                      key: seg.id,
                      type: 'button',
                      className: `pm-studio-switcher-pill${seg.id === selected.id ? ' active' : ''}`,
                      onClick: () => setHistoryDrawerSegmentId(seg.id)
                    },
                    `${seg.dateLabel} · ${seg.title}`
                  )
                )
              )
            : null,
          h(
            'div',
            { className: 'pm-studio-history-drawer-summary' },
            selected.rolloverReason ? h('span', { className: 'pm-studio-sec-badge' }, selected.rolloverReason) : null,
            h('span', null, selected.summary || '前文已自动衔接并只读留存。')
          ),
          h(
            'div',
            { className: 'pm-studio-history-drawer-messages' },
            selected.messages.length > 0
              ? selected.messages.map((msg, idx) =>
                  h(
                    'div',
                    {
                      key: msg.id ?? `hmsg-${idx}`,
                      className: `pm-studio-history-msg role-${msg.role}`
                    },
                    h(
                      'div',
                      { className: 'pm-studio-history-msg-role' },
                      msg.role === 'user' ? '用户' : msg.role === 'ai' ? 'PM' : msg.role === 'err' ? '异常' : '系统'
                    ),
                    h('div', { className: 'pm-studio-history-msg-text' }, msg.text)
                  )
                )
              : h(
                  'div',
                  { className: 'pm-studio-history-empty' },
                  '该分段未缓存在线消息正文；若需查阅完整原生记录，请点击右上角「切换至该历史会话」。'
                )
          )
        );
      };

      const renderCompactStrip = () => {
        if (!useCompactCapsuleStrip && feedbackEvents.length === 0) return null;
        return h(
          'div',
          { ref: noticeStripAnchorRef, className: 'pm-studio-notice-strip-anchor' },
          h(
            'div',
            {
              className: 'pm-studio-notice-strip',
              role: 'toolbar',
              'aria-label': '工作台通知与行动胶囊',
              'data-pm-notice-strip': 'true',
              'data-pm-notice-mode': useCompactCapsuleStrip ? 'compact' : 'feedback-only'
            },
            useCompactCapsuleStrip && mergeBannerEl
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: `pm-studio-notice-capsule tone-merge${activeNoticePopover === 'merge' ? ' active' : ''}`,
                    'data-pm-capsule': 'merge',
                    'aria-expanded': activeNoticePopover === 'merge' ? 'true' : 'false',
                    onClick: () => togglePopover('merge')
                  },
                  renderIcon(React, 'branch', 12, totalConflicts > 0 ? '#f59e0b' : '#a78bfa'),
                  h(
                    'span',
                    null,
                    totalConflicts > 0
                      ? `待合并 ${chatBannerPendingMerges.length}（冲突）`
                      : `待合并 ${chatBannerPendingMerges.length}`
                  )
                )
              : null,
            useCompactCapsuleStrip && truncationBannerEl
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: `pm-studio-notice-capsule tone-warn${activeNoticePopover === 'truncation' ? ' active' : ''}`,
                    'data-pm-capsule': 'truncation',
                    'aria-expanded': activeNoticePopover === 'truncation' ? 'true' : 'false',
                    onClick: () => togglePopover('truncation')
                  },
                  renderIcon(React, leader.pmTruncation?.phase === 'continuing' ? 'refresh' : 'alert', 12, '#f59e0b'),
                  h('span', null, leader.pmTruncation?.phase === 'continuing' ? '自动续写中' : '输出截断')
                )
              : null,
            useCompactCapsuleStrip && deliverableTrayEl
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: `pm-studio-notice-capsule tone-teal${activeNoticePopover === 'deliverables' ? ' active' : ''}`,
                    'data-pm-capsule': 'deliverables',
                    'aria-expanded': activeNoticePopover === 'deliverables' ? 'true' : 'false',
                    onClick: () => togglePopover('deliverables')
                  },
                  renderIcon(React, 'fileText', 12, '#34d399'),
                  h('span', null, `产物 ${visibleDeliverables.length}`)
                )
              : null,
            useCompactCapsuleStrip && digestCardEl
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: `pm-studio-notice-capsule tone-warn${activeNoticePopover === 'digest' ? ' active' : ''}`,
                    'data-pm-capsule': 'digest',
                    'aria-expanded': activeNoticePopover === 'digest' ? 'true' : 'false',
                    onClick: () => togglePopover('digest')
                  },
                  renderIcon(React, 'layers', 12, '#60a5fa'),
                  h('span', null, `归档 ${digestTotalCount}`)
                )
              : null,
            feedbackEvents.length > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: `pm-studio-notice-capsule tone-info${activeNoticePopover === 'feedback' ? ' active' : ''}`,
                    'data-pm-capsule': 'feedback',
                    'aria-expanded': activeNoticePopover === 'feedback' ? 'true' : 'false',
                    onClick: () => togglePopover('feedback')
                  },
                  renderIcon(React, 'bell', 12, '#38bdf8'),
                  h('span', null, `回传动态 ${feedbackEvents.length}`)
                )
              : null,
            useCompactCapsuleStrip && historyDividerEl
              ? h(
                  'div',
                  { className: 'pm-studio-notice-capsule-group' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: `pm-studio-notice-capsule${activeNoticePopover === 'history' ? ' active' : ''}`,
                      'data-pm-capsule': 'history',
                      'aria-expanded': activeNoticePopover === 'history' ? 'true' : 'false',
                      onClick: () => togglePopover('history')
                    },
                    renderIcon(React, 'clock', 12, 'currentColor'),
                    h('span', null, `历史段 ${priorSegments.length}`)
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-notice-capsule-dismiss',
                      'data-pm-segment-dismiss': 'true',
                      'aria-label': '关闭历史分段提示条（不再显示）',
                      title: '关闭历史分段提示（可在设置中重新开启）',
                      onClick: () => {
                        setActiveNoticePopover((cur) => (cur === 'history' ? null : cur));
                        handleSetHistoryBannerDismissed(true);
                      }
                    },
                    renderIcon(React, 'close', 10, 'currentColor')
                  )
                )
              : null
          ),
          activePopoverBody
            ? h(
                'div',
                {
                  className: 'pm-studio-notice-popover',
                  role: 'region',
                  'aria-label': '展开的通知详情浮层',
                  'data-pm-notice-popover': activeNoticePopover
                },
                activePopoverBody
              )
            : null
        );
      };

      return h(
        'div',
        { className: 'pm-studio-stream-wrap' },
        renderStatusBanner(),
        useCompactCapsuleStrip ? null : mergeBannerEl,
        useCompactCapsuleStrip ? null : digestCardEl,
        useCompactCapsuleStrip ? null : truncationBannerEl,
        useCompactCapsuleStrip ? null : deliverableTrayEl,
        useCompactCapsuleStrip ? null : historyDividerEl,
        renderCompactStrip(),
        h(NativeSessionPane, {
          sessionId: props.verifiedPmSessionId !== undefined ? props.verifiedPmSessionId : (leader.pmSessionId ?? null),
          headline: `${leader.name} · 项目经理`,
          role: 'pm',
          timeline: leader.timeline,
          milestones: leader.recentMessageEnvelopes,
          onSelectHistorySegment: (segId) => {
            setActiveNoticePopover(null);
            setHistoryDrawerSegmentId(segId);
          },
          loadingText: '正在初始化原生 PM 会话...',
          SessionProvider: props.SessionProvider,
          renderSlot: props.renderSlot,
          onOpenNativeSession: props.onOpenNativeSession,
          onRetryResolve: () => props.onRecoverPmSession(leader.id),
          onSessionMissing: () => props.onRecoverPmSession(leader.id)
        }),
        renderHistoryReadonlyDrawer()
      );
    };

    const renderStatusTab = () => {
      const activeRepo = repoSources.find((r) => r.id === selectedRepoId) ?? null;
      const openManagedFile = (fileName: 'project.md' | 'memory.md') => {
        if (openFile === fileName) {
          setOpenFile(null);
          return;
        }
        setOpenFile(fileName);
        setFileDraft(fileName === 'project.md' ? effectiveProjectFile ?? '' : effectiveMemoryFile ?? '');
      };

      const activeLeaderTasks = leaderTasks.filter((t) => t.read !== true);
      const runningCount = activeLeaderTasks.filter((t) => t.status === 'running').length;
      const urgentCount = activeLeaderTasks.filter((t) => t.status === 'error' || t.status === 'confirm').length;
      const doneCount = activeLeaderTasks.filter((t) => t.status === 'done').length;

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
      const goalLine = extractProjectGoalLine(effectiveProjectFile);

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
                  pendingMerges.length > 0 || activeLeaderTasks.length > 0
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
                        ...activeLeaderTasks.map((t) => {
                          const dotColor =
                            t.status === 'error'
                              ? '#f87171'
                              : t.status === 'confirm'
                                ? '#facc15'
                                : t.status === 'done'
                                  ? '#34d399'
                                  : '#4e8ef7';
                          return h(
                            'div',
                            {
                              key: t.id,
                              className: 'pm-studio-stream-row',
                              style: { cursor: 'pointer' },
                              onClick: () =>
                                t.kind === 'qa'
                                  ? props.onSelectTarget({
                                      type: 'qa',
                                      pmId: leader.id,
                                      ...(t.sessionId ? { sessionId: t.sessionId } : {})
                                    })
                                  : props.onSelectTarget({ type: 'task', taskId: t.id, pmId: leader.id })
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
                                    : t.kind === 'qa'
                                      ? h(
                                          'span',
                                          { className: 'pm-studio-qa-chip' },
                                          renderIcon(React, 'message', 10, '#38bdf8'),
                                          '只读调研'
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
                      h('span', { className: 'pm-studio-sec-badge' }, formatBytes(effectiveProjectFile)),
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
                      h('span', { className: 'pm-studio-sec-badge' }, formatBytes(effectiveMemoryFile)),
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

          // Project-level New Task Model Preference (跟随 PM / 全局设置 / 自定义)
          (() => {
            const projectOverride = leader.prefOverrides?.taskModel;
            const globalTaskModel: TaskModelPreference = props.globalPreferences?.taskModel ?? { mode: 'follow_pm' };
            const inheritGlobal = projectOverride === undefined;
            const currentValue: TaskModelPreference = projectOverride ?? globalTaskModel;
            const modeBadge = inheritGlobal
              ? '全局设置'
              : currentValue.mode === 'follow_pm'
                ? '跟随 PM'
                : '自定义';

            return h(
              'div',
              { className: 'pm-studio-sec', 'data-pm-project-model-pref': 'true' },
              h(
                'div',
                {
                  className: 'pm-studio-sec-head',
                  onClick: () => setSections((s) => ({ ...s, model: !s.model }))
                },
                h(
                  'span',
                  { className: 'pm-studio-sec-title' },
                  renderIcon(React, sections.model ? 'chevDown' : 'chevRight', 12, '#787886'),
                  h('span', null, '项目模型偏好'),
                  h('span', { className: inheritGlobal ? 'pm-studio-default-tag' : 'pm-studio-override-tag' }, modeBadge)
                ),
                h(
                  'div',
                  { className: 'pm-studio-sec-right', onClick: (ev: MouseEvent) => ev.stopPropagation() },
                  modelSavedNotice
                    ? h(
                        'span',
                        { className: 'pm-studio-saved-tag', 'data-pm-pref-saved': 'true' },
                        renderIcon(React, 'check', 11, '#34d399'),
                        modelSavedNotice
                      )
                    : null
                )
              ),
              sections.model
                ? h(
                    'div',
                    { className: 'pm-studio-pref-list' },
                    h(TaskModelPicker, {
                      pmId: leader.id,
                      scope: 'project',
                      inheritGlobal,
                      globalValue: globalTaskModel,
                      value: currentValue,
                      availableModels: props.availableModels ?? [],
                      pmModelSelection: leader.pmModelSelection ?? null,
                      onInheritGlobal: () => {
                        props.onSetProjectTaskModel?.(leader.id, null);
                        flashModelSaved('已切回全局设置');
                      },
                      onChange: (next) => {
                        props.onSetProjectTaskModel?.(leader.id, next);
                        flashModelSaved('已保存');
                      }
                    })
                  )
                : null
            );
          })(),

          // Collapsible historical PM segments (compact paginated table)
          (() => {
            if (historySegmentRows.length === 0) return null;
            const pagedHistory = paginateItems(historySegmentRows, historyPage, STATUS_TABLE_PAGE_SIZE);
            return h(
              'section',
              { className: 'pm-studio-sec', 'data-pm-history-fold': 'true' },
              h(
                'div',
                {
                  className: 'pm-studio-sec-head pm-studio-sec-hd',
                  onClick: () => setSections((s) => ({ ...s, history: !s.history }))
                },
                h(
                  'span',
                  { className: 'pm-studio-sec-title' },
                  renderIcon(React, sections.history ? 'chevDown' : 'chevRight', 12),
                  h('span', null, '历史 PM 分段'),
                  h('span', { className: 'pm-studio-sec-badge' }, `${historySegmentRows.length} 段只读留存`)
                )
              ),
              sections.history
                ? h(
                    'div',
                    { className: 'pm-studio-sec-body' },
                    h(
                      'div',
                      { className: 'pm-studio-tbl-card', 'data-pm-history-table-card': 'true' },
                      h(
                        'div',
                        { className: 'pm-studio-tbl-wrap' },
                        h(
                          'table',
                          { className: 'pm-studio-tbl history-tbl', 'data-pm-history-table': 'true' },
                          h(
                            'thead',
                            null,
                            h(
                              'tr',
                              null,
                              h('th', { className: 'col-idx' }, '序号'),
                              h('th', { className: 'col-period' }, '时段 / 标题'),
                              h('th', { className: 'col-summary' }, '摘要说明'),
                              h('th', { className: 'col-action' }, '操作')
                            )
                          ),
                          h(
                            'tbody',
                            null,
                            ...pagedHistory.items.map((row, idx) =>
                              h(
                                'tr',
                                {
                                  key: row.key,
                                  'data-pm-history-row': row.key
                                },
                                h('td', { className: 'col-idx' }, String(pagedHistory.startIndex + idx + 1)),
                                h(
                                  'td',
                                  { className: 'col-period' },
                                  h(
                                    'span',
                                    { className: 'pm-studio-tbl-cell-primary', title: row.periodTitle },
                                    row.periodTitle
                                  )
                                ),
                                h(
                                  'td',
                                  { className: 'col-summary' },
                                  h(
                                    'span',
                                    { className: 'pm-studio-tbl-cell-secondary', title: row.summary },
                                    row.summary
                                  )
                                ),
                                h(
                                  'td',
                                  { className: 'col-action' },
                                  row.sessionId && props.onSwitchPmSession
                                    ? h(
                                        'button',
                                        {
                                          type: 'button',
                                          className: 'pm-studio-tbl-act-btn',
                                          disabled: props.busy,
                                          title: `回看分段：${row.periodTitle}`,
                                          'data-pm-history-switch': row.sessionId,
                                          onClick: () => props.onSwitchPmSession?.(leader.id, row.sessionId!)
                                        },
                                        renderIcon(React, 'clock', 11),
                                        '回看此段'
                                      )
                                    : h(
                                        'span',
                                        {
                                          className: 'pm-studio-tbl-pill tone-neutral',
                                          title: '前文已自动衔接并只读留存'
                                        },
                                        '只读留存'
                                      )
                                )
                              )
                            )
                          )
                        )
                      ),
                      renderStatusTablePagination(React, {
                        page: pagedHistory.page,
                        totalPages: pagedHistory.totalPages,
                        totalItems: pagedHistory.totalItems,
                        testIdPrefix: 'history',
                        onPageChange: (next) => setHistoryPage(next)
                      })
                    ),
                    isHistoryBannerDismissed
                      ? h(
                          'div',
                          { className: 'pm-studio-seg-restore-row', 'data-pm-segment-restore-row': 'true' },
                          h('span', { className: 'pm-studio-seg-restore-text' }, '对话顶部历史分段提示条已隐藏（旧历史仍保留）'),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'pm-studio-btn sm',
                              'data-pm-segment-restore': 'true',
                              onClick: () => handleSetHistoryBannerDismissed(false)
                            },
                            '重新显示提示条'
                          )
                        )
                      : null
                  )
                : null
            );
          })(),

          // Collapsible recent auto-archived sessions history (compact paginated & searchable table)
          (() => {
            const isAutoArchiveNoticeHidden =
              props.globalPreferences?.autoArchiveDigestNotice === 'hide' ||
              Boolean(leader.autoArchiveDigestDismissedAt);
            if (recentAutoArchivedAll.length === 0 && !isAutoArchiveNoticeHidden) return null;
            const badgeText =
              recentAutoArchivedAll.length > 0
                ? `${recentAutoArchivedAll.length} 条可恢复`
                : '顶部提示已关闭';
            const pagedArchived = paginateItems(filteredAutoArchived, archivePage, STATUS_TABLE_PAGE_SIZE);
            const handleHistoryRestore = (sessionId: string) => {
              if (!props.onRestoreArchivedSession || props.busy || historyRestoringSessionId) return;
              setHistoryRestoringSessionId(sessionId);
              void Promise.resolve(props.onRestoreArchivedSession(leader.id, sessionId)).finally(() => {
                setHistoryRestoringSessionId((cur) => (cur === sessionId ? null : cur));
              });
            };
            const handleEnableAutoArchiveNotice = () => {
              if (!props.onSetAutoArchiveDigestNotice || props.busy || autoArchiveNoticeUpdating) return;
              setAutoArchiveNoticeUpdating(true);
              void Promise.resolve(props.onSetAutoArchiveDigestNotice('show')).finally(() => {
                setAutoArchiveNoticeUpdating(false);
              });
            };
            return h(
              'section',
              { className: 'pm-studio-sec', 'data-pm-auto-archive-history': 'true' },
              h(
                'div',
                {
                  className: 'pm-studio-sec-head pm-studio-sec-hd',
                  onClick: () => setSections((s) => ({ ...s, autoArchive: !s.autoArchive }))
                },
                h(
                  'span',
                  { className: 'pm-studio-sec-title' },
                  renderIcon(React, sections.autoArchive ? 'chevDown' : 'chevRight', 12),
                  h('span', null, '最近自动归档'),
                  h('span', { className: 'pm-studio-sec-badge' }, badgeText)
                )
              ),
              sections.autoArchive
                ? h(
                    'div',
                    { className: 'pm-studio-sec-body' },
                    recentAutoArchivedAll.length > 0
                      ? h(
                          'div',
                          { className: 'pm-studio-tbl-card', 'data-pm-archive-table-card': 'true' },
                          h(
                            'div',
                            { className: 'pm-studio-tbl-toolbar' },
                            h(
                              'div',
                              { className: 'pm-studio-tbl-search-box' },
                              renderIcon(React, 'search', 12),
                              h('input', {
                                type: 'text',
                                className: 'pm-studio-tbl-search-input',
                                value: archiveQuery,
                                placeholder: '搜索会话标题或归档原因…',
                                'aria-label': '搜索最近自动归档记录',
                                'data-pm-archive-search': 'true',
                                onChange: (ev: { target: { value: string } }) => {
                                  setArchiveQuery(ev.target.value);
                                  setArchivePage(1);
                                }
                              }),
                              archiveQuery
                                ? h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'pm-studio-tbl-search-clear',
                                      title: '清空关键词',
                                      'aria-label': '清空关键词',
                                      'data-pm-archive-search-clear': 'true',
                                      onClick: () => {
                                        setArchiveQuery('');
                                        setArchivePage(1);
                                      }
                                    },
                                    renderIcon(React, 'close', 11)
                                  )
                                : null
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pm-studio-tbl-tool-btn',
                                disabled: !archiveQuery,
                                'data-pm-archive-search-reset': 'true',
                                onClick: () => {
                                  setArchiveQuery('');
                                  setArchivePage(1);
                                }
                              },
                              renderIcon(React, 'refresh', 11),
                              '重置'
                            ),
                            h('span', { className: 'pm-studio-tbl-toolbar-hint' }, '每页 5 条 · 恢复不丢失历史')
                          ),
                          h(
                            'div',
                            { className: 'pm-studio-tbl-wrap' },
                            h(
                              'table',
                              { className: 'pm-studio-tbl archive-tbl', 'data-pm-archive-table': 'true' },
                              h(
                                'thead',
                                null,
                                h(
                                  'tr',
                                  null,
                                  h('th', { className: 'col-idx' }, '序号'),
                                  h('th', { className: 'col-title' }, '会话标题'),
                                  h('th', { className: 'col-reason' }, '归档原因'),
                                  h('th', { className: 'col-action' }, '操作')
                                )
                              ),
                              h(
                                'tbody',
                                null,
                                ...(pagedArchived.items.length > 0
                                  ? pagedArchived.items.map((item, idx) => {
                                      const restoring = historyRestoringSessionId === item.sessionId;
                                      const reasonTone = classifyArchiveReasonTone(item.reason);
                                      return h(
                                        'tr',
                                        {
                                          key: `hist-arc-${item.sessionId}`,
                                          'data-pm-history-archived-item': item.sessionId
                                        },
                                        h('td', { className: 'col-idx' }, String(pagedArchived.startIndex + idx + 1)),
                                        h(
                                          'td',
                                          { className: 'col-title' },
                                          h(
                                            'span',
                                            { className: 'pm-studio-tbl-cell-primary', title: item.title },
                                            item.title
                                          )
                                        ),
                                        h(
                                          'td',
                                          { className: 'col-reason' },
                                          h(
                                            'span',
                                            {
                                              className: `pm-studio-tbl-pill tone-${reasonTone}`,
                                              'data-pm-archive-reason-pill': reasonTone,
                                              title: item.reason
                                            },
                                            item.reason
                                          )
                                        ),
                                        h(
                                          'td',
                                          { className: 'col-action' },
                                          h(
                                            'button',
                                            {
                                              type: 'button',
                                              className: `pm-studio-tbl-act-btn${restoring ? ' is-loading' : ''}`,
                                              'data-pm-history-restore-archived': item.sessionId,
                                              disabled: props.busy || Boolean(historyRestoringSessionId),
                                              title: `恢复会话：${item.title}`,
                                              onClick: () => handleHistoryRestore(item.sessionId)
                                            },
                                            renderIcon(React, 'restore', 11),
                                            restoring ? '恢复中…' : '恢复'
                                          )
                                        )
                                      );
                                    })
                                  : [
                                      h(
                                        'tr',
                                        { key: 'hist-arc-no-match', className: 'pm-studio-tbl-empty-row' },
                                        h(
                                          'td',
                                          { colSpan: 4 },
                                          h(
                                            'div',
                                            { className: 'pm-studio-tbl-empty-inline' },
                                            h('span', null, `未找到匹配「${archiveQuery.trim()}」的归档记录`),
                                            h(
                                              'button',
                                              {
                                                type: 'button',
                                                className: 'pm-studio-btn sm',
                                                onClick: () => {
                                                  setArchiveQuery('');
                                                  setArchivePage(1);
                                                }
                                              },
                                              '清空筛选'
                                            )
                                          )
                                        )
                                      )
                                    ])
                              )
                            )
                          ),
                          renderStatusTablePagination(React, {
                            page: pagedArchived.page,
                            totalPages: pagedArchived.totalPages,
                            totalItems: pagedArchived.totalItems,
                            filteredFromTotal: recentAutoArchivedAll.length,
                            testIdPrefix: 'archive',
                            onPageChange: (next) => setArchivePage(next)
                          })
                        )
                      : h(
                          'div',
                          { className: 'pm-studio-tbl-card' },
                          h(
                            'div',
                            { className: 'pm-studio-tbl-empty-box', 'data-pm-archive-empty': 'true' },
                            '暂无最近自动归档记录；后台自动收纳的旧会话会留存在此，随时可一键恢复。'
                          )
                        ),
                    isAutoArchiveNoticeHidden
                      ? h(
                          'div',
                          {
                            className: 'pm-studio-seg-restore-row',
                            'data-pm-auto-archive-restore-row': 'true'
                          },
                          h('span', { className: 'pm-studio-seg-restore-text' }, '对话顶部自动收纳回执提示已关闭（后台仍安全归档，不删除会话）'),
                          props.onSetAutoArchiveDigestNotice
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'pm-studio-btn sm',
                                  'data-pm-auto-archive-enable-notice': 'true',
                                  disabled: props.busy || autoArchiveNoticeUpdating,
                                  onClick: handleEnableAutoArchiveNotice
                                },
                                autoArchiveNoticeUpdating ? '处理中…' : '重新显示回执'
                              )
                            : null
                        )
                      : null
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
        { className: 'pm-studio-wb-head', 'data-pm-wb-head-compact': 'true' },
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
          )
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
      tab === 'chat' ? renderChatTab() : renderStatusTab(),
      lightPreviewItem && props.onPreviewDeliverableContent && props.onOpenDeliverable
        ? h(PmLightPreviewDrawer, {
            leaderId: leader.id,
            item: lightPreviewItem,
            onLoadPreview: props.onPreviewDeliverableContent,
            onOpenExternal: props.onOpenDeliverable,
            onOpenNativeSidebar: props.onPreviewDeliverable
              ? (item) => {
                  setLightPreviewItem(null);
                  props.onPreviewDeliverable?.(item);
                }
              : undefined,
            onClose: () => setLightPreviewItem(null)
          })
        : null
    );
  };
}
