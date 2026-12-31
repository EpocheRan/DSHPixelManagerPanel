import type { PmHistorySegment, PmMessageEnvelope } from '../../contracts/office-panel.schema.js';
import { renderIcon } from '../icons.js';
import { stripLeadingDateLabel } from '../status-record-table.js';
import type { ReactElementLike, ReactRuntime } from '../types.js';

export interface PmTimelineMinimapProps {
  readonly containerRef: { current: HTMLDivElement | null };
  readonly sessionId: string;
  readonly timeline?: readonly PmHistorySegment[];
  /** Structured PM kernel milestones (6B lightweight rail) to avoid heavy assistant DOM scraping. */
  readonly milestones?: readonly PmMessageEnvelope[];
  readonly onSelectHistorySegment?: (segmentId: string) => void;
  /** Optional shared DOM mutation bus from NativeConversationHost so only 1 MutationObserver is mounted. */
  readonly subscribeDomMutations?: (listener: () => void) => () => void;
}

interface MinimapNode {
  readonly id: string;
  readonly kind: 'turn' | 'segment' | 'reply';
  readonly segmentId?: string;
  readonly indexLabel: string;
  readonly dateLabel: string;
  readonly title: string;
  readonly subtext?: string;
  readonly domEl: HTMLElement | null;
  readonly ratioFallback: number;
}

interface MinimapLayout {
  readonly compact: boolean;
  readonly bandTopPx: number;
  readonly bandMaxHeightPx: number;
  readonly popMaxWidthPx: number;
  readonly rightPx: number;
}

const AUTO_FEEDBACK_TEXT_RE =
  /^\s*(?:\[系统自动回传(?:·[^\]]{1,24})?\]|\[PM\s+(?:调度身份与红线|在岗状态更新)\])/;
const INTERNAL_NOISE_RE =
  /^(?:上下文注入\b|context\s*injection\b|time-context\b|working-directory-context\b|agent-instructions\b|pixel-pm-worker-settled\b|pixel-pm-bridge-context\b|<system-reminder>|\[系统自动回传(?:·[^\]]{1,24})?\]|\[PM\s+(?:调度身份与红线|在岗状态更新)\])/i;
const STATUS_WORD_GROUP =
  '(?:已完成|已取消|已停止|已中断|已失败|思考中|执行中|处理中|运行中|等待中|Completed|Done|Running|Thinking|Failed|Cancelled|Canceled)';
const DURATION_CLAUSE_GROUP =
  '(?:用时\\s*\\d+(?:\\.\\d+)?\\s*(?:毫秒|ms|秒|分(?:钟)?|小时|s|m|h)(?:\\s*\\d+\\s*(?:秒|s))?|\\d+(?:\\.\\d+)?\\s*(?:ms|s|m|h))';
const DUP_STATUS_RE = new RegExp(`(${STATUS_WORD_GROUP})(?:[\\s·,，:：\\-—]*\\1)+`, 'gi');
const DUP_DURATION_RE = new RegExp(`(${DURATION_CLAUSE_GROUP})(?:[\\s·,，:：\\-—]*\\1)+`, 'gi');
const PURE_STATUS_DURATION_RE = new RegExp(
  `^(${STATUS_WORD_GROUP})(?:[\\s,，·:：\\-—]+(${DURATION_CLAUSE_GROUP}))?$`,
  'i'
);
const LEADING_STATUS_DURATION_RE = new RegExp(
  `^(?:${STATUS_WORD_GROUP})(?:[\\s,，·:：\\-—]+${DURATION_CLAUSE_GROUP})?[\\s,，·:：\\-—]+`,
  'i'
);
const SKIPPED_SUBTEXT_KINDS = new Set(['context', 'turn-trigger', 'system', 'system-prompt']);
const FLASH_ATTR = 'data-pm-jump-flash';
const FLASH_DURATION_MS = 1400;

function collapseText(raw: string | null | undefined, maxLen: number): string {
  const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

const BLOCK_TAGS = new Set([
  'div',
  'p',
  'li',
  'ul',
  'ol',
  'br',
  'section',
  'article',
  'header',
  'footer',
  'pre',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'tr',
  'td',
  'th'
]);

function extractCleanElementText(rootEl: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      const t = node.textContent;
      if (t) parts.push(t);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === 'svg' || tag === 'style' || tag === 'script' || tag === 'noscript' || tag === 'template') {
      return;
    }
    if (
      el.getAttribute('aria-hidden') === 'true' ||
      el.hasAttribute('hidden') ||
      el.getAttribute('data-pm-auto-feedback') === 'hidden' ||
      el.hasAttribute('data-turn-trigger') ||
      el.hasAttribute('data-context-source')
    ) {
      return;
    }
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock && parts.length > 0) parts.push(' ');
    const children = el.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child) walk(child);
    }
    if (isBlock && parts.length > 0) parts.push(' ');
  };
  walk(rootEl);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function normalizeDisplaySubtext(raw: string | null | undefined, titleForDedup?: string, maxLen = 72): {
  readonly text: string;
  readonly isStatusOnly: boolean;
} {
  let clean = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!clean || INTERNAL_NOISE_RE.test(clean)) {
    return { text: '', isStatusOnly: false };
  }

  // Deduplicate repeated status prefixes (e.g. "已完成已完成，用时 15秒" -> "已完成，用时 15秒")
  clean = clean.replace(DUP_STATUS_RE, '$1').replace(DUP_DURATION_RE, '$1').trim();

  const pureMatch = PURE_STATUS_DURATION_RE.exec(clean);
  if (pureMatch) {
    const status = pureMatch[1]?.trim() ?? '';
    const duration = pureMatch[2]?.trim() ?? '';
    const formatted = duration ? `${status} · ${duration}` : status;
    if (titleForDedup && formatted === titleForDedup) {
      return { text: '', isStatusOnly: true };
    }
    return { text: collapseText(formatted, maxLen), isStatusOnly: true };
  }

  // When a folded status+duration header precedes real reply prose, prefer the substantive prose
  if (LEADING_STATUS_DURATION_RE.test(clean)) {
    const stripped = clean.replace(LEADING_STATUS_DURATION_RE, '').trim();
    if (stripped.length >= 4 && !INTERNAL_NOISE_RE.test(stripped)) {
      clean = stripped;
    }
  }

  if (!clean || INTERNAL_NOISE_RE.test(clean)) {
    return { text: '', isStatusOnly: false };
  }
  const finalText = collapseText(clean, maxLen);
  if (titleForDedup && finalText === titleForDedup) {
    return { text: '', isStatusOnly: false };
  }
  return { text: finalText, isStatusOnly: false };
}

