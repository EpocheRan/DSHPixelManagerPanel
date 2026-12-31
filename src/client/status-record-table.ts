import type {
  ArchiveDigestItem,
  PmLeader,
  PmSegmentSnapshotMeta
} from '../contracts/office-panel.schema.js';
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
  readonly segmentId: string;
  readonly dateLabel: string;
  readonly title: string;
  readonly periodTitle: string;
  readonly summary: string;
  readonly rolloverReason?: string;
  readonly createdAt: string;
  readonly createdAtMs: number;
  /** ISO start of the segment period (snapshot start when available, else segment creation). */
  readonly periodStartIso: string;
  /** ISO end of the segment period (snapshot end, else the next segment's creation); null when unknown. */
  readonly periodEndIso: string | null;
  /** Static snapshot facts; null for old segments archived before the snapshot mechanism. */
  readonly snapshot: PmSegmentSnapshotMeta | null;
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

function formatTimeHm(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mi}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatMonthDayTime(date: Date): string {
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** `12-30 14:15 - 18:42` (same day), `12-30 23:10 - 12-31 01:05` (cross day) or `12-30 14:15` (open end). */
export function formatSegmentPeriodRange(startIso: string, endIso: string | null): string {
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) return '';
  const start = new Date(startMs);
  const startText = formatMonthDayTime(start);
  const endMs = endIso ? Date.parse(endIso) : NaN;
  if (!Number.isFinite(endMs) || endMs < startMs) return startText;
  const end = new Date(endMs);
  const sameDay =
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate();
  const endText = sameDay
    ? `${pad2(end.getHours())}:${pad2(end.getMinutes())}`
    : formatMonthDayTime(end);
  return `${startText} - ${endText}`;
}

