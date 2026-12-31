import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  DeliverablePreviewResponse,
  PmDeliverableCategory,
  PmDeliverableItem
} from '../contracts/office-panel.schema.js';
import type { HostDesktopFilesService, HostSessionEvent } from './dsh-types.js';

const MAX_STORED_DELIVERABLES = 40;
const RECENT_PROSE_ARTIFACT_WINDOW_MS = 10 * 60 * 1000;
const TURN_MTIME_SKEW_MS = 5_000;

const HTML_EXTS = new Set(['html', 'htm']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg']);
const OFFICE_EXTS = new Set(['xlsx', 'xls', 'xlsm', 'docx', 'doc', 'pptx', 'ppt', 'odt', 'ods', 'odp']);
const PDF_EXTS = new Set(['pdf']);
const DATA_EXTS = new Set(['csv', 'tsv']);
const DOCUMENT_EXTS = new Set(['md', 'txt', 'rtf']);
const ARCHIVE_EXTS = new Set(['zip']);

/**
 * Strict extension whitelist for automatic artifact capture when a worker writes/generates
 * content deliverables without explicitly calling DSH's `present` tool.
 * Ordinary source/config/spec files (.ts, .js, .json, .md, .yml, .css, etc.) are intentionally excluded.
 */
const AUTO_ARTIFACT_EXTENSIONS = new Set<string>([
  ...HTML_EXTS,
  ...IMAGE_EXTS,
  ...OFFICE_EXTS,
  ...PDF_EXTS,
  ...DATA_EXTS,
  ...ARCHIVE_EXTS
]);

const EXCLUDED_RELATIVE_SEGMENTS = new Set<string>([
  '.git',
  'node_modules',
  'dist',
  'openspec',
  '__pycache__',
  '.tmp-client-cjs',
  '.cache'
]);

export type NativeExecFileRunner = (
  command: string,
  args: readonly string[],
  signal?: AbortSignal
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface DeliverableOpenResult {
  readonly ok: boolean;
  readonly code?: 'NOT_FOUND' | 'OUTSIDE_WORKSPACE' | 'FILE_MISSING' | 'OPENER_UNAVAILABLE' | 'OPEN_FAILED';
  readonly error?: string;
  readonly opener?: 'dsh-desktop-files' | 'native-os';
  readonly filePath?: string;
  readonly fileName?: string;
  readonly command?: string;
  readonly args?: readonly string[];
}

export interface ExtractDeliverablesOptions {
  readonly sessionId: string;
  readonly title: string;
  readonly kind: 'desk' | 'qa';
  readonly workspacePath: string;
  readonly sessionCwd?: string;
  readonly extraAllowedRoots?: readonly string[];
  readonly afterUserSeq?: number;
  readonly nowIso?: string;
}

interface CandidateDeliverable {
  readonly rawPath: string;
  readonly description?: string;
  readonly sourceKind: 'present' | 'artifact_write';
  readonly sourceSeq?: number;
  readonly requireRecentMtime?: boolean;
}

interface VerifiedFileLocation {
  readonly realPath: string;
  readonly displayPath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly matchedRoot: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWindowsPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32';
}

function normalizePathForCompare(rawPath: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = path.resolve(rawPath).replace(/\\/g, '/').replace(/\/+$/, '');
  return isWindowsPlatform(platform) ? normalized.toLowerCase() : normalized;
}

function isAbsoluteAnyPlatform(rawPath: string): boolean {
  return path.isAbsolute(rawPath) || /^[A-Za-z]:[/\\]/.test(rawPath) || rawPath.startsWith('\\\\');
}

function hasForbiddenSchemeOrChars(rawPath: string): boolean {
  if (!rawPath || /[\0\r\n]/.test(rawPath)) return true;
  const trimmed = rawPath.trim();
  if (!trimmed) return true;
  // Allow Windows drive letters (e.g. D:\foo or D:/foo), reject URI schemes like http:, file:, javascript:, cmd:
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) && !/^[A-Za-z]:[/\\]/.test(trimmed)) {
    return true;
  }
  return false;
}

function safeRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isPathWithinRoot(
  candidateRealPath: string,
  rootRealPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const cand = normalizePathForCompare(candidateRealPath, platform);
  const root = normalizePathForCompare(rootRealPath, platform);
  if (!cand || !root) return false;
  return cand === root || cand.startsWith(`${root}/`);
}

function normalizeAllowedRoots(
  workspacePath: string,
  extraRoots: readonly (string | undefined)[] = []
): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | undefined) => {
    if (!dir || hasForbiddenSchemeOrChars(dir)) return;
    const real = safeRealpath(dir);
    if (!real) return;
    const key = normalizePathForCompare(real);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(real);
  };
  add(workspacePath);
  for (const extra of extraRoots) add(extra);
  return roots;
}

function resolveRelativeDisplayPath(
  realPath: string,
  workspaceRealPath: string | null,
  matchedRoot: string
): string {
  const base =
    workspaceRealPath && isPathWithinRoot(realPath, workspaceRealPath) ? workspaceRealPath : matchedRoot;
  const rel = path.relative(base, realPath).replace(/\\/g, '/');
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel;
  }
  return path.basename(realPath);
}

function hasExcludedRelativeSegment(displayPath: string): boolean {
  const parts = displayPath.replace(/\\/g, '/').split('/').filter(Boolean);
  // Check directory segments (exclude filename itself)
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i]?.toLowerCase() ?? '';
    if (EXCLUDED_RELATIVE_SEGMENTS.has(seg)) return true;
  }
  return false;
}

function classifyDeliverableCategory(extension: string): PmDeliverableCategory {
  const ext = extension.replace(/^\./, '').toLowerCase();
  if (HTML_EXTS.has(ext)) return 'html';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (OFFICE_EXTS.has(ext)) return 'office';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (DATA_EXTS.has(ext)) return 'data';
  if (DOCUMENT_EXTS.has(ext)) return 'document';
  if (ARCHIVE_EXTS.has(ext)) return 'archive';
  return 'other';
}

function deliverableCanonicalKey(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): string {
  return normalizePathForCompare(filePath, platform);
}

function buildDeliverableId(canonicalKey: string): string {
  return `dlv-${createHash('sha1').update(canonicalKey).digest('hex').slice(0, 12)}`;
}