function extractRowReplyPreview(row: HTMLElement, titleForDedup: string): {
  readonly text: string;
  readonly isStatusOnly: boolean;
} {
  const kind = row.getAttribute('data-chat-flow-kind') ?? '';
  if (SKIPPED_SUBTEXT_KINDS.has(kind)) {
    return { text: '', isStatusOnly: false };
  }
  // Prefer settled assistant prose container when present (avoids process-group status chrome)
  const proseNodes = row.querySelectorAll('[data-text-interaction-source]');
  for (let p = 0; p < proseNodes.length; p += 1) {
    const proseEl = proseNodes[p];
    if (!proseEl) continue;
    const candidate = normalizeDisplaySubtext(extractCleanElementText(proseEl), titleForDedup);
    if (candidate.text && !candidate.isStatusOnly) {
      return candidate;
    }
  }
  return normalizeDisplaySubtext(extractCleanElementText(row), titleForDedup);
}

function isHiddenFlowRow(row: Element): boolean {
  if (!(row instanceof HTMLElement)) return true;
  if (row.getAttribute('data-pm-auto-feedback') === 'hidden') return true;
  if (row.getAttribute('aria-hidden') === 'true') return true;
  if (row.hasAttribute('hidden') || row.hasAttribute('data-chat-empty')) return true;
  const kind = row.getAttribute('data-chat-flow-kind');
  if (kind === 'turn-trigger' && row.querySelector('[data-turn-trigger]') !== null) return true;
  if (kind === 'context') {
    const src = row.querySelector('[data-context-source]')?.textContent?.trim() ?? '';
    if (
      src === 'pixel-pm-worker-settled' ||
      src === 'pixel-pm-bridge-context' ||
      AUTO_FEEDBACK_TEXT_RE.test(row.textContent ?? '')
    ) {
      return true;
    }
  }
  if (kind === 'user' || kind === 'steering') {
    const bubble = row.querySelector('[data-message-bubble]');
    const text = (bubble ?? row).textContent ?? '';
    if (AUTO_FEEDBACK_TEXT_RE.test(text)) return true;
  }
  return false;
}

function extractRowDateLabel(row: HTMLElement, fallbackDate: string): string {
  const timeEl = row.querySelector('time[datetime], time, [data-timestamp]');
  const dt = timeEl?.getAttribute('datetime') ?? timeEl?.getAttribute('data-timestamp') ?? '';
  if (dt) {
    const d = new Date(dt);
    if (!Number.isNaN(d.getTime())) {
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      const mi = String(d.getMinutes()).padStart(2, '0');
      return `${mm}-${dd} ${hh}:${mi}`;
    }
  }
  const timeText = collapseText(timeEl?.textContent, 16);
  if (timeText) return timeText;
  return fallbackDate;
}

function findScrollContainer(root: HTMLElement): HTMLElement {
  const nativeScroll = root.querySelector('[data-conversation-scroll]');
  if (nativeScroll instanceof HTMLElement) return nativeScroll;

  const candidates = root.querySelectorAll('div, section, main');
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i];
    if (!(el instanceof HTMLElement)) continue;
    if (el.closest('[data-pm-minimap="true"]')) continue;
    if (el.closest('[data-chat-flow-kind]')) continue;
    if (el.scrollHeight > el.clientHeight + 4) {
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      const oy = style?.overflowY ?? '';
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
        return el;
      }
    }
  }
  return root;
}

function measureComposerHeight(root: HTMLElement, rootRect: DOMRect): number {
  const scrollPort = root.querySelector('[data-conversation-scroll]');
  if (scrollPort instanceof HTMLElement && typeof getComputedStyle === 'function') {
    const rawVar = getComputedStyle(scrollPort).getPropertyValue('--dsh-composer-height').trim();
    const parsed = Number.parseFloat(rawVar);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < rootRect.height * 0.72) {
      return parsed;
    }
  }

  const composerHint =
    root.querySelector('[data-conversation-composer], .mock-native-composer') ??
    root.querySelector('textarea')?.closest('form, section, div');
  if (composerHint instanceof HTMLElement) {
    const rect = composerHint.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom >= rootRect.bottom - 36 && rect.height < rootRect.height * 0.72) {
      return Math.max(rect.height, rootRect.bottom - rect.top);
    }
  }
  return root.querySelector('textarea') ? 104 : 12;
}

