import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ForwardedAttachmentsSummarySchema,
  type ForwardedAttachmentSource,
  type ForwardedAttachmentsSummary,
  type PmAttachmentBatch
} from '../contracts/office-panel.schema.js';
import { assertValidContract } from '../contracts/validator.js';
import type { PmStore } from '../storage/pm-store.js';
import type {
  HostAttachmentsService,
  HostContext,
  HostFileAttachmentRef,
  HostFileUploadsService,
  HostImageAttachmentRef,
  HostPromptContentPart,
  HostSessionControllerService,
  HostSessionEvent,
  HostSessionQueryService,
  HostSessionsService
} from './dsh-types.js';
import { AUTO_CONTINUE_SOURCE_KIND } from './output-truncation-governor.js';
import { isPmBridgeContextText, PM_BRIDGE_CONTEXT_SOURCE_KIND } from './pm-bridge-guard.js';

const PM_AUTO_FEEDBACK_SOURCE_KIND = 'pixel-pm-worker-settled';
const MAX_TAIL_SCAN_EVENTS = 1600;
const MAX_ROTATION_PREDECESSOR_HOPS = 3;

interface ExtractedTurnAttachments {
  readonly images: readonly HostImageAttachmentRef[];
  readonly files: readonly HostFileAttachmentRef[];
  readonly maxSeq?: number;
  readonly latestTime?: number;
}

interface TurnBucket {
  readonly events: HostSessionEvent[];
  readonly isOpenTurn: boolean;
  hasHumanUserMessage: boolean;
  hasAutoTriggerMessage: boolean;
  humanTurnOrdinal: number;
}

interface EventLogExtractionResult {
  readonly blockedByAutoTurn: boolean;
  readonly source?: ForwardedAttachmentSource;
  readonly turnsAgo?: number;
  readonly batch: PmAttachmentBatch | null;
}

interface ResolvedAttachmentBatch {
  readonly batch: PmAttachmentBatch;
  readonly source: ForwardedAttachmentSource;
  readonly turnsAgo?: number;
}

function getMessageRecord(ev: HostSessionEvent): Record<string, unknown> | null {
  const data = ev.data;
  if (!data || typeof data !== 'object') return null;
  const nested = data['message'];
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return nested as Record<string, unknown>;
  }
  return null;
}

function getUserEventContent(ev: HostSessionEvent): readonly unknown[] | null {
  const data = ev.data;
  if (!data || typeof data !== 'object') return null;
  const msg = getMessageRecord(ev);
  const content = msg?.['content'] ?? data['content'];
  return Array.isArray(content) ? content : null;
}

function getUserEventSourceKind(ev: HostSessionEvent): string | undefined {
  const data = ev.data;
  if (!data || typeof data !== 'object') return undefined;
  const msg = getMessageRecord(ev);
  const rawSource = (data['source'] ?? msg?.['source']) as { readonly kind?: unknown } | undefined;
  return typeof rawSource?.kind === 'string' ? rawSource.kind : undefined;
}

function isHiddenSystemPromptText(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith('[系统自动回传') ||
    trimmed.startsWith('[系统自动续写]') ||
    trimmed.startsWith('[上一段 PM 交接简报') ||
    isPmBridgeContextText(trimmed)
  );
}

function hasHiddenSystemText(ev: HostSessionEvent): boolean {
  const data = ev.data;
  if (!data || typeof data !== 'object') return false;
  const content = getUserEventContent(ev);
  if (content) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as { readonly type?: unknown; readonly text?: unknown };
      if (rec.type === 'text' && typeof rec.text === 'string' && isHiddenSystemPromptText(rec.text)) {
        return true;
      }
    }
    return false;
  }
  const msg = getMessageRecord(ev);
  const raw = msg?.['content'] ?? data['content'];
  return typeof raw === 'string' && isHiddenSystemPromptText(raw);
}