function resolveTrustedDeliverablePath(
  rawPath: string,
  workspacePath: string,
  extraRoots: readonly (string | undefined)[] = [],
  baseDirs: readonly (string | undefined)[] = []
):
  | { readonly ok: true; readonly location: VerifiedFileLocation }
  | { readonly ok: false; readonly code: 'OUTSIDE_WORKSPACE' | 'FILE_MISSING' } {
  if (hasForbiddenSchemeOrChars(rawPath)) {
    return { ok: false, code: 'OUTSIDE_WORKSPACE' };
  }
  const trimmed = rawPath.trim();
  const allowedRoots = normalizeAllowedRoots(workspacePath, extraRoots);
  if (allowedRoots.length === 0) {
    return { ok: false, code: 'OUTSIDE_WORKSPACE' };
  }
  const workspaceReal = safeRealpath(workspacePath);

  const candidates: string[] = [];
  if (isAbsoluteAnyPlatform(trimmed)) {
    candidates.push(path.resolve(trimmed));
  } else {
    for (const dir of [...baseDirs, workspacePath]) {
      if (dir && !hasForbiddenSchemeOrChars(dir)) {
        candidates.push(path.resolve(dir, trimmed));
      }
    }
  }

  let sawOutside = false;
  for (const candidate of candidates) {
    const real = safeRealpath(candidate);
    if (!real) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(real);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const matchedRoot = allowedRoots.find((root) => isPathWithinRoot(real, root));
    if (!matchedRoot) {
      sawOutside = true;
      continue;
    }
    return {
      ok: true,
      location: {
        realPath: real,
        displayPath: resolveRelativeDisplayPath(real, workspaceReal, matchedRoot),
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        matchedRoot
      }
    };
  }

  // If the file itself doesn't exist, check whether the lexical path is already outside allowed roots.
  if (sawOutside) {
    return { ok: false, code: 'OUTSIDE_WORKSPACE' };
  }
  if (candidates.length > 0) {
    const first = candidates[0]!;
    const withinLexical = allowedRoots.some((root) => isPathWithinRoot(first, root));
    if (!withinLexical) {
      return { ok: false, code: 'OUTSIDE_WORKSPACE' };
    }
  }
  return { ok: false, code: 'FILE_MISSING' };
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractWriteToolPath(toolName: string, argsObj: Record<string, unknown>): string | null {
  if (toolName === 'write') {
    const fp = argsObj['file_path'];
    return typeof fp === 'string' && fp.trim().length > 0 ? fp.trim() : null;
  }
  if (toolName === 'str_replace_editor' && argsObj['command'] === 'create') {
    const fp = argsObj['path'];
    return typeof fp === 'string' && fp.trim().length > 0 ? fp.trim() : null;
  }
  if (toolName === 'document_convert' || toolName === 'document_render') {
    const out = argsObj['output_path'] ?? argsObj['outputPath'] ?? argsObj['output'];
    return typeof out === 'string' && out.trim().length > 0 ? out.trim() : null;
  }
  return null;
}

function extractAssistantTextFromEvent(ev: HostSessionEvent): string {
  const data = ev.data;
  if (!data) return '';
  if (typeof data['text'] === 'string') return data['text'];
  const nestedMsg = isRecord(data['message']) ? data['message'] : null;
  const content = nestedMsg ? nestedMsg['content'] : data['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
        parts.push(block['text']);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractProseArtifactPaths(text: string): string[] {
  if (!text) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw
      .trim()
      .replace(/^<|>$/g, '')
      .replace(/#L\d+(?:-L?\d+)?$/i, '')
      .replace(/[.,;:'")\]》）】]+$/, '');
    if (!cleaned || hasForbiddenSchemeOrChars(cleaned)) return;
    const ext = path.extname(cleaned).replace(/^\./, '').toLowerCase();
    if (!AUTO_ARTIFACT_EXTENSIONS.has(ext)) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    results.push(cleaned);
  };

  // 1. Markdown links: [label](<path>) or [label](path) or ![alt](path)
  const mdLinkRe = /!?\[[^\]]*\]\((<[^>]+>|[^)\s]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = mdLinkRe.exec(text)) !== null) {
    if (match[1]) add(match[1]);
  }

  // 2. Inline code spans containing a path with an artifact extension: `docs/reports/audit.html`
  const codeSpanRe = /`([^`\r\n]{3,260})`/g;
  while ((match = codeSpanRe.exec(text)) !== null) {
    if (match[1]) add(match[1]);
  }

  // 3. Explicit Windows drive paths in prose: D:\foo\bar.html or D:/foo/bar.xlsx
  const winPathRe = /\b[A-Za-z]:[/\\][^\s"'`<>|*?()\[\]{}，。；：、（）【】《》]+/g;
  while ((match = winPathRe.exec(text)) !== null) {
    if (match[0]) add(match[0]);
  }

  return results;
}

function findLatestTurnSlice(
  events: readonly HostSessionEvent[],
  afterUserSeq?: number
): { readonly slice: readonly HostSessionEvent[]; readonly turnStartMs: number | null } {
  let startIdx = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.type === 'user/message') {
      const srcKind = isRecord(ev.data?.['source']) ? ev.data?.['source']['kind'] : undefined;
      if (srcKind === 'user' || srcKind === undefined) {
        if (afterUserSeq === undefined || (typeof ev.seq === 'number' && ev.seq > afterUserSeq)) {
          startIdx = i + 1;
          break;
        }
      }
    }
  }
  const slice = events.slice(startIdx);
  let turnStartMs: number | null = null;
  for (const ev of slice) {
    const rawTs = ev.time ?? ev.data?.['timestamp'];
    if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
      turnStartMs = rawTs;
      break;
    }
    if (typeof rawTs === 'string') {
      const parsed = Date.parse(rawTs);
      if (Number.isFinite(parsed)) {
        turnStartMs = parsed;
        break;
      }
    }
  }
  return { slice, turnStartMs };
}

