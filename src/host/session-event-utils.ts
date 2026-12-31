import path from 'node:path';
import type { ChatMessage } from '../contracts/office-panel.schema.js';
import { cleanRealSessionTitle, summarizePromptAsTempTitle } from '../contracts/session-title.js';
import type { HostSessionEvent, HostSessionSummary } from './dsh-types.js';
import {
  AUTO_CONTINUE_SOURCE_KIND,
  isAutoContinuationPromptText
} from './output-truncation-governor.js';

export function extractTitleFromProjectionValues(
  values?: Readonly<Record<string, unknown>>
): string | undefined {
  if (!values || typeof values !== 'object') return undefined;
  const direct = cleanRealSessionTitle(typeof values['title'] === 'string' ? values['title'] : undefined);
  if (direct) return direct;
  const snap = values['titleSnapshot'];
  if (snap && typeof snap === 'object') {
    const snapTitle = (snap as { readonly title?: unknown }).title;
    const cleaned = cleanRealSessionTitle(typeof snapTitle === 'string' ? snapTitle : undefined);
    if (cleaned) return cleaned;
  }
  return undefined;
}

export function extractFirstPromptFromProjectionValues(
  values?: Readonly<Record<string, unknown>>
): string | undefined {
  if (!values || typeof values !== 'object') return undefined;
  const titleInput = values['titleInput'];
  if (!titleInput || typeof titleInput !== 'object') return undefined;
  const first = (titleInput as { readonly first?: unknown }).first;
  if (!first || typeof first !== 'object') return undefined;
  const text = (first as { readonly text?: unknown }).text;
  return summarizePromptAsTempTitle(typeof text === 'string' ? text : undefined);
}

export function extractTitleFromSessionSummary(summary?: HostSessionSummary): string | undefined {
  if (!summary) return undefined;
  return (
    extractTitleFromProjectionValues(summary.projections?.values) ??
    cleanRealSessionTitle(summary.title) ??
    cleanRealSessionTitle(summary.displayTitle)
  );
}

export function extractFirstPromptFromSessionSummary(summary?: HostSessionSummary): string | undefined {
  if (!summary) return undefined;
  return extractFirstPromptFromProjectionValues(summary.projections?.values);
}

function extractTextFromAssistantEvent(ev: HostSessionEvent): string {
  const data = ev.data;
  if (!data || typeof data !== 'object') return '';
  const msg = data['message'] as { readonly content?: unknown } | undefined;
  const content = msg?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as { readonly type?: unknown; readonly text?: unknown };
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  return parts.join('\n').trim();
}

export function extractRawUserMessageText(ev: HostSessionEvent): string {
  const data = ev.data;
  if (!data || typeof data !== 'object') return '';
  const msg = data['message'] as { readonly content?: unknown } | undefined;
  const content = msg?.content ?? data['content'];
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as { readonly type?: unknown; readonly text?: unknown };
    if (rec.type === 'text' && typeof rec.text === 'string') {
      parts.push(rec.text);
    }
  }
  return parts.join('\n').trim();
}

export function isAutoContinueUserEvent(ev: HostSessionEvent): boolean {
  const data = ev.data;
  if (!data || typeof data !== 'object') return false;
  const source = data['source'] as { readonly kind?: unknown } | undefined;
  if (source?.kind === AUTO_CONTINUE_SOURCE_KIND) return true;
  const raw = extractRawUserMessageText(ev);
  return Boolean(raw && isAutoContinuationPromptText(raw));
}

export function extractTextFromUserEvent(ev: HostSessionEvent): string {
  const data = ev.data;
  if (!data || typeof data !== 'object') return '';
  const source = data['source'] as { readonly kind?: unknown } | undefined;
  if (source?.kind !== undefined && source.kind !== 'user') return '';
  const raw = extractRawUserMessageText(ev);
  const stripped = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\[image attached:[\s\S]*?\]/gi, '')
    .trim();
  if (!stripped || stripped.startsWith('[系统自动回传') || isAutoContinuationPromptText(stripped)) return '';
  return stripped;
}

export function extractRecentHumanPrompts(events: readonly HostSessionEvent[]): {
  readonly latestText: string;
  readonly previousText?: string;
  readonly userSeq: number;
} | null {
  const found: { text: string; seq: number }[] = [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.type !== 'user/message') continue;
    const text = extractTextFromUserEvent(ev);
    if (!text) continue;
    found.push({ text, seq: typeof ev.seq === 'number' ? ev.seq : i });
    if (found.length >= 2) break;
  }
  const latest = found[0];
  if (!latest) return null;
  return {
    latestText: latest.text,
    previousText: found[1]?.text,
    userSeq: latest.seq
  };
}