function isAutoTriggerUserMessageEvent(ev: HostSessionEvent): boolean {
  if (ev.type !== 'user/message') return false;
  const sourceKind = getUserEventSourceKind(ev);
  if (sourceKind === PM_BRIDGE_CONTEXT_SOURCE_KIND) {
    return false;
  }
  if (sourceKind === PM_AUTO_FEEDBACK_SOURCE_KIND || sourceKind === AUTO_CONTINUE_SOURCE_KIND) {
    return true;
  }
  const content = getUserEventContent(ev);
  if (content) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as { readonly type?: unknown; readonly text?: unknown };
      if (rec.type === 'text' && typeof rec.text === 'string' && isPmBridgeContextText(rec.text)) {
        return false;
      }
    }
  }
  return hasHiddenSystemText(ev);
}

function isHumanUserMessageEvent(ev: HostSessionEvent): boolean {
  if (ev.type !== 'user/message') return false;
  const data = ev.data;
  if (!data || typeof data !== 'object') return false;
  const msg = getMessageRecord(ev);
  const role = msg?.['role'] ?? data['role'];
  if (role !== undefined && role !== 'user') return false;

  const sourceKind = getUserEventSourceKind(ev);
  if (sourceKind !== undefined && sourceKind !== 'user') return false;

  if (hasHiddenSystemText(ev)) return false;
  return true;
}

function isSafeAttachmentId(attachmentId: string): boolean {
  if (!attachmentId || attachmentId.length > 256) return false;
  if (attachmentId.includes('\0') || attachmentId.includes('/') || attachmentId.includes('\\')) {
    return false;
  }
  if (attachmentId === '.' || attachmentId === '..' || attachmentId.includes('..')) {
    return false;
  }
  return true;
}

function parseImageRef(raw: unknown): HostImageAttachmentRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const attachmentId = typeof rec['attachmentId'] === 'string' ? rec['attachmentId'].trim() : '';
  const mediaType = typeof rec['mediaType'] === 'string' ? rec['mediaType'].trim() : '';
  if (!attachmentId || !mediaType) return null;
  return {
    attachmentId,
    mediaType,
    ...(typeof rec['bytes'] === 'number' && Number.isFinite(rec['bytes']) && rec['bytes'] >= 0
      ? { bytes: Math.floor(rec['bytes']) }
      : {}),
    ...(typeof rec['width'] === 'number' && Number.isFinite(rec['width']) && rec['width'] >= 0
      ? { width: Math.floor(rec['width']) }
      : {}),
    ...(typeof rec['height'] === 'number' && Number.isFinite(rec['height']) && rec['height'] >= 0
      ? { height: Math.floor(rec['height']) }
      : {}),
    ...(typeof rec['name'] === 'string' && rec['name'].trim() ? { name: rec['name'].trim() } : {})
  };
}

function parseFileRef(raw: unknown): HostFileAttachmentRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const attachmentId = typeof rec['attachmentId'] === 'string' ? rec['attachmentId'].trim() : '';
  const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
  if (!attachmentId || !name) return null;
  return {
    attachmentId,
    name,
    ...(typeof rec['bytes'] === 'number' && Number.isFinite(rec['bytes']) && rec['bytes'] >= 0
      ? { bytes: Math.floor(rec['bytes']) }
      : {})
  };
}

export function eventHasHumanAttachmentPart(ev: HostSessionEvent): boolean {
  if (!isHumanUserMessageEvent(ev)) return false;
  const content = getUserEventContent(ev);
  if (!content) return false;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as { readonly type?: unknown; readonly attachment?: unknown };
    if (rec.type === 'image' && parseImageRef(rec.attachment ?? rec)) return true;
    if (rec.type === 'file' && parseFileRef(rec.attachment ?? rec)) return true;
  }
  return false;
}

