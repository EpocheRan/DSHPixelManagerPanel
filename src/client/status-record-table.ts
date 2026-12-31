import type {
  ArchiveDigestItem,
  ChatMessage,
  PmHistorySegment,
  PmLeader,
  PmSessionHistoryOption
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
  readonly segmentId: string | null;
  readonly dateLabel: string;
  readonly title: string;
  readonly periodTitle: string;
  readonly summary: string;
  readonly rolloverReason?: string;
  /** Switchable non-current historical PM session ID (null when read-only or same as current session). */
  readonly sessionId: string | null;
  /** Underlying DSH session ID for on-demand read-only message loading (may equal current session for shared logical segments). */
  readonly sourceSessionId: string | null;
  readonly createdAt: string;
  readonly createdAtMs: number;
  readonly messages: readonly ChatMessage[];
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

function isLegacyMigrationSegment(seg: PmHistorySegment): boolean {
  return seg.id.startsWith('seg-legacy-') || seg.rolloverReason === '存量迁移归档';
}

interface DraftHistorySegment {
  readonly key: string;
  readonly segmentId: string | null;
  readonly dateLabel: string;
  readonly title: string;
  readonly summary: string;
  readonly rolloverReason?: string;
  readonly sessionId: string | null;
  readonly sourceSessionId: string | null;
  readonly createdAt: string;
  readonly createdAtMs: number;
  readonly origIdx: number;
  readonly messages: readonly ChatMessage[];
}

function formatBasePeriodTitle(dateLabel: string, title: string): string {
  const cleanTitle = stripLeadingDateLabel(title, dateLabel) || '工作时段';
  return dateLabel ? `${dateLabel} · ${cleanTitle}` : cleanTitle;
}

/**
 * Single authoritative model for ALL historical PM segment surfaces (readonly drawer,
 * status table, top divider banner, compact capsule, and timeline minimap).
 *
 * Returns items in deterministic chronological ascending order (oldest -> newest),
 * with deduplicated sessions, repaired legacy timestamps, date-deduplicated titles,
 * and same-day twin disambiguation.
 */
export function buildUnifiedHistorySegments(leader: PmLeader): readonly HistorySegmentRow[] {
  const timeline = leader.timeline ?? [];
  const rawPriorTimeline = timeline.length > 1 ? timeline.slice(0, -1) : [];

  const optionBySessionId = new Map<string, PmSessionHistoryOption>();
  for (const opt of leader.pmSessionHistory ?? []) {
    if (opt.sessionId) {
      optionBySessionId.set(opt.sessionId, opt);
    }
  }

  // Drop empty legacy migration stubs when a richer non-legacy segment already carries the same pmSessionId.
  const nonLegacySessionIds = new Set<string>();
  for (const seg of rawPriorTimeline) {
    if (!isLegacyMigrationSegment(seg) && seg.pmSessionId) {
      nonLegacySessionIds.add(seg.pmSessionId);
    }
  }
  const priorTimeline = rawPriorTimeline.filter((seg) => {
    if (
      isLegacyMigrationSegment(seg) &&
      seg.messages.length === 0 &&
      seg.pmSessionId &&
      nonLegacySessionIds.has(seg.pmSessionId)
    ) {
      return false;
    }
    return true;
  });

  const sessionUsageCount = new Map<string, number>();
  let minNonLegacyMs = Number.POSITIVE_INFINITY;
  for (const seg of priorTimeline) {
    if (seg.pmSessionId) {
      sessionUsageCount.set(seg.pmSessionId, (sessionUsageCount.get(seg.pmSessionId) ?? 0) + 1);
    }
    if (!isLegacyMigrationSegment(seg)) {
      const parsed = Date.parse(seg.createdAt);
      if (Number.isFinite(parsed) && parsed < minNonLegacyMs) {
        minNonLegacyMs = parsed;
      }
    }
  }

  const drafts: DraftHistorySegment[] = [];
  const matchedSessionIds = new Set<string>();
  let origCounter = 0;

  for (const seg of priorTimeline) {
    const idx = origCounter++;
    const matchedOption = seg.pmSessionId ? optionBySessionId.get(seg.pmSessionId) : undefined;
    if (seg.pmSessionId) {
      matchedSessionIds.add(seg.pmSessionId);
    }

    const legacy = isLegacyMigrationSegment(seg);
    const parsedSegMs = Date.parse(seg.createdAt);
    const parsedOptMs = matchedOption?.updatedAt ? Date.parse(matchedOption.updatedAt) : NaN;

    let effectiveIso = seg.createdAt;
    let createdAtMs = Number.isFinite(parsedSegMs) ? parsedSegMs : idx;
    let dateLabel = seg.dateLabel?.trim() || formatShortDateLabel(seg.createdAt) || '';

    if (legacy) {
      if (Number.isFinite(parsedOptMs) && (!Number.isFinite(parsedSegMs) || parsedOptMs < parsedSegMs)) {
        createdAtMs = parsedOptMs;
        effectiveIso = matchedOption!.updatedAt!;
        dateLabel = formatShortDateLabel(effectiveIso) ?? dateLabel;
      } else if (
        Number.isFinite(minNonLegacyMs) &&
        (!Number.isFinite(parsedSegMs) || parsedSegMs >= minNonLegacyMs)
      ) {
        // Legacy migration stamped migration day after older real segments; clamp before earliest non-legacy segment.
        createdAtMs = minNonLegacyMs - (idx + 1) * 60_000;
        dateLabel = '存量';
      }
    }

    const useNativeOptionTitle = Boolean(
      matchedOption &&
        !matchedOption.current &&
        matchedOption.title?.trim() &&
        seg.pmSessionId &&
        sessionUsageCount.get(seg.pmSessionId) === 1
    );
    const rawBaseTitle = useNativeOptionTitle
      ? matchedOption!.title!.trim()
      : seg.title?.trim() || matchedOption?.title?.trim() || '工作时段';
    const cleanTitle = stripLeadingDateLabel(rawBaseTitle, dateLabel) || '工作时段';

    const switchableSessionId =
      seg.pmSessionId && seg.pmSessionId !== leader.pmSessionId ? seg.pmSessionId : null;
    const summary =
      seg.summary?.trim() ||
      (switchableSessionId ? '历史 PM 分段已只读留存，可点击回看此段。' : '前文已自动衔接并只读留存。');

    drafts.push({
      key: seg.id,
      segmentId: seg.id,
      dateLabel,
      title: cleanTitle,
      summary,
      ...(seg.rolloverReason ? { rolloverReason: seg.rolloverReason } : {}),
      sessionId: switchableSessionId,
      sourceSessionId: seg.pmSessionId ?? null,
      createdAt: effectiveIso,
      createdAtMs,
      origIdx: idx,
      messages: seg.messages
    });
  }

  for (const option of leader.pmSessionHistory ?? []) {
    if (option.current || !option.sessionId || matchedSessionIds.has(option.sessionId)) continue;
    const idx = origCounter++;
    const shortId = option.sessionId.replace(/^session-/, '').slice(0, 8);
    const dateLabel = formatShortDateLabel(option.updatedAt) ?? '';
    const rawBaseTitle = option.title?.trim() || `历史分段 (${shortId})`;
    const cleanTitle = stripLeadingDateLabel(rawBaseTitle, dateLabel) || `历史分段 (${shortId})`;
    const parsedOptMs = option.updatedAt ? Date.parse(option.updatedAt) : NaN;
    const createdAtMs = Number.isFinite(parsedOptMs)
      ? parsedOptMs
      : Number.isFinite(minNonLegacyMs)
        ? minNonLegacyMs - (idx + 1) * 60_000
        : -1_000_000 + idx;

    drafts.push({
      key: option.sessionId,
      segmentId: null,
      dateLabel,
      title: cleanTitle,
      summary: '历史 PM 分段已只读留存，可点击回看此段。',
      sessionId: option.sessionId !== leader.pmSessionId ? option.sessionId : null,
      sourceSessionId: option.sessionId,
      createdAt: option.updatedAt ?? '',
      createdAtMs,
      origIdx: idx,
      messages: []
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
    sessionId: d.sessionId,
    sourceSessionId: d.sourceSessionId,
    createdAt: d.createdAt,
    createdAtMs: d.createdAtMs,
    messages: d.messages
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