export function extractTurnDeliverables(
  events: readonly HostSessionEvent[],
  options: ExtractDeliverablesOptions
): PmDeliverableItem[] {
  if (!events || events.length === 0 || !options.workspacePath) return [];
  const { slice, turnStartMs } = findLatestTurnSlice(events, options.afterUserSeq);
  if (slice.length === 0) return [];

  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso) || Date.now();
  const candidates: CandidateDeliverable[] = [];
  const toolCalls = new Map<string, { readonly name: string; readonly args: Record<string, unknown> | null }>();
  let lastAssistantText = '';
  let lastAssistantSeq: number | undefined;

  for (const ev of slice) {
    if (!ev) continue;
    const seq = typeof ev.seq === 'number' && Number.isInteger(ev.seq) && ev.seq >= 0 ? ev.seq : undefined;

    // Tier 1a: Official DSH `deliverables/presented` session event
    if (ev.type === 'deliverables/presented' && isRecord(ev.data) && Array.isArray(ev.data['files'])) {
      for (const file of ev.data['files']) {
        if (!isRecord(file) || typeof file['path'] !== 'string' || !file['path'].trim()) continue;
        const desc =
          typeof file['description'] === 'string' && file['description'].trim().length > 0
            ? file['description'].trim().slice(0, 160)
            : undefined;
        candidates.push({
          rawPath: file['path'].trim(),
          ...(desc ? { description: desc } : {}),
          sourceKind: 'present',
          ...(seq !== undefined ? { sourceSeq: seq } : {})
        });
      }
      continue;
    }

    // Track root tool/call entries for pairing with successful tool/result
    if (ev.type === 'tool/call' && isRecord(ev.data)) {
      const callId =
        typeof ev.data['callId'] === 'string'
          ? ev.data['callId']
          : typeof ev.data['id'] === 'string'
            ? ev.data['id']
            : null;
      const toolName = typeof ev.data['name'] === 'string' ? ev.data['name'] : '';
      if (callId && toolName) {
        const args = parseJsonObject(ev.data['arguments'] ?? ev.data['args']);
        toolCalls.set(callId, { name: toolName, args });
      }
      continue;
    }

    // Pair successful tool/result with tracked calls
    if (ev.type === 'tool/result' && isRecord(ev.data)) {
      if (ev.data['isError'] === true) continue;
      const callId =
        typeof ev.data['callId'] === 'string'
          ? ev.data['callId']
          : typeof ev.data['id'] === 'string'
            ? ev.data['id']
            : null;
      const call = callId ? toolCalls.get(callId) : undefined;
      if (!call) continue;

      // Tier 1b: Successful `present` tool result fallback (when host didn't append deliverables/presented)
      if (call.name === 'present') {
        const val = isRecord(ev.data['value']) ? ev.data['value'] : call.args;
        const files = val && Array.isArray(val['files']) ? val['files'] : [];
        for (const file of files) {
          if (!isRecord(file) || typeof file['path'] !== 'string' || !file['path'].trim()) continue;
          const desc =
            typeof file['description'] === 'string' && file['description'].trim().length > 0
              ? file['description'].trim().slice(0, 160)
              : undefined;
          candidates.push({
            rawPath: file['path'].trim(),
            ...(desc ? { description: desc } : {}),
            sourceKind: 'present',
            ...(seq !== undefined ? { sourceSeq: seq } : {})
          });
        }
        continue;
      }

      // Tier 2a: Successful write / create of content-artifact files (strictly non-source whitelist)
      if (call.args) {
        const metaPath =
          isRecord(ev.data['meta']) && typeof ev.data['meta']['path'] === 'string'
            ? ev.data['meta']['path'].trim()
            : null;
        const writePath = metaPath || extractWriteToolPath(call.name, call.args);
        if (writePath) {
          const ext = path.extname(writePath).replace(/^\./, '').toLowerCase();
          if (AUTO_ARTIFACT_EXTENSIONS.has(ext)) {
            candidates.push({
              rawPath: writePath,
              sourceKind: 'artifact_write',
              ...(seq !== undefined ? { sourceSeq: seq } : {})
            });
          }
        }
      }
      continue;
    }

    if (ev.type === 'assistant/message') {
      const txt = extractAssistantTextFromEvent(ev).trim();
      if (txt) {
        lastAssistantText = txt;
        lastAssistantSeq = seq;
      }
    }
  }

  // Tier 2b: Freshly generated content-artifact files linked/named in the final assistant reply
  // (catches reports/charts/Office files generated via python/node scripts without calling `write` or `present`).
  if (lastAssistantText) {
    for (const rawPath of extractProseArtifactPaths(lastAssistantText)) {
      candidates.push({
        rawPath,
        sourceKind: 'artifact_write',
        ...(lastAssistantSeq !== undefined ? { sourceSeq: lastAssistantSeq } : {}),
        requireRecentMtime: true
      });
    }
  }

  if (candidates.length === 0) return [];

  const extraRoots = [options.sessionCwd, ...(options.extraAllowedRoots ?? [])];
  const baseDirs = [options.sessionCwd, options.workspacePath];
  const byCanonical = new Map<string, PmDeliverableItem>();
  const cleanTitle = options.title.replace(/\s+/g, ' ').trim().slice(0, 80) || (options.kind === 'qa' ? '只读调研' : '工位任务');

  for (const cand of candidates) {
    const resolved = resolveTrustedDeliverablePath(cand.rawPath, options.workspacePath, extraRoots, baseDirs);
    if (!resolved.ok) continue;
    const loc = resolved.location;
    const ext = path.extname(loc.realPath).replace(/^\./, '').toLowerCase();

    if (cand.sourceKind === 'artifact_write') {
      if (!AUTO_ARTIFACT_EXTENSIONS.has(ext)) continue;
      if (hasExcludedRelativeSegment(loc.displayPath)) continue;
      if (cand.requireRecentMtime) {
        const threshold =
          turnStartMs !== null ? turnStartMs - TURN_MTIME_SKEW_MS : nowMs - RECENT_PROSE_ARTIFACT_WINDOW_MS;
        if (loc.mtimeMs < threshold) continue;
      }
    }

    const key = deliverableCanonicalKey(loc.realPath);
    const existing = byCanonical.get(key);
    // Prefer `present` metadata (and description) over `artifact_write` for the same file in one turn
    if (existing && existing.sourceKind === 'present' && cand.sourceKind !== 'present') {
      continue;
    }

    byCanonical.set(key, {
      id: buildDeliverableId(key),
      filePath: loc.realPath,
      displayPath: loc.displayPath,
      fileName: path.basename(loc.realPath),
      extension: ext,
      category: classifyDeliverableCategory(ext),
      sizeBytes: loc.sizeBytes,
      ...(cand.description ? { description: cand.description } : existing?.description ? { description: existing.description } : {}),
      sourceKind: cand.sourceKind,
      sourceSessionId: options.sessionId,
      sourceTitle: cleanTitle,
      sourceRole: options.kind,
      ...(cand.sourceSeq !== undefined ? { sourceSeq: cand.sourceSeq } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
      dismissedAt: null
    });
  }

  return [...byCanonical.values()];
}