function collectAttachmentsFromEvents(events: readonly HostSessionEvent[]): ExtractedTurnAttachments {
  const images: HostImageAttachmentRef[] = [];
  const files: HostFileAttachmentRef[] = [];
  const seenImages = new Set<string>();
  const seenFiles = new Set<string>();
  let maxSeq: number | undefined;
  let latestTime: number | undefined;

  for (const ev of events) {
    if (!isHumanUserMessageEvent(ev)) continue;
    const content = getUserEventContent(ev);
    if (!content) continue;
    let matchedInEvent = false;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as { readonly type?: unknown; readonly attachment?: unknown };
      if (rec.type === 'image') {
        const ref = parseImageRef(rec.attachment ?? rec);
        if (ref && !seenImages.has(ref.attachmentId)) {
          seenImages.add(ref.attachmentId);
          images.push(ref);
          matchedInEvent = true;
        }
      } else if (rec.type === 'file') {
        const ref = parseFileRef(rec.attachment ?? rec);
        if (ref && !seenFiles.has(ref.attachmentId)) {
          seenFiles.add(ref.attachmentId);
          files.push(ref);
          matchedInEvent = true;
        }
      }
    }
    if (matchedInEvent) {
      if (typeof ev.seq === 'number' && Number.isFinite(ev.seq) && ev.seq >= 0) {
        const seqInt = Math.floor(ev.seq);
        maxSeq = maxSeq === undefined ? seqInt : Math.max(maxSeq, seqInt);
      }
      if (typeof ev.time === 'number' && Number.isFinite(ev.time) && ev.time > 0) {
        latestTime = latestTime === undefined ? ev.time : Math.max(latestTime, ev.time);
      }
    }
  }

  return {
    images,
    files,
    ...(maxSeq !== undefined ? { maxSeq } : {}),
    ...(latestTime !== undefined ? { latestTime } : {})
  };
}

function finalizeTurnBucket(events: HostSessionEvent[], isOpenTurn: boolean): TurnBucket {
  let hasHumanUserMessage = false;
  let hasAutoTriggerMessage = false;
  for (const ev of events) {
    if (isHumanUserMessageEvent(ev)) {
      hasHumanUserMessage = true;
    } else if (isAutoTriggerUserMessageEvent(ev)) {
      hasAutoTriggerMessage = true;
    }
  }
  return {
    events,
    isOpenTurn,
    hasHumanUserMessage,
    hasAutoTriggerMessage,
    humanTurnOrdinal: 0
  };
}

function partitionEventsIntoTurnBuckets(events: readonly HostSessionEvent[]): TurnBucket[] {
  if (events.length === 0) return [];
  const hasTurnEnd = events.some((ev) => ev?.type === 'turn/end');
  const buckets: TurnBucket[] = [];

  if (hasTurnEnd) {
    let current: HostSessionEvent[] = [];
    for (const ev of events) {
      if (!ev) continue;
      current.push(ev);
      if (ev.type === 'turn/end') {
        buckets.push(finalizeTurnBucket(current, false));
        current = [];
      }
    }
    buckets.push(finalizeTurnBucket(current, true));
  } else {
    let current: HostSessionEvent[] = [];
    let sawAssistant = false;
    for (const ev of events) {
      if (!ev) continue;
      const isTriggerUser = isHumanUserMessageEvent(ev) || isAutoTriggerUserMessageEvent(ev);
      if (sawAssistant && isTriggerUser && current.length > 0) {
        buckets.push(finalizeTurnBucket(current, false));
        current = [];
        sawAssistant = false;
      }
      current.push(ev);
      if (ev.type === 'assistant/message') {
        sawAssistant = true;
      }
    }
    if (current.length > 0) {
      buckets.push(finalizeTurnBucket(current, true));
    }
  }

  let humanOrdinal = 0;
  for (const bucket of buckets) {
    if (bucket.hasHumanUserMessage) {
      humanOrdinal += 1;
      bucket.humanTurnOrdinal = humanOrdinal;
    }
  }

  return buckets;
}

function buildBatchFromExtracted(
  pmSessionId: string,
  humanTurnOrdinal: number,
  extracted: ExtractedTurnAttachments
): PmAttachmentBatch {
  return {
    sourceSessionId: pmSessionId,
    ...(humanTurnOrdinal >= 1 ? { sourceTurn: humanTurnOrdinal } : {}),
    ...(extracted.maxSeq !== undefined ? { sourceSeq: extracted.maxSeq } : {}),
    capturedAt:
      extracted.latestTime !== undefined
        ? new Date(extracted.latestTime).toISOString()
        : new Date().toISOString(),
    images: [...extracted.images],
    files: [...extracted.files]
  };
}