function computeLayout(root: HTMLElement): MinimapLayout {
  const rect = root.getBoundingClientRect();
  const width = rect.width || root.clientWidth || 420;
  const height = rect.height || root.clientHeight || 480;
  const compact = width < 460;
  const scrollEl = findScrollContainer(root);
  const scrollRect = scrollEl.getBoundingClientRect();
  const scrollbarW = Math.max(0, Math.min(24, scrollEl.offsetWidth - scrollEl.clientWidth));
  const scrollRightInset = Math.max(0, Math.min(24, rect.right - scrollRect.right));
  const rightPx = Math.round(scrollbarW + scrollRightInset + (compact ? 4 : 7));
  const composerH = measureComposerHeight(root, rect);
  const topPad = 14;
  const bottomPad = composerH + 14;
  const visibleBand = Math.max(68, height - topPad - bottomPad);
  const bandTopPx = Math.round(topPad + visibleBand / 2);
  const bandMaxHeightPx = Math.round(Math.min(340, Math.max(56, visibleBand - 16)));
  const popMaxWidthPx = Math.round(
    Math.max(156, Math.min(compact ? 228 : 272, width - rightPx - (compact ? 42 : 52)))
  );
  return { compact, bandTopPx, bandMaxHeightPx, popMaxWidthPx, rightPx };
}

function milestoneTopicLabel(topic: PmMessageEnvelope['topic']): string {
  switch (topic) {
    case 'worker_done':
      return '完工';
    case 'qa_done':
      return '调研';
    case 'branch_merged':
      return '合并';
    case 'branch_blocked':
      return '冲突';
    case 'worker_truncated':
      return '截断';
    case 'worker_error':
      return '异常';
    case 'direct_override_done':
      return '直聊';
  }
}

function formatMilestoneDateLabel(createdAt: string, fallbackDate: string): string {
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) return fallbackDate;
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function collectMinimapNodes(
  root: HTMLElement,
  timeline: readonly PmHistorySegment[],
  milestones: readonly PmMessageEnvelope[] = []
): MinimapNode[] {
  const latestSeg = timeline[timeline.length - 1];
  const fallbackDate = latestSeg?.dateLabel ?? '今日';
  const rows = Array.from(root.querySelectorAll('[data-chat-flow-kind]')).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && !el.closest('[data-pm-minimap="true"]')
  );

  const visibleRows = rows.filter((row) => !isHiddenFlowRow(row));
  const nodes: MinimapNode[] = [];
  const structuredMilestones = milestones;
  const useStructuredLightMode = structuredMilestones.length > 0;

  // Include prior archived rollover segments (before latest segment) as top-level segment anchors
  if (timeline.length > 1) {
    const topAnchor = visibleRows[0] ?? (root.querySelector('[data-chat-flow]') as HTMLElement | null);
    for (let s = 0; s < timeline.length - 1; s += 1) {
      const seg = timeline[s];
      if (!seg) continue;
      const cleanSegTitle = stripLeadingDateLabel(seg.title || '', seg.dateLabel) || '历史段';
      const segTitle = collapseText(cleanSegTitle, 72);
      const segSub = normalizeDisplaySubtext(seg.summary ?? seg.messages[0]?.text, segTitle, 64).text;
      nodes.push({
        id: `seg-${seg.id}`,
        kind: 'segment',
        segmentId: seg.id,
        indexLabel: '切段',
        dateLabel: seg.dateLabel,
        title: segTitle,
        subtext: segSub || undefined,
        domEl: topAnchor,
        ratioFallback: 0
      });
    }
  }

  let turnSeq = 0;
  for (let i = 0; i < visibleRows.length; i += 1) {
    const row = visibleRows[i];
    if (!row) continue;
    const kind = row.getAttribute('data-chat-flow-kind');

    if (kind === 'compaction' || kind === 'manual-compaction') {
      const label = collapseText(extractCleanElementText(row), 64) || '上下文轻装衔接';
      nodes.push({
        id: `dom-seg-${i}`,
        kind: 'segment',
        indexLabel: '衔接',
        dateLabel: extractRowDateLabel(row, fallbackDate),
        title: label,
        domEl: row,
        ratioFallback: visibleRows.length > 1 ? i / (visibleRows.length - 1) : 0
      });
      continue;
    }

    if (kind === 'user' || kind === 'steering') {
      turnSeq += 1;
      const bubble = row.querySelector('[data-message-bubble]');
      const promptText = collapseText(extractCleanElementText(bubble ?? row), 84) || `第 ${turnSeq} 轮提问`;

      // 6B lightweight mode: when structured kernel milestones are present, skip heavy
      // nested assistant-DOM text scraping lookahead and keep user anchors ultra-light.
      let replySnippet = '';
      let fallbackStatusSnippet = '';
      if (!useStructuredLightMode) {
        for (let j = i + 1; j < visibleRows.length; j += 1) {
          const nextRow = visibleRows[j];
          if (!nextRow) continue;
          const nextKind = nextRow.getAttribute('data-chat-flow-kind');
          if (nextKind === 'user' || nextKind === 'steering' || nextKind === 'compaction' || nextKind === 'manual-compaction') {
            break;
          }
          const preview = extractRowReplyPreview(nextRow, promptText);
          if (!preview.text) continue;
          if (!preview.isStatusOnly) {
            replySnippet = preview.text;
            break;
          }
          if (!fallbackStatusSnippet) {
            fallbackStatusSnippet = preview.text;
          }
        }
      }

      nodes.push({
        id: `dom-turn-${turnSeq}-${i}`,
        kind: 'turn',
        indexLabel: `#${turnSeq}`,
        dateLabel: extractRowDateLabel(row, fallbackDate),
        title: promptText,
        subtext: replySnippet || fallbackStatusSnippet || undefined,
        domEl: row,
        ratioFallback: visibleRows.length > 1 ? i / (visibleRows.length - 1) : 1
      });
    }
  }

  // 6B structured milestones: project recent structured PM kernel milestones directly (chronological)
  if (useStructuredLightMode) {
    const recent = structuredMilestones.slice(0, 12).reverse();
    for (let m = 0; m < recent.length; m += 1) {
      const env = recent[m];
      if (!env) continue;
      const title = collapseText(env.title || env.summary, 72);
      if (!title) continue;
      const rawSub = env.title && env.summary && env.summary !== env.title ? env.summary : '';
      const sub = rawSub ? collapseText(rawSub, 64) : undefined;
      nodes.push({
        id: `ms-${env.id}`,
        kind: 'reply',
        indexLabel: milestoneTopicLabel(env.topic),
        dateLabel: formatMilestoneDateLabel(env.createdAt, fallbackDate),
        title,
        subtext: sub,
        domEl: null,
        ratioFallback: recent.length > 1 ? (m + 1) / recent.length : 1
      });
    }
  }

  // If no visible user turns or structured milestones exist yet, index visible assistant rows
  if (turnSeq === 0 && !useStructuredLightMode) {
    let replySeq = 0;
    for (let i = 0; i < visibleRows.length; i += 1) {
      const row = visibleRows[i];
      if (!row) continue;
      const kind = row.getAttribute('data-chat-flow-kind');
      if (kind === 'user' || kind === 'steering' || kind === 'compaction' || kind === 'manual-compaction') continue;
      const preview = extractRowReplyPreview(row, '');
      if (!preview.text) continue;
      replySeq += 1;
      nodes.push({
        id: `dom-reply-${replySeq}-${i}`,
        kind: 'reply',
        indexLabel: `PM ${replySeq}`,
        dateLabel: extractRowDateLabel(row, fallbackDate),
        title: collapseText(preview.text, 72),
        domEl: row,
        ratioFallback: visibleRows.length > 1 ? i / (visibleRows.length - 1) : 1
      });
    }
  }

  // Fallback to timeline metadata when native stream rows have not mounted yet
  if (nodes.length === 0 && timeline.length > 0) {
    for (let s = 0; s < timeline.length; s += 1) {
      const seg = timeline[s];
      if (!seg) continue;
      const previewMsg =
        seg.messages.find((m) => m.role === 'user') ??
        seg.messages[seg.messages.length - 1];
      const segTitle = collapseText(seg.title || previewMsg?.text || '当前工作流', 72);
      const segSub = normalizeDisplaySubtext(seg.summary ?? previewMsg?.text, segTitle, 64).text;
      nodes.push({
        id: `timeline-seg-${seg.id}`,
        kind: 'segment',
        indexLabel: timeline.length > 1 ? `S${s + 1}` : '当前',
        dateLabel: seg.dateLabel,
        title: segTitle,
        subtext: segSub || undefined,
        domEl: null,
        ratioFallback: timeline.length > 1 ? s / (timeline.length - 1) : 0
      });
    }
  }

  return nodes;
}