export function sanitizeTaskTitle(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
  const cleaned = firstLine
    .replace(/^[-*•\d.)、\s]+/u, '')
    .replace(/^(?:当前任务名称|任务名称|标题|Task Title|Title)\s*[:：]\s*/iu, '')
    .replace(/^[*_`"“”'‘’《》【】\[\]]+|[*_`"“”'‘’《》【】\[\]]+$/gu, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.length <= 24 ? cleaned : `${cleaned.slice(0, 23)}…`;
}

export function extractLatestAssistantTurnOutput(events: readonly HostSessionEvent[]): {
  readonly text: string;
  readonly seq?: number;
} {
  const collected: string[] = [];
  let latestSeq: number | undefined;
  let lastTurnTextAdded = false;

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.type === 'user/message') {
      if (isAutoContinueUserEvent(ev)) {
        // Bridge across our own auto-continuation prompt so prior truncated output segments are preserved.
        lastTurnTextAdded = false;
        continue;
      }
      break;
    }
    if (ev.type === 'assistant/message') {
      const text = extractTextFromAssistantEvent(ev);
      if (!text) continue;
      if (latestSeq === undefined && typeof ev.seq === 'number') {
        latestSeq = ev.seq;
      }
      // Take the final assistant text of each turn segment (avoid duplicating intermediate tool narration).
      if (!lastTurnTextAdded) {
        if (collected[collected.length - 1] !== text) {
          collected.push(text);
        }
        lastTurnTextAdded = true;
      }
    }
  }
  if (collected.length === 0) return { text: '' };
  collected.reverse();
  return { text: collected.join('\n\n'), seq: latestSeq };
}

export function extractHistoryMessagesFromEvents(
  events: readonly HostSessionEvent[],
  options?: {
    readonly startMs?: number;
    readonly endMs?: number;
    readonly maxMessages?: number;
  }
): ChatMessage[] {
  const maxMessages = Math.max(1, options?.maxMessages ?? 120);
  const startMs =
    typeof options?.startMs === 'number' && Number.isFinite(options.startMs) ? options.startMs : undefined;
  const endMs =
    typeof options?.endMs === 'number' && Number.isFinite(options.endMs) ? options.endMs : undefined;

  const collect = (applyWindow: boolean): ChatMessage[] => {
    const out: ChatMessage[] = [];
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (!ev) continue;
      const evTime = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : undefined;
      if (applyWindow && evTime !== undefined) {
        if (startMs !== undefined && evTime < startMs) continue;
        if (endMs !== undefined && evTime >= endMs) continue;
      }
      if (ev.type === 'user/message') {
        const text = extractTextFromUserEvent(ev);
        if (!text || text.startsWith('[上一段 PM 交接简报')) continue;
        const clipped = text.length > 4000 ? `${text.slice(0, 3997)}...` : text;
        out.push({
          id: `native-u-${typeof ev.seq === 'number' ? ev.seq : i}`,
          role: 'user',
          text: clipped,
          ...(evTime !== undefined ? { timestamp: new Date(evTime).toISOString() } : {})
        });
      } else if (ev.type === 'assistant/message') {
        const text = extractTextFromAssistantEvent(ev);
        if (!text) continue;
        const clipped = text.length > 4000 ? `${text.slice(0, 3997)}...` : text;
        const prev = out[out.length - 1];
        if (prev && prev.role === 'ai' && prev.text === clipped) continue;
        out.push({
          id: `native-a-${typeof ev.seq === 'number' ? ev.seq : i}`,
          role: 'ai',
          text: clipped,
          ...(evTime !== undefined ? { timestamp: new Date(evTime).toISOString() } : {})
        });
      }
    }
    return out.length > maxMessages ? out.slice(-maxMessages) : out;
  };

  const hasWindow = startMs !== undefined || endMs !== undefined;
  const hasTimestamps = hasWindow && events.some((ev) => typeof ev?.time === 'number' && Number.isFinite(ev.time));
  if (hasWindow && hasTimestamps) {
    const windowed = collect(true);
    if (windowed.length > 0) return windowed;
  }
  return collect(false);
}

export function summarizeHistoryMessages(messages: readonly ChatMessage[]): string | undefined {
  const summary = messages
    .filter((m) => m.role === 'user' || m.role === 'ai')
    .slice(-4)
    .map((m) => `${m.role === 'user' ? '需求' : '结论'}：${m.text.replace(/\s+/g, ' ').trim().slice(0, 64)}`)
    .join('；');
  return summary || undefined;
}

export function normalizeFsPath(candidate: string): string {
  const resolved = path.resolve(candidate);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pathTouchesWorktree(candidatePath: string, worktreePath: string): boolean {
  const candidate = normalizeFsPath(candidatePath);
  const worktree = normalizeFsPath(worktreePath);
  if (candidate === worktree) return true;
  const prefix = worktree.endsWith(path.sep) ? worktree : `${worktree}${path.sep}`;
  return candidate.startsWith(prefix);
}

export function anyPathOccupies(paths: ReadonlySet<string>, worktreePath: string | undefined): boolean {
  if (!worktreePath) return false;
  for (const candidate of paths) {
    if (pathTouchesWorktree(candidate, worktreePath)) return true;
  }
  return false;
}

/**
 * DSH reports a temporary worktree switch as `workspace-root/change` (no
 * plugin:worktree/entered event). Recover the PM pool branch from the path
 * while tolerating a cwd that points into a subdirectory of the worktree.
 */
export function derivePmBranchFromWorktreePath(worktreePath: string | undefined): string | undefined {
  if (!worktreePath) return undefined;
  const resolved = path.resolve(worktreePath);
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const marker = `${path.sep}.agents${path.sep}worktrees${path.sep}`;
  const markerIndex = normalized.lastIndexOf(process.platform === 'win32' ? marker.toLowerCase() : marker);
  if (markerIndex < 0) return undefined;
  const relative = resolved.slice(markerIndex + marker.length);
  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.length < 2 || segments[0] !== 'pm') return undefined;
  return `${segments[0]}/${segments[1]}`;
}