export function mergeDeliverableItems(
  existing: readonly PmDeliverableItem[],
  incoming: readonly PmDeliverableItem[]
): { readonly items: PmDeliverableItem[]; readonly changed: boolean } {
  if (incoming.length === 0) {
    return { items: [...existing], changed: false };
  }

  const byKey = new Map<string, PmDeliverableItem>();
  const order: string[] = [];
  for (const item of existing) {
    const key = deliverableCanonicalKey(item.filePath);
    if (!byKey.has(key)) {
      byKey.set(key, item);
      order.push(key);
    }
  }

  let changed = false;
  const promotedKeys: string[] = [];

  for (const next of incoming) {
    const key = deliverableCanonicalKey(next.filePath);
    const prev = byKey.get(key);
    if (prev) {
      // Exact same completion replay -> 100% idempotent no-op
      const isExactReplay =
        prev.sourceSessionId === next.sourceSessionId &&
        prev.sourceSeq !== undefined &&
        next.sourceSeq !== undefined &&
        prev.sourceSeq === next.sourceSeq &&
        prev.sizeBytes === next.sizeBytes &&
        prev.sourceKind === next.sourceKind &&
        (prev.description ?? '') === (next.description ?? '');
      if (isExactReplay) {
        continue;
      }
      // File regenerated or promoted from artifact_write -> present: update in place and un-dismiss
      byKey.set(key, {
        ...prev,
        ...next,
        id: prev.id,
        createdAt: prev.createdAt,
        updatedAt: next.updatedAt,
        dismissedAt: null
      });
      promotedKeys.push(key);
      changed = true;
    } else {
      byKey.set(key, next);
      promotedKeys.push(key);
      changed = true;
    }
  }

  if (!changed) {
    return { items: [...existing], changed: false };
  }

  const promotedSet = new Set(promotedKeys);
  const nextOrder = [...promotedKeys.reverse(), ...order.filter((k) => !promotedSet.has(k))];
  const dedupedOrder: string[] = [];
  const seenOut = new Set<string>();
  for (const k of nextOrder) {
    if (seenOut.has(k)) continue;
    seenOut.add(k);
    dedupedOrder.push(k);
  }

  const items = dedupedOrder
    .slice(0, MAX_STORED_DELIVERABLES)
    .map((k) => byKey.get(k))
    .filter((item): item is PmDeliverableItem => Boolean(item));

  return { items, changed: true };
}