function extractPmAttachmentsFromEventLog(
  events: readonly HostSessionEvent[],
  pmSessionId: string,
  options?: { readonly ignoreAutoTurnBlock?: boolean }
): EventLogExtractionResult {
  const buckets = partitionEventsIntoTurnBuckets(events);
  if (buckets.length === 0) {
    return { blockedByAutoTurn: false, batch: null };
  }

  if (!options?.ignoreAutoTurnBlock) {
    const openBucket = buckets[buckets.length - 1];
    if (openBucket) {
      if (!openBucket.hasHumanUserMessage && openBucket.hasAutoTriggerMessage) {
        return { blockedByAutoTurn: true, batch: null };
      }
      if (openBucket.events.length === 0 && buckets.length >= 2) {
        const lastCompleted = buckets[buckets.length - 2];
        if (lastCompleted && !lastCompleted.hasHumanUserMessage && lastCompleted.hasAutoTriggerMessage) {
          return { blockedByAutoTurn: true, batch: null };
        }
      }
    }
  }

  let currentHumanTurnOrdinal = 0;
  for (let i = buckets.length - 1; i >= 0; i -= 1) {
    const b = buckets[i];
    if (b && b.hasHumanUserMessage) {
      currentHumanTurnOrdinal = b.humanTurnOrdinal;
      break;
    }
  }

  for (let i = buckets.length - 1; i >= 0; i -= 1) {
    const bucket = buckets[i];
    if (!bucket || !bucket.hasHumanUserMessage) continue;
    const extracted = collectAttachmentsFromEvents(bucket.events);
    if (extracted.images.length === 0 && extracted.files.length === 0) continue;

    const isCurrentTurn = bucket.isOpenTurn && bucket.hasHumanUserMessage;
    const turnsAgo = isCurrentTurn
      ? 0
      : Math.max(1, currentHumanTurnOrdinal - bucket.humanTurnOrdinal);
    return {
      blockedByAutoTurn: false,
      source: isCurrentTurn ? 'current_turn' : 'prior_turn',
      turnsAgo,
      batch: buildBatchFromExtracted(pmSessionId, bucket.humanTurnOrdinal, extracted)
    };
  }

  return { blockedByAutoTurn: false, batch: null };
}

export function extractLatestHumanAttachmentBatch(
  events: readonly HostSessionEvent[],
  pmSessionId: string
): PmAttachmentBatch | null {
  const res = extractPmAttachmentsFromEventLog(events, pmSessionId, { ignoreAutoTurnBlock: true });
  return res.batch;
}

function normalizePathForCompare(rawPath: string): string {
  const normalized = path.resolve(rawPath).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function getTrustedAttachmentRoots(): readonly string[] {
  const candidates = [
    process.env['DSH_HOME']?.trim(),
    process.env['DSH_PROFILE_DIR']?.trim(),
    path.join(os.homedir(), '.dsh')
  ].filter((p): p is string => Boolean(p));

  const roots: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    let resolved = path.resolve(candidate);
    try {
      resolved = fs.realpathSync(candidate);
    } catch {
      // Directory may not exist yet; keep normalized resolved path
    }
    const key = normalizePathForCompare(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(key);
    }
  }
  return roots;
}

function isPathInsideAnyRoot(realPath: string, trustedRoots: readonly string[]): boolean {
  const norm = normalizePathForCompare(realPath);
  for (const root of trustedRoots) {
    if (norm === root || norm.startsWith(`${root}/`)) {
      return true;
    }
  }
  return false;
}

function verifyAttachmentHostPath(
  hostPath: string,
  trustedRoots: readonly string[]
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!hostPath || hostPath.includes('\0') || !path.isAbsolute(hostPath)) {
    return { ok: false, reason: '底层附件路径非法' };
  }
  let realPath: string;
  try {
    realPath = fs.realpathSync(hostPath);
  } catch {
    return { ok: false, reason: '底层附件文件不存在或无法解析' };
  }
  if (!isPathInsideAnyRoot(realPath, trustedRoots)) {
    return { ok: false, reason: '路径超出受信任 DSH 附件目录' };
  }
  try {
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      return { ok: false, reason: '目标路径不是常规文件' };
    }
    fs.accessSync(realPath, fs.constants.R_OK);
  } catch {
    return { ok: false, reason: '底层附件文件不可读' };
  }
  return { ok: true };
}

function isImagePromptRejectionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    const text = String(err);
    return /does not support image|MODEL_DOES_NOT_SUPPORT_IMAGES|attachment-invalid|TOO_MANY_IMAGES|IMAGES_TOO_LARGE|UNSUPPORTED_IMAGE_TYPE|IMAGE_TOO_LARGE/i.test(
      text
    );
  }
  const rec = err as {
    readonly code?: unknown;
    readonly message?: unknown;
    readonly data?: { readonly reason?: unknown };
  };
  if (rec.code === 'session/attachment-invalid') return true;
  const reason = typeof rec.data?.reason === 'string' ? rec.data.reason : '';
  if (
    reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES' ||
    reason === 'TOO_MANY_IMAGES' ||
    reason === 'IMAGES_TOO_LARGE' ||
    reason === 'UNSUPPORTED_IMAGE_TYPE' ||
    reason === 'IMAGE_TOO_LARGE'
  ) {
    return true;
  }
  const message = typeof rec.message === 'string' ? rec.message : String(err);
  return /does not support image|MODEL_DOES_NOT_SUPPORT_IMAGES|attachment-invalid|TOO_MANY_IMAGES|IMAGES_TOO_LARGE|UNSUPPORTED_IMAGE_TYPE|IMAGE_TOO_LARGE/i.test(
    message
  );
}

const PM_ATTACHMENT_TAIL_WINDOW = 160;

interface BoundedSessionEvents {
  readonly events: readonly HostSessionEvent[];
  readonly completeLog: boolean;
}

async function readSessionEventsBounded(
  ctx: HostContext,
  sessionId: string
): Promise<BoundedSessionEvents> {
  const sessions = ctx.get<HostSessionsService>('sessions');
  const liveSession = sessions?.get(sessionId);
  if (liveSession) {
    try {
      if (typeof liveSession.readEvents === 'function') {
        const seq =
          typeof liveSession.seq === 'number' && Number.isFinite(liveSession.seq)
            ? Math.floor(liveSession.seq)
            : undefined;
        // Fast path (from 30-session perf hardening): read only the latest 160 events first.
        // If that tail already resolves a human attachment batch or detects an auto-feedback turn,
        // stop immediately without reading deeper history.
        if (seq !== undefined && seq > PM_ATTACHMENT_TAIL_WINDOW) {
          const fastTail = await liveSession.readEvents(Math.max(0, seq - PM_ATTACHMENT_TAIL_WINDOW), seq);
          if (Array.isArray(fastTail)) {
            const fastRes = extractPmAttachmentsFromEventLog(fastTail, sessionId);
            if (fastRes.blockedByAutoTurn || fastRes.batch) {
              return { events: fastTail, completeLog: false };
            }
          }
        }
        const truncatedTail = seq !== undefined && seq > MAX_TAIL_SCAN_EVENTS;
        const fromSeq = truncatedTail ? Math.max(0, seq - MAX_TAIL_SCAN_EVENTS) : undefined;
        const events =
          fromSeq !== undefined
            ? await liveSession.readEvents(fromSeq, seq)
            : await liveSession.readEvents();
        if (Array.isArray(events)) {
          if (events.length > MAX_TAIL_SCAN_EVENTS) {
            return { events: events.slice(-MAX_TAIL_SCAN_EVENTS), completeLog: false };
          }
          return { events, completeLog: !truncatedTail && events.length > 0 };
        }
      }
      if (typeof liveSession.snapshotEvents === 'function') {
        const events = liveSession.snapshotEvents();
        if (Array.isArray(events)) {
          if (events.length > MAX_TAIL_SCAN_EVENTS) {
            return { events: events.slice(-MAX_TAIL_SCAN_EVENTS), completeLog: false };
          }
          return { events, completeLog: events.length > 0 };
        }
      }
    } catch {
      // Fall through to cold sessionQuery reader if live log snapshot fails
    }
  }

  const sessionQuery = ctx.get<HostSessionQueryService>('sessionQuery');
  if (sessionQuery && typeof sessionQuery.readSession === 'function') {
    try {
      const snap = await sessionQuery.readSession(sessionId);
      const events = snap?.events;
      if (Array.isArray(events)) {
        if (events.length > MAX_TAIL_SCAN_EVENTS) {
          return { events: events.slice(-MAX_TAIL_SCAN_EVENTS), completeLog: false };
        }
        return { events, completeLog: events.length > 0 };
      }
    } catch {
      // Best-effort cold read; fall back to persisted PmMeta batch
    }
  }

  return { events: [], completeLog: false };
}

