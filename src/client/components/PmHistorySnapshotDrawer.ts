import type { PmSegmentSnapshot } from '../../contracts/office-panel.schema.js';
import { renderIcon } from '../icons.js';
import {
  formatSegmentPeriodRange,
  formatSnapshotBytesCompact,
  formatSnapshotClock,
  formatSnapshotDateTime,
  type HistorySegmentRow
} from '../status-record-table.js';
import type { ReactElementLike, ReactRuntime } from '../types.js';

export interface PmHistorySnapshotDrawerProps {
  /** Currently reviewed segment; `null` keeps the drawer closed. */
  readonly row: HistorySegmentRow | null;
  /** Static snapshot body read once from disk; `null` renders the explicit empty state. */
  readonly snapshot: PmSegmentSnapshot | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onRetry: () => void;
}

interface DragState {
  readonly startY: number;
  readonly startHeight: number;
}

const EMPTY_STATE_TITLE = '该历史分段暂无对话静态快照';
const EMPTY_STATE_DESC =
  '此分段归档于「静态快照」机制上线之前，磁盘仅保留换段交接摘要与元信息，未落盘原始消息序列；为遵守离线只读原则，抽屉不会尝试动态挂载旧会话。';

/**
 * Bottom sheet that renders one history segment's static conversation snapshot.
 *
 * Strictly offline: the body comes from a single read of `<segId>.messages.json`; the drawer never
 * mounts a native session, never opens an event stream and exposes no input or side effects.
 */
