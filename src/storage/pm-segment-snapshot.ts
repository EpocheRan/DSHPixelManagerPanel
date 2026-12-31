import { Buffer } from 'node:buffer';
import type { PmSegmentSnapshotMessage } from '../contracts/office-panel.schema.js';

/** Hard cap for one segment snapshot body (UTF-8 bytes of the serialized messages array). */
const SEGMENT_SNAPSHOT_BYTE_CAP = 512 * 1024;
/** Hard cap for one message body (characters). */
const SEGMENT_SNAPSHOT_MESSAGE_CHAR_CAP = 8 * 1024;
/** Share of the byte budget reserved for the opening messages ("keep head 20% + tail 80%"). */
const HEAD_BUDGET_RATIO = 0.2;

export interface BoundedSegmentSnapshot {
  readonly messages: PmSegmentSnapshotMessage[];
  readonly originalMessageCount: number;
  readonly truncatedCount: number;
  readonly byteSize: number;
  readonly byteCap: number;
}

function clipText(text: string, charCap: number): { readonly text: string; readonly clipped: boolean } {
  if (text.length <= charCap) return { text, clipped: false };
  let end = charCap;
  // Never cut a surrogate pair in half.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), clipped: true };
}

function serializedArrayBytes(items: readonly string[]): number {
  return Buffer.byteLength(`[${items.join(',')}]`, 'utf8');
}

/**
 * Enforces the per-message and per-segment snapshot budgets.
 *
 * 1. Each body is clipped to `messageCharCap` characters and flagged `clipped`.
 * 2. When the serialized messages array still exceeds `byteCap`, the head keeps messages until
 *    ~20% of the budget is used and the tail keeps messages until the remaining ~80% is used;
 *    the omitted middle is counted in `truncatedCount` (never rendered as a marker card).
 */
export function buildBoundedSegmentSnapshot(input: {
  readonly messages: readonly PmSegmentSnapshotMessage[];
  readonly byteCap?: number;
  readonly messageCharCap?: number;
}): BoundedSegmentSnapshot {
  const byteCap = Math.max(1, Math.floor(input.byteCap ?? SEGMENT_SNAPSHOT_BYTE_CAP));
  const messageCharCap = Math.max(1, Math.floor(input.messageCharCap ?? SEGMENT_SNAPSHOT_MESSAGE_CHAR_CAP));

  const clippedMessages: PmSegmentSnapshotMessage[] = input.messages.map((message) => {
    const clipped = clipText(message.text, messageCharCap);
    if (!clipped.clipped) return { ...message };
    return { ...message, text: clipped.text, clipped: true };
  });
  const serialized = clippedMessages.map((message) => JSON.stringify(message));
  const originalMessageCount = clippedMessages.length;
  const totalBytes = serializedArrayBytes(serialized);

  if (totalBytes <= byteCap) {
    return {
      messages: clippedMessages,
      originalMessageCount,
      truncatedCount: 0,
      byteSize: totalBytes,
      byteCap
    };
  }

  const headBudget = Math.floor(byteCap * HEAD_BUDGET_RATIO);
  let headCount = 0;
  let headBytes = 0;
  while (headCount < serialized.length) {
    const next = headBytes + Buffer.byteLength(serialized[headCount]!, 'utf8') + (headCount > 0 ? 1 : 0);
    if (headCount > 0 && next > headBudget) break;
    headBytes = next;
    headCount += 1;
  }

  let tailCount = 0;
  let tailBytes = 0;
  while (headCount + tailCount < serialized.length) {
    const index = serialized.length - 1 - tailCount;
    const next = tailBytes + Buffer.byteLength(serialized[index]!, 'utf8') + (tailCount > 0 ? 1 : 0);
    // +3 accounts for the array brackets and the comma joining head and tail.
    if (tailCount > 0 && headBytes + next + 3 > byteCap) break;
    tailBytes = next;
    tailCount += 1;
  }

  const kept = [
    ...clippedMessages.slice(0, headCount),
    ...clippedMessages.slice(serialized.length - tailCount)
  ];
  const keptSerialized = [...serialized.slice(0, headCount), ...serialized.slice(serialized.length - tailCount)];
  return {
    messages: kept,
    originalMessageCount,
    truncatedCount: originalMessageCount - kept.length,
    byteSize: serializedArrayBytes(keptSerialized),
    byteCap
  };
}