async function resolvePmAttachmentBatch(
  ctx: HostContext,
  options: {
    readonly pmSessionId: string;
    readonly archiveId?: string | null;
    readonly store?: PmStore | null;
  }
): Promise<ResolvedAttachmentBatch | null> {
  const { pmSessionId, archiveId, store } = options;

  const { events: activeEvents, completeLog } = await readSessionEventsBounded(ctx, pmSessionId);
  const activeResult = extractPmAttachmentsFromEventLog(activeEvents, pmSessionId);
  if (activeResult.blockedByAutoTurn) {
    return null;
  }
  if (activeResult.batch && activeResult.source) {
    if (archiveId && store) {
      try {
        store.recordPmAttachmentBatch(archiveId, pmSessionId, activeResult.batch);
      } catch {
        // Non-fatal cache sync
      }
    }
    return {
      batch: activeResult.batch,
      source: activeResult.source,
      ...(activeResult.turnsAgo !== undefined ? { turnsAgo: activeResult.turnsAgo } : {})
    };
  }

  const meta = archiveId && store ? store.getMetaByArchiveId(archiveId) : null;
  const cached = meta?.pmAttachmentBatches?.[pmSessionId];
  if (cached && (cached.images.length > 0 || cached.files.length > 0)) {
    const inheritedFromOtherSegment = cached.sourceSessionId !== pmSessionId;
    if (inheritedFromOtherSegment || !completeLog) {
      const source: ForwardedAttachmentSource = inheritedFromOtherSegment ? 'prior_segment' : 'prior_turn';
      return {
        batch: cached,
        source,
        ...(source === 'prior_turn' ? { turnsAgo: 1 } : {})
      };
    }
  }

  const rotationParents = meta?.pmGovernance?.rotationParents;
  if (rotationParents) {
    const visited = new Set<string>([pmSessionId]);
    let cursor = pmSessionId;
    for (let hop = 0; hop < MAX_ROTATION_PREDECESSOR_HOPS; hop += 1) {
      const parentSid = rotationParents[cursor];
      if (!parentSid || visited.has(parentSid)) break;
      visited.add(parentSid);
      cursor = parentSid;

      const parentCached = meta?.pmAttachmentBatches?.[parentSid];
      if (parentCached && (parentCached.images.length > 0 || parentCached.files.length > 0)) {
        if (archiveId && store) {
          try {
            store.recordPmAttachmentBatch(archiveId, pmSessionId, parentCached);
          } catch {
            // Non-fatal cache sync
          }
        }
        return {
          batch: parentCached,
          source: 'prior_segment'
        };
      }

      const { events: parentEvents } = await readSessionEventsBounded(ctx, parentSid);
      const parentBatch = extractLatestHumanAttachmentBatch(parentEvents, parentSid);
      if (parentBatch && (parentBatch.images.length > 0 || parentBatch.files.length > 0)) {
        if (archiveId && store) {
          try {
            store.recordPmAttachmentBatch(archiveId, pmSessionId, parentBatch);
          } catch {
            // Non-fatal cache sync
          }
        }
        return {
          batch: parentBatch,
          source: 'prior_segment'
        };
      }
    }
  }

  return null;
}