/**
 * Match DSH's `@deepseek-ai/dsh-native-command/path-opener.ts` Explorer URI encoding:
 * preserves non-ASCII characters while escaping commas and equals signs so Explorer never splits arguments.
 */
function explorerEncodedTarget(windowsPath: string): string {
  const href = pathToFileURL(windowsPath).href;
  return href
    .replace(/(?:%[89A-F][0-9A-F])+/gi, (escaped) => decodeURIComponent(escaped))
    .replaceAll(',', '%2C')
    .replaceAll('=', '%3D');
}

function defaultExecFileRunner(
  command: string,
  args: readonly string[],
  signal?: AbortSignal
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        windowsHide: false,
        timeout: 15_000,
        ...(signal ? { signal } : {})
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });
}

export function buildNativeOpenCommand(
  filePath: string,
  action: 'open' | 'reveal',
  platform: NodeJS.Platform = process.platform
): { readonly command: string; readonly args: readonly string[] } | null {
  if (platform === 'win32') {
    const target = explorerEncodedTarget(filePath);
    return {
      command: 'explorer.exe',
      args: action === 'reveal' ? [`/select,${target}`] : [target]
    };
  }
  if (platform === 'darwin') {
    return {
      command: 'open',
      args: action === 'reveal' ? ['-R', filePath] : [filePath]
    };
  }
  if (platform === 'linux') {
    return {
      command: 'xdg-open',
      args: [action === 'reveal' ? path.dirname(filePath) : filePath]
    };
  }
  return null;
}