function detectActiveNodeId(nodes: readonly MinimapNode[], root: HTMLElement): string | null {
  if (nodes.length === 0) return null;
  if (nodes.length === 1) return nodes[0]?.id ?? null;

  const scrollEl = findScrollContainer(root);
  const clientHeight = scrollEl.clientHeight;
  const rootRect = root.getBoundingClientRect();

  // Hidden container (e.g. keep-alive display:none): keep previous active state until visible
  if (clientHeight <= 0 && rootRect.height <= 0) {
    return null;
  }

  const maxScroll = Math.max(0, scrollEl.scrollHeight - clientHeight);
  if (clientHeight > 0) {
    // Non-overflowing conversation: entire chat fits in viewport -> bottom/latest node is active
    if (maxScroll <= 1) {
      return nodes[nodes.length - 1]?.id ?? null;
    }
    const scrollTop = Math.max(0, scrollEl.scrollTop);
    const remainingBottom = maxScroll - scrollTop;
    const bottomThreshold = Math.min(16, Math.max(2, maxScroll * 0.2));
    if (scrollTop > 0 && remainingBottom <= bottomThreshold) {
      return nodes[nodes.length - 1]?.id ?? null;
    }
    const topThreshold = Math.min(8, Math.max(2, maxScroll * 0.1));
    if (scrollTop <= topThreshold) {
      return nodes[0]?.id ?? null;
    }
  }

  const viewRect = scrollEl.getBoundingClientRect();
  const composerH = measureComposerHeight(root, rootRect);
  const visibleTop = viewRect.height > 0 ? Math.max(viewRect.top, rootRect.top) : rootRect.top;
  const rawBottom =
    viewRect.height > 0 ? Math.min(viewRect.bottom, rootRect.bottom - composerH) : rootRect.bottom - composerH;
  const visibleBottom = Math.max(visibleTop + 48, rawBottom);
  const focalY = visibleTop + Math.max(24, (visibleBottom - visibleTop) * 0.32);

  let bestId: string | null = null;
  let bestAboveDist = Number.POSITIVE_INFINITY;
  let fallbackClosestId: string | null = null;
  let fallbackClosestDist = Number.POSITIVE_INFINITY;

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node?.domEl || !node.domEl.isConnected) continue;
    const r = node.domEl.getBoundingClientRect();
    if (r.height === 0 && r.width === 0) continue;
    const centerY = r.top + r.height / 2;
    const absDist = Math.abs(centerY - focalY);
    if (absDist < fallbackClosestDist) {
      fallbackClosestDist = absDist;
      fallbackClosestId = node.id;
    }
    if (r.top <= focalY + 16) {
      const dist = focalY + 16 - r.top;
      if (dist <= bestAboveDist) {
        bestAboveDist = dist;
        bestId = node.id;
      }
    }
  }

  if (bestId) return bestId;
  if (fallbackClosestId) return fallbackClosestId;

  // Fallback by scroll ratio when nodes have no connected DOM elements (e.g. unloaded/timeline-only)
  if (maxScroll > 1) {
    const ratio = Math.max(0, Math.min(1, scrollEl.scrollTop / maxScroll));
    let ratioBestId: string | null = null;
    let ratioBestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!node) continue;
      const d = Math.abs(node.ratioFallback - ratio);
      if (d <= ratioBestDist) {
        ratioBestDist = d;
        ratioBestId = node.id;
      }
    }
    if (ratioBestId) return ratioBestId;
  }

  return nodes[nodes.length - 1]?.id ?? null;
}