export async function sendPromptWithPmAttachments(
  ctx: HostContext,
  sessionController: HostSessionControllerService,
  targetSessionId: string,
  promptText: string,
  signal: AbortSignal,
  options?: {
    readonly pmSessionId?: string | null;
    readonly archiveId?: string | null;
    readonly store?: PmStore | null;
    readonly forwardAttachments?: boolean;
  }
): Promise<ForwardedAttachmentsSummary | undefined> {
  const shouldForward = Boolean(options?.forwardAttachments && options?.pmSessionId);
  const resolved =
    shouldForward && options?.pmSessionId
      ? await resolvePmAttachmentBatch(ctx, {
          pmSessionId: options.pmSessionId,
          archiveId: options.archiveId,
          store: options.store
        })
      : null;

  const batch = resolved?.batch ?? null;
  const totalFound = batch ? batch.images.length + batch.files.length : 0;
  if (!batch || !resolved || totalFound === 0) {
    await sessionController.prompt(
      {
        requestId: randomUUID(),
        sessionId: targetSessionId,
        content: [{ type: 'text', text: promptText }],
        mode: 'queue'
      },
      signal
    );
    return undefined;
  }

  const attachments = ctx.get<HostAttachmentsService>('attachments');
  const fileUploads = ctx.get<HostFileUploadsService>('fileUploads');
  const trustedRoots = getTrustedAttachmentRoots();

  const contentParts: HostPromptContentPart[] = [{ type: 'text', text: promptText }];
  let forwardedImages = 0;
  let forwardedFiles = 0;
  let skippedImages = 0;
  let skippedFiles = 0;
  const warnings: string[] = [];

  for (const imgRef of batch.images) {
    if (!isSafeAttachmentId(imgRef.attachmentId)) {
      skippedImages += 1;
      warnings.push(`图片${imgRef.name ? `「${imgRef.name}」` : ''}标识非法，已跳过`);
      continue;
    }
    if (!attachments || typeof attachments.readImage !== 'function') {
      skippedImages += 1;
      continue;
    }
    if (typeof attachments.imageHostPath === 'function') {
      let hostPath: string | undefined;
      try {
        hostPath = attachments.imageHostPath(imgRef);
      } catch (err) {
        skippedImages += 1;
        const detail = err instanceof Error ? err.message : String(err);
        warnings.push(`图片${imgRef.name ? `「${imgRef.name}」` : ''}路径解析失败（${detail}）`);
        continue;
      }
      if (hostPath !== undefined) {
        const pathCheck = verifyAttachmentHostPath(hostPath, trustedRoots);
        if (!pathCheck.ok) {
          skippedImages += 1;
          warnings.push(`图片${imgRef.name ? `「${imgRef.name}」` : ''}${pathCheck.reason}，已跳过`);
          continue;
        }
      }
    }
    try {
      const stored = await attachments.readImage(imgRef, signal);
      const bytes = stored.data;
      const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
      const mediaType = stored.ref?.mediaType || imgRef.mediaType;
      contentParts.push({
        type: 'image',
        mediaType,
        data: base64,
        ...(imgRef.name ? { name: imgRef.name } : {})
      });
      forwardedImages += 1;
    } catch (err) {
      skippedImages += 1;
      const detail = err instanceof Error ? err.message : String(err);
      warnings.push(`图片${imgRef.name ? `「${imgRef.name}」` : ''}读取失败（${detail}）`);
    }
  }
  if (batch.images.length > 0 && (!attachments || typeof attachments.readImage !== 'function')) {
    warnings.push(`当前宿主 attachments 服务不支持图片读取，已跳过 ${skippedImages} 张图片`);
  }

  for (const fileRef of batch.files) {
    if (!isSafeAttachmentId(fileRef.attachmentId)) {
      skippedFiles += 1;
      warnings.push(`文件「${fileRef.name}」标识非法，已跳过`);
      continue;
    }
    if (
      !attachments ||
      typeof attachments.readFileStream !== 'function' ||
      !fileUploads ||
      typeof fileUploads.uploadStream !== 'function'
    ) {
      skippedFiles += 1;
      continue;
    }
    if (typeof attachments.fileHostPath === 'function') {
      let hostPath: string | undefined;
      try {
        hostPath = attachments.fileHostPath(fileRef);
      } catch (err) {
        skippedFiles += 1;
        const detail = err instanceof Error ? err.message : String(err);
        warnings.push(`文件「${fileRef.name}」路径解析失败（${detail}）`);
        continue;
      }
      if (hostPath !== undefined) {
        const pathCheck = verifyAttachmentHostPath(hostPath, trustedRoots);
        if (!pathCheck.ok) {
          skippedFiles += 1;
          warnings.push(`文件「${fileRef.name}」${pathCheck.reason}，已跳过`);
          continue;
        }
      }
    }
    try {
      const stream = attachments.readFileStream(fileRef, signal);
      const uploaded = await fileUploads.uploadStream({
        sessionId: targetSessionId,
        data: stream,
        signal,
        name: fileRef.name
      });
      contentParts.push({
        type: 'file',
        receiptId: uploaded.receiptId
      });
      forwardedFiles += 1;
    } catch (err) {
      skippedFiles += 1;
      const detail = err instanceof Error ? err.message : String(err);
      warnings.push(`文件「${fileRef.name}」透传失败（${detail}）`);
    }
  }
  if (
    batch.files.length > 0 &&
    (!attachments ||
      typeof attachments.readFileStream !== 'function' ||
      !fileUploads ||
      typeof fileUploads.uploadStream !== 'function')
  ) {
    warnings.push(`当前宿主 fileUploads/attachments 服务不支持文件流透传，已跳过 ${skippedFiles} 个文件`);
  }

  try {
    await sessionController.prompt(
      {
        requestId: randomUUID(),
        sessionId: targetSessionId,
        content: contentParts,
        mode: 'queue'
      },
      signal
    );
  } catch (err) {
    if (forwardedImages > 0 && isImagePromptRejectionError(err)) {
      const rejectedCount = forwardedImages;
      const detail = err instanceof Error ? err.message : String(err);
      const originLabel =
        resolved.source === 'current_turn'
          ? '本轮'
          : resolved.source === 'prior_segment'
            ? '上一段对话'
            : '前序对话';
      const fallbackNote = `\n\n（注：PM ${originLabel}附带的 ${rejectedCount} 张图片因目标会话模型不支持图片输入或超出限制未能透传，请结合以上文字${forwardedFiles > 0 ? '与文件附件' : ''}继续处理。）`;
      const degradedParts: HostPromptContentPart[] = [
        { type: 'text', text: `${promptText}${fallbackNote}` },
        ...contentParts.filter(
          (part): part is Extract<HostPromptContentPart, { readonly type: 'file' }> => part.type === 'file'
        )
      ];
      await sessionController.prompt(
        {
          requestId: randomUUID(),
          sessionId: targetSessionId,
          content: degradedParts,
          mode: 'queue'
        },
        signal
      );
      skippedImages += rejectedCount;
      forwardedImages = 0;
      warnings.push(
        `目标会话模型不支持图片输入或超出图片限制（${detail}），已自动降级为仅透传文本${forwardedFiles > 0 ? '与文件附件' : ''}（跳过 ${rejectedCount} 张图片）`
      );
    } else {
      throw err;
    }
  }

  const warning = warnings.length > 0 ? warnings.join('；') : undefined;
  return assertValidContract(
    ForwardedAttachmentsSummarySchema,
    {
      images: forwardedImages,
      files: forwardedFiles,
      skippedImages,
      skippedFiles,
      source: resolved.source,
      sourceSessionId: batch.sourceSessionId,
      ...(batch.sourceTurn !== undefined ? { sourceTurn: batch.sourceTurn } : {}),
      ...(batch.sourceSeq !== undefined ? { sourceSeq: batch.sourceSeq } : {}),
      ...(resolved.turnsAgo !== undefined ? { turnsAgo: resolved.turnsAgo } : {}),
      ...(warning ? { warning } : {})
    },
    'ForwardedAttachmentsSummary'
  );
}