export async function openDeliverableWithOsApp(params: {
  readonly item: PmDeliverableItem | undefined;
  readonly workspacePath: string;
  readonly extraAllowedRoots?: readonly (string | undefined)[];
  readonly action?: 'open' | 'reveal';
  readonly desktopFiles?: HostDesktopFilesService | null;
  readonly execFileRunner?: NativeExecFileRunner;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}): Promise<DeliverableOpenResult> {
  const { item, workspacePath, extraAllowedRoots = [], action = 'open', desktopFiles, signal } = params;
  if (!item) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: '未找到对应的产物记录，可能已被清理或不属于当前项目'
    };
  }

  const verified = resolveTrustedDeliverablePath(item.filePath, workspacePath, extraAllowedRoots, [workspacePath]);
  if (!verified.ok) {
    if (verified.code === 'OUTSIDE_WORKSPACE') {
      return {
        ok: false,
        code: 'OUTSIDE_WORKSPACE',
        error: '安全策略已拦截：文件路径不在当前工作区允许范围内'
      };
    }
    return {
      ok: false,
      code: 'FILE_MISSING',
      error: `文件已不存在，可能已被移动或删除：${item.displayPath}`
    };
  }

  const realPath = verified.location.realPath;

  // 1. Primary: Official DSH Host `desktopFiles` service (verified + cross-platform + native associations)
  if (desktopFiles && typeof desktopFiles.open === 'function') {
    const canOpen = typeof desktopFiles.canOpen === 'function' ? desktopFiles.canOpen() : true;
    if (canOpen) {
      const ac = new AbortController();
      const effectiveSignal = signal ?? ac.signal;
      try {
        await desktopFiles.open(
          action === 'reveal' ? { path: realPath, action: 'reveal' } : { path: realPath },
          effectiveSignal
        );
        return {
          ok: true,
          opener: 'dsh-desktop-files',
          filePath: realPath,
          fileName: item.fileName
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: 'OPEN_FAILED',
          error: `调用系统默认应用打开失败：${msg}`
        };
      }
    }
  }

  // 2. Fallback: Safe shell-free cross-platform native opener (never cmd /c or shell: true)
  const platform = params.platform ?? process.platform;
  const cmdSpec = buildNativeOpenCommand(realPath, action, platform);
  if (!cmdSpec) {
    return {
      ok: false,
      code: 'OPENER_UNAVAILABLE',
      error: '当前运行环境不支持直接调用系统默认应用打开文件'
    };
  }

  const runner = params.execFileRunner ?? defaultExecFileRunner;
  try {
    await runner(cmdSpec.command, cmdSpec.args, signal);
    return {
      ok: true,
      opener: 'native-os',
      filePath: realPath,
      fileName: item.fileName,
      command: cmdSpec.command,
      args: cmdSpec.args
    };
  } catch (err: unknown) {
    // On Windows, explorer.exe frequently exits with code 1 after delegating to the running desktop shell.
    if (
      platform === 'win32' &&
      cmdSpec.command === 'explorer.exe' &&
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: unknown }).code === 1
    ) {
      return {
        ok: true,
        opener: 'native-os',
        filePath: realPath,
        fileName: item.fileName,
        command: cmdSpec.command,
        args: cmdSpec.args
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: 'OPEN_FAILED',
      error: `无法调用系统默认应用打开 ${item.fileName}：${msg}`
    };
  }
}

const PREVIEW_HTML_MAX_BYTES = 1_500_000;
const PREVIEW_IMAGE_MAX_BYTES = 5_000_000;
const PREVIEW_TEXT_MAX_BYTES = 512_000;

