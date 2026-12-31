import type { PmSegmentSnapshotMessage } from '../contracts/office-panel.schema.js';
import type { HostSessionEvent } from './dsh-types.js';
import { extractTextFromUserEvent } from './session-event-utils.js';

/**
 * Reads the assistant reply body of one event. DSH emits `assistant/message` with a nested
 * `message.content`; the legacy `message/assistant` shape carries `content` / `text` directly.
 */
function readAssistantText(ev: HostSessionEvent): string {
  const data = ev.data;
  if (!data || typeof data !== 'object') return '';
  const message = data['message'] as { readonly content?: unknown } | undefined;
  const raw = message?.content ?? data['content'] ?? data['text'];
  if (typeof raw === 'string') return raw.trim();
  if (!Array.isArray(raw)) return '';
  const parts: string[] = [];
  for (const part of raw) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as { readonly type?: unknown; readonly text?: unknown };
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  return parts.join('\n').trim();
}

function resolveEventIso(ev: HostSessionEvent, fallbackIso: string): string {
  if (typeof ev.time === 'number' && Number.isFinite(ev.time) && ev.time > 0) {
    return new Date(ev.time).toISOString();
  }
  return fallbackIso;
}

/**
 * Extracts the static-snapshot conversation of one PM session from its event log.
 *
 * Content boundary (prototype decision): only human user messages and the final PM reply body of
 * each turn segment are captured. Thinking, tool calls, tool results and system / auto-trigger
 * events are never collected. Within one turn segment (assistant messages between two
 * `user/message` events, including hidden system triggers) only the last non-empty assistant
 * text is kept so intermediate tool narration is not duplicated.
 */
export function extractPmConversationMessages(
  events: readonly HostSessionEvent[],
  fallbackIso: string
): PmSegmentSnapshotMessage[] {
  const messages: PmSegmentSnapshotMessage[] = [];
  let pendingPm: { readonly id: string; readonly text: string; readonly ts: string } | null = null;

  const flushPendingPm = (): void => {
    if (!pendingPm) return;
    messages.push({ id: pendingPm.id, role: 'pm', text: pendingPm.text, ts: pendingPm.ts });
    pendingPm = null;
  };

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev) continue;
    const id = `snap-${typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : i}`;
    const ts = resolveEventIso(ev, fallbackIso);

    if (ev.type === 'user/message') {
      // Any user-role event (human or hidden system trigger) closes the current turn segment.
      flushPendingPm();
      const text = extractTextFromUserEvent(ev);
      if (text) messages.push({ id, role: 'user', text, ts });
      continue;
    }

    if (ev.type === 'assistant/message' || ev.type === 'message/assistant') {
      const text = readAssistantText(ev);
      if (text) pendingPm = { id, text, ts };
    }
  }
  flushPendingPm();

  return messages;
}
