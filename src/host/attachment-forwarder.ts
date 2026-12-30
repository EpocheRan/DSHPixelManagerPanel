import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type {
  HostAttachmentsService,
  HostContext,
  HostFileAttachmentRef,
  HostFileUploadsService,
  HostImageAttachmentRef,
  HostPromptContentPart,
  HostSessionControllerService,
  HostSessionEvent,
  HostSessionsService
} from './dsh-types.js';

export interface ForwardedAttachmentsSummary {
  readonly images: number;
  readonly files: number;
  readonly skippedImages: number;
  readonly skippedFiles: number;
  readonly warning?: string;
}

interface ExtractedTurnAttachments {
  readonly images: readonly HostImageAttachmentRef[];
  readonly files: readonly HostFileAttachmentRef[];
}

function getUserEventContent(ev: HostSessionEvent): readonly unknown[] | null {
  const data = ev.data;
  if (!data || typeof data !== 'object') return null;
  const msg = data['message'] as { readonly content?: unknown } | undefined;
  const content = msg?.content ?? data['content'];
  return Array.isArray(content) ? content : null;
}

function isHumanUserMessageEvent(ev: HostSessionEvent): boolean {
  if (ev.type !== 'user/message') return false;
  const data = ev.data;
  if (!data || typeof data !== 'object') return false;
  const source = data['source'] as { readonly kind?: unknown } | undefined;
  if (source?.kind !== undefined && source.kind !== 'user') return false;

  const content = getUserEventContent(ev);
  if (content) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as { readonly type?: unknown; readonly text?: unknown };
      if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trimStart().startsWith('[系统自动回传')) {
        return false;
      }
    }
  } else {
    const msg = data['message'] as { readonly content?: unknown } | undefined;
    const raw = msg?.content ?? data['content'];
    if (typeof raw === 'string' && raw.trimStart().startsWith('[系统自动回传')) {
      return false;
    }
  }
  return true;
}

function parseImageRef(raw: unknown): HostImageAttachmentRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const attachmentId = typeof rec['attachmentId'] === 'string' ? rec['attachmentId'].trim() : '';
  const mediaType = typeof rec['mediaType'] === 'string' ? rec['mediaType'].trim() : '';
  if (!attachmentId || !mediaType) return null;
  const ref: HostImageAttachmentRef = {
    attachmentId,
    mediaType,
    ...(typeof rec['bytes'] === 'number' ? { bytes: rec['bytes'] } : {}),
    ...(typeof rec['width'] === 'number' ? { width: rec['width'] } : {}),
    ...(typeof rec['height'] === 'number' ? { height: rec['height'] } : {}),
    ...(typeof rec['name'] === 'string' && rec['name'].trim() ? { name: rec['name'].trim() } : {})
  };
  return ref;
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
    ...(typeof rec['bytes'] === 'number' ? { bytes: rec['bytes'] } : {})
  };
}

function collectAttachmentsFromEvents(events: readonly HostSessionEvent[]): ExtractedTurnAttachments {
  const images: HostImageAttachmentRef[] = [];
  const files: HostFileAttachmentRef[] = [];
  const seenImages = new Set<string>();
  const seenFiles = new Set<string>();

  for (const ev of events) {
    if (!isHumanUserMessageEvent(ev)) continue;
    const content = getUserEventContent(ev);
    if (!content) continue;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as { readonly type?: unknown; readonly attachment?: unknown };
      if (rec.type === 'image') {
        const ref = parseImageRef(rec.attachment);
        if (ref && !seenImages.has(ref.attachmentId)) {
          seenImages.add(ref.attachmentId);
          images.push(ref);
        }
      } else if (rec.type === 'file') {
        const ref = parseFileRef(rec.attachment);
        if (ref && !seenFiles.has(ref.attachmentId)) {
          seenFiles.add(ref.attachmentId);
          files.push(ref);
        }
      }
    }
  }

  return { images, files };
}