export function createPmHistorySnapshotDrawer(React: ReactRuntime) {
  return function PmHistorySnapshotDrawer(props: PmHistorySnapshotDrawerProps): ReactElementLike | null {
    const h = React.createElement;
    const { row, snapshot, loading, error } = props;
    const [detailsExpanded, setDetailsExpanded] = React.useState<boolean>(false);
    const [heightMode, setHeightMode] = React.useState<'half' | 'full'>('half');
    const [dragHeight, setDragHeight] = React.useState<number | null>(null);
    const closeBtnRef = React.useRef<HTMLButtonElement>(null);
    const sheetRef = React.useRef<HTMLDivElement>(null);
    const dragRef = React.useRef<DragState | null>(null);
    const open = row !== null;

    React.useEffect(() => {
      if (!open) return;
      setDetailsExpanded(false);
      setHeightMode('half');
      setDragHeight(null);
      const timer = window.setTimeout(() => closeBtnRef.current?.focus(), 60);
      return () => window.clearTimeout(timer);
    }, [open, row?.segmentId]);

    React.useEffect(() => {
      if (!open) return;
      const onKeyDown = (ev: KeyboardEvent): void => {
        if (ev.key !== 'Escape') return;
        ev.preventDefault();
        props.onClose();
      };
      document.addEventListener('keydown', onKeyDown);
      return () => document.removeEventListener('keydown', onKeyDown);
    }, [open, props.onClose]);

    if (!row) return null;

    const handleDragStart = (ev: PointerEvent): void => {
      if (ev.button !== 0) return;
      const sheet = sheetRef.current;
      if (!sheet) return;
      const startHeight = sheet.getBoundingClientRect().height;
      dragRef.current = { startY: ev.clientY, startHeight };
      (ev.currentTarget as HTMLElement).setPointerCapture?.(ev.pointerId);
      setDragHeight(startHeight);
    };

    const handleDragMove = (ev: PointerEvent): void => {
      const drag = dragRef.current;
      if (!drag) return;
      const viewport = window.innerHeight;
      setDragHeight(Math.max(180, Math.min(viewport * 0.95, drag.startHeight + (drag.startY - ev.clientY))));
    };

    const handleDragEnd = (): void => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      const height = sheetRef.current?.getBoundingClientRect().height ?? drag.startHeight;
      setDragHeight(null);
      if (height < window.innerHeight * 0.34) {
        props.onClose();
        return;
      }
      setHeightMode(height >= window.innerHeight * 0.76 ? 'full' : 'half');
    };

    const periodText = formatSegmentPeriodRange(row.periodStartIso, row.periodEndIso);
    const reasonText = row.rolloverReason ?? '未记录换段原因';
    const capturedText = row.snapshot ? formatSnapshotDateTime(row.snapshot.capturedAt) : '无快照';
    const sublineItems: { readonly text: string; readonly hint: string }[] = [
      { text: periodText || '时段未知', hint: `时段：${periodText || '未知'}` },
      { text: reasonText, hint: `换段原因：${reasonText}` },
      {
        text: capturedText,
        hint: row.snapshot ? `快照生成时间：${row.snapshot.capturedAt}` : '旧版归档，未生成静态快照'
      }
    ];

    const messages = snapshot?.messages ?? [];
    const userCount = messages.filter((message) => message.role === 'user').length;
    const pmCount = messages.length - userCount;
    const detailsText = snapshot
      ? [
          `对话 ${snapshot.messageCount} 条（用户 ${userCount} · PM ${pmCount}）`,
          `体积 ${formatSnapshotBytesCompact(snapshot.byteSize)} / ${formatSnapshotBytesCompact(snapshot.byteCap)}`,
          ...(snapshot.truncatedCount > 0
            ? [`截断 ${snapshot.truncatedCount} 条 / 原 ${snapshot.originalMessageCount} 条`]
            : [])
        ].join(' · ')
      : '对话 0 条';

    const renderBody = (): ReactElementLike => {
      if (loading) {
        return h('div', { className: 'pm-snap-drawer-loading', 'data-pm-snapshot-loading': 'true' }, '正在读取静态快照…');
      }
      if (error) {
        return h(
          'div',
          { className: 'pm-snap-drawer-error', 'data-pm-snapshot-error': 'true' },
          h('span', { className: 'pm-snap-drawer-error-text' }, error),
          h(
            'button',
            { type: 'button', className: 'pm-studio-btn sm', onClick: () => props.onRetry() },
            '重试读取'
          )
        );
      }
      if (!snapshot || messages.length === 0) {
        const kv: [string, string][] = [
          ['分段标识', row.segmentId],
          ['归档原因', reasonText],
          ['时间区间', periodText || '未知'],
          ['交接摘要', row.summary]
        ];
        return h(
          'div',
          { className: 'pm-snap-empty', 'data-pm-snapshot-empty': 'true' },
          h('div', { className: 'pm-snap-empty-icon' }, renderIcon(React, 'archive', 22)),
          h('h3', { className: 'pm-snap-empty-title' }, EMPTY_STATE_TITLE),
          h('p', { className: 'pm-snap-empty-desc' }, EMPTY_STATE_DESC),
          h(
            'div',
            { className: 'pm-snap-empty-meta' },
            ...kv.map(([label, value]) =>
              h(
                'div',
                { key: label, className: 'pm-snap-empty-kv' },
                h('span', { className: 'pm-snap-empty-k' }, label),
                h('span', { className: 'pm-snap-empty-v' }, value)
              )
            )
          )
        );
      }
      return h(
        'div',
        { className: 'pm-snap-msg-list', 'data-pm-snapshot-messages': 'true' },
        ...messages.map((message) =>
          h(
            'article',
            {
              key: message.id,
              className: `pm-snap-msg kind-${message.role}`,
              'data-pm-snapshot-msg': message.role
            },
            h(
              'div',
              { className: 'pm-snap-msg-head' },
              h(
                'span',
                { className: 'pm-snap-msg-role' },
                renderIcon(React, message.role === 'user' ? 'user' : 'pm', 13),
                message.role === 'user' ? '用户' : 'PM'
              ),
              h('span', { className: 'pm-snap-msg-ts' }, formatSnapshotClock(message.ts))
            ),
            h(
              'p',
              { className: 'pm-snap-msg-text' },
              message.text,
              message.clipped
                ? h('span', { className: 'pm-snap-msg-clipped' }, '…（超长已截断）')
                : null
            )
          )
        )
      );
    };

    const sheetClass = [
      'pm-snap-drawer-sheet',
      heightMode === 'full' ? 'mode-full' : '',
      dragHeight !== null ? 'is-dragging' : ''
    ]
      .filter(Boolean)
      .join(' ');

    return h(
      'div',
      { className: 'pm-snap-drawer-root', 'data-pm-snapshot-drawer': 'true' },
      h('div', { className: 'pm-snap-drawer-backdrop', onClick: () => props.onClose() }),
      h(
        'div',
        {
          ref: sheetRef,
          className: sheetClass,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': `历史分段快照：${row.title}`,
          ...(dragHeight !== null ? { style: { height: `${dragHeight}px` } } : {})
        },
        h(
          'div',
          {
            className: 'pm-snap-drawer-drag',
            title: '拖拽调整高度，双击切换半屏 / 全屏',
            onPointerDown: handleDragStart,
            onPointerMove: handleDragMove,
            onPointerUp: handleDragEnd,
            onPointerCancel: handleDragEnd,
            onDoubleClick: () => setHeightMode((mode) => (mode === 'full' ? 'half' : 'full'))
          },
          h('span', { className: 'pm-snap-drawer-handle' })
        ),
        h(
          'div',
          { className: 'pm-snap-drawer-head' },
          h(
            'div',
            { className: 'pm-snap-drawer-head-top' },
            h('h2', { className: 'pm-snap-drawer-title', title: row.title }, row.title),
            h(
              'button',
              {
                ref: closeBtnRef,
                type: 'button',
                className: 'pm-snap-drawer-close',
                title: '关闭抽屉',
                'data-pm-snapshot-close': 'true',
                onClick: () => props.onClose()
              },
              renderIcon(React, 'close', 13),
              '关闭'
            )
          ),
          h(
            'div',
            { className: 'pm-snap-drawer-subline' },
            h(
              'span',
              { className: 'pm-snap-drawer-subline-items' },
              ...sublineItems.flatMap((item, index) => [
                index > 0 ? h('span', { key: `sep-${index}`, className: 'pm-snap-drawer-subline-sep' }, '·') : null,
                h('span', { key: `item-${index}`, title: item.hint }, item.text)
              ])
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'pm-snap-drawer-details-toggle',
                'aria-expanded': detailsExpanded ? 'true' : 'false',
                'data-pm-snapshot-details-toggle': 'true',
                onClick: () => setDetailsExpanded((expanded) => !expanded)
              },
              detailsExpanded ? '收起' : '详情'
            )
          ),
          detailsExpanded
            ? h('div', { className: 'pm-snap-drawer-details', 'data-pm-snapshot-details': 'true' }, detailsText)
            : null
        ),
        h(
          'div',
          { className: 'pm-snap-drawer-body' },
          h('div', { className: 'pm-snap-drawer-scroll', tabIndex: 0 }, renderBody())
        )
      )
    );
  };
}