function resolvePreviewMimeType(ext: string, category: PmDeliverableCategory): string {
  const clean = ext.toLowerCase().replace(/^\./, '');
  if (clean === 'html' || clean === 'htm') return 'text/html; charset=utf-8';
  if (clean === 'svg') return 'image/svg+xml';
  if (clean === 'png') return 'image/png';
  if (clean === 'jpg' || clean === 'jpeg') return 'image/jpeg';
  if (clean === 'webp') return 'image/webp';
  if (clean === 'gif') return 'image/gif';
  if (clean === 'bmp') return 'image/bmp';
  if (clean === 'md') return 'text/markdown; charset=utf-8';
  if (clean === 'csv') return 'text/csv; charset=utf-8';
  if (clean === 'tsv') return 'text/tab-separated-values; charset=utf-8';
  if (clean === 'json') return 'application/json; charset=utf-8';
  if (category === 'document' || category === 'data') return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

/**
 * Safely reads a trusted deliverable file for in-studio light preview without leaving Virtual Studio.
 * Enforces the same realpath & workspace confinement guarantees as `openDeliverableWithOsApp`.
 */
export function readDeliverablePreview(params: {
  readonly item: PmDeliverableItem | undefined;
  readonly workspacePath: string;
  readonly extraAllowedRoots?: readonly (string | undefined)[];
}): DeliverablePreviewResponse {
  const { item, workspacePath, extraAllowedRoots = [] } = params;
  if (!item) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: '未找到对应的产物记录，可能已被清理或不属于当前项目'
    };
  }

  const verified = resolveTrustedDeliverablePath(item.filePath, workspacePath, extraAllowedRoots, [workspacePath]);
  if (!verified.ok) {
    if (verified.code === 'OUTSIDE_WORKSPACE') {
      return {
        ok: false,
        code: 'OUTSIDE_WORKSPACE',
        error: '安全策略已拦截：文件路径不在当前工作区允许范围内'
      };
    }
    return {
      ok: false,
      code: 'FILE_MISSING',
      error: `文件已不存在，可能已被移动或删除：${item.displayPath}`
    };
  }

  const { realPath, sizeBytes } = verified.location;
  const ext = item.extension.toLowerCase().replace(/^\./, '');
  const mimeType = resolvePreviewMimeType(ext, item.category);
  const baseMeta = {
    ok: true as const,
    fileName: item.fileName,
    displayPath: item.displayPath,
    category: item.category,
    mimeType,
    sizeBytes
  };

  try {
    if (item.category === 'html' || HTML_EXTS.has(ext)) {
      if (sizeBytes > PREVIEW_HTML_MAX_BYTES) {
        return {
          ...baseMeta,
          contentKind: 'unsupported',
          error: `HTML 文件较大（${(sizeBytes / (1024 * 1024)).toFixed(1)} MB），请直接用默认浏览器打开以获得完整体验`
        };
      }
      const html = fs.readFileSync(realPath, 'utf8');
      return {
        ...baseMeta,
        contentKind: 'html',
        content: html,
        truncated: false
      };
    }

    if (item.category === 'image' || IMAGE_EXTS.has(ext)) {
      if (sizeBytes > PREVIEW_IMAGE_MAX_BYTES) {
        return {
          ...baseMeta,
          contentKind: 'unsupported',
          error: `图片较大（${(sizeBytes / (1024 * 1024)).toFixed(1)} MB），请使用系统看图应用打开`
        };
      }
      const buf = fs.readFileSync(realPath);
      const dataUrl = `data:${mimeType};base64,${buf.toString('base64')}`;
      return {
        ...baseMeta,
        contentKind: 'image',
        content: dataUrl,
        truncated: false
      };
    }

    if (
      item.category === 'document' ||
      item.category === 'data' ||
      DOCUMENT_EXTS.has(ext) ||
      DATA_EXTS.has(ext) ||
      ext === 'json' ||
      ext === 'log'
    ) {
      const fd = fs.openSync(realPath, 'r');
      try {
        const readLen = Math.min(sizeBytes, PREVIEW_TEXT_MAX_BYTES);
        const buf = Buffer.allocUnsafe(readLen);
        const bytesRead = readLen > 0 ? fs.readSync(fd, buf, 0, readLen, 0) : 0;
        const text = buf.subarray(0, bytesRead).toString('utf8');
        return {
          ...baseMeta,
          contentKind: 'text',
          content: text,
          truncated: sizeBytes > PREVIEW_TEXT_MAX_BYTES
        };
      } finally {
        fs.closeSync(fd);
      }
    }

    return {
      ...baseMeta,
      contentKind: 'unsupported',
      error: `暂不支持在工作室内直接渲染 ${item.extension || item.category} 文件，请一键调用系统默认应用打开`
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: 'PREVIEW_READ_FAILED',
      error: `读取预览内容失败：${msg}`
    };
  }
}