function extractCurrentTurnPmAttachments(events: readonly HostSessionEvent[]): ExtractedTurnAttachments {
  if (events.length === 0) {
    return { images: [], files: [] };
  }

  // Primary boundary: in DSH logs every completed turn closes with `turn/end`.
  // Everything after the last `turn/end` belongs exclusively to the active open turn.
  let lastTurnEndIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/end') {
      lastTurnEndIdx = i;
      break;
    }
  }
  if (lastTurnEndIdx >= 0) {
    return collectAttachmentsFromEvents(events.slice(lastTurnEndIdx + 1));
  }

  // Fallback for first-ever turn (no `turn/end` yet) or synthetic logs without `turn/end`:
  // scan backward past current-turn tool calls, collect the latest human user burst, and stop at prior assistant turns.
  const humanEventsReversed: HostSessionEvent[] = [];
  let foundHuman = false;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev) continue;
    if (isHumanUserMessageEvent(ev)) {
      foundHuman = true;
      humanEventsReversed.push(ev);
      continue;
    }
    if (foundHuman && ev.type === 'assistant/message') {
      break;
    }
  }
  humanEventsReversed.reverse();
  return collectAttachmentsFromEvents(humanEventsReversed);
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

async function readPmSessionEvents(ctx: HostContext, pmSessionId: string): Promise<readonly HostSessionEvent[]> {
  const sessions = ctx.get<HostSessionsService>('sessions');
  const pmSession = sessions?.get(pmSessionId);
  if (!pmSession) return [];
  try {
    if (typeof pmSession.readEvents === 'function') {
      const seq = typeof pmSession.seq === 'number' && Number.isFinite(pmSession.seq) ? pmSession.seq : undefined;
      if (seq !== undefined && seq > PM_ATTACHMENT_TAIL_WINDOW) {
        const tail = await pmSession.readEvents(Math.max(0, seq - PM_ATTACHMENT_TAIL_WINDOW), seq);
        if (tail.some((ev) => ev.type === 'user/message')) {
          return tail;
        }
      }
      return await pmSession.readEvents();
    }
    if (typeof pmSession.snapshotEvents === 'function') {
      return pmSession.snapshotEvents();
    }
  } catch {
    // Best-effort read; never break prompt delivery if PM log snapshot fails
  }
  return [];
}

export async function sendPromptWithPmAttachments(
  ctx: HostContext,
  sessionController: HostSessionControllerService,
  targetSessionId: string,
  promptText: string,
  signal: AbortSignal,
  options?: {
    readonly pmSessionId?: string | null;
    readonly forwardAttachments?: boolean;
  }
): Promise<ForwardedAttachmentsSummary | undefined> {
  const shouldForward = Boolean(options?.forwardAttachments && options?.pmSessionId);
  const extracted: ExtractedTurnAttachments =
    shouldForward && options?.pmSessionId
      ? extractCurrentTurnPmAttachments(await readPmSessionEvents(ctx, options.pmSessionId))
      : { images: [], files: [] };

  const totalFound = extracted.images.length + extracted.files.length;
  if (totalFound === 0) {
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

  const contentParts: HostPromptContentPart[] = [{ type: 'text', text: promptText }];
  let forwardedImages = 0;
  let forwardedFiles = 0;
  let skippedImages = 0;
  let skippedFiles = 0;
  const warnings: string[] = [];

  for (const imgRef of extracted.images) {
    if (!attachments || typeof attachments.readImage !== 'function') {
      skippedImages += 1;
      continue;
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
  if (extracted.images.length > 0 && (!attachments || typeof attachments.readImage !== 'function')) {
    warnings.push(`当前宿主 attachments 服务不支持图片读取，已跳过 ${skippedImages} 张图片`);
  }

  for (const fileRef of extracted.files) {
    if (
      !attachments ||
      typeof attachments.readFileStream !== 'function' ||
      !fileUploads ||
      typeof fileUploads.uploadStream !== 'function'
    ) {
      skippedFiles += 1;
      continue;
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
    extracted.files.length > 0 &&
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
      const fallbackNote = `\n\n（注：PM 本轮附带的 ${rejectedCount} 张图片因目标会话模型不支持图片输入或超出限制未能透传，请结合以上文字${forwardedFiles > 0 ? '与文件附件' : ''}继续处理。）`;
      const degradedParts: HostPromptContentPart[] = [
        { type: 'text', text: `${promptText}${fallbackNote}` },
        ...contentParts.filter((part): part is Extract<HostPromptContentPart, { readonly type: 'file' }> => part.type === 'file')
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
  return {
    images: forwardedImages,
    files: forwardedFiles,
    skippedImages,
    skippedFiles,
    ...(warning ? { warning } : {})
  };
}