/** `5.0 KB` / `1.25 MB` for row tags. */
function formatSnapshotBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** `512 KB` / `1.2 MB` for the compact details line. */
export function formatSnapshotBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** `14:16:18` local clock time of one snapshot message. */
export function formatSnapshotClock(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** `2026-12-30 18:42` local date-time of the snapshot capture. */
export function formatSnapshotDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export interface HistorySnapshotTag {
  readonly text: string;
  readonly tone: 'default' | 'warn' | 'empty';
}

/** Row tag: `N 条 · 体积` / `N 条 · 已截断 M 条` / `无快照 · 仅摘要`. */
export function describeHistorySnapshotTag(snapshot: PmSegmentSnapshotMeta | null): HistorySnapshotTag {
  if (!snapshot) return { text: '无快照 · 仅摘要', tone: 'empty' };
  if (snapshot.truncatedCount > 0) {
    return {
      text: `${snapshot.messageCount} 条 · 已截断 ${snapshot.truncatedCount} 条`,
      tone: 'warn'
    };
  }
  return { text: `${snapshot.messageCount} 条 · ${formatSnapshotBytes(snapshot.byteSize)}`, tone: 'default' };
}

export function stripLeadingDateLabel(title: string, dateLabel?: string | null): string {
  let cleaned = title.trim();
  if (!cleaned) return '';
  const patterns: RegExp[] = [];
  const label = dateLabel?.trim();
  if (label) {
    const slashOrDash = label.replace(/\//g, '[/-]');
    patterns.push(new RegExp(`^(?:${escapeRegExp(label)}|${slashOrDash})(?:\\s*[·•—–:-]\\s*|\\s+)`, 'u'));
    patterns.push(new RegExp(`^(?:${escapeRegExp(label)}|${slashOrDash})$`, 'u'));
  }
  patterns.push(/^\d{1,2}[/-]\d{1,2}(?:\s*[·•—–:-]\s*|\s+)/u);

  for (let pass = 0; pass < 3; pass += 1) {
    const prev = cleaned;
    for (const re of patterns) {
      cleaned = cleaned.replace(re, '').trim();
    }
    if (cleaned === prev) break;
  }
  return cleaned || title.trim();
}

function extractShortRolloverTag(reason?: string): string | null {
  const text = reason?.trim();
  if (!text) return null;
  if (/跨天|跨日/.test(text)) return '跨天';
  if (/收工/.test(text)) return '收工';
  if (/高水位|紧急/.test(text)) return '高水位';
  if (/长对话|对话较长/.test(text)) return '长对话';
  if (/迁移/.test(text)) return '存量迁移';
  if (/衔接|换段/.test(text)) return '后台衔接';
  return text.slice(0, 6);
}

interface DraftHistorySegment {
  readonly key: string;
  readonly segmentId: string;
  readonly dateLabel: string;
  readonly title: string;
  readonly summary: string;
  readonly rolloverReason?: string;
  readonly createdAt: string;
  readonly createdAtMs: number;
  readonly periodStartIso: string;
  readonly periodEndIso: string | null;
  readonly snapshot: PmSegmentSnapshotMeta | null;
  readonly origIdx: number;
}

function formatBasePeriodTitle(dateLabel: string, title: string): string {
  const cleanTitle = stripLeadingDateLabel(title, dateLabel) || '工作时段';
  return dateLabel ? `${dateLabel} · ${cleanTitle}` : cleanTitle;
}

/**
 * Single authoritative model for ALL historical PM segment surfaces (status table, top divider
 * banner and timeline minimap): every sealed `timeline` segment except the active one.
 *
 * Returns items in deterministic chronological ascending order (oldest -> newest), with
 * date-deduplicated titles and same-day twin disambiguation.
 */
export function buildUnifiedHistorySegments(leader: PmLeader): readonly HistorySegmentRow[] {
  const timeline = leader.timeline ?? [];
  if (timeline.length <= 1) return [];
  const priorTimeline = timeline.slice(0, -1);

  const nativeTitleBySessionId = new Map<string, string>();
  for (const opt of leader.pmSessionHistory ?? []) {
    const title = opt.title?.trim();
    if (opt.sessionId && !opt.current && title) nativeTitleBySessionId.set(opt.sessionId, title);
  }

  const sessionUsageCount = new Map<string, number>();
  for (const seg of priorTimeline) {
    if (seg.pmSessionId) {
      sessionUsageCount.set(seg.pmSessionId, (sessionUsageCount.get(seg.pmSessionId) ?? 0) + 1);
    }
  }

  const drafts: DraftHistorySegment[] = [];
  for (let idx = 0; idx < priorTimeline.length; idx += 1) {
    const seg = priorTimeline[idx]!;
    const parsedSegMs = Date.parse(seg.createdAt);
    const createdAtMs = Number.isFinite(parsedSegMs) ? parsedSegMs : idx;
    const dateLabel = seg.dateLabel?.trim() || formatShortDateLabel(seg.createdAt) || '';
    const nativeTitle =
      seg.pmSessionId && sessionUsageCount.get(seg.pmSessionId) === 1
        ? nativeTitleBySessionId.get(seg.pmSessionId)
        : undefined;
    const cleanTitle = stripLeadingDateLabel(nativeTitle ?? seg.title?.trim() ?? '工作时段', dateLabel) || '工作时段';
    const periodStartIso = seg.snapshot?.startedAt ?? seg.createdAt;
    const startMs = Date.parse(periodStartIso);
    const next = timeline[idx + 1];
    const nextMs = next ? Date.parse(next.createdAt) : NaN;
    const nextEnd =
      next && Number.isFinite(nextMs) && (!Number.isFinite(startMs) || nextMs >= startMs) ? next.createdAt : null;
    drafts.push({
      key: seg.id,
      segmentId: seg.id,
      dateLabel,
      title: cleanTitle,
      summary: seg.summary?.trim() || '本段未留存交接摘要。',
      ...(seg.rolloverReason ? { rolloverReason: seg.rolloverReason } : {}),
      createdAt: seg.createdAt,
      createdAtMs,
      periodStartIso,
      periodEndIso: seg.snapshot?.endedAt ?? nextEnd,
      snapshot: seg.snapshot ?? null,
      origIdx: idx,
    });
  }

  // Chronological ascending order (oldest -> newest).
  drafts.sort((a, b) => (a.createdAtMs !== b.createdAtMs ? a.createdAtMs - b.createdAtMs : a.origIdx - b.origIdx));

  // Disambiguate identical periodTitle twins deterministically.
  const baseTitles = drafts.map((d) => formatBasePeriodTitle(d.dateLabel, d.title));
  const groups = new Map<string, number[]>();
  baseTitles.forEach((label, i) => {
    const list = groups.get(label) ?? [];
    list.push(i);
    groups.set(label, list);
  });

  const resolvedTitles = [...baseTitles];
  const resolvedRawTitles = drafts.map((d) => d.title);
  for (const [, indices] of groups) {
    if (indices.length <= 1) continue;
    const reasonTags = indices.map((i) => extractShortRolloverTag(drafts[i]!.rolloverReason));
    const hasDistinctReasons =
      reasonTags.every((t): t is string => Boolean(t)) && new Set(reasonTags).size === indices.length;
    if (hasDistinctReasons) {
      indices.forEach((i, pos) => {
        const tag = reasonTags[pos]!;
        const titleWithTag = `${drafts[i]!.title}（${tag}）`;
        resolvedRawTitles[i] = titleWithTag;
        resolvedTitles[i] = drafts[i]!.dateLabel ? `${drafts[i]!.dateLabel} · ${titleWithTag}` : titleWithTag;
      });
      continue;
    }

    const hmTags = indices.map((i) => formatTimeHm(drafts[i]!.createdAt));
    const hasDistinctHm =
      hmTags.every((t): t is string => Boolean(t)) && new Set(hmTags).size === indices.length;
    if (hasDistinctHm) {
      indices.forEach((i, pos) => {
        const hm = hmTags[pos]!;
        resolvedTitles[i] = drafts[i]!.dateLabel
          ? `${drafts[i]!.dateLabel} ${hm} · ${drafts[i]!.title}`
          : `${hm} · ${drafts[i]!.title}`;
      });
      continue;
    }

    indices.forEach((i, pos) => {
      const seqTitle = `${drafts[i]!.title} #${pos + 1}`;
      resolvedRawTitles[i] = seqTitle;
      resolvedTitles[i] = drafts[i]!.dateLabel ? `${drafts[i]!.dateLabel} · ${seqTitle}` : seqTitle;
    });
  }

  return drafts.map((d, i) => ({
    key: d.key,
    segmentId: d.segmentId,
    dateLabel: d.dateLabel,
    title: resolvedRawTitles[i]!,
    periodTitle: resolvedTitles[i]!,
    summary: d.summary,
    ...(d.rolloverReason ? { rolloverReason: d.rolloverReason } : {}),
    createdAt: d.createdAt,
    createdAtMs: d.createdAtMs,
    periodStartIso: d.periodStartIso,
    periodEndIso: d.periodEndIso,
    snapshot: d.snapshot
  }));
}

export function normalizeHistorySegmentRows(leader: PmLeader): readonly HistorySegmentRow[] {
  return [...buildUnifiedHistorySegments(leader)].reverse();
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