function alignActiveInScrollBox(
  box: HTMLElement,
  activeEl: HTMLElement,
  activeIndex: number,
  totalCount: number
): void {
  const maxScroll = Math.max(0, box.scrollHeight - box.clientHeight);
  if (maxScroll <= 0) return;
  let targetTop: number;
  if (activeIndex <= 0) {
    targetTop = 0;
  } else if (activeIndex >= totalCount - 1) {
    targetTop = maxScroll;
  } else {
    const elTop =
      activeEl.offsetParent === box
        ? activeEl.offsetTop
        : activeEl.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    targetTop = Math.max(0, Math.min(maxScroll, elTop - box.clientHeight / 2 + activeEl.offsetHeight / 2));
  }
  if (Math.abs(box.scrollTop - targetTop) > 1) {
    box.scrollTop = targetTop;
  }
}

function sameMinimapNodes(a: readonly MinimapNode[], b: readonly MinimapNode[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (
      x.id !== y.id ||
      x.kind !== y.kind ||
      x.indexLabel !== y.indexLabel ||
      x.dateLabel !== y.dateLabel ||
      x.title !== y.title ||
      x.subtext !== y.subtext
    ) {
      return false;
    }
  }
  return true;
}

export function createPmTimelineMinimap(React: ReactRuntime) {
  const h = React.createElement;

  return function PmTimelineMinimap(props: PmTimelineMinimapProps): ReactElementLike | null {
    const [nodes, setNodes] = React.useState<readonly MinimapNode[]>([]);
    const [activeId, setActiveId] = React.useState<string | null>(null);
    const [expanded, setExpanded] = React.useState<boolean>(false);
    const [hoveredId, setHoveredId] = React.useState<string | null>(null);
    const [layout, setLayout] = React.useState<MinimapLayout>({
      compact: false,
      bandTopPx: 220,
      bandMaxHeightPx: 280,
      popMaxWidthPx: 236,
      rightPx: 10
    });

    const nodesRef = React.useRef<readonly MinimapNode[]>([]);
    nodesRef.current = nodes;
    const activeIdRef = React.useRef<string | null>(null);
    activeIdRef.current = activeId;
    const expandedRef = React.useRef<boolean>(false);
    expandedRef.current = expanded;
    const timelineRef = React.useRef<readonly PmHistorySegment[]>(props.timeline ?? []);
    timelineRef.current = props.timeline ?? [];
    const milestonesRef = React.useRef<readonly PmMessageEnvelope[]>(props.milestones ?? []);
    milestonesRef.current = props.milestones ?? [];

    const closeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const flashTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const flashedElRef = React.useRef<HTMLElement | null>(null);
    const rafSyncRef = React.useRef<number | null>(null);
    const rafScrollRef = React.useRef<number | null>(null);
    const observedRootRef = React.useRef<HTMLDivElement | null>(null);
    const rebindRef = React.useRef<(() => void) | null>(null);
    const railRef = React.useRef<HTMLDivElement | null>(null);
    const popListRef = React.useRef<HTMLDivElement | null>(null);

    const cancelClose = React.useCallback(() => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    }, []);

    const scheduleClose = React.useCallback(() => {
      cancelClose();
      closeTimerRef.current = setTimeout(() => {
        setExpanded(false);
        setHoveredId(null);
        closeTimerRef.current = null;
      }, 150);
    }, [cancelClose]);

    const openPopover = React.useCallback(() => {
      cancelClose();
      setExpanded(true);
    }, [cancelClose]);

    const clearFlash = React.useCallback(() => {
      if (flashTimerRef.current) {
        clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      if (flashedElRef.current) {
        flashedElRef.current.removeAttribute(FLASH_ATTR);
        flashedElRef.current = null;
      }
    }, []);

    const timelineKey = (props.timeline ?? [])
      .map((s) => {
        const first = s.messages[0];
        const last = s.messages[s.messages.length - 1];
        return `${s.id}:${s.dateLabel}:${s.title}:${s.messages.length}:${first?.id ?? ''}:${
          first?.text.length ?? 0
        }:${last?.id ?? ''}:${last?.text.length ?? 0}`;
      })
      .join('|');
    const milestonesKey = (props.milestones ?? [])
      .slice(0, 16)
      .map((env) => `${env.id}:${env.topic}:${env.title}`)
      .join('|');

    const onSelectHistorySegmentRef = React.useRef(props.onSelectHistorySegment);
    onSelectHistorySegmentRef.current = props.onSelectHistorySegment;
    const subscribeDomMutationsRef = React.useRef(props.subscribeDomMutations);
    subscribeDomMutationsRef.current = props.subscribeDomMutations;

    const jumpToNode = React.useCallback(
      (node: MinimapNode) => {
        if (node.kind === 'segment' && node.segmentId && onSelectHistorySegmentRef.current) {
          setActiveId(node.id);
          setExpanded(false);
          onSelectHistorySegmentRef.current(node.segmentId);
          return;
        }
        const root = props.containerRef.current;
        setActiveId(node.id);
        if (!root) return;

        const scrollEl = findScrollContainer(root);
        const liveNode =
          nodesRef.current.find((n) => n.id === node.id && n.domEl?.isConnected) ??
          collectMinimapNodes(root, timelineRef.current, milestonesRef.current).find(
            (n) => n.id === node.id && n.domEl?.isConnected
          ) ??
          node;
        const targetEl = liveNode.domEl && liveNode.domEl.isConnected ? liveNode.domEl : null;

        if (targetEl) {
          const canCustomScroll =
            scrollEl !== root &&
            scrollEl.scrollHeight > scrollEl.clientHeight + 2 &&
            typeof scrollEl.scrollTo === 'function';

          if (canCustomScroll) {
            const sRect = scrollEl.getBoundingClientRect();
            const tRect = targetEl.getBoundingClientRect();
            const rootRect = root.getBoundingClientRect();
            const composerH = measureComposerHeight(root, rootRect);
            const visibleH = Math.max(80, Math.min(scrollEl.clientHeight, rootRect.height - composerH));
            const desiredOffset = Math.round(visibleH * 0.28);
            const nextTop = Math.max(0, scrollEl.scrollTop + (tRect.top - sRect.top) - desiredOffset);
            scrollEl.scrollTo({ top: nextTop, behavior: 'smooth' });
          } else if (typeof targetEl.scrollIntoView === 'function') {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }

          clearFlash();
          targetEl.setAttribute(FLASH_ATTR, 'true');
          flashedElRef.current = targetEl;
          flashTimerRef.current = setTimeout(() => {
            targetEl.removeAttribute(FLASH_ATTR);
            if (flashedElRef.current === targetEl) flashedElRef.current = null;
            flashTimerRef.current = null;
          }, FLASH_DURATION_MS);
          return;
        }

        const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
        if (maxScroll > 0 && typeof scrollEl.scrollTo === 'function') {
          scrollEl.scrollTo({ top: Math.round(maxScroll * node.ratioFallback), behavior: 'smooth' });
        }
      },
      [props.containerRef, clearFlash]
    );

    // Sync nodes, layout geometry, scroll listener, MutationObserver & ResizeObserver
    React.useEffect(() => {
      let currentScrollEl: HTMLElement | null = null;
      let observedFlowEl: HTMLElement | null = null;
      let mutationObserver: MutationObserver | null = null;
      let unsubscribeSharedMutations: (() => void) | null = null;
      let resizeObserver: ResizeObserver | null = null;
      let contentResizeObserver: ResizeObserver | null = null;

      const updateActiveOnScroll = () => {
        if (rafScrollRef.current !== null) return;
        rafScrollRef.current = requestAnimationFrame(() => {
          rafScrollRef.current = null;
          const root = props.containerRef.current;
          if (!root) return;
          const hasStaleNode =
            nodesRef.current.length === 0 ||
            nodesRef.current.some((n) => n.domEl !== null && !n.domEl.isConnected);
          let liveNodes = nodesRef.current;
          if (hasStaleNode) {
            liveNodes = collectMinimapNodes(root, timelineRef.current);
            const changed = !sameMinimapNodes(nodesRef.current, liveNodes);
            nodesRef.current = liveNodes;
            if (changed) {
              setNodes(liveNodes);
            }
          }
          const nextActive = detectActiveNodeId(liveNodes, root);
          if (nextActive) {
            setActiveId((prev) => (prev === nextActive ? prev : nextActive));
          }
        });
      };

      const bindFlowResizeTarget = (root: HTMLElement) => {
        if (typeof ResizeObserver === 'undefined') return;
        const flowEl = root.querySelector('[data-chat-flow]');
        const nextFlow = flowEl instanceof HTMLElement ? flowEl : null;
        if (nextFlow === observedFlowEl) return;
        if (observedFlowEl && contentResizeObserver) {
          contentResizeObserver.unobserve(observedFlowEl);
        }
        observedFlowEl = nextFlow;
        if (!nextFlow) return;
        if (!contentResizeObserver) {
          contentResizeObserver = new ResizeObserver(() => {
            updateActiveOnScroll();
          });
        }
        contentResizeObserver.observe(nextFlow);
      };

      const bindScrollTarget = (root: HTMLElement) => {
        const nextScroll = findScrollContainer(root);
        bindFlowResizeTarget(root);
        if (nextScroll === currentScrollEl) return;
        if (currentScrollEl) {
          currentScrollEl.removeEventListener('scroll', updateActiveOnScroll);
          currentScrollEl.removeEventListener('scrollend', updateActiveOnScroll);
          if (currentScrollEl !== root && resizeObserver) {
            resizeObserver.unobserve(currentScrollEl);
          }
        }
        currentScrollEl = nextScroll;
        currentScrollEl.addEventListener('scroll', updateActiveOnScroll, { passive: true });
        currentScrollEl.addEventListener('scrollend', updateActiveOnScroll, { passive: true });
        if (currentScrollEl !== root && resizeObserver) {
          resizeObserver.observe(currentScrollEl);
        }
      };

      const attachObservers = (root: HTMLDivElement) => {
        if (observedRootRef.current === root && (mutationObserver || unsubscribeSharedMutations)) return;
        observedRootRef.current = root;
        mutationObserver?.disconnect();
        mutationObserver = null;
        unsubscribeSharedMutations?.();
        unsubscribeSharedMutations = null;
        resizeObserver?.disconnect();
        contentResizeObserver?.disconnect();
        observedFlowEl = null;
        if (subscribeDomMutationsRef.current) {
          unsubscribeSharedMutations = subscribeDomMutationsRef.current(() => {
            scheduleSync();
          });
        } else if (typeof MutationObserver !== 'undefined') {
          mutationObserver = new MutationObserver((records) => {
            let requiresSync = false;
            for (let i = 0; i < records.length; i += 1) {
              const record = records[i];
              const target = record?.target;
              if (!target) continue;
              if (target instanceof Element && target.closest('[data-pm-minimap="true"]')) {
                continue;
              }
              if (record?.type === 'attributes') {
                requiresSync = true;
                break;
              }
              const element = target instanceof Element ? target : target.parentElement;
              if (!element || element.closest('[data-pm-minimap="true"]')) continue;
              const row = element.closest('[data-chat-flow-kind]');
              // Streaming assistant/tool tokens (characterData or incremental
              // childList inside the row) only change the reply preview, not
              // turn anchors. User/steering/compaction content and tooltips
              // still refresh the minimap.
              if (row) {
                const kind = row.getAttribute('data-chat-flow-kind');
                if (
                  kind === 'user' ||
                  kind === 'steering' ||
                  kind === 'compaction' ||
                  kind === 'manual-compaction'
                ) {
                  requiresSync = true;
                  break;
                }
                continue;
              }
              requiresSync = true;
              break;
            }
            if (requiresSync) scheduleSync();
          });
          mutationObserver.observe(root, {
            childList: true,
            subtree: true,
            characterData: false,
            attributes: true,
            attributeFilter: ['data-pm-auto-feedback', 'hidden', 'aria-hidden', 'data-chat-flow-kind']
          });
        }
        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => {
            scheduleSync();
          });
          resizeObserver.observe(root);
        }
      };

      const syncNow = () => {
        const root = props.containerRef.current;
        if (!root) return;
        attachObservers(root);

        const nextLayout = computeLayout(root);
        setLayout((prev) =>
          prev.compact === nextLayout.compact &&
          Math.abs(prev.bandTopPx - nextLayout.bandTopPx) <= 1 &&
          Math.abs(prev.bandMaxHeightPx - nextLayout.bandMaxHeightPx) <= 1 &&
          Math.abs(prev.popMaxWidthPx - nextLayout.popMaxWidthPx) <= 1 &&
          Math.abs(prev.rightPx - nextLayout.rightPx) <= 1
            ? prev
            : nextLayout
        );

        const nextNodes = collectMinimapNodes(root, timelineRef.current, milestonesRef.current);
        const changed = !sameMinimapNodes(nodesRef.current, nextNodes);
        nodesRef.current = nextNodes;
        if (changed) {
          setNodes(nextNodes);
        }
        bindScrollTarget(root);
        const detected = detectActiveNodeId(nextNodes, root);
        const resolvedActive =
          detected ??
          (activeIdRef.current && nextNodes.some((n) => n.id === activeIdRef.current)
            ? activeIdRef.current
            : nextNodes[nextNodes.length - 1]?.id ?? null);
        activeIdRef.current = resolvedActive;
        setActiveId((prev) => (prev === resolvedActive ? prev : resolvedActive));

        // Re-align scrollable rail on resize / keep-alive visibility restore even if activeId did not change
        const rail = railRef.current;
        if (rail && resolvedActive && !expandedRef.current && rail.clientHeight > 0) {
          const activeBtn = rail.querySelector('[aria-current="true"]');
          if (activeBtn instanceof HTMLElement) {
            const activeIndex = nextNodes.findIndex((n) => n.id === resolvedActive);
            alignActiveInScrollBox(rail, activeBtn, activeIndex, nextNodes.length);
          }
        }
      };

      const scheduleSync = () => {
        if (rafSyncRef.current !== null) return;
        rafSyncRef.current = requestAnimationFrame(() => {
          rafSyncRef.current = null;
          syncNow();
        });
      };

      rebindRef.current = () => {
        syncNow();
      };

      syncNow();
      const delayedTimer = setTimeout(syncNow, 180);

      const onWinResize = () => scheduleSync();
      window.addEventListener('resize', onWinResize);

      return () => {
        rebindRef.current = null;
        observedRootRef.current = null;
        observedFlowEl = null;
        clearTimeout(delayedTimer);
        if (rafSyncRef.current !== null) {
          cancelAnimationFrame(rafSyncRef.current);
          rafSyncRef.current = null;
        }
        if (rafScrollRef.current !== null) {
          cancelAnimationFrame(rafScrollRef.current);
          rafScrollRef.current = null;
        }
        mutationObserver?.disconnect();
        unsubscribeSharedMutations?.();
        unsubscribeSharedMutations = null;
        resizeObserver?.disconnect();
        contentResizeObserver?.disconnect();
        window.removeEventListener('resize', onWinResize);
        if (currentScrollEl) {
          currentScrollEl.removeEventListener('scroll', updateActiveOnScroll);
          currentScrollEl.removeEventListener('scrollend', updateActiveOnScroll);
        }
      };
    }, [props.sessionId, timelineKey, milestonesKey]);

    if (props.containerRef.current && props.containerRef.current !== observedRootRef.current && rebindRef.current) {
      queueMicrotask(() => {
        rebindRef.current?.();
      });
    }

    React.useEffect(() => {
      return () => {
        cancelClose();
        clearFlash();
      };
    }, [cancelClose, clearFlash]);

    const currentActiveId = activeId ?? nodes[nodes.length - 1]?.id ?? null;

    // Keep the active dash aligned inside long scrollable rails (e.g. 30+ turns), snapping cleanly at top/bottom
    React.useEffect(() => {
      const rail = railRef.current;
      if (!rail || !currentActiveId || expanded) return;
      const activeBtn = rail.querySelector('[aria-current="true"]');
      if (!(activeBtn instanceof HTMLElement)) return;
      const activeIndex = nodes.findIndex((n) => n.id === currentActiveId);
      alignActiveInScrollBox(rail, activeBtn, activeIndex, nodes.length);
    }, [currentActiveId, nodes, expanded, layout.bandMaxHeightPx, layout.compact]);

    // When opening the popover on a long conversation, align the current active item cleanly in view
    React.useEffect(() => {
      if (!expanded || !currentActiveId) return;
      const list = popListRef.current;
      if (!list) return;
      const activeItem = list.querySelector('[aria-current="true"]');
      if (!(activeItem instanceof HTMLElement)) return;
      const activeIndex = nodes.findIndex((n) => n.id === currentActiveId);
      alignActiveInScrollBox(list, activeItem, activeIndex, nodes.length);
    }, [expanded, currentActiveId, nodes, layout.bandMaxHeightPx, layout.compact]);

    if (nodes.length === 0) return null;

    const hasStructuredMilestones = nodes.some((n) => n.id.startsWith('ms-'));

    return h(
      'nav',
      {
        className: `pm-studio-minimap${layout.compact ? ' compact' : ''}${expanded ? ' expanded' : ''}`,
        'data-pm-minimap': 'true',
        'data-pm-minimap-compact': layout.compact ? 'true' : 'false',
        'data-pm-minimap-source': hasStructuredMilestones ? 'structured' : 'dom',
        'data-pm-minimap-count': String(nodes.length),
        'aria-label': '对话快速跳转',
        style: {
          top: `${layout.bandTopPx}px`,
          right: `${layout.rightPx}px`,
          maxHeight: `${layout.bandMaxHeightPx}px`
        },
        onMouseEnter: openPopover,
        onMouseLeave: scheduleClose,
        onFocus: openPopover,
        onBlur: (ev: FocusEvent) => {
          const next = ev.relatedTarget;
          const cur = ev.currentTarget;
          if (cur instanceof HTMLElement && next instanceof Node && cur.contains(next)) return;
          scheduleClose();
        }
      },
      h(
        'div',
        {
          ref: railRef,
          className: 'pm-studio-minimap-rail',
          'data-pm-minimap-rail': 'true',
          style: { maxHeight: `${layout.bandMaxHeightPx}px` }
        },
        ...nodes.map((node) => {
          const isActive = node.id === currentActiveId;
          const isHovered = node.id === hoveredId;
          const isSegment = node.kind === 'segment';
          const cls = [
            'pm-studio-minimap-dash-btn',
            isActive ? 'active' : '',
            isHovered ? 'hovered' : '',
            isSegment ? 'segment' : ''
          ]
            .filter(Boolean)
            .join(' ');
          return h(
            'button',
            {
              key: node.id,
              type: 'button',
              className: cls,
              'data-pm-minimap-dash': node.id,
              'aria-label': `${node.dateLabel} ${node.indexLabel} ${node.title}`,
              'aria-current': isActive ? 'true' : undefined,
              title: `${node.dateLabel} · ${node.title}`,
              onMouseEnter: () => {
                openPopover();
                setHoveredId(node.id);
              },
              onClick: () => jumpToNode(node)
            },
            h('span', { className: 'pm-studio-minimap-dash', 'aria-hidden': 'true' })
          );
        })
      ),
      expanded
        ? h(
            'div',
            {
              className: 'pm-studio-minimap-pop',
              'data-pm-minimap-pop': 'true',
              role: 'region',
              'aria-label': '历史对话节点列表',
              style: {
                width: `${layout.popMaxWidthPx}px`,
                maxHeight: `${Math.max(140, Math.min(340, layout.bandMaxHeightPx))}px`
              },
              onMouseEnter: openPopover,
              onMouseLeave: scheduleClose
            },
            h(
              'div',
              { className: 'pm-studio-minimap-pop-head' },
              h(
                'span',
                { className: 'pm-studio-minimap-pop-title' },
                renderIcon(React, 'layers', 12),
                '对话快速跳转'
              ),
              h('span', { className: 'pm-studio-minimap-pop-count' }, `${nodes.length} 条`)
            ),
            h(
              'div',
              { ref: popListRef, className: 'pm-studio-minimap-pop-list' },
              ...nodes.map((node) => {
                const isActive = node.id === currentActiveId;
                const isHovered = node.id === hoveredId;
                const isSegment = node.kind === 'segment';
                const itemCls = [
                  'pm-studio-minimap-item',
                  isActive ? 'active' : '',
                  isHovered ? 'hovered' : '',
                  isSegment ? 'segment' : ''
                ]
                  .filter(Boolean)
                  .join(' ');
                return h(
                  'button',
                  {
                    key: node.id,
                    type: 'button',
                    className: itemCls,
                    'data-pm-minimap-item': node.id,
                    'aria-current': isActive ? 'true' : undefined,
                    onMouseEnter: () => setHoveredId(node.id),
                    onClick: () => jumpToNode(node)
                  },
                  h(
                    'div',
                    { className: 'pm-studio-minimap-item-meta' },
                    h('span', { className: 'pm-studio-minimap-item-badge' }, node.indexLabel),
                    h('span', { className: 'pm-studio-minimap-item-date' }, node.dateLabel)
                  ),
                  h('div', { className: 'pm-studio-minimap-item-text' }, node.title),
                  node.subtext
                    ? h('div', { className: 'pm-studio-minimap-item-sub' }, node.subtext)
                    : null
                );
              })
            )
          )
        : null
    );
  };
}
