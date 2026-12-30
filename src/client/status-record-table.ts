import type { ArchiveDigestItem, PmLeader } from '../contracts/office-panel.schema.js';
import { renderIcon } from './icons.js';
import type { ReactElementLike, ReactRuntime } from './types.js';

export const STATUS_TABLE_PAGE_SIZE = 5;

export type PaginationToken = number | 'ellipsis';
export type ArchiveReasonTone = 'success' | 'info' | 'warn' | 'neutral';

export interface PaginatedSlice<T> {
  readonly page: number;
  readonly totalPages: number;
  readonly totalItems: number;
  readonly startIndex: number;
  readonly items: readonly T[];
}

export interface HistorySegmentRow {
  readonly key: string;
  readonly periodTitle: string;
  readonly summary: string;
  readonly sessionId: string | null;
}

export function clampPage(
  page: number,
  totalItems: number,
  pageSize: number = STATUS_TABLE_PAGE_SIZE
): number {
  const safeSize = Math.max(1, Math.floor(pageSize || STATUS_TABLE_PAGE_SIZE));
  const totalPages = Math.max(1, Math.ceil(Math.max(0, totalItems) / safeSize));
  const normalized = Number.isFinite(page) ? Math.floor(page) : 1;
  return Math.min(Math.max(1, normalized), totalPages);
}

export function paginateItems<T>(
  items: readonly T[],
  page: number,
  pageSize: number = STATUS_TABLE_PAGE_SIZE
): PaginatedSlice<T> {
  const safeSize = Math.max(1, Math.floor(pageSize || STATUS_TABLE_PAGE_SIZE));
  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safeSize));
  const safePage = clampPage(page, totalItems, safeSize);
  const startIndex = (safePage - 1) * safeSize;
  return {
    page: safePage,
    totalPages,
    totalItems,
    startIndex,
    items: items.slice(startIndex, startIndex + safeSize)
  };
}

export function buildPaginationTokens(
  currentPage: number,
  totalPages: number
): readonly PaginationToken[] {
  const safeTotal = Math.max(1, Math.floor(totalPages));
  const safeCurrent = Math.min(Math.max(1, Math.floor(currentPage)), safeTotal);
  if (safeTotal <= 5) {
    return Array.from({ length: safeTotal }, (_, i) => i + 1);
  }
  if (safeCurrent <= 3) {
    return [1, 2, 3, 4, 'ellipsis', safeTotal];
  }
  if (safeCurrent >= safeTotal - 2) {
    return [1, 'ellipsis', safeTotal - 3, safeTotal - 2, safeTotal - 1, safeTotal];
  }
  return [1, 'ellipsis', safeCurrent - 1, safeCurrent, safeCurrent + 1, 'ellipsis', safeTotal];
}

export function filterAutoArchiveItems(
  items: readonly ArchiveDigestItem[],
  query: string
): readonly ArchiveDigestItem[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return items;
  return items.filter(
    (item) =>
      item.title.toLowerCase().includes(trimmed) ||
      item.reason.toLowerCase().includes(trimmed)
  );
}

export function classifyArchiveReasonTone(reason: string): ArchiveReasonTone {
  const text = reason.trim();
  if (/使命结束|已合并|已完成/.test(text)) return 'success';
  if (/调研/.test(text)) return 'info';
  if (/超期|上一轮|闲置/.test(text)) return 'warn';
  return 'neutral';
}

