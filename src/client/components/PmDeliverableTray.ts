import type { PmDeliverableCategory, PmDeliverableItem } from '../../contracts/office-panel.schema.js';
import type { DeliverableOpenApiResponse } from '../api.js';
import { renderIcon, type IconName } from '../icons.js';
import type { ReactElementLike, ReactRuntime } from '../types.js';

export interface PmDeliverableTrayProps {
  readonly leaderId: string;
  readonly deliverables: readonly PmDeliverableItem[];
  readonly onOpenDeliverable: (
    pmId: string,
    deliverableId: string,
    action?: 'open' | 'reveal'
  ) => Promise<DeliverableOpenApiResponse>;
  readonly onDismissDeliverable: (pmId: string, deliverableId: string) => void;
  readonly onPreviewDeliverable?: (item: PmDeliverableItem) => void;
  readonly onLightPreviewDeliverable?: (item: PmDeliverableItem) => void;
}

const DEFAULT_VISIBLE_COUNT = 2;

function categoryMeta(category: PmDeliverableCategory): {
  readonly icon: IconName;
  readonly color: string;
  readonly label: string;
} {
  switch (category) {
    case 'html':
      return { icon: 'globe', color: '#38bdf8', label: 'HTML' };
    case 'image':
      return { icon: 'image', color: '#a78bfa', label: '图片' };
    case 'office':
      return { icon: 'table', color: '#34d399', label: 'Office' };
    case 'pdf':
      return { icon: 'fileText', color: '#f87171', label: 'PDF' };
    case 'data':
      return { icon: 'table', color: '#fbbf24', label: '数据' };
    case 'document':
      return { icon: 'fileText', color: '#93c5fd', label: '文档' };
    case 'archive':
      return { icon: 'file', color: '#fb923c', label: '压缩包' };
    default:
      return { icon: 'file', color: '#9ca3af', label: '文件' };
  }
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatShortTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `${hh}:${mm}`;
  }
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${month}-${day} ${hh}:${mm}`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to textarea copy
  }
  try {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    }
  } catch {
    // ignore
  }
  return false;
}

export function createPmDeliverableTray(React: ReactRuntime) {
  const h = React.createElement;

  return function PmDeliverableTray(props: PmDeliverableTrayProps): ReactElementLike | null {
    const [expanded, setExpanded] = React.useState<boolean>(false);
    const [openingId, setOpeningId] = React.useState<string | null>(null);
    const [feedback, setFeedback] = React.useState<{
      readonly deliverableId: string;
      readonly kind: 'ok' | 'copied' | 'error';
      readonly message: string;
      readonly code?: string;
      readonly item: PmDeliverableItem;
    } | null>(null);
    const clearTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

    React.useEffect(() => {
      setExpanded(false);
      setOpeningId(null);
      setFeedback(null);
    }, [props.leaderId]);

    React.useEffect(() => {
      return () => {
        if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
      };
    }, []);

    const visibleItems = props.deliverables.filter((item) => !item.dismissedAt);
    if (visibleItems.length === 0) {
      return null;
    }

    const shownItems = expanded ? visibleItems : visibleItems.slice(0, DEFAULT_VISIBLE_COUNT);

    const scheduleAutoClear = () => {
      if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
      clearTimerRef.current = setTimeout(() => {
        setFeedback((cur) => (cur && cur.kind !== 'error' ? null : cur));
        clearTimerRef.current = null;
      }, 2600);
    };

    const handleOpen = (item: PmDeliverableItem, action: 'open' | 'reveal' = 'open') => {
      if (openingId === item.id) return;
      if (clearTimerRef.current) {
        clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
      setOpeningId(item.id);
      setFeedback(null);
      void props
        .onOpenDeliverable(props.leaderId, item.id, action)
        .then((res) => {
          if (res.ok) {
            setFeedback({
              deliverableId: item.id,
              kind: 'ok',
              message: action === 'reveal' ? `已定位 ${item.fileName}` : `已用默认应用打开 ${item.fileName}`,
              item
            });
            scheduleAutoClear();
          } else {
            setFeedback({
              deliverableId: item.id,
              kind: 'error',
              code: res.code,
              message: res.error ?? `无法打开 ${item.fileName}`,
              item
            });
          }
        })
        .catch((err: unknown) => {
          setFeedback({
            deliverableId: item.id,
            kind: 'error',
            code: 'OPEN_FAILED',
            message: err instanceof Error ? err.message : `无法打开 ${item.fileName}`,
            item
          });
        })
        .finally(() => {
          setOpeningId((cur) => (cur === item.id ? null : cur));
        });
    };

    const handleCopyPath = (item: PmDeliverableItem) => {
      void copyTextToClipboard(item.filePath).then((ok) => {
        setFeedback({
          deliverableId: item.id,
          kind: ok ? 'copied' : 'error',
          message: ok ? `已复制路径：${item.displayPath}` : `复制失败，路径：${item.filePath}`,
          item
        });
        if (ok) scheduleAutoClear();
      });
    };

    return h(
      'div',
      {
        className: 'pm-studio-dlv-banner',
        'data-pm-deliverable-tray': 'true',
        'data-pm-deliverable-count': String(visibleItems.length)
      },
      h(
        'div',
        { className: 'pm-studio-dlv-head' },
        h(
          'span',
          { className: 'pm-studio-dlv-head-title' },
          renderIcon(React, 'fileText', 12, 'var(--dsw-alias-state-business-primary, #4e8ef7)'),
          h('span', null, '内容产出'),
          h('span', { className: 'pm-studio-dlv-count' }, String(visibleItems.length)),
          h('span', { className: 'pm-studio-dlv-hint' }, '左键直接用默认应用打开')
        ),
        visibleItems.length > DEFAULT_VISIBLE_COUNT
          ? h(
              'button',
              {
                type: 'button',
                className: 'pm-studio-btn sm',
                'data-pm-deliverable-toggle': 'true',
                onClick: () => setExpanded((v) => !v)
              },
              expanded ? '收起' : `查看全部 ${visibleItems.length} 项`
            )
          : null
      ),
      h(
        'div',
        { className: 'pm-studio-dlv-list' },
        ...shownItems.map((item) => {
          const meta = categoryMeta(item.category);
          const isBusy = openingId === item.id;
          const isSuccess = feedback?.deliverableId === item.id && feedback.kind === 'ok';
          const sizeStr = formatFileSize(item.sizeBytes);
          const timeStr = formatShortTime(item.updatedAt);
          const metaParts = [item.displayPath, sizeStr, item.sourceTitle, timeStr].filter(Boolean);
          return h(
            'div',
            {
              key: item.id,
              className: `pm-studio-dlv-row${isBusy ? ' is-loading' : ''}`,
              'data-pm-deliverable-id': item.id,
              'data-pm-deliverable-category': item.category
            },
            h(
              'button',
              {
                type: 'button',
                className: 'pm-studio-dlv-main',
                disabled: isBusy,
                title: `左键用默认应用打开：${item.filePath}`,
                'data-pm-deliverable-open': 'true',
                onClick: () => handleOpen(item, 'open')
              },
              h(
                'span',
                { className: 'pm-studio-dlv-icon' },
                renderIcon(React, meta.icon, 14, meta.color)
              ),
              h(
                'span',
                { className: 'pm-studio-dlv-body' },
                h(
                  'span',
                  { className: 'pm-studio-dlv-title-row' },
                  h('span', { className: 'pm-studio-dlv-name' }, item.fileName),
                  h('span', { className: 'pm-studio-dlv-tag' }, meta.label),
                  isBusy
                    ? h('span', { className: 'pm-studio-dlv-state' }, '打开中...')
                    : isSuccess
                      ? h('span', { className: 'pm-studio-dlv-state ok' }, '已打开')
                      : null
                ),
                h(
                  'span',
                  { className: 'pm-studio-dlv-meta' },
                  item.description ? `${item.description} · ${metaParts.join(' · ')}` : metaParts.join(' · ')
                )
              )
            ),
            h(
              'div',
              { className: 'pm-studio-dlv-actions' },
              props.onLightPreviewDeliverable
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-dlv-act-btn',
                      title: '工作室内置轻预览（不跳离工作室）',
                      'aria-label': `轻预览 ${item.fileName}`,
                      'data-pm-deliverable-preview': 'true',
                      onClick: (ev: MouseEvent) => {
                        ev.stopPropagation();
                        props.onLightPreviewDeliverable?.(item);
                      }
                    },
                    renderIcon(React, 'eye', 12, 'currentColor')
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-dlv-act-btn',
                  title: '在文件夹中定位',
                  'aria-label': `定位 ${item.fileName}`,
                  'data-pm-deliverable-reveal': 'true',
                  onClick: (ev: MouseEvent) => {
                    ev.stopPropagation();
                    handleOpen(item, 'reveal');
                  }
                },
                renderIcon(React, 'folder', 12, 'currentColor')
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-dlv-act-btn',
                  title: '复制路径',
                  'aria-label': `复制 ${item.fileName} 路径`,
                  'data-pm-deliverable-copy': 'true',
                  onClick: (ev: MouseEvent) => {
                    ev.stopPropagation();
                    handleCopyPath(item);
                  }
                },
                renderIcon(React, 'copy', 12, 'currentColor')
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-dlv-act-btn',
                  title: '收起此产出卡片',
                  'aria-label': `收起 ${item.fileName}`,
                  'data-pm-deliverable-dismiss': 'true',
                  onClick: (ev: MouseEvent) => {
                    ev.stopPropagation();
                    props.onDismissDeliverable(props.leaderId, item.id);
                  }
                },
                renderIcon(React, 'close', 11, 'currentColor')
              )
            )
          );
        })
      ),
      feedback && feedback.kind === 'error'
        ? h(
            'div',
            {
              className: 'pm-studio-dlv-error',
              role: 'alert',
              'data-pm-deliverable-error': 'true'
            },
            h(
              'span',
              { className: 'pm-studio-dlv-error-msg' },
              renderIcon(React, 'alert', 12, '#f87171'),
              h('span', null, feedback.message)
            ),
            h(
              'div',
              { className: 'pm-studio-dlv-error-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-btn sm',
                  'data-pm-deliverable-error-copy': 'true',
                  onClick: () => handleCopyPath(feedback.item)
                },
                '复制路径'
              ),
              props.onPreviewDeliverable &&
                feedback.code !== 'FILE_MISSING' &&
                feedback.code !== 'OUTSIDE_WORKSPACE'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-btn sm',
                      'data-pm-deliverable-error-preview': 'true',
                      onClick: () => props.onPreviewDeliverable?.(feedback.item)
                    },
                    '内置预览'
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-dlv-act-btn',
                  title: '关闭提示',
                  onClick: () => setFeedback(null)
                },
                renderIcon(React, 'close', 11, 'currentColor')
              )
            )
          )
        : feedback && feedback.kind === 'copied'
          ? h(
              'div',
              {
                className: 'pm-studio-dlv-notice',
                role: 'status',
                'data-pm-deliverable-notice': 'true'
              },
              feedback.message
            )
          : null
    );
  };
}