function formatShortDateLabel(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mm}/${dd}`;
}

export function normalizeHistorySegmentRows(leader: PmLeader): readonly HistorySegmentRow[] {
  const timeline = leader.timeline ?? [];
  const segmentBySessionId = new Map<string, (typeof timeline)[number]>();
  for (const seg of timeline) {
    if (seg.pmSessionId) {
      segmentBySessionId.set(seg.pmSessionId, seg);
    }
  }

  const historyOptions = (leader.pmSessionHistory ?? []).filter((opt) => !opt.current);
  if (historyOptions.length > 0) {
    return historyOptions.map((option) => {
      const shortId = option.sessionId.replace(/^session-/, '').slice(0, 8);
      const matchedSeg = segmentBySessionId.get(option.sessionId);
      const datePrefix = matchedSeg?.dateLabel || formatShortDateLabel(option.updatedAt);
      const baseTitle =
        option.title?.trim() || matchedSeg?.title?.trim() || `历史分段 (${shortId})`;
      const periodTitle =
        datePrefix && !baseTitle.startsWith(datePrefix)
          ? `${datePrefix} · ${baseTitle}`
          : baseTitle;
      return {
        key: option.sessionId,
        periodTitle,
        summary: matchedSeg?.summary?.trim() || '历史 PM 分段已只读留存，可点击回看此段。',
        sessionId: option.sessionId
      };
    });
  }

  const priorSegments = timeline.slice(0, -1);
  return priorSegments.map((seg) => ({
    key: seg.id,
    periodTitle: seg.dateLabel ? `${seg.dateLabel} · ${seg.title}` : seg.title,
    summary: seg.summary?.trim() || '前文已自动衔接并只读留存。',
    sessionId: null
  }));
}

export interface StatusPaginationProps {
  readonly page: number;
  readonly totalPages: number;
  readonly totalItems: number;
  readonly filteredFromTotal?: number;
  readonly testIdPrefix: string;
  readonly onPageChange: (nextPage: number) => void;
}

export function renderStatusTablePagination(
  React: ReactRuntime,
  props: StatusPaginationProps
): ReactElementLike {
  const h = React.createElement;
  const tokens = buildPaginationTokens(props.page, props.totalPages);
  const isFiltered =
    props.filteredFromTotal !== undefined && props.filteredFromTotal !== props.totalItems;
  const summaryText = isFiltered
    ? `筛选 ${props.totalItems} / ${props.filteredFromTotal} 条 · 第 ${props.page} / ${props.totalPages} 页`
    : `共 ${props.totalItems} 条 · 第 ${props.page} / ${props.totalPages} 页`;

  return h(
    'div',
    {
      className: 'pm-studio-tbl-footer',
      [`data-pm-${props.testIdPrefix}-pagination`]: 'true'
    },
    h(
      'span',
      {
        className: 'pm-studio-tbl-page-info',
        [`data-pm-${props.testIdPrefix}-page-info`]: 'true'
      },
      summaryText
    ),
    h(
      'nav',
      {
        className: 'pm-studio-tbl-pager',
        'aria-label': '表格分页导航'
      },
      h(
        'button',
        {
          type: 'button',
          className: 'pm-studio-pg-btn nav',
          disabled: props.page <= 1,
          'aria-label': '上一页',
          [`data-pm-${props.testIdPrefix}-prev`]: 'true',
          onClick: () => props.onPageChange(Math.max(1, props.page - 1))
        },
        renderIcon(React, 'chevLeft', 12),
        h('span', { className: 'pm-studio-pg-nav-label' }, '上一页')
      ),
      ...tokens.map((token, idx) => {
        if (token === 'ellipsis') {
          return h(
            'span',
            {
              key: `ellipsis-${idx}`,
              className: 'pm-studio-pg-ellipsis',
              'aria-hidden': true
            },
            '…'
          );
        }
        const active = token === props.page;
        return h(
          'button',
          {
            key: `page-${token}`,
            type: 'button',
            className: `pm-studio-pg-btn num${active ? ' active' : ''}`,
            'aria-current': active ? 'page' : undefined,
            'aria-label': `第 ${token} 页`,
            [`data-pm-${props.testIdPrefix}-page`]: String(token),
            onClick: () => props.onPageChange(token)
          },
          String(token)
        );
      }),
      h(
        'button',
        {
          type: 'button',
          className: 'pm-studio-pg-btn nav',
          disabled: props.page >= props.totalPages,
          'aria-label': '下一页',
          [`data-pm-${props.testIdPrefix}-next`]: 'true',
          onClick: () => props.onPageChange(Math.min(props.totalPages, props.page + 1))
        },
        h('span', { className: 'pm-studio-pg-nav-label' }, '下一页'),
        renderIcon(React, 'chevRight', 12)
      )
    )
  );
}
