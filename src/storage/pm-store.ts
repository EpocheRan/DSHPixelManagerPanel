import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanRealSessionTitle } from '../contracts/session-title.js';
import { buildGitSubprocessEnv } from '../host/git-env.js';
import {
  ArchiveDigestSchema,
  PmAttachmentBatchSchema,
  PmGovernanceStateSchema,
  PmHistorySegmentSchema,
  PmMessageEnvelopeSchema,
  PmMetaSchema,
  PmPreferenceOverridesSchema,
  PmPreferencesSchema,
  PmSegmentCleanupReportSchema,
  PmSegmentSnapshotSchema,
  ProjectContractStateSchema,
  WorkRoundStateSchema,
  WorkspaceSessionLifecycleSchema,
  type ArchiveDigest,
  type ArchiveDigestItem,
  type ChatMessage,
  type ModelSelection,
  type OutputTruncationState,
  type PendingNoteTarget,
  type PmAttachmentBatch,
  type PmDeliverableItem,
  type PmDispatchedSessionRecord,
  type PmGovernanceState,
  type PmHistorySegment,
  type PmMessageEnvelope,
  type PmMeta,
  type PmPendingNote,
  type PmPreferenceOverrides,
  type PmPreferences,
  type PmRevokedSession,
  type PmSegmentCleanupItem,
  type PmSegmentCleanupReason,
  type PmSegmentCleanupReport,
  type PmSegmentSnapshot,
  type PmSegmentSnapshotMessage,
  type PmSegmentSnapshotMeta,
  type PmStoppedSession,
  type PmToolPolicy,
  type ProjectContractState,
  type QuickQaSession,
  type RepoSourceRef,
  type SessionChildActivity,
  type TaskDispatchAttempt,
  type TaskDispatchAttemptOutcome,
  type TaskDispatchLedgerEntry,
  type TaskFailureClass,
  type TaskModelPreference,
  type TaskMutationClass,
  type UnboundArchiveSummary,
  type WorkRoundState,
  type WorkspaceSessionLifecycle,
  type WorktreeAcceptanceCard
} from '../contracts/office-panel.schema.js';
import { assertValidContract } from '../contracts/validator.js';
import { mergeDeliverableItems } from '../host/deliverable-engine.js';
import { buildBoundedSegmentSnapshot } from './pm-segment-snapshot.js';

/** Old PM sessions stamped by the legacy migration as empty `seg-legacy-*` shells. */
const LEGACY_SEGMENT_ID_PREFIX = 'seg-legacy-';
/** Titles / reasons written only by the removed action-driven pseudo cut in `appendPmMessage`. */
const ACTION_PSEUDO_CUT_TITLES: readonly string[] = ['跨天新时段', '长对话衔接新段'];
const ACTION_PSEUDO_CUT_REASONS: readonly string[] = ['跨天自动轻装衔接', '对话较长，后台自动轻装衔接'];
/** Upper bound for the inline action log kept inside the active segment file. */
const ACTIVE_SEGMENT_LOG_LIMIT = 200;
const SEGMENT_ID_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const DEFAULT_GLOBAL_PREFERENCES: PmPreferences = {
  isolation: 'worktree',
  mergePolicy: 'auto_green',
  archivePolicy: 'rounds',
  autoArchiveDigestNotice: 'show',
  deskIdleOffMinutes: 20,
  workRoundGapHours: 5,
  roundSweepGraceMinutes: 30,
  workDays: [1, 2, 3, 4, 5],
  workStartHour: 9,
  workEndHour: 18,
  pmRollover: 'day_and_ctx',
  maxAutoContinuations: 2,
  directOverrideNotify: 'cc_only',
  maxConcurrentDesks: 6,
  pmToolPolicy: 'full_access',
  taskModel: { mode: 'follow_pm' }
};

function sanitizeDirectOverrideNotify(
  raw: unknown
): PmPreferences['directOverrideNotify'] | undefined {
  if (raw === 'cc_only' || raw === 'brief_summary') return raw;
  return undefined;
}

export function sanitizeArchivePolicy(raw: unknown): PmPreferences['archivePolicy'] | undefined {
  if (raw === 'rounds' || raw === 'manual') return raw;
  // Migrate legacy v1-v3 values ('on_read', '3d') transparently to 'rounds'.
  if (raw === 'on_read' || raw === '3d') return 'rounds';
  return undefined;
}

function sanitizeAutoArchiveDigestNotice(
  raw: unknown
): PmPreferences['autoArchiveDigestNotice'] | undefined {
  if (raw === 'show' || raw === 'hide') return raw;
  return undefined;
}

function hasDismissedAutoArchiveReceipt(meta: PmMeta | null | undefined): boolean {
  if (!meta) return false;
  if (meta.autoArchiveDigestDismissedAt) return true;
  const digest = meta.archiveDigest;
  if (!digest?.dismissedAt) return false;
  return digest.archivedSessionIds.length > 0 || (digest.archivedItems?.length ?? 0) > 0;
}

const MAX_RECENT_AUTO_ARCHIVED_ITEMS = 30;

function mergeRecentAutoArchivedItems(
  incoming: readonly ArchiveDigestItem[],
  existing?: readonly ArchiveDigestItem[],
  limit = MAX_RECENT_AUTO_ARCHIVED_ITEMS
): ArchiveDigestItem[] {
  const result: ArchiveDigestItem[] = [];
  const seen = new Set<string>();
  for (const item of [...incoming, ...(existing ?? [])]) {
    if (!item?.sessionId || item.kind === 'pm' || seen.has(item.sessionId)) continue;
    seen.add(item.sessionId);
    result.push(item);
    if (result.length >= limit) break;
  }
  return result;
}

function sanitizeIsolationPreference(raw: unknown): PmPreferences['isolation'] | undefined {
  if (raw === 'worktree' || raw === 'shared') return raw;
  // Migrate removed legacy 'ask' mode transparently to Universal Scheduling V2 ('worktree').
  if (raw === 'ask') return 'worktree';
  return undefined;
}

function sanitizeBoundedInt(raw: unknown, min: number, max: number): number | undefined {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return undefined;
  const int = Math.round(num);
  if (int < min || int > max) return undefined;
  return int;
}

function sanitizeWorkDays(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const set = new Set<number>();
  for (const item of raw) {
    const n = sanitizeBoundedInt(item, 1, 7);
    if (n !== undefined) set.add(n);
  }
  if (set.size === 0) return undefined;
  return [...set].sort((a, b) => a - b);
}

function sanitizePmToolPolicy(raw: unknown): PmToolPolicy | undefined {
  return raw === 'full_access' || raw === 'dispatcher_only' ? raw : undefined;
}

function sanitizeTaskModelPreference(raw: unknown): TaskModelPreference | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj['mode'] === 'follow_pm') {
    return { mode: 'follow_pm' };
  }
  if (
    obj['mode'] === 'custom' &&
    typeof obj['provider'] === 'string' &&
    obj['provider'].trim().length > 0 &&
    typeof obj['model'] === 'string' &&
    obj['model'].trim().length > 0
  ) {
    const effort =
      typeof obj['reasoningEffort'] === 'string' && obj['reasoningEffort'].trim().length > 0
        ? obj['reasoningEffort'].trim()
        : undefined;
    return {
      mode: 'custom',
      provider: obj['provider'].trim(),
      model: obj['model'].trim(),
      ...(effort ? { reasoningEffort: effort } : {})
    };
  }
  return undefined;
}

export function arePrefValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, idx) => v === b[idx]);
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const keysA = Object.keys(oa).filter((k) => oa[k] !== undefined);
  const keysB = Object.keys(ob).filter((k) => ob[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => oa[k] === ob[k]);
}

const WHITELIST_REPO_SOURCES: readonly { label: string; relPath: string }[] = [
  { label: 'AGENTS.md', relPath: 'AGENTS.md' },
  { label: 'CLAUDE.md', relPath: 'CLAUDE.md' },
  { label: 'openspec/specs', relPath: 'openspec/specs' },
  { label: 'docs/adr', relPath: 'docs/adr' }
];

export interface WorkspaceDescriptor {
  workspaceId: string;
  name: string;
  path: string;
}

export interface ProjectArchiveBundle {
  meta: PmMeta;
  projectMd: string;
  memoryMd: string;
  prefOverrides: PmPreferenceOverrides;
  timeline: PmHistorySegment[];
  repoSources: RepoSourceRef[];
  suggestedRecovery: UnboundArchiveSummary | null;
}

export interface QuickQaPromotionSnapshot {
  readonly quickQa: QuickQaSession | null;
  readonly quickQaSessionId: string | null;
  readonly quickQas: PmMeta['quickQas'];
  readonly dispatchedSessions: PmMeta['dispatchedSessions'];
  readonly sessionLifecycles: PmMeta['sessionLifecycles'];
  readonly readCompletedSessionIds: PmMeta['readCompletedSessionIds'];
}

export interface QuickQaPromotionTransition {
  readonly meta: PmMeta;
  readonly previous: QuickQaPromotionSnapshot;
  readonly activeQuickQa: boolean;
}

function sanitizeSlug(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'workspace';
}

function shortHash(seed: string): string {
  return crypto.createHash('sha1').update(seed).digest('hex').slice(0, 8);
}

const STABLE_ARCHIVE_ID_NAMESPACE = 'pixel-pm-workspace-v2';

function mergeReadCompletedSessionTurns(
  primary: Readonly<Record<string, number>> | undefined,
  secondary: Readonly<Record<string, number>> | undefined,
  allowedIds: readonly string[]
): Record<string, number> | undefined {
  if (!primary && !secondary) return undefined;
  const allowed = new Set(allowedIds);
  const merged: Record<string, number> = {};
  for (const source of [primary, secondary]) {
    if (!source) continue;
    for (const [sid, turn] of Object.entries(source)) {
      if (!allowed.has(sid)) continue;
      if (typeof turn !== 'number' || !Number.isFinite(turn) || turn < 0) continue;
      const floored = Math.floor(turn);
      merged[sid] = merged[sid] === undefined ? floored : Math.max(merged[sid]!, floored);
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function stableArchiveIdFor(workspaceId: string, workspaceName: string): string {
  return `${sanitizeSlug(workspaceName)}--${shortHash(`${STABLE_ARCHIVE_ID_NAMESPACE}:${workspaceId}`)}`;
}

function archiveIdSuffix(archiveId: string): string | null {
  const separator = archiveId.lastIndexOf('--');
  if (separator <= 0 || separator + 2 >= archiveId.length) return null;
  return archiveId.slice(separator + 2);
}

function isLegacyArchiveIdForWorkspace(
  meta: PmMeta,
  ws: WorkspaceDescriptor,
  anchors: { readonly gitRemoteUrl: string | null; readonly repoRootCommit: string | null }
): boolean {
  const suffix = archiveIdSuffix(meta.archiveId);
  if (!suffix || !/^[a-f0-9]{8}$/i.test(suffix)) return false;

  const slugFromArchiveId = meta.archiveId.slice(0, meta.archiveId.lastIndexOf('--'));
  const slugCandidates = new Set([
    slugFromArchiveId,
    sanitizeSlug(meta.workspaceName),
    sanitizeSlug(ws.name)
  ]);
  const pathCandidates = new Set([meta.lastPath, ws.path]);
  const commitCandidates = new Set([
    meta.repoRootCommit ?? '',
    '',
    anchors.repoRootCommit ?? ''
  ]);

  for (const slug of slugCandidates) {
    for (const legacyPath of pathCandidates) {
      for (const commit of commitCandidates) {
        if (meta.archiveId === `${slug}--${shortHash(`${ws.workspaceId}:${legacyPath}:${commit}`)}`) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasNonWelcomeMessage(segments: readonly PmHistorySegment[]): boolean {
  return segments.some((segment) =>
    segment.messages.some((message) => !(message.id ?? '').startsWith('msg-welcome-'))
  );
}

/** Sealed segments keep at most the first user message + last message so `<segId>.json` stays light. */
function boundSealedSegmentPreview(messages: readonly ChatMessage[]): ChatMessage[] {
  if (messages.length <= 2) return [...messages];
  const firstUser = messages.find((message) => message.role === 'user');
  const last = messages[messages.length - 1]!;
  return firstUser && firstUser !== last ? [firstUser, last] : [last];
}

/** The active segment's inline action log is bounded (first user message + latest tail). */
function boundActiveSegmentLog(messages: readonly ChatMessage[]): ChatMessage[] {
  if (messages.length <= ACTIVE_SEGMENT_LOG_LIMIT) return [...messages];
  const tail = messages.slice(-(ACTIVE_SEGMENT_LOG_LIMIT - 1));
  const firstUser = messages.find((message) => message.role === 'user');
  return firstUser && !tail.includes(firstUser) ? [firstUser, ...tail] : tail;
}

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function compareDispatchedRecency(
  left: PmDispatchedSessionRecord,
  right: PmDispatchedSessionRecord
): number {
  if (left.dispatchedAt !== right.dispatchedAt) {
    return left.dispatchedAt > right.dispatchedAt ? 1 : -1;
  }
  if (left.awaitingReport !== right.awaitingReport) {
    return left.awaitingReport ? -1 : 1;
  }
  return (left.lastReportedSeq ?? -1) - (right.lastReportedSeq ?? -1);
}

const MAX_SETTLED_DISPATCHED_SESSIONS = 200;
const MAX_PM_CONTROL_SESSION_MARKERS = 100;
const MAX_TASK_LEDGER_ENTRIES = 60;
const MAX_TASK_LEDGER_ATTEMPTS = 8;

function lastAttemptAt(entry: TaskDispatchLedgerEntry): string {
  return entry.attempts[entry.attempts.length - 1]?.dispatchedAt ?? '';
}

function trimTaskLedger(
  ledger: Readonly<Record<string, TaskDispatchLedgerEntry>>
): Record<string, TaskDispatchLedgerEntry> {
  const entries = Object.entries(ledger);
  if (entries.length <= MAX_TASK_LEDGER_ENTRIES) return { ...ledger };
  entries.sort((a, b) => lastAttemptAt(b[1]).localeCompare(lastAttemptAt(a[1])));
  return Object.fromEntries(entries.slice(0, MAX_TASK_LEDGER_ENTRIES));
}

function trimSessionMarkers<T>(
  markers: Readonly<Record<string, T>>,
  getAt: (marker: T) => string,
  max = MAX_PM_CONTROL_SESSION_MARKERS
): Record<string, T> {
  const entries = Object.entries(markers);
  if (entries.length <= max) return { ...markers };
  entries.sort((a, b) => getAt(b[1]).localeCompare(getAt(a[1])));
  return Object.fromEntries(entries.slice(0, max));
}

function trimDispatchedSessionEntries(
  entries: readonly [string, PmDispatchedSessionRecord][],
  maxSettled = MAX_SETTLED_DISPATCHED_SESSIONS
): [string, PmDispatchedSessionRecord][] {
  const awaiting: [string, PmDispatchedSessionRecord][] = [];
  const settled: [string, PmDispatchedSessionRecord][] = [];
  for (const entry of entries) {
    if (entry[1].awaitingReport) {
      awaiting.push(entry);
    } else {
      settled.push(entry);
    }
  }
  awaiting.sort((a, b) => b[1].dispatchedAt.localeCompare(a[1].dispatchedAt));
  settled.sort((a, b) => b[1].dispatchedAt.localeCompare(a[1].dispatchedAt));
  return [...awaiting, ...settled.slice(0, maxSettled)];
}

function mergeDispatchedSessions(
  target: PmMeta['dispatchedSessions'],
  source: PmMeta['dispatchedSessions']
): PmMeta['dispatchedSessions'] {
  const merged = new Map<string, PmDispatchedSessionRecord>(Object.entries(target ?? {}));
  for (const [sessionId, incoming] of Object.entries(source ?? {})) {
    const current = merged.get(sessionId);
    if (!current) {
      merged.set(sessionId, incoming);
      continue;
    }
    const newer = compareDispatchedRecency(incoming, current) >= 0 ? incoming : current;
    const older = newer === incoming ? current : incoming;
    merged.set(sessionId, {
      ...older,
      ...newer,
      ...(newer.lastReportedSeq !== undefined
        ? { lastReportedSeq: newer.lastReportedSeq }
        : older.lastReportedSeq !== undefined
          ? { lastReportedSeq: older.lastReportedSeq }
          : {}),
      awaitingReport: newer.awaitingReport
    });
  }
  if (merged.size === 0) return undefined;
  return Object.fromEntries(trimDispatchedSessionEntries([...merged.entries()]));
}

const MAX_PERSISTED_PM_ATTACHMENT_BATCHES = 8;
const MAX_PM_ROTATION_PARENTS = 8;

function areAttachmentBatchesEquivalent(a: PmAttachmentBatch, b: PmAttachmentBatch): boolean {
  if (
    a.sourceSessionId !== b.sourceSessionId ||
    a.sourceTurn !== b.sourceTurn ||
    a.sourceSeq !== b.sourceSeq ||
    a.images.length !== b.images.length ||
    a.files.length !== b.files.length
  ) {
    return false;
  }
  for (let i = 0; i < a.images.length; i += 1) {
    if (a.images[i]?.attachmentId !== b.images[i]?.attachmentId) return false;
  }
  for (let i = 0; i < a.files.length; i += 1) {
    if (a.files[i]?.attachmentId !== b.files[i]?.attachmentId) return false;
  }
  return true;
}

function isIncomingBatchNewer(existing: PmAttachmentBatch, incoming: PmAttachmentBatch): boolean {
  if (existing.sourceSessionId === incoming.sourceSessionId) {
    if (typeof existing.sourceSeq === 'number' && typeof incoming.sourceSeq === 'number') {
      if (incoming.sourceSeq !== existing.sourceSeq) {
        return incoming.sourceSeq > existing.sourceSeq;
      }
      return !areAttachmentBatchesEquivalent(existing, incoming);
    }
  }
  if (incoming.capturedAt !== existing.capturedAt) {
    return incoming.capturedAt > existing.capturedAt;
  }
  return !areAttachmentBatchesEquivalent(existing, incoming);
}

function prunePmAttachmentBatches(
  batches: Readonly<Record<string, PmAttachmentBatch>>,
  keepSessionIds: readonly (string | null | undefined)[] = []
): Record<string, PmAttachmentBatch> {
  const entries = Object.entries(batches);
  if (entries.length <= MAX_PERSISTED_PM_ATTACHMENT_BATCHES) {
    return { ...batches };
  }
  const pinned = new Set(keepSessionIds.filter((id): id is string => Boolean(id)));
  const sorted = entries.sort((a, b) => {
    const aPin = pinned.has(a[0]) ? 1 : 0;
    const bPin = pinned.has(b[0]) ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;
    return b[1].capturedAt.localeCompare(a[1].capturedAt);
  });
  return Object.fromEntries(sorted.slice(0, MAX_PERSISTED_PM_ATTACHMENT_BATCHES));
}

function mergePmAttachmentBatches(
  target: PmMeta['pmAttachmentBatches'],
  source: PmMeta['pmAttachmentBatches'],
  keepSessionId: string | null
): Record<string, PmAttachmentBatch> | undefined {
  const merged: Record<string, PmAttachmentBatch> = { ...(target ?? {}) };
  for (const [sid, incoming] of Object.entries(source ?? {})) {
    const current = merged[sid];
    if (!current || isIncomingBatchNewer(current, incoming)) {
      merged[sid] = incoming;
    }
  }
  if (Object.keys(merged).length === 0) return undefined;
  return prunePmAttachmentBatches(merged, [keepSessionId]);
}

function mergeRotationParents(
  target: Readonly<Record<string, string>> | undefined,
  source: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined {
  const entries: [string, string][] = [];
  const seen = new Set<string>();
  for (const [child, parent] of [...Object.entries(source ?? {}), ...Object.entries(target ?? {})]) {
    if (!child || !parent || child === parent) continue;
    if (seen.has(child)) {
      const idx = entries.findIndex(([k]) => k === child);
      if (idx >= 0) entries.splice(idx, 1);
    }
    seen.add(child);
    entries.push([child, parent]);
  }
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries.slice(-MAX_PM_ROTATION_PARENTS));
}

function mergeReadyWorktrees(
  target: readonly WorktreeAcceptanceCard[],
  source: readonly WorktreeAcceptanceCard[]
): WorktreeAcceptanceCard[] {
  const merged = new Map<string, WorktreeAcceptanceCard>();
  for (const card of [...target, ...source]) {
    const current = merged.get(card.branch);
    // Never let an older or clock-skewed pending/kept record resurrect an already-merged branch.
    if (current?.status === 'merged' && card.status !== 'merged') {
      continue;
    }
    if (!current || (card.status === 'merged' && current.status !== 'merged') || card.updatedAt >= current.updatedAt) {
      merged.set(card.branch, card);
    }
  }
  return [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function mergeDeskSeatOrders(
  targetOrder: PmMeta['deskSeatOrder'],
  targetNext: PmMeta['nextDeskSeatOrder'],
  sourceOrder: PmMeta['deskSeatOrder'],
  sourceNext: PmMeta['nextDeskSeatOrder']
): { readonly deskSeatOrder?: Record<string, number>; readonly nextDeskSeatOrder?: number } {
  const merged: Record<string, number> = {};
  let maxOrder = 0;
  for (const [sid, rawOrder] of Object.entries(targetOrder ?? {})) {
    if (typeof rawOrder === 'number' && Number.isInteger(rawOrder) && rawOrder >= 1) {
      merged[sid] = rawOrder;
      if (rawOrder > maxOrder) maxOrder = rawOrder;
    }
  }
  let cursor = Math.max(maxOrder, (targetNext ?? 1) - 1);
  const incomingEntries = Object.entries(sourceOrder ?? {})
    .filter((entry): entry is [string, number] => {
      const [sid, rawOrder] = entry;
      return !(sid in merged) && typeof rawOrder === 'number' && Number.isInteger(rawOrder) && rawOrder >= 1;
    })
    .sort((a, b) => (a[1] !== b[1] ? a[1] - b[1] : a[0].localeCompare(b[0])));
  for (const [sid] of incomingEntries) {
    cursor += 1;
    merged[sid] = cursor;
  }
  const nextDeskSeatOrder = Math.max(cursor + 1, targetNext ?? 1, sourceNext ?? 1);
  if (Object.keys(merged).length === 0) {
    return targetNext || sourceNext ? { nextDeskSeatOrder } : {};
  }
  return { deskSeatOrder: merged, nextDeskSeatOrder };
}

const GIT_ANCHOR_CACHE = new Map<
  string,
  { readonly at: number; readonly value: { gitRemoteUrl: string | null; repoRootCommit: string | null } }
>();
const GIT_ANCHOR_REFRESH_INFLIGHT = new Set<string>();
const GIT_ANCHOR_TTL_MS = 10 * 60 * 1000;
/**
 * Shared invalidation epoch so a write through another PmStore instance (or a
 * fresh hot-reload instance) is seen by all cached readers immediately.
 */
let STORE_CACHE_EPOCH = 0;

function runGitAnchorAsync(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        env: buildGitSubprocessEnv({ optionalLocks: true })
      },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const trimmed = String(stdout ?? '').trim();
        resolve(trimmed || null);
      }
    );
  });
}

function scheduleGitAnchorRefresh(cwd: string, cacheKey: string): void {
  if (GIT_ANCHOR_REFRESH_INFLIGHT.has(cacheKey)) return;
  GIT_ANCHOR_REFRESH_INFLIGHT.add(cacheKey);
  void Promise.all([
    runGitAnchorAsync(cwd, ['config', '--get', 'remote.origin.url']),
    runGitAnchorAsync(cwd, ['rev-list', '--max-parents=0', 'HEAD'])
  ])
    .then(([gitRemoteUrl, rootRaw]) => {
      const repoRootCommit = rootRaw ? rootRaw.split(/\r?\n/)[0]?.trim() ?? null : null;
      GIT_ANCHOR_CACHE.set(cacheKey, {
        at: Date.now(),
        value: { gitRemoteUrl, repoRootCommit }
      });
    })
    .finally(() => {
      GIT_ANCHOR_REFRESH_INFLIGHT.delete(cacheKey);
    });
}

function readGitAnchor(
  cwd: string,
  seededFallback?: { gitRemoteUrl: string | null; repoRootCommit: string | null }
): { gitRemoteUrl: string | null; repoRootCommit: string | null } {
  if (!cwd || !fs.existsSync(cwd)) {
    return { gitRemoteUrl: null, repoRootCommit: null };
  }
  const cacheKey = normalizePathKey(cwd);
  const cached = GIT_ANCHOR_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < GIT_ANCHOR_TTL_MS) {
    return cached.value;
  }
  if (!fs.existsSync(path.join(cwd, '.git'))) {
    const empty = { gitRemoteUrl: null, repoRootCommit: null };
    GIT_ANCHOR_CACHE.set(cacheKey, { at: Date.now(), value: empty });
    return empty;
  }
  if (cached) {
    scheduleGitAnchorRefresh(cwd, cacheKey);
    return cached.value;
  }
  if (seededFallback && (seededFallback.gitRemoteUrl || seededFallback.repoRootCommit)) {
    GIT_ANCHOR_CACHE.set(cacheKey, { at: Date.now(), value: seededFallback });
    scheduleGitAnchorRefresh(cwd, cacheKey);
    return seededFallback;
  }
  // Never block the Host event loop on git for anchor discovery. Return an
  // empty seed now and let the async refresh publish the real anchors for the
  // next snapshot (ensureProjectArchive re-checks and persists them).
  const empty = { gitRemoteUrl: null, repoRootCommit: null };
  GIT_ANCHOR_CACHE.set(cacheKey, { at: Date.now(), value: empty });
  scheduleGitAnchorRefresh(cwd, cacheKey);
  return empty;
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function readSafePreview(targetPath: string): string {
  try {
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) {
      const raw = fs.readFileSync(targetPath, 'utf8').trim();
      return raw.length > 420 ? `${raw.slice(0, 420)}...` : raw;
    }
    if (stat.isDirectory()) {
      const entries = fs
        .readdirSync(targetPath, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.'))
        .slice(0, 12)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      return entries.length > 0 ? entries.join(' · ') : '(空目录)';
    }
  } catch {
    return '(无法读取预览)';
  }
  return '';
}

function defaultProjectMarkdown(ws: WorkspaceDescriptor): string {
  const topEntries = (() => {
    try {
      return fs
        .readdirSync(ws.path, { withFileTypes: true })
        .filter((d) => !d.name.startsWith('.') && d.name !== 'node_modules')
        .slice(0, 10)
        .map((d) => (d.isDirectory() ? `- \`${d.name}/\`` : `- \`${d.name}\``));
    } catch {
      return [];
    }
  })();

  return [
    `# ${ws.name}`,
    '',
    '## 当前主线',
    '- 暂无',
    '',
    '## 核心模块地图',
    ...(topEntries.length > 0 ? topEntries : ['- (尚待扫描)']),
    '',
    '## 近期交付',
    '- 暂无'
  ].join('\n');
}

function defaultMemoryMarkdown(ws: WorkspaceDescriptor): string {
  return [
    `# ${ws.name} Memory`,
    '',
    '## 协作口径与长期习惯',
    '- 按工作连续性调度工作区一级会话，减少无谓上下文割裂',
    ''
  ].join('\n');
}

function normalizeMarkdown(content: string): string {
  return content.replace(/\r\n/g, '\n').trim();
}

function isDefaultProjectMarkdown(content: string, ws: WorkspaceDescriptor): boolean {
  const normalized = normalizeMarkdown(content);
  if (!normalized) return true;
  if (normalized === normalizeMarkdown(defaultProjectMarkdown(ws))) return true;
  if (!normalized.startsWith(`# ${ws.name}\n`)) return false;
  const lines = normalized.split('\n').map((line) => line.trimEnd());
  const mainIndex = lines.indexOf('## 当前主线');
  const mapIndex = lines.indexOf('## 核心模块地图');
  const deliveryIndex = lines.indexOf('## 近期交付');
  if (mainIndex < 0 || mapIndex < 0 || deliveryIndex < 0) return false;
  const mainLines = lines.slice(mainIndex + 1, mapIndex).map((line) => line.trim()).filter(Boolean);
  const deliveryLines = lines.slice(deliveryIndex + 1).map((line) => line.trim()).filter(Boolean);
  return (
    mainLines.length === 1 &&
    mainLines[0] === '- 暂无' &&
    deliveryLines.length === 1 &&
    deliveryLines[0] === '- 暂无'
  );
}

function isDefaultMemoryMarkdown(content: string, ws: WorkspaceDescriptor): boolean {
  const normalized = normalizeMarkdown(content);
  return !normalized || normalized === normalizeMarkdown(defaultMemoryMarkdown(ws));
}

function formatDateLabel(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${m}/${day}`;
}

export class PmStore {
  private readonly dshHomeDir: string;
  public readonly rootDir: string;
  public readonly projectsDir: string;
  private readonly globalPrefsFile: string;
  private metaCache: PmMeta[] | null = null;
  private globalPrefsCache: PmPreferences | null = null;
  private readonly timelineCache = new Map<string, PmHistorySegment[]>();
  private readonly managedFileCache = new Map<string, string>();
  private readonly prefOverrideCache = new Map<string, PmPreferenceOverrides>();
  private readonly repoSourcesCache = new Map<string, RepoSourceRef[]>();
  private readonly deferredMetaWrites = new Map<string, PmMeta>();
  private readonly metaWriteSeq = new Map<string, number>();
  private deferredFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private deferredFlushInFlight: Promise<void> | null = null;
  private cacheEpoch = -1;

  constructor(dshHome?: string) {
    const resolvedHome = dshHome ?? process.env['DSH_HOME'] ?? path.join(os.homedir(), '.dsh');
    this.dshHomeDir = resolvedHome;
    this.rootDir = path.join(resolvedHome, 'plugins', 'pixel-pm');
    this.projectsDir = path.join(this.rootDir, 'projects');
    this.globalPrefsFile = path.join(this.rootDir, 'global-preferences.json');
    fs.mkdirSync(this.projectsDir, { recursive: true });
  }

  /**
   * Read-only fallback for DSH's durable `global.archivedSessionIds` strictly under
   * this store's configured `dshHomeDir` (never hardcodes real user home; respects isolated `DSH_HOME`).
   */
  public readDshArchivedSessionIdsFallback(): readonly string[] {
    try {
      const filePath = path.join(this.dshHomeDir, 'storages', 'workspace.json');
      if (!fs.existsSync(filePath)) return [];
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        readonly global?: { readonly archivedSessionIds?: readonly unknown[] };
      };
      const ids = raw?.global?.archivedSessionIds;
      if (!Array.isArray(ids)) return [];
      return ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
    } catch {
      return [];
    }
  }

  /**
   * Drop every read cache after a store mutation. All reads below are derived
   * from files this class owns, so a shared revision counter is enough: any
   * write through `saveMeta` / managed-file / preferences / timeline APIs
   * invalidates the next snapshot instead of polling mtimes on every build,
   * including writes made through another PmStore instance.
   */
  private ensureCacheFresh(): void {
    if (this.cacheEpoch === STORE_CACHE_EPOCH) return;
    this.cacheEpoch = STORE_CACHE_EPOCH;
    this.metaCache = null;
    this.globalPrefsCache = null;
    this.timelineCache.clear();
    this.managedFileCache.clear();
    this.prefOverrideCache.clear();
    this.repoSourcesCache.clear();
  }

  private invalidateReadCaches(): void {
    STORE_CACHE_EPOCH += 1;
    this.ensureCacheFresh();
  }

  public getGlobalPreferences(): PmPreferences {
    this.ensureCacheFresh();
    if (this.globalPrefsCache) return this.globalPrefsCache;
    if (!fs.existsSync(this.globalPrefsFile)) {
      const legacySuppressed = this.listAllMetas().some((m) => hasDismissedAutoArchiveReceipt(m));
      const fallback: PmPreferences = {
        ...DEFAULT_GLOBAL_PREFERENCES,
        autoArchiveDigestNotice: legacySuppressed ? 'hide' : 'show',
        taskModel: { ...DEFAULT_GLOBAL_PREFERENCES.taskModel }
      };
      this.globalPrefsCache = fallback;
      return fallback;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.globalPrefsFile, 'utf8')) as unknown;
      const raw = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? { ...(parsed as Record<string, unknown>) }
        : {};
      // Strip retired preference keys so legacy global-preferences.json upgrades cleanly.
      delete raw['contextPolicy'];
      delete raw['reportStyle'];
      const migratedTaskModel = sanitizeTaskModelPreference(raw['taskModel']) ?? { mode: 'follow_pm' as const };
      const migratedToolPolicy = sanitizePmToolPolicy(raw['pmToolPolicy']) ?? 'full_access';
      const migratedArchivePolicy = sanitizeArchivePolicy(raw['archivePolicy']) ?? 'rounds';
      const explicitAutoArchiveNotice = sanitizeAutoArchiveDigestNotice(raw['autoArchiveDigestNotice']);
      const autoArchiveDigestNotice: 'show' | 'hide' =
        explicitAutoArchiveNotice ??
        (this.listAllMetas().some((m) => hasDismissedAutoArchiveReceipt(m)) ? 'hide' : 'show');
      const migratedIsolation = sanitizeIsolationPreference(raw['isolation']) ?? 'worktree';
      const deskIdleOffMinutes = sanitizeBoundedInt(raw['deskIdleOffMinutes'], 0, 240) ?? 20;
      const workRoundGapHours = sanitizeBoundedInt(raw['workRoundGapHours'], 1, 48) ?? 5;
      const roundSweepGraceMinutes = sanitizeBoundedInt(raw['roundSweepGraceMinutes'], 5, 240) ?? 30;
      const workDays = sanitizeWorkDays(raw['workDays']) ?? [1, 2, 3, 4, 5];
      const workStartHour = sanitizeBoundedInt(raw['workStartHour'], 0, 23) ?? 9;
      const rawEnd = sanitizeBoundedInt(raw['workEndHour'], 1, 24) ?? 18;
      const workEndHour = rawEnd > workStartHour ? rawEnd : Math.min(24, workStartHour + 1);
      const maxAutoContinuations = sanitizeBoundedInt(raw['maxAutoContinuations'], 0, 5) ?? 2;
      const directOverrideNotify = sanitizeDirectOverrideNotify(raw['directOverrideNotify']) ?? 'cc_only';
      const maxConcurrentDesks = sanitizeBoundedInt(raw['maxConcurrentDesks'], 1, Number.MAX_SAFE_INTEGER) ?? 6;
      const validated = assertValidContract(
        PmPreferencesSchema,
        {
          ...DEFAULT_GLOBAL_PREFERENCES,
          ...raw,
          isolation: migratedIsolation,
          archivePolicy: migratedArchivePolicy,
          autoArchiveDigestNotice,
          deskIdleOffMinutes,
          workRoundGapHours,
          roundSweepGraceMinutes,
          workDays,
          workStartHour,
          workEndHour,
          maxAutoContinuations,
          directOverrideNotify,
          maxConcurrentDesks,
          pmToolPolicy: migratedToolPolicy,
          taskModel: migratedTaskModel
        },
        'GlobalPreferences'
      );
      this.globalPrefsCache = validated;
      return validated;
    } catch {
      const legacySuppressed = this.listAllMetas().some((m) => hasDismissedAutoArchiveReceipt(m));
      const fallback: PmPreferences = {
        ...DEFAULT_GLOBAL_PREFERENCES,
        autoArchiveDigestNotice: legacySuppressed ? 'hide' : 'show',
        taskModel: { ...DEFAULT_GLOBAL_PREFERENCES.taskModel }
      };
      this.globalPrefsCache = fallback;
      return fallback;
    }
  }

  public saveGlobalPreferences(prefs: PmPreferences): PmPreferences {
    const raw = { ...(prefs as Record<string, unknown>) };
    delete raw['contextPolicy'];
    delete raw['reportStyle'];
    const normalized: PmPreferences = {
      ...(raw as PmPreferences),
      isolation: sanitizeIsolationPreference(raw['isolation']) ?? 'worktree',
      autoArchiveDigestNotice: sanitizeAutoArchiveDigestNotice(raw['autoArchiveDigestNotice']) ?? 'show',
      directOverrideNotify: sanitizeDirectOverrideNotify(raw['directOverrideNotify']) ?? 'cc_only',
      maxConcurrentDesks: sanitizeBoundedInt(raw['maxConcurrentDesks'], 1, Number.MAX_SAFE_INTEGER) ?? 6
    };
    const validated = assertValidContract(PmPreferencesSchema, normalized, 'GlobalPreferences');
    fs.mkdirSync(this.rootDir, { recursive: true });
    this.writeFileAtomic(this.globalPrefsFile, JSON.stringify(validated, null, 2));
    this.invalidateReadCaches();
    if (validated.autoArchiveDigestNotice === 'show') {
      const nowIso = new Date().toISOString();
      for (const meta of this.listAllMetas()) {
        if (meta.autoArchiveDigestDismissedAt) {
          this.saveMeta({
            ...meta,
            autoArchiveDigestDismissedAt: null,
            updatedAt: nowIso
          });
        }
        const overrides = this.readPrefOverrides(meta.archiveId);
        if (overrides.autoArchiveDigestNotice === 'hide') {
          const nextOverrides: PmPreferenceOverrides = { ...overrides };
          delete nextOverrides.autoArchiveDigestNotice;
          this.writePrefOverrides(meta.archiveId, nextOverrides);
        }
      }
    }
    return validated;
  }

  private upsertMetaInCache(validated: PmMeta): void {
    if (!this.metaCache) return;
    const idx = this.metaCache.findIndex((m) => m.archiveId === validated.archiveId);
    if (idx >= 0) {
      this.metaCache[idx] = validated;
    } else {
      this.metaCache.push(validated);
    }
  }

  private bumpSharedEpochKeepingSelfFresh(): void {
    STORE_CACHE_EPOCH += 1;
    this.cacheEpoch = STORE_CACHE_EPOCH;
  }

  private scheduleDeferredFlush(): void {
    if (this.deferredFlushTimer !== null) return;
    this.deferredFlushTimer = setTimeout(() => {
      this.deferredFlushTimer = null;
      void this.flushDeferredWritesAsync();
    }, 5_000);
    this.deferredFlushTimer.unref?.();
  }

  private bumpMetaWriteSeq(archiveId: string): number {
    const next = (this.metaWriteSeq.get(archiveId) ?? 0) + 1;
    this.metaWriteSeq.set(archiveId, next);
    return next;
  }

  private async writeFileAtomicAsync(
    filePath: string,
    content: string,
    shouldCommit?: () => boolean
  ): Promise<boolean> {
    const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (shouldCommit && !shouldCommit()) return false;
        try {
          await fs.promises.writeFile(tempPath, content, 'utf8');
          if (shouldCommit && !shouldCommit()) return false;
          await fs.promises.rename(tempPath, filePath);
          return true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? '';
          if (attempt === 4 || !['EACCES', 'EBUSY', 'EPERM'].includes(code)) {
            throw error;
          }
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 25 * (attempt + 1));
            t.unref?.();
          });
        }
      }
      return false;
    } finally {
      try {
        await fs.promises.rm(tempPath, { force: true });
      } catch {
        // ignore temp cleanup failure
      }
    }
  }

  public async flushDeferredWritesAsync(): Promise<void> {
    if (this.deferredFlushInFlight) {
      await this.deferredFlushInFlight;
      if (this.deferredMetaWrites.size === 0) return;
    }
    const run = (async () => {
      while (this.deferredMetaWrites.size > 0) {
        const batch = [...this.deferredMetaWrites.entries()];
        for (const [archiveId, pending] of batch) {
          const seqBefore = this.metaWriteSeq.get(archiveId) ?? 0;
          const dir = this.findArchiveDir(archiveId);
          const metaPath = path.join(dir, 'meta.json');
          try {
            await fs.promises.mkdir(dir, { recursive: true });
            const committed = await this.writeFileAtomicAsync(
              metaPath,
              JSON.stringify(pending, null, 2),
              () => (this.metaWriteSeq.get(archiveId) ?? 0) === seqBefore
            );
            if ((this.metaWriteSeq.get(archiveId) ?? 0) !== seqBefore) {
              // A newer synchronous saveMeta or deferred write happened while this async
              // flush was in flight. If rename already committed stale content, immediately
              // restore the latest authoritative in-memory meta onto disk so read flags
              // and other critical updates can never be rolled back.
              if (committed) {
                const latest = this.getMetaByArchiveId(archiveId);
                if (latest) {
                  this.writeFileAtomic(metaPath, JSON.stringify(latest, null, 2));
                }
              }
              continue;
            }
            if (this.deferredMetaWrites.get(archiveId) === pending) {
              this.deferredMetaWrites.delete(archiveId);
            }
            this.bumpSharedEpochKeepingSelfFresh();
          } catch {
            // Keep pending entry so next flush/sync write retries safely
            break;
          }
        }
        // Exit loop if remaining entries failed to avoid tight spin
        const progressed = batch.some(([id, rec]) => this.deferredMetaWrites.get(id) !== rec);
        if (!progressed) break;
      }
    })();
    this.deferredFlushInFlight = run;
    try {
      await run;
    } finally {
      if (this.deferredFlushInFlight === run) {
        this.deferredFlushInFlight = null;
      }
    }
  }

  public flushDeferredWrites(): void {
    if (this.deferredFlushTimer !== null) {
      clearTimeout(this.deferredFlushTimer);
      this.deferredFlushTimer = null;
    }
    if (this.deferredMetaWrites.size === 0) return;
    const entries = [...this.deferredMetaWrites.entries()];
    this.deferredMetaWrites.clear();
    for (const [, pending] of entries) {
      try {
        this.saveMeta(pending);
      } catch {
        // ignore individual archive flush failure on shutdown/sweep
      }
    }
  }

  private saveMetaDeferred(meta: PmMeta): PmMeta {
    const validated = assertValidContract(PmMetaSchema, meta, `PmMeta(${meta.archiveId})`);
    this.bumpMetaWriteSeq(validated.archiveId);
    this.deferredMetaWrites.set(validated.archiveId, validated);
    this.upsertMetaInCache(validated);
    this.scheduleDeferredFlush();
    return validated;
  }

  public listAllMetas(): PmMeta[] {
    this.ensureCacheFresh();
    if (this.metaCache) return this.metaCache;
    if (!fs.existsSync(this.projectsDir)) return [];
    const dirs = fs.readdirSync(this.projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    const metas: PmMeta[] = [];
    const seen = new Set<string>();
    for (const d of dirs) {
      const metaPath = path.join(this.projectsDir, d.name, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as unknown;
        const parsed = assertValidContract(PmMetaSchema, raw, `PmMeta(${d.name})`);
        const pending = this.deferredMetaWrites.get(parsed.archiveId);
        metas.push(pending && pending.updatedAt >= parsed.updatedAt ? pending : parsed);
        seen.add(parsed.archiveId);
      } catch {
        // Ignore corrupted directory rather than crashing host
      }
    }
    for (const [archiveId, pending] of this.deferredMetaWrites.entries()) {
      if (!seen.has(archiveId)) metas.push(pending);
    }
    this.metaCache = metas;
    return metas;
  }

  public findArchiveDir(archiveId: string): string {
    return path.join(this.projectsDir, archiveId);
  }

  public getMetaByArchiveId(archiveId: string): PmMeta | null {
    this.ensureCacheFresh();
    const pending = this.deferredMetaWrites.get(archiveId);
    if (pending) return pending;
    if (this.metaCache) {
      return this.metaCache.find((meta) => meta.archiveId === archiveId) ?? null;
    }
    const metaPath = path.join(this.findArchiveDir(archiveId), 'meta.json');
    if (!fs.existsSync(metaPath)) return null;
    try {
      return assertValidContract(
        PmMetaSchema,
        JSON.parse(fs.readFileSync(metaPath, 'utf8')) as unknown,
        `PmMeta(${archiveId})`
      );
    } catch {
      return null;
    }
  }

  private writeFileAtomic(filePath: string, content: string): void {
    const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          fs.writeFileSync(tempPath, content, 'utf8');
          fs.renameSync(tempPath, filePath);
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? '';
          if (
            attempt === 4 ||
            !['EACCES', 'EBUSY', 'EPERM'].includes(code)
          ) {
            throw error;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
        }
      }
    } finally {
      if (fs.existsSync(tempPath)) {
        fs.rmSync(tempPath, { force: true });
      }
    }
  }

  public saveMeta(
    meta: PmMeta,
    options: { readonly allowBindingChange?: boolean; readonly allowCreatedAtChange?: boolean } = {}
  ): PmMeta {
    const validated = assertValidContract(PmMetaSchema, meta, `PmMeta(${meta.archiveId})`);
    const dir = this.findArchiveDir(validated.archiveId);
    const metaPath = path.join(dir, 'meta.json');
    if (fs.existsSync(metaPath)) {
      const existing = this.getMetaByArchiveId(validated.archiveId);
      if (!existing) {
        throw new Error(`Refusing to overwrite unreadable PM metadata: ${validated.archiveId}`);
      }
      if (!options.allowCreatedAtChange && existing.createdAt !== validated.createdAt) {
        throw new Error(
          `Refusing to overwrite PM metadata with a different createdAt: ${validated.archiveId}`
        );
      }
      if (
        existing.workspaceId !== null &&
        existing.unboundAt === null &&
        validated.workspaceId !== null &&
        validated.workspaceId !== existing.workspaceId
      ) {
        throw new Error(
          `Refusing to transfer an active archive to another workspace: ${validated.archiveId}`
        );
      }
      if (!options.allowBindingChange && existing.workspaceId !== validated.workspaceId) {
        throw new Error(
          `Refusing unexpected workspace binding change for archive: ${validated.archiveId}`
        );
      }
    }
    fs.mkdirSync(dir, { recursive: true });
    this.bumpMetaWriteSeq(validated.archiveId);
    this.writeFileAtomic(metaPath, JSON.stringify(validated, null, 2));
    this.deferredMetaWrites.delete(validated.archiveId);
    this.upsertMetaInCache(validated);
    this.bumpSharedEpochKeepingSelfFresh();
    return validated;
  }

  public findMetaByWorkspaceId(workspaceId: string): PmMeta | null {
    return this.listAllMetas().find((m) => m.workspaceId === workspaceId && m.unboundAt === null) ?? null;
  }

  public listUnboundArchives(forWorkspace?: WorkspaceDescriptor): UnboundArchiveSummary[] {
    const unbound = this.listAllMetas().filter((m) => m.unboundAt !== null && !m.mergedIntoArchiveId);
    if (unbound.length === 0) return [];
    const anchors = forWorkspace ? readGitAnchor(forWorkspace.path) : null;
    const normPath = forWorkspace ? normalizePathKey(forWorkspace.path) : null;

    return unbound
      .map((m): UnboundArchiveSummary => {
        let matchReason: UnboundArchiveSummary['matchReason'] = 'manual';
        if (forWorkspace && anchors) {
          const gitMatch =
            (anchors.gitRemoteUrl && m.gitRemoteUrl && anchors.gitRemoteUrl === m.gitRemoteUrl) ||
            (anchors.repoRootCommit && m.repoRootCommit && anchors.repoRootCommit === m.repoRootCommit);
          if (gitMatch) {
            matchReason = 'git';
          } else if (normPath && normalizePathKey(m.lastPath) === normPath) {
            matchReason = 'path';
          } else if (m.workspaceName.toLowerCase() === forWorkspace.name.toLowerCase()) {
            matchReason = 'name';
          }
        }
        return {
          archiveId: m.archiveId,
          workspaceName: m.workspaceName,
          lastPath: m.lastPath,
          gitRemoteUrl: m.gitRemoteUrl,
          repoRootCommit: m.repoRootCommit,
          unboundAt: m.unboundAt ?? m.updatedAt,
          matchReason
        };
      })
      .sort((a, b) => b.unboundAt.localeCompare(a.unboundAt));
  }

  public findSuggestedRecovery(ws: WorkspaceDescriptor): UnboundArchiveSummary | null {
    const candidates = this.listUnboundArchives(ws);
    return (
      candidates.find((c) => c.matchReason === 'git') ??
      candidates.find((c) => c.matchReason === 'path') ??
      candidates.find((c) => c.matchReason === 'name') ??
      null
    );
  }

  public syncSoftUnbinds(activeWorkspaceIds: ReadonlySet<string>): void {
    const now = new Date().toISOString();
    for (const meta of this.listAllMetas()) {
      if (meta.workspaceId && !activeWorkspaceIds.has(meta.workspaceId) && meta.unboundAt === null) {
        this.saveMeta({
          ...meta,
          workspaceId: null,
          unboundAt: now,
          unboundBy: 'workspace_deleted',
          updatedAt: now
        }, { allowBindingChange: true });
      }
    }
  }

  public softUnbindWorkspace(workspaceId: string): boolean {
    const now = new Date().toISOString();
    let changed = false;
    for (const meta of this.listAllMetas()) {
      if (meta.workspaceId !== workspaceId || meta.unboundAt !== null) continue;
      this.saveMeta(
        {
          ...meta,
          workspaceId: null,
          unboundAt: now,
          unboundBy: 'workspace_deleted',
          updatedAt: now
        },
        { allowBindingChange: true }
      );
      changed = true;
    }
    return changed;
  }

  private findUnboundLegacyCandidates(
    ws: WorkspaceDescriptor,
    anchors: { readonly gitRemoteUrl: string | null; readonly repoRootCommit: string | null }
  ): PmMeta[] {
    return this.listAllMetas().filter(
      (meta) =>
        meta.unboundAt !== null &&
        !meta.mergedIntoArchiveId &&
        meta.unboundBy !== 'manual' &&
        meta.unboundBy !== 'workspace_deleted' &&
        (meta.workspaceId === null || meta.workspaceId === ws.workspaceId) &&
        isLegacyArchiveIdForWorkspace(meta, ws, anchors)
    );
  }

  private findReplacementLegacyArchive(
    active: PmMeta,
    ws: WorkspaceDescriptor,
    anchors: { readonly gitRemoteUrl: string | null; readonly repoRootCommit: string | null }
  ): PmMeta | null {
    const candidates = this.findUnboundLegacyCandidates(ws, anchors).filter(
      (meta) => meta.archiveId !== active.archiveId && meta.unboundAt !== null
    );
    return candidates.length === 1 ? candidates[0]! : null;
  }

  private archiveHasUserActivity(meta: PmMeta, ws: WorkspaceDescriptor): boolean {
    if (
      meta.pendingNotes.length > 0 ||
      meta.readyWorktrees.length > 0 ||
      meta.readCompletedSessionIds.length > 0 ||
      meta.quickQa ||
      meta.quickQaSessionId ||
      meta.customRepoSources.length > 0 ||
      meta.excludedRepoSources.length > 0 ||
      Object.keys(meta.dispatchedSessions ?? {}).length > 0
    ) {
      return true;
    }
    if (Object.keys(this.readPrefOverrides(meta.archiveId)).length > 0) return true;
    if (!isDefaultProjectMarkdown(this.readManagedFile(meta.archiveId, 'project.md'), ws)) return true;
    if (!isDefaultMemoryMarkdown(this.readManagedFile(meta.archiveId, 'memory.md'), ws)) return true;
    return hasNonWelcomeMessage(this.readTimelineFromDisk(meta.archiveId));
  }

  private mergeManagedMarkdown(
    targetContent: string,
    sourceContent: string,
    isDefault: (content: string) => boolean
  ): string {
    const target = normalizeMarkdown(targetContent);
    const source = normalizeMarkdown(sourceContent);
    if (!source) return target;
    if (!target) return source;
    if (target === source) return target;
    const targetDefault = isDefault(target);
    const sourceDefault = isDefault(source);
    if (targetDefault && sourceDefault) return target;
    if (targetDefault) return source;
    if (sourceDefault) return target;
    if (target.includes(source)) return target;
    if (source.includes(target)) return source;
    return `${target}\n\n## 历史档案合并保留\n${source}\n`;
  }

  private mergeTimelineContents(
    targetArchiveId: string,
    sourceArchiveId: string
  ): void {
    const targetSegments = this.readTimelineFromDisk(targetArchiveId);
    const sourceSegments = this.readTimelineFromDisk(sourceArchiveId);
    if (targetSegments.length === 0 && sourceSegments.length === 0) return;
    const targetHasActivity = hasNonWelcomeMessage(targetSegments);
    const sourceHasActivity = hasNonWelcomeMessage(sourceSegments);
    const primaryIsSource =
      sourceSegments.length > 0 &&
      (!targetHasActivity && (sourceHasActivity || targetSegments.length === 0));
    const primary = primaryIsSource ? sourceSegments : targetSegments;
    const secondary = primaryIsSource ? targetSegments : sourceSegments;
    const merged: PmHistorySegment[] = [];
    const byId = new Map<string, PmHistorySegment>();
    const seenMessageIds = new Set<string>();
    let welcomeCount = 0;

    const append = (segments: readonly PmHistorySegment[]): void => {
      for (const segment of segments) {
        let targetSegment = byId.get(segment.id);
        if (!targetSegment) {
          targetSegment = { ...segment, messages: [] };
          byId.set(segment.id, targetSegment);
          merged.push(targetSegment);
        }
        for (const message of segment.messages) {
          if (message.id && seenMessageIds.has(message.id)) continue;
          const isWelcome = Boolean(message.id?.startsWith('msg-welcome-'));
          if (isWelcome && welcomeCount > 0) continue;
          if (message.id) seenMessageIds.add(message.id);
          if (isWelcome) welcomeCount += 1;
          targetSegment.messages.push(message);
        }
      }
    };

    append(primary);
    append(secondary);
    const nonEmpty = merged.filter((segment) => segment.messages.length > 0);
    nonEmpty.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    this.writeTimeline(targetArchiveId, nonEmpty.length > 0 ? nonEmpty : merged);
  }

  private mergeArchivePair(
    targetMeta: PmMeta,
    sourceMeta: PmMeta,
    ws: WorkspaceDescriptor,
    anchors: { readonly gitRemoteUrl: string | null; readonly repoRootCommit: string | null },
    now: string
  ): PmMeta {
    const targetId = targetMeta.archiveId;
    const sourceId = sourceMeta.archiveId;
    const targetDir = this.findArchiveDir(targetId);
    fs.mkdirSync(path.join(targetDir, 'history'), { recursive: true });

    const targetProject = this.readManagedFile(targetId, 'project.md');
    const sourceProject = this.readManagedFile(sourceId, 'project.md');
    const mergedProject = this.mergeManagedMarkdown(targetProject, sourceProject, (content) =>
      isDefaultProjectMarkdown(content, ws)
    );
    if (mergedProject !== normalizeMarkdown(targetProject)) {
      this.writeFileAtomic(path.join(targetDir, 'project.md'), mergedProject);
      this.managedFileCache.set(`${targetId}\u0000project.md`, mergedProject);
    }
    const targetMemory = this.readManagedFile(targetId, 'memory.md');
    const sourceMemory = this.readManagedFile(sourceId, 'memory.md');
    const mergedMemory = this.mergeManagedMarkdown(targetMemory, sourceMemory, (content) =>
      isDefaultMemoryMarkdown(content, ws)
    );
    if (mergedMemory !== normalizeMarkdown(targetMemory)) {
      this.writeFileAtomic(path.join(targetDir, 'memory.md'), mergedMemory);
      this.managedFileCache.set(`${targetId}\u0000memory.md`, mergedMemory);
    }

    const targetPrefs = this.readPrefOverrides(targetId);
    const sourcePrefs = this.readPrefOverrides(sourceId);
    const mergedPrefs = { ...sourcePrefs, ...targetPrefs };
    const targetPrefPath = path.join(targetDir, 'preferences.json');
    if (Object.keys(mergedPrefs).length > 0 || fs.existsSync(targetPrefPath)) {
      this.writePrefOverrides(targetId, mergedPrefs);
    }

    this.mergeTimelineContents(targetId, sourceId);

    const targetPm = targetMeta.pmSessionId ?? null;
    const sourcePm = sourceMeta.pmSessionId ?? null;
    const chosenPm = targetPm ?? sourcePm;
    const chosenPmLabel = targetPm
      ? targetMeta.pmModelLabel
      : sourcePm
        ? sourceMeta.pmModelLabel
        : targetMeta.pmModelLabel ?? sourceMeta.pmModelLabel;
    const chosenPmSelection = targetPm
      ? targetMeta.pmModelSelection
      : sourcePm
        ? sourceMeta.pmModelSelection
        : targetMeta.pmModelSelection ?? sourceMeta.pmModelSelection;
    const archivedPmSessions = uniqueStrings([
      ...(targetMeta.archivedPmSessions ?? []),
      ...(sourceMeta.archivedPmSessions ?? [])
    ]).filter((id) => id !== chosenPm);
    const archivedPmSet = new Set(archivedPmSessions);
    const previousPm = uniqueStrings([
      ...(targetMeta.previousPmSessionIds ?? []),
      ...(sourceMeta.previousPmSessionIds ?? []),
      ...(targetPm && targetPm !== chosenPm ? [targetPm] : []),
      ...(sourcePm && sourcePm !== chosenPm ? [sourcePm] : [])
    ]).filter((id) => id !== chosenPm && !archivedPmSet.has(id));

    let quickQa = targetMeta.quickQa;
    let quickQaSessionId = targetMeta.quickQaSessionId;
    const targetQaUpdatedAt = targetMeta.quickQa?.updatedAt ?? '';
    const sourceQaUpdatedAt = sourceMeta.quickQa?.updatedAt ?? '';
    if (
      sourceMeta.quickQa &&
      (!targetMeta.quickQa || sourceQaUpdatedAt > targetQaUpdatedAt)
    ) {
      quickQa = sourceMeta.quickQa;
      quickQaSessionId = sourceMeta.quickQaSessionId ?? targetMeta.quickQaSessionId;
    } else if (
      !targetMeta.quickQa &&
      !targetMeta.quickQaSessionId &&
      sourceMeta.quickQaSessionId
    ) {
      quickQaSessionId = sourceMeta.quickQaSessionId;
    }

    const mergedQuickQasMap = new Map<string, QuickQaSession>();
    for (const q of this.getStandingQuickQas(targetMeta)) {
      const key = q.sessionId ?? targetMeta.quickQaSessionId ?? `legacy-target:${q.title}`;
      mergedQuickQasMap.set(key, q);
    }
    for (const q of this.getStandingQuickQas(sourceMeta)) {
      const key = q.sessionId ?? sourceMeta.quickQaSessionId ?? `legacy-source:${q.title}`;
      const existing = mergedQuickQasMap.get(key);
      if (!existing || q.updatedAt > existing.updatedAt) {
        mergedQuickQasMap.set(key, q);
      }
    }
    const mergedQuickQas = [...mergedQuickQasMap.values()];

    const pendingMap = new Map<string, PmPendingNote>();
    for (const note of [...targetMeta.pendingNotes, ...sourceMeta.pendingNotes]) {
      if (!pendingMap.has(note.id)) pendingMap.set(note.id, note);
    }
    const pendingNotes = [...pendingMap.values()].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
    const dispatchedSessions = mergeDispatchedSessions(
      targetMeta.dispatchedSessions,
      sourceMeta.dispatchedSessions
    );
    const readyWorktrees = mergeReadyWorktrees(targetMeta.readyWorktrees, sourceMeta.readyWorktrees);
    const mergedDeliverables = mergeDeliverableItems(
      targetMeta.deliverables ?? [],
      sourceMeta.deliverables ?? []
    ).items;
    const targetCustomRepos = new Set(targetMeta.customRepoSources);
    const targetExcludedRepos = new Set(targetMeta.excludedRepoSources);
    const customRepoSources = [...targetMeta.customRepoSources];
    for (const relPath of sourceMeta.customRepoSources) {
      if (targetCustomRepos.has(relPath) || targetExcludedRepos.has(relPath)) continue;
      targetCustomRepos.add(relPath);
      customRepoSources.push(relPath);
    }
    const excludedRepoSources = [...targetMeta.excludedRepoSources];
    for (const relPath of sourceMeta.excludedRepoSources) {
      if (targetCustomRepos.has(relPath) || targetExcludedRepos.has(relPath)) continue;
      targetExcludedRepos.add(relPath);
      excludedRepoSources.push(relPath);
    }

    const mergedSeatOrder = mergeDeskSeatOrders(
      targetMeta.deskSeatOrder,
      targetMeta.nextDeskSeatOrder,
      sourceMeta.deskSeatOrder,
      sourceMeta.nextDeskSeatOrder
    );

    const mergedDispatchedSessionIds = uniqueStrings([
      ...(targetMeta.dispatchedSessionIds ?? []),
      ...(sourceMeta.dispatchedSessionIds ?? []),
      ...Object.entries(dispatchedSessions ?? {})
        .filter(([, rec]) => rec.kind === 'desk' || rec.kind === 'qa')
        .map(([sid]) => sid)
    ]);
    const mergedLifecycles: Record<string, WorkspaceSessionLifecycle> = {
      ...(sourceMeta.sessionLifecycles ?? {}),
      ...(targetMeta.sessionLifecycles ?? {})
    };
    for (const [sid, srcLc] of Object.entries(sourceMeta.sessionLifecycles ?? {})) {
      const tgtLc = targetMeta.sessionLifecycles?.[sid];
      if (tgtLc && srcLc.suggestionDismissedAt && !tgtLc.suggestionDismissedAt) {
        mergedLifecycles[sid] = {
          ...tgtLc,
          suggestionDismissedAt: srcLc.suggestionDismissedAt
        };
      }
    }
    const mergedDismissedArchiveSuggestionIds = uniqueStrings([
      ...(targetMeta.dismissedArchiveSuggestionIds ?? []),
      ...(sourceMeta.dismissedArchiveSuggestionIds ?? []),
      ...(targetMeta.archiveDigest?.dismissedAt
        ? [
            ...targetMeta.archiveDigest.suggestedSessionIds,
            ...(targetMeta.archiveDigest.suggestedItems ?? []).map((item) => item.sessionId)
          ]
        : []),
      ...(sourceMeta.archiveDigest?.dismissedAt
        ? [
            ...sourceMeta.archiveDigest.suggestedSessionIds,
            ...(sourceMeta.archiveDigest.suggestedItems ?? []).map((item) => item.sessionId)
          ]
        : [])
    ]);
    for (const [sid, srcLc] of Object.entries(sourceMeta.sessionLifecycles ?? {})) {
      const dstLc = targetMeta.sessionLifecycles?.[sid];
      if (!dstLc) {
        mergedLifecycles[sid] = srcLc;
      } else {
        const srcTs = srcLc.lastTouchedAt ?? srcLc.archivedAt ?? '';
        const dstTs = dstLc.lastTouchedAt ?? dstLc.archivedAt ?? '';
        mergedLifecycles[sid] = srcTs > dstTs
          ? { ...dstLc, ...srcLc, dispatchedByPm: dstLc.dispatchedByPm || srcLc.dispatchedByPm }
          : { ...srcLc, ...dstLc, dispatchedByPm: dstLc.dispatchedByPm || srcLc.dispatchedByPm };
      }
    }

    const mergedAttachmentBatches = mergePmAttachmentBatches(
      targetMeta.pmAttachmentBatches,
      sourceMeta.pmAttachmentBatches,
      chosenPm
    );
    const mergedRotationParents = mergeRotationParents(
      targetMeta.pmGovernance?.rotationParents,
      sourceMeta.pmGovernance?.rotationParents
    );
    const baseGovernance = targetMeta.pmGovernance ?? sourceMeta.pmGovernance;
    const mergedGovernance = baseGovernance
      ? {
          ...baseGovernance,
          ...(mergedRotationParents ? { rotationParents: mergedRotationParents } : {})
        }
      : mergedRotationParents
        ? { rotationParents: mergedRotationParents }
        : undefined;

    const mergedTarget: PmMeta = {
      ...targetMeta,
      archiveId: targetMeta.archiveId,
      workspaceId: ws.workspaceId,
      workspaceName: ws.name,
      lastPath: ws.path,
      gitRemoteUrl: anchors.gitRemoteUrl ?? targetMeta.gitRemoteUrl,
      repoRootCommit: anchors.repoRootCommit ?? targetMeta.repoRootCommit,
      unboundAt: null,
      unboundBy: null,
      createdAt:
        targetMeta.createdAt <= sourceMeta.createdAt
          ? targetMeta.createdAt
          : sourceMeta.createdAt,
      updatedAt: now,
      customRepoSources,
      excludedRepoSources,
      pendingNotes,
      readyWorktrees,
      ...(mergedDeliverables.length > 0 ? { deliverables: mergedDeliverables } : {}),
      readCompletedSessionIds: uniqueStrings([
        ...targetMeta.readCompletedSessionIds,
        ...sourceMeta.readCompletedSessionIds
      ]).slice(-500),
      ...(() => {
        const mergedIds = uniqueStrings([
          ...targetMeta.readCompletedSessionIds,
          ...sourceMeta.readCompletedSessionIds
        ]).slice(-500);
        const mergedTurns = mergeReadCompletedSessionTurns(
          targetMeta.readCompletedSessionTurns,
          sourceMeta.readCompletedSessionTurns,
          mergedIds
        );
        return mergedTurns ? { readCompletedSessionTurns: mergedTurns } : {};
      })(),
      ...(mergedSeatOrder.deskSeatOrder ? { deskSeatOrder: mergedSeatOrder.deskSeatOrder } : {}),
      ...(mergedSeatOrder.nextDeskSeatOrder !== undefined
        ? { nextDeskSeatOrder: mergedSeatOrder.nextDeskSeatOrder }
        : {}),
      quickQa,
      ...(mergedQuickQas.length > 0 ? { quickQas: mergedQuickQas } : {}),
      ...(quickQaSessionId !== undefined ? { quickQaSessionId } : {}),
      ...(chosenPm ? { pmSessionId: chosenPm } : {}),
      ...(chosenPmLabel !== undefined ? { pmModelLabel: chosenPmLabel } : {}),
      ...(chosenPmSelection !== undefined ? { pmModelSelection: chosenPmSelection } : {}),
      ...(dispatchedSessions ? { dispatchedSessions } : {}),
      ...(mergedDispatchedSessionIds.length > 0 ? { dispatchedSessionIds: mergedDispatchedSessionIds } : {}),
      ...(archivedPmSessions.length > 0 ? { archivedPmSessions } : {}),
      ...(Object.keys(mergedLifecycles).length > 0 ? { sessionLifecycles: mergedLifecycles } : {}),
      ...(mergedGovernance ? { pmGovernance: mergedGovernance } : {}),
      ...(mergedAttachmentBatches ? { pmAttachmentBatches: mergedAttachmentBatches } : {}),
      ...(targetMeta.workRound ?? sourceMeta.workRound
        ? { workRound: targetMeta.workRound ?? sourceMeta.workRound }
        : {}),
      ...(targetMeta.archiveDigest ?? sourceMeta.archiveDigest
        ? { archiveDigest: targetMeta.archiveDigest ?? sourceMeta.archiveDigest }
        : {}),
      ...(() => {
        const dismissedAt =
          targetMeta.autoArchiveDigestDismissedAt ??
          sourceMeta.autoArchiveDigestDismissedAt ??
          (hasDismissedAutoArchiveReceipt(targetMeta)
            ? targetMeta.archiveDigest?.dismissedAt ?? null
            : hasDismissedAutoArchiveReceipt(sourceMeta)
              ? sourceMeta.archiveDigest?.dismissedAt ?? null
              : null);
        return dismissedAt ? { autoArchiveDigestDismissedAt: dismissedAt } : {};
      })(),
      ...(() => {
        const mergedRecent = mergeRecentAutoArchivedItems(
          targetMeta.recentAutoArchivedItems ?? [],
          sourceMeta.recentAutoArchivedItems ?? []
        );
        return mergedRecent.length > 0 ? { recentAutoArchivedItems: mergedRecent } : {};
      })(),
      ...(mergedDismissedArchiveSuggestionIds.length > 0
        ? { dismissedArchiveSuggestionIds: mergedDismissedArchiveSuggestionIds }
        : {}),
      ...(targetMeta.legacyMigrationCompletedAt ?? sourceMeta.legacyMigrationCompletedAt
        ? {
            legacyMigrationCompletedAt:
              targetMeta.legacyMigrationCompletedAt ?? sourceMeta.legacyMigrationCompletedAt
          }
        : {}),
      ...(targetMeta.legacyMigrationBackupId ?? sourceMeta.legacyMigrationBackupId
        ? { legacyMigrationBackupId: targetMeta.legacyMigrationBackupId ?? sourceMeta.legacyMigrationBackupId }
        : {}),
      mergedFromArchiveIds: uniqueStrings([
        ...(targetMeta.mergedFromArchiveIds ?? []),
        ...(sourceMeta.mergedFromArchiveIds ?? []),
        sourceId
      ]),
      ...(previousPm.length > 0 ? { previousPmSessionIds: previousPm } : {}),
      mergedIntoArchiveId: null,
      mergedAt: null
    };

    const sourceUpdated: PmMeta = {
      ...sourceMeta,
      workspaceId: null,
      unboundAt: sourceMeta.unboundAt ?? now,
      unboundBy: 'merged',
      mergedIntoArchiveId: targetId,
      mergedAt: now,
      updatedAt: now
    };

    const targetWasActive =
      targetMeta.workspaceId === ws.workspaceId && targetMeta.unboundAt === null;
    const sourceWasActive =
      sourceMeta.workspaceId === ws.workspaceId && sourceMeta.unboundAt === null;

    if (!targetWasActive && sourceWasActive) {
      // Keep a single active binding at every crash point: persist the merged target as unbound,
      // retire the source, then bind the target. A crash before the last write is recoverable.
      const pendingTarget: PmMeta = {
        ...mergedTarget,
        workspaceId: null,
        unboundAt: targetMeta.unboundAt ?? now,
        unboundBy: targetMeta.unboundBy ?? null
      };
      this.saveMeta(pendingTarget, {
        allowBindingChange: true,
        allowCreatedAtChange: true
      });
      this.saveMeta(sourceUpdated, { allowBindingChange: true });
      this.saveMeta(mergedTarget, {
        allowBindingChange: true,
        allowCreatedAtChange: true
      });
      return mergedTarget;
    }

    this.saveMeta(mergedTarget, { allowBindingChange: true, allowCreatedAtChange: true });
    try {
      this.saveMeta(sourceUpdated, { allowBindingChange: true });
    } catch (error) {
      try {
        this.saveMeta(targetMeta, { allowBindingChange: true, allowCreatedAtChange: true });
      } catch {
        // Best-effort rollback; preserve the original error.
      }
      throw error;
    }
    return mergedTarget;
  }

  private createProjectArchive(
    ws: WorkspaceDescriptor,
    anchors: { readonly gitRemoteUrl: string | null; readonly repoRootCommit: string | null },
    now: string
  ): PmMeta {
    const baseId = stableArchiveIdFor(ws.workspaceId, ws.name);
    let archiveId = baseId;
    let suffix = 2;
    while (fs.existsSync(this.findArchiveDir(archiveId))) {
      archiveId = `${baseId}-${suffix}`;
      suffix += 1;
    }
    return this.saveMeta({
      archiveId,
      workspaceId: ws.workspaceId,
      workspaceName: ws.name,
      lastPath: ws.path,
      gitRemoteUrl: anchors.gitRemoteUrl,
      repoRootCommit: anchors.repoRootCommit,
      unboundAt: null,
      createdAt: now,
      updatedAt: now,
      customRepoSources: [],
      excludedRepoSources: [],
      pendingNotes: [],
      readyWorktrees: [],
      readCompletedSessionIds: [],
      quickQa: null
    });
  }

  public ensureProjectArchive(ws: WorkspaceDescriptor): ProjectArchiveBundle {
    const existing = this.findMetaByWorkspaceId(ws.workspaceId);
    const anchors = readGitAnchor(
      ws.path,
      existing
        ? {
            gitRemoteUrl: existing.gitRemoteUrl ?? null,
            repoRootCommit: existing.repoRootCommit ?? null
          }
        : undefined
    );
    const now = new Date().toISOString();

    let meta: PmMeta;
    if (existing) {
      const replacementLegacy = this.findReplacementLegacyArchive(existing, ws, anchors);
      if (replacementLegacy) {
        if (this.archiveHasUserActivity(existing, ws)) {
          meta = this.mergeArchivePair(existing, replacementLegacy, ws, anchors, now);
        } else {
          meta = this.mergeArchivePair(replacementLegacy, existing, ws, anchors, now);
        }
      } else {
        const changed =
          existing.workspaceName !== ws.name ||
          existing.lastPath !== ws.path ||
          existing.gitRemoteUrl !== anchors.gitRemoteUrl ||
          existing.repoRootCommit !== anchors.repoRootCommit;
        meta = changed
          ? this.saveMeta({
              ...existing,
              workspaceName: ws.name,
              lastPath: ws.path,
              gitRemoteUrl: anchors.gitRemoteUrl,
              repoRootCommit: anchors.repoRootCommit,
              updatedAt: now
            })
          : existing;
      }
    } else {
      const legacyCandidates = this.findUnboundLegacyCandidates(ws, anchors);
      if (legacyCandidates.length === 1) {
        const legacy = legacyCandidates[0]!;
        meta = this.saveMeta({
          ...legacy,
          workspaceId: ws.workspaceId,
          workspaceName: ws.name,
          lastPath: ws.path,
          gitRemoteUrl: anchors.gitRemoteUrl ?? legacy.gitRemoteUrl,
          repoRootCommit: anchors.repoRootCommit ?? legacy.repoRootCommit,
          unboundAt: null,
          unboundBy: null,
          mergedIntoArchiveId: null,
          mergedAt: null,
          updatedAt: now
        }, { allowBindingChange: true });
      } else {
        meta = this.createProjectArchive(ws, anchors, now);
      }
    }

    const dir = this.findArchiveDir(meta.archiveId);
    fs.mkdirSync(path.join(dir, 'history'), { recursive: true });

    const projectFilePath = path.join(dir, 'project.md');
    if (!fs.existsSync(projectFilePath)) {
      this.writeFileAtomic(projectFilePath, defaultProjectMarkdown(ws));
    }
    const memoryFilePath = path.join(dir, 'memory.md');
    if (!fs.existsSync(memoryFilePath)) {
      this.writeFileAtomic(memoryFilePath, defaultMemoryMarkdown(ws));
    }

    const projectMd = fs.readFileSync(projectFilePath, 'utf8');
    const memoryMd = fs.readFileSync(memoryFilePath, 'utf8');
    const prefOverrides = this.readPrefOverrides(meta.archiveId);
    const timeline = this.readTimeline(meta.archiveId, ws.name);
    const repoSources = this.scanRepoSources(ws.path, meta);
    const suggestedRecovery = timeline.every((s) => s.messages.length <= 1)
      ? this.findSuggestedRecovery(ws)
      : null;

    return {
      meta,
      projectMd,
      memoryMd,
      prefOverrides,
      timeline,
      repoSources,
      suggestedRecovery
    };
  }

  public rebindArchive(ws: WorkspaceDescriptor, archiveId: string): ProjectArchiveBundle {
    const target = this.getMetaByArchiveId(archiveId);
    if (!target) {
      throw new Error(`Archive not found: ${archiveId}`);
    }
    if (target.mergedIntoArchiveId) {
      throw new Error(
        `Archive ${archiveId} has been merged into ${target.mergedIntoArchiveId}; refusing to rebind a merged backup`
      );
    }
    if (target.workspaceId && target.workspaceId !== ws.workspaceId) {
      throw new Error(`Archive ${archiveId} is still bound to another workspace`);
    }
    const now = new Date().toISOString();
    const current = this.findMetaByWorkspaceId(ws.workspaceId);
    if (current && current.archiveId !== archiveId) {
      this.saveMeta({
        ...current,
        workspaceId: null,
        unboundAt: now,
        unboundBy: 'manual',
        updatedAt: now
      }, { allowBindingChange: true });
    }
    const anchors = readGitAnchor(ws.path);
    const mergedReadIds = current && current.archiveId !== archiveId
      ? uniqueStrings([...target.readCompletedSessionIds, ...current.readCompletedSessionIds]).slice(-500)
      : target.readCompletedSessionIds;
    const mergedReadTurns = mergeReadCompletedSessionTurns(
      target.readCompletedSessionTurns,
      current && current.archiveId !== archiveId ? current.readCompletedSessionTurns : undefined,
      mergedReadIds
    );
    const mergedSeatOrder = current && current.archiveId !== archiveId
      ? mergeDeskSeatOrders(
          target.deskSeatOrder,
          target.nextDeskSeatOrder,
          current.deskSeatOrder,
          current.nextDeskSeatOrder
        )
      : {
          ...(target.deskSeatOrder ? { deskSeatOrder: target.deskSeatOrder } : {}),
          ...(target.nextDeskSeatOrder !== undefined ? { nextDeskSeatOrder: target.nextDeskSeatOrder } : {})
        };
    this.saveMeta({
      ...target,
      workspaceId: ws.workspaceId,
      workspaceName: ws.name,
      lastPath: ws.path,
      gitRemoteUrl: anchors.gitRemoteUrl ?? target.gitRemoteUrl,
      repoRootCommit: anchors.repoRootCommit ?? target.repoRootCommit,
      readCompletedSessionIds: mergedReadIds,
      ...(mergedReadTurns ? { readCompletedSessionTurns: mergedReadTurns } : {}),
      ...(mergedSeatOrder.deskSeatOrder ? { deskSeatOrder: mergedSeatOrder.deskSeatOrder } : {}),
      ...(mergedSeatOrder.nextDeskSeatOrder !== undefined
        ? { nextDeskSeatOrder: mergedSeatOrder.nextDeskSeatOrder }
        : {}),
      unboundAt: null,
      unboundBy: null,
      mergedIntoArchiveId: null,
      mergedAt: null,
      updatedAt: now
    }, { allowBindingChange: true });
    return this.ensureProjectArchive(ws);
  }

  public readManagedFile(archiveId: string, fileName: 'project.md' | 'memory.md'): string {
    this.ensureCacheFresh();
    const cacheKey = `${archiveId}\u0000${fileName}`;
    const cached = this.managedFileCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const filePath = path.join(this.findArchiveDir(archiveId), fileName);
    if (!fs.existsSync(filePath)) {
      this.managedFileCache.set(cacheKey, '');
      return '';
    }
    const content = fs.readFileSync(filePath, 'utf8');
    this.managedFileCache.set(cacheKey, content);
    return content;
  }

  public writeManagedFile(archiveId: string, fileName: 'project.md' | 'memory.md', content: string): string {
    const dir = this.findArchiveDir(archiveId);
    fs.mkdirSync(dir, { recursive: true });
    this.writeFileAtomic(path.join(dir, fileName), content);
    this.managedFileCache.set(`${archiveId}\u0000${fileName}`, content);
    const meta = this.getMetaByArchiveId(archiveId);
    if (meta) {
      this.saveMeta({ ...meta, updatedAt: new Date().toISOString() });
    }
    return content;
  }

  public appendToManagedFile(
    archiveId: string,
    fileName: 'project.md' | 'memory.md',
    heading: string,
    bullet: string
  ): string {
    const existing = this.readManagedFile(archiveId, fileName).trimEnd();
    const line = `- ${bullet.trim()}`;
    if (existing.includes(line)) return existing;
    let next: string;
    if (existing.includes(`## ${heading}`)) {
      next = existing.replace(`## ${heading}`, `## ${heading}\n${line}`);
    } else {
      next = `${existing}\n\n## ${heading}\n${line}\n`;
    }
    return this.writeManagedFile(archiveId, fileName, next);
  }

  public readPrefOverrides(archiveId: string): PmPreferenceOverrides {
    this.ensureCacheFresh();
    const cached = this.prefOverrideCache.get(archiveId);
    if (cached) return cached;
    const prefPath = path.join(this.findArchiveDir(archiveId), 'preferences.json');
    if (!fs.existsSync(prefPath)) {
      const empty: PmPreferenceOverrides = {};
      this.prefOverrideCache.set(archiveId, empty);
      return empty;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(prefPath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const empty: PmPreferenceOverrides = {};
        this.prefOverrideCache.set(archiveId, empty);
        return empty;
      }
      const raw = { ...(parsed as Record<string, unknown>) };
      delete raw['contextPolicy'];
      delete raw['reportStyle'];
      if ('taskModel' in raw) {
        const sanitized = sanitizeTaskModelPreference(raw['taskModel']);
        if (sanitized) raw['taskModel'] = sanitized;
        else delete raw['taskModel'];
      }
      if ('pmToolPolicy' in raw) {
        const sanitizedPolicy = sanitizePmToolPolicy(raw['pmToolPolicy']);
        if (sanitizedPolicy) raw['pmToolPolicy'] = sanitizedPolicy;
        else delete raw['pmToolPolicy'];
      }
      if ('isolation' in raw) {
        const sanitizedIso = sanitizeIsolationPreference(raw['isolation']);
        if (sanitizedIso) raw['isolation'] = sanitizedIso;
        else delete raw['isolation'];
      }
      if ('archivePolicy' in raw) {
        const sanitizedArchive = sanitizeArchivePolicy(raw['archivePolicy']);
        if (sanitizedArchive) raw['archivePolicy'] = sanitizedArchive;
        else delete raw['archivePolicy'];
      }
      if ('deskIdleOffMinutes' in raw) {
        const v = sanitizeBoundedInt(raw['deskIdleOffMinutes'], 0, 240);
        if (v !== undefined) raw['deskIdleOffMinutes'] = v;
        else delete raw['deskIdleOffMinutes'];
      }
      if ('workRoundGapHours' in raw) {
        const v = sanitizeBoundedInt(raw['workRoundGapHours'], 1, 48);
        if (v !== undefined) raw['workRoundGapHours'] = v;
        else delete raw['workRoundGapHours'];
      }
      if ('roundSweepGraceMinutes' in raw) {
        const v = sanitizeBoundedInt(raw['roundSweepGraceMinutes'], 5, 240);
        if (v !== undefined) raw['roundSweepGraceMinutes'] = v;
        else delete raw['roundSweepGraceMinutes'];
      }
      if ('workDays' in raw) {
        const v = sanitizeWorkDays(raw['workDays']);
        if (v !== undefined) raw['workDays'] = v;
        else delete raw['workDays'];
      }
      if ('workStartHour' in raw) {
        const v = sanitizeBoundedInt(raw['workStartHour'], 0, 23);
        if (v !== undefined) raw['workStartHour'] = v;
        else delete raw['workStartHour'];
      }
      if ('workEndHour' in raw) {
        const v = sanitizeBoundedInt(raw['workEndHour'], 1, 24);
        if (v !== undefined) raw['workEndHour'] = v;
        else delete raw['workEndHour'];
      }
      if ('maxAutoContinuations' in raw) {
        const v = sanitizeBoundedInt(raw['maxAutoContinuations'], 0, 5);
        if (v !== undefined) raw['maxAutoContinuations'] = v;
        else delete raw['maxAutoContinuations'];
      }
      if ('directOverrideNotify' in raw) {
        const v = sanitizeDirectOverrideNotify(raw['directOverrideNotify']);
        if (v !== undefined) raw['directOverrideNotify'] = v;
        else delete raw['directOverrideNotify'];
      }
      if ('maxConcurrentDesks' in raw) {
        const v = sanitizeBoundedInt(raw['maxConcurrentDesks'], 1, Number.MAX_SAFE_INTEGER);
        if (v !== undefined) raw['maxConcurrentDesks'] = v;
        else delete raw['maxConcurrentDesks'];
      }
      const validated = assertValidContract(PmPreferenceOverridesSchema, raw, `PmPrefOverrides(${archiveId})`);
      this.prefOverrideCache.set(archiveId, validated);
      return validated;
    } catch {
      const empty: PmPreferenceOverrides = {};
      this.prefOverrideCache.set(archiveId, empty);
      return empty;
    }
  }

  public writePrefOverrides(archiveId: string, overrides: PmPreferenceOverrides): PmPreferenceOverrides {
    const raw = { ...(overrides as Record<string, unknown>) };
    delete raw['contextPolicy'];
    delete raw['reportStyle'];
    if ('isolation' in raw) {
      const sanitizedIso = sanitizeIsolationPreference(raw['isolation']);
      if (sanitizedIso) raw['isolation'] = sanitizedIso;
      else delete raw['isolation'];
    }
    if ('directOverrideNotify' in raw) {
      const v = sanitizeDirectOverrideNotify(raw['directOverrideNotify']);
      if (v !== undefined) raw['directOverrideNotify'] = v;
      else delete raw['directOverrideNotify'];
    }
    if ('maxConcurrentDesks' in raw) {
      const v = sanitizeBoundedInt(raw['maxConcurrentDesks'], 1, Number.MAX_SAFE_INTEGER);
      if (v !== undefined) raw['maxConcurrentDesks'] = v;
      else delete raw['maxConcurrentDesks'];
    }
    const validated = assertValidContract(PmPreferenceOverridesSchema, raw, `PmPrefOverrides(${archiveId})`);
    const dir = this.findArchiveDir(archiveId);
    fs.mkdirSync(dir, { recursive: true });
    this.writeFileAtomic(path.join(dir, 'preferences.json'), JSON.stringify(validated, null, 2));
    this.invalidateReadCaches();
    return validated;
  }

  public resolveEffectivePreferences(archiveId: string): PmPreferences {
    const globalPrefs = this.getGlobalPreferences();
    const overrides = this.readPrefOverrides(archiveId);
    return { ...globalPrefs, ...overrides };
  }

  public scanRepoSources(workspacePath: string, meta: PmMeta): RepoSourceRef[] {
    this.ensureCacheFresh();
    const cacheKey = [
      workspacePath,
      meta.archiveId,
      meta.customRepoSources.join('\u0000'),
      meta.excludedRepoSources.join('\u0000')
    ].join('\u0001');
    const cached = this.repoSourcesCache.get(cacheKey);
    if (cached) return cached;
    const refs: RepoSourceRef[] = [];
    const excluded = new Set(meta.excludedRepoSources);

    for (const item of WHITELIST_REPO_SOURCES) {
      if (excluded.has(item.relPath)) continue;
      const abs = path.join(workspacePath, item.relPath);
      if (!fs.existsSync(abs)) continue;
      refs.push({
        id: `auto-${shortHash(item.relPath)}`,
        label: item.label,
        path: item.relPath,
        manual: false,
        preview: readSafePreview(abs)
      });
    }

    for (const rel of meta.customRepoSources) {
      if (excluded.has(rel) || refs.some((r) => r.path === rel)) continue;
      const abs = path.resolve(workspacePath, rel);
      const normRoot = normalizePathKey(workspacePath);
      if (!normalizePathKey(abs).startsWith(normRoot)) continue;
      if (!fs.existsSync(abs)) continue;
      refs.push({
        id: `manual-${shortHash(rel)}`,
        label: rel,
        path: rel,
        manual: true,
        preview: readSafePreview(abs)
      });
    }

    this.repoSourcesCache.set(cacheKey, refs);
    return refs;
  }

  public addRepoSource(archiveId: string, workspacePath: string, relPath: string): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const cleanRel = relPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) {
      throw new Error('Invalid relative repository path');
    }
    const abs = path.resolve(workspacePath, cleanRel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Path not found in workspace: ${cleanRel}`);
    }
    const customRepoSources = meta.customRepoSources.includes(cleanRel)
      ? meta.customRepoSources
      : [...meta.customRepoSources, cleanRel];
    const excludedRepoSources = meta.excludedRepoSources.filter((x) => x !== cleanRel);
    this.repoSourcesCache.clear();
    return this.saveMeta({
      ...meta,
      customRepoSources,
      excludedRepoSources,
      updatedAt: new Date().toISOString()
    });
  }

  public removeRepoSource(archiveId: string, relPath: string): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const customRepoSources = meta.customRepoSources.filter((x) => x !== relPath);
    const excludedRepoSources = meta.excludedRepoSources.includes(relPath)
      ? meta.excludedRepoSources
      : [...meta.excludedRepoSources, relPath];
    this.repoSourcesCache.clear();
    return this.saveMeta({
      ...meta,
      customRepoSources,
      excludedRepoSources,
      updatedAt: new Date().toISOString()
    });
  }

  public addPendingNote(
    archiveId: string,
    text: string,
    source: string,
    target: PendingNoteTarget = 'memory.md'
  ): PmPendingNote {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const note: PmPendingNote = {
      id: `pn-${Date.now()}-${shortHash(text).slice(0, 4)}`,
      text: text.trim(),
      source,
      target,
      createdAt: new Date().toISOString()
    };
    this.saveMeta({
      ...meta,
      pendingNotes: [note, ...meta.pendingNotes],
      updatedAt: note.createdAt
    });
    return note;
  }

  public updatePendingNoteTarget(archiveId: string, noteId: string, target: PendingNoteTarget): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    return this.saveMeta({
      ...meta,
      pendingNotes: meta.pendingNotes.map((n) => (n.id === noteId ? { ...n, target } : n)),
      updatedAt: new Date().toISOString()
    });
  }

  public removePendingNote(archiveId: string, noteId: string): PmPendingNote | null {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return null;
    const found = meta.pendingNotes.find((n) => n.id === noteId) ?? null;
    if (!found) return null;
    this.saveMeta({
      ...meta,
      pendingNotes: meta.pendingNotes.filter((n) => n.id !== noteId),
      updatedAt: new Date().toISOString()
    });
    return found;
  }

  public upsertReadyWorktree(archiveId: string, card: WorktreeAcceptanceCard): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const rest = meta.readyWorktrees.filter((w) => w.branch !== card.branch);
    return this.saveMeta({
      ...meta,
      readyWorktrees: [card, ...rest],
      updatedAt: new Date().toISOString()
    });
  }

  public removeReadyWorktree(archiveId: string, branch: string): WorktreeAcceptanceCard | null {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return null;
    const found = meta.readyWorktrees.find((w) => w.branch === branch) ?? null;
    if (!found) return null;
    this.saveMeta({
      ...meta,
      readyWorktrees: meta.readyWorktrees.filter((w) => w.branch !== branch),
      updatedAt: new Date().toISOString()
    });
    return found;
  }

  public upsertDeliverables(
    archiveId: string,
    incoming: readonly PmDeliverableItem[]
  ): { readonly meta: PmMeta; readonly changed: boolean } {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const merged = mergeDeliverableItems(meta.deliverables ?? [], incoming);
    if (!merged.changed) {
      return { meta, changed: false };
    }
    const saved = this.saveMeta({
      ...meta,
      deliverables: merged.items,
      updatedAt: new Date().toISOString()
    });
    return { meta: saved, changed: true };
  }

  public dismissDeliverable(archiveId: string, deliverableId: string): PmMeta | null {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return null;
    const list = meta.deliverables ?? [];
    const idx = list.findIndex((item) => item.id === deliverableId);
    if (idx < 0) return meta;
    const now = new Date().toISOString();
    const next = list.map((item, i) => (i === idx ? { ...item, dismissedAt: now } : item));
    return this.saveMeta({
      ...meta,
      deliverables: next,
      updatedAt: now
    });
  }

  public getDeliverableById(archiveId: string, deliverableId: string): PmDeliverableItem | undefined {
    const meta = this.getMetaByArchiveId(archiveId);
    return meta?.deliverables?.find((item) => item.id === deliverableId);
  }

  public getStandingQuickQas(meta: PmMeta): QuickQaSession[] {
    if (Array.isArray(meta.quickQas)) {
      return meta.quickQas.map((q) => ({ ...q }));
    }
    if (meta.quickQa) {
      return [
        {
          ...meta.quickQa,
          ...(meta.quickQa.sessionId
            ? {}
            : meta.quickQaSessionId
              ? { sessionId: meta.quickQaSessionId }
              : {})
        }
      ];
    }
    return [];
  }

  public isQuickQaSession(meta: PmMeta, sessionId: string): boolean {
    if (!sessionId) return false;
    if (meta.quickQaSessionId === sessionId) return true;
    if (meta.quickQas?.some((q) => q.sessionId === sessionId)) return true;
    const rec = meta.dispatchedSessions?.[sessionId];
    if (rec?.kind === 'qa') return true;
    const lc = meta.sessionLifecycles?.[sessionId];
    if (lc?.role === 'qa') return true;
    return false;
  }

  public collectQuickQaSessionIds(meta: PmMeta): string[] {
    const ids = new Set<string>();
    if (meta.quickQaSessionId) ids.add(meta.quickQaSessionId);
    for (const q of meta.quickQas ?? []) {
      if (q.sessionId) ids.add(q.sessionId);
    }
    for (const [sid, rec] of Object.entries(meta.dispatchedSessions ?? {})) {
      if (rec.kind === 'qa') ids.add(sid);
    }
    for (const [sid, lc] of Object.entries(meta.sessionLifecycles ?? {})) {
      if (lc.role === 'qa') ids.add(sid);
    }
    return [...ids];
  }

  public setQuickQa(archiveId: string, quickQa: QuickQaSession | null): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    if (quickQa === null) {
      return this.saveMeta({
        ...meta,
        quickQa: null,
        quickQas: [],
        updatedAt: new Date().toISOString()
      });
    }
    const sid = quickQa.sessionId ?? meta.quickQaSessionId ?? undefined;
    if (sid) {
      return this.upsertQuickQa(archiveId, sid, { ...quickQa, sessionId: sid });
    }
    return this.saveMeta({
      ...meta,
      quickQa,
      updatedAt: new Date().toISOString()
    });
  }

  public upsertQuickQa(archiveId: string, sessionId: string, quickQa: QuickQaSession): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const entry: QuickQaSession = { ...quickQa, sessionId };
    const existingList = this.getStandingQuickQas(meta);
    const idx = existingList.findIndex((item) => item.sessionId === sessionId);
    const nextList =
      idx >= 0
        ? existingList.map((item, i) => (i === idx ? entry : item))
        : [...existingList, entry];
    const latest = nextList[nextList.length - 1] ?? null;
    return this.saveMeta({
      ...meta,
      quickQas: nextList,
      quickQa: latest,
      quickQaSessionId: latest?.sessionId ?? sessionId,
      updatedAt: new Date().toISOString()
    });
  }

  public removeQuickQa(
    archiveId: string,
    sessionId?: string,
    options?: { readonly closedByUser?: boolean }
  ): { readonly meta: PmMeta; readonly removedSessionId: string | null } {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const existingList = this.getStandingQuickQas(meta);
    const targetSid =
      sessionId?.trim() ||
      existingList[existingList.length - 1]?.sessionId ||
      meta.quickQaSessionId ||
      null;
    const nextList = targetSid
      ? existingList.filter((item) => item.sessionId !== targetSid)
      : existingList.slice(0, -1);
    const latest = nextList[nextList.length - 1] ?? null;
    const now = new Date().toISOString();

    let dispatchedSessions = meta.dispatchedSessions;
    if (targetSid && meta.dispatchedSessions?.[targetSid]) {
      const prev = meta.dispatchedSessions[targetSid]!;
      dispatchedSessions = {
        ...meta.dispatchedSessions,
        [targetSid]: {
          ...prev,
          awaitingReport: false
        }
      };
    }

    let sessionLifecycles = meta.sessionLifecycles;
    let dispatchedSessionIds = meta.dispatchedSessionIds;
    if (targetSid) {
      const prevLc = meta.sessionLifecycles?.[targetSid];
      const alreadyQaDone = prevLc?.missionEnded === 'qa_done';
      dispatchedSessionIds = uniqueStrings([...(meta.dispatchedSessionIds ?? []), targetSid]);
      sessionLifecycles = {
        ...(meta.sessionLifecycles ?? {}),
        [targetSid]: {
          ...(prevLc ?? { sessionId: targetSid, dispatchedByPm: true }),
          sessionId: targetSid,
          dispatchedByPm: true,
          role: prevLc?.role === 'desk' ? 'desk' : 'qa',
          acknowledgedAt: prevLc?.acknowledgedAt ?? now,
          lastTouchedAt: alreadyQaDone && prevLc?.lastTouchedAt ? prevLc.lastTouchedAt : now,
          ...(meta.workRound?.roundId ? { lastTouchedRoundId: prevLc?.lastTouchedRoundId ?? meta.workRound.roundId } : {}),
          missionEnded: prevLc?.role === 'desk' ? (prevLc.missionEnded ?? null) : 'qa_done'
        }
      };
    }

    const saved = this.saveMeta({
      ...meta,
      quickQas: nextList,
      quickQa: latest,
      quickQaSessionId: latest?.sessionId ?? null,
      ...(dispatchedSessions ? { dispatchedSessions } : {}),
      ...(dispatchedSessionIds ? { dispatchedSessionIds } : {}),
      ...(sessionLifecycles ? { sessionLifecycles } : {}),
      ...(options?.closedByUser && targetSid
        ? { quickQaClosedSessionIds: uniqueStrings([...(meta.quickQaClosedSessionIds ?? []), targetSid]) }
        : {}),
      updatedAt: now
    });
    return { meta: saved, removedSessionId: targetSid };
  }

  /**
   * Idempotently rebuild the standing Quick Q&A card of a session whose card was auto-dismissed
   * (idle sweep / mission-ended archival) while the user keeps talking to that session.
   *
   * Never resurrects an explicitly user-closed card, an archived session, a promoted desk, or a
   * session that still has a card, and never creates a second card for the same session.
   */
  public restoreQuickQaCard(
    archiveId: string,
    sessionId: string,
    input?: {
      readonly title?: string;
      readonly updatedAt?: string;
      readonly status?: QuickQaSession['status'];
    }
  ): { readonly meta: PmMeta; readonly restored: boolean } {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const sid = sessionId.trim();
    if (!sid) return { meta, restored: false };
    if (this.getStandingQuickQas(meta).some((item) => item.sessionId === sid)) {
      return { meta, restored: false };
    }
    if (meta.quickQaClosedSessionIds?.includes(sid)) return { meta, restored: false };
    if (!this.isQuickQaSession(meta, sid)) return { meta, restored: false };
    if (meta.sessionLifecycles?.[sid]?.archivedAt) return { meta, restored: false };
    const title = (
      cleanRealSessionTitle(input?.title) ??
      cleanRealSessionTitle(meta.dispatchedSessions?.[sid]?.title) ??
      '只读调研'
    ).slice(0, 80);
    const saved = this.upsertQuickQa(archiveId, sid, {
      sessionId: sid,
      title,
      updatedAt: input?.updatedAt ?? new Date().toISOString(),
      ...(input?.status ? { status: input.status } : {}),
      logs: []
    });
    return { meta: saved, restored: true };
  }

  public setPmSessionId(
    archiveId: string,
    sessionId: string | null,
    modelLabel?: string | null,
    modelSelection?: ModelSelection | null
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    return this.saveMeta({
      ...meta,
      pmSessionId: sessionId,
      ...(modelLabel !== undefined ? { pmModelLabel: modelLabel } : {}),
      ...(modelSelection !== undefined ? { pmModelSelection: modelSelection } : {}),
      updatedAt: new Date().toISOString()
    });
  }

  public switchPmSession(archiveId: string, sessionId: string): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    if (meta.pmSessionId === sessionId) return meta;
    const knownSessionIds = uniqueStrings([
      meta.pmSessionId,
      ...(meta.previousPmSessionIds ?? []),
      ...(meta.archivedPmSessions ?? [])
    ]);
    if (!knownSessionIds.includes(sessionId)) {
      throw new Error(`PM session ${sessionId} is not part of archive ${archiveId}`);
    }
    const archivedSet = new Set(meta.archivedPmSessions ?? []);
    const wasArchived = archivedSet.has(sessionId);
    const archivedPmSessions = wasArchived
      ? uniqueStrings([meta.pmSessionId, ...(meta.archivedPmSessions ?? []).filter((id) => id !== sessionId)])
      : (meta.archivedPmSessions ?? []);
    const previousPmSessionIds = uniqueStrings([
      ...(wasArchived ? [] : [meta.pmSessionId]),
      ...(meta.previousPmSessionIds ?? []).filter((id) => id !== sessionId && !archivedPmSessions.includes(id))
    ]);
    return this.saveMeta({
      ...meta,
      pmSessionId: sessionId,
      previousPmSessionIds,
      ...(archivedPmSessions.length > 0 ? { archivedPmSessions } : {}),
      updatedAt: new Date().toISOString()
    });
  }

  public isArchivedPmSession(sessionId: string): boolean {
    return this.listAllMetas().some((m) => (m.archivedPmSessions ?? []).includes(sessionId));
  }

  public isSessionDispatchedByPm(meta: PmMeta, sessionId: string): boolean {
    if (meta.dispatchedSessionIds?.includes(sessionId)) return true;
    if (meta.sessionLifecycles?.[sessionId]?.dispatchedByPm === true) return true;
    const rec = meta.dispatchedSessions?.[sessionId];
    return rec?.kind === 'desk' || rec?.kind === 'qa';
  }

  public updatePmGovernance(archiveId: string, patch: Partial<PmGovernanceState>): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const nextGov = assertValidContract(
      PmGovernanceStateSchema,
      { ...(meta.pmGovernance ?? {}), ...patch },
      `PmGovernance(${archiveId})`
    );
    return this.saveMeta({
      ...meta,
      pmGovernance: nextGov,
      updatedAt: new Date().toISOString()
    });
  }

  public updateLastConsumedMessageRev(archiveId: string, rev: number): PmMeta | null {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return null;
    const safeRev = Math.max(0, Math.floor(rev));
    if ((meta.lastConsumedMessageRev ?? 0) >= safeRev) return meta;
    return this.saveMeta({
      ...meta,
      lastConsumedMessageRev: safeRev,
      updatedAt: new Date().toISOString()
    });
  }

  public savePendingMessageEnvelopes(
    archiveId: string,
    envelopes: readonly PmMessageEnvelope[]
  ): PmMeta | null {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return null;
    const bounded = envelopes
      .filter((e) => e.ackState === 'pending' || e.ackState === 'delivered')
      .slice(0, 20)
      .map((e) => assertValidContract(PmMessageEnvelopeSchema, e, `PmMessageEnvelope(${archiveId})`));
    const prev = meta.pendingMessageEnvelopes ?? [];
    if (
      prev.length === bounded.length &&
      prev.every((item, idx) => {
        const next = bounded[idx];
        return (
          next !== undefined &&
          item.id === next.id &&
          item.rev === next.rev &&
          item.ackState === next.ackState &&
          item.retryCount === next.retryCount
        );
      })
    ) {
      return meta;
    }
    const nextMeta: PmMeta = {
      ...meta,
      updatedAt: new Date().toISOString()
    };
    if (bounded.length > 0) {
      nextMeta.pendingMessageEnvelopes = bounded;
    } else {
      delete (nextMeta as { pendingMessageEnvelopes?: PmMessageEnvelope[] }).pendingMessageEnvelopes;
    }
    return this.saveMetaDeferred(nextMeta);
  }

  public updateContractState(archiveId: string, state: ProjectContractState): PmMeta | null {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return null;
    const valid = assertValidContract(ProjectContractStateSchema, state, `ProjectContractState(${archiveId})`);
    return this.saveMeta({
      ...meta,
      contractState: valid,
      updatedAt: new Date().toISOString()
    });
  }

  public recordPmAttachmentBatch(
    archiveId: string,
    pmSessionId: string,
    batch: PmAttachmentBatch
  ): PmMeta | null {
    const cleanSid = pmSessionId.trim();
    if (!cleanSid) return null;
    if (batch.images.length === 0 && batch.files.length === 0) return null;
    const valid = assertValidContract(
      PmAttachmentBatchSchema,
      batch,
      `PmAttachmentBatch(${archiveId}:${cleanSid})`
    );
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return null;
    const prev = meta.pmAttachmentBatches?.[cleanSid];
    if (prev) {
      if (prev.sourceSessionId === valid.sourceSessionId) {
        if (typeof prev.sourceSeq === 'number' && typeof valid.sourceSeq === 'number') {
          if (valid.sourceSeq < prev.sourceSeq) {
            return meta;
          }
          if (valid.sourceSeq === prev.sourceSeq && areAttachmentBatchesEquivalent(prev, valid)) {
            return meta;
          }
        } else if (areAttachmentBatchesEquivalent(prev, valid)) {
          return meta;
        }
      }
    }
    const nextBatches = prunePmAttachmentBatches(
      { ...(meta.pmAttachmentBatches ?? {}), [cleanSid]: valid },
      [cleanSid, meta.pmSessionId]
    );
    return this.saveMeta({
      ...meta,
      pmAttachmentBatches: nextBatches,
      updatedAt: new Date().toISOString()
    });
  }

  public commitPmRotation(
    archiveId: string,
    input: {
      readonly workspaceName: string;
      readonly oldSessionId: string | null;
      readonly newSessionId: string;
      readonly modelLabel?: string | null;
      readonly modelSelection?: ModelSelection | null;
      readonly reason: 'offwork' | 'compacted_high' | 'stuck';
      readonly handoffBrief: string;
      readonly segmentSummary: string;
      readonly rolloverReasonText: string;
      /** Real conversation of the outgoing PM session (user prompts + PM replies), persisted as a static snapshot. */
      readonly snapshotMessages?: readonly PmSegmentSnapshotMessage[];
      readonly inheritedAttachmentBatch?: PmAttachmentBatch | null;
      readonly nowIso?: string;
    }
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowDate = new Date(nowIso);
    const archivedPmSessions = uniqueStrings([
      ...(meta.archivedPmSessions ?? []),
      ...(input.oldSessionId && input.oldSessionId !== input.newSessionId ? [input.oldSessionId] : [])
    ]).filter((id) => id !== input.newSessionId);
    const previousPmSessionIds = (meta.previousPmSessionIds ?? []).filter(
      (id) => id !== input.newSessionId && !archivedPmSessions.includes(id)
    );
    const rotationParents = mergeRotationParents(
      input.oldSessionId && input.oldSessionId !== input.newSessionId
        ? { [input.newSessionId]: input.oldSessionId }
        : undefined,
      meta.pmGovernance?.rotationParents
    );
    const nextGov: PmGovernanceState = assertValidContract(
      PmGovernanceStateSchema,
      {
        ...(meta.pmGovernance ?? {}),
        lastRotationAt: nowIso,
        rotationReason: input.reason,
        consecutiveFailures: 0,
        inflightTargetSessionId: null,
        handoffBrief: input.handoffBrief,
        ...(rotationParents ? { rotationParents } : {})
      },
      `PmGovernance(${archiveId})`
    );
    const candidateBatch =
      input.inheritedAttachmentBatch ??
      (input.oldSessionId ? meta.pmAttachmentBatches?.[input.oldSessionId] : undefined);
    const validInheritedBatch =
      candidateBatch && (candidateBatch.images.length > 0 || candidateBatch.files.length > 0)
        ? assertValidContract(
            PmAttachmentBatchSchema,
            candidateBatch,
            `PmAttachmentBatch(${archiveId}:${input.newSessionId})`
          )
        : undefined;
    const nextAttachmentBatches = validInheritedBatch
      ? prunePmAttachmentBatches(
          {
            ...(meta.pmAttachmentBatches ?? {}),
            ...(input.oldSessionId && !meta.pmAttachmentBatches?.[input.oldSessionId]
              ? { [input.oldSessionId]: validInheritedBatch }
              : {}),
            [input.newSessionId]: validInheritedBatch
          },
          [input.newSessionId, input.oldSessionId]
        )
      : meta.pmAttachmentBatches;

    const saved = this.saveMeta({
      ...meta,
      pmSessionId: input.newSessionId,
      ...(input.modelLabel !== undefined ? { pmModelLabel: input.modelLabel } : {}),
      ...(input.modelSelection !== undefined ? { pmModelSelection: input.modelSelection } : {}),
      previousPmSessionIds,
      archivedPmSessions,
      pmGovernance: nextGov,
      ...(nextAttachmentBatches ? { pmAttachmentBatches: nextAttachmentBatches } : {}),
      updatedAt: nowIso
    });

    // Seal old segment with its own summary/reason and open a fresh timeline segment bound to the new PM session.
    const segments = [...this.readTimeline(archiveId, input.workspaceName)];
    const current = segments[segments.length - 1];
    if (current) {
      if (input.segmentSummary) current.summary = input.segmentSummary;
      if (input.rolloverReasonText) current.rolloverReason = input.rolloverReasonText;
      if (input.oldSessionId && !current.pmSessionId) current.pmSessionId = input.oldSessionId;
      current.messages = boundSealedSegmentPreview(current.messages);
      if (input.snapshotMessages && input.snapshotMessages.length > 0) {
        current.snapshot = this.writeSegmentSnapshot(archiveId, current, input.snapshotMessages, nowIso);
      }
    }
    const todayLabel = formatDateLabel(nowDate);
    const titlePrefix =
      input.reason === 'offwork'
        ? '收工轻装新段'
        : input.reason === 'stuck'
          ? '高水位紧急衔接'
          : '后台衔接新段';
    const nextSeg: PmHistorySegment = {
      id: `seg-${nowDate.getTime()}-${shortHash(input.newSessionId).slice(0, 4)}`,
      dateLabel: todayLabel,
      title: titlePrefix,
      pmSessionId: input.newSessionId,
      createdAt: nowIso,
      messages: []
    };
    segments.push(nextSeg);
    this.writeTimeline(archiveId, segments);
    return saved;
  }

  public updateWorkRound(
    archiveId: string,
    round: WorkRoundState,
    options?: { readonly deferFlush?: boolean }
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const validated = assertValidContract(WorkRoundStateSchema, round, `WorkRound(${archiveId})`);
    const nextMeta: PmMeta = {
      ...meta,
      workRound: validated,
      updatedAt: new Date().toISOString()
    };
    return options?.deferFlush ? this.saveMetaDeferred(nextMeta) : this.saveMeta(nextMeta);
  }

  public upsertSessionLifecycle(
    archiveId: string,
    sessionId: string,
    patch: Partial<Omit<WorkspaceSessionLifecycle, 'sessionId'>>,
    options?: { readonly deferFlush?: boolean }
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const existing = meta.sessionLifecycles?.[sessionId];
    const nextRecord: WorkspaceSessionLifecycle = assertValidContract(
      WorkspaceSessionLifecycleSchema,
      {
        sessionId,
        dispatchedByPm: existing?.dispatchedByPm ?? this.isSessionDispatchedByPm(meta, sessionId),
        ...(existing ?? {}),
        ...patch
      },
      `WorkspaceSessionLifecycle(${sessionId})`
    );
    const nextDispatchedIds =
      nextRecord.dispatchedByPm && !meta.dispatchedSessionIds?.includes(sessionId)
        ? uniqueStrings([...(meta.dispatchedSessionIds ?? []), sessionId])
        : meta.dispatchedSessionIds;
    const nextMeta: PmMeta = {
      ...meta,
      ...(nextDispatchedIds ? { dispatchedSessionIds: nextDispatchedIds } : {}),
      sessionLifecycles: {
        ...(meta.sessionLifecycles ?? {}),
        [sessionId]: nextRecord
      },
      updatedAt: new Date().toISOString()
    };
    return options?.deferFlush ? this.saveMetaDeferred(nextMeta) : this.saveMeta(nextMeta);
  }

  public isArchiveSuggestionDismissed(
    meta: PmMeta | null | undefined,
    sessionId: string
  ): boolean {
    if (!meta || !sessionId) return false;
    if (meta.dismissedArchiveSuggestionIds?.includes(sessionId)) return true;
    if (meta.sessionLifecycles?.[sessionId]?.suggestionDismissedAt) return true;
    if (meta.archiveDigest?.dismissedAt) {
      if (meta.archiveDigest.suggestedSessionIds.includes(sessionId)) return true;
      if (meta.archiveDigest.suggestedItems?.some((item) => item.sessionId === sessionId)) return true;
    }
    return false;
  }

  public setArchiveDigest(archiveId: string, digest: ArchiveDigest | null): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const validated = digest
      ? assertValidContract(ArchiveDigestSchema, digest, `ArchiveDigest(${archiveId})`)
      : null;
    // Backward-compatible preservation: if an existing dismissed digest is being replaced,
    // carry its dismissed suggested session IDs into durable `dismissedArchiveSuggestionIds`.
    const priorDismissedIds = meta.archiveDigest?.dismissedAt
      ? uniqueStrings([
          ...meta.archiveDigest.suggestedSessionIds,
          ...(meta.archiveDigest.suggestedItems ?? []).map((item) => item.sessionId)
        ])
      : [];
    const nextDismissedIds =
      priorDismissedIds.length > 0
        ? uniqueStrings([...(meta.dismissedArchiveSuggestionIds ?? []), ...priorDismissedIds])
        : meta.dismissedArchiveSuggestionIds;
    return this.saveMeta({
      ...meta,
      archiveDigest: validated,
      ...(nextDismissedIds && nextDismissedIds.length > 0
        ? { dismissedArchiveSuggestionIds: nextDismissedIds }
        : {}),
      updatedAt: new Date().toISOString()
    });
  }

  public isAutoArchiveDigestSuppressed(archiveId: string): boolean {
    const effective = this.resolveEffectivePreferences(archiveId);
    if (effective.autoArchiveDigestNotice === 'hide') return true;
    const meta = this.getMetaByArchiveId(archiveId);
    if (meta?.autoArchiveDigestDismissedAt) return true;
    return false;
  }

  public recordRecentAutoArchivedItems(
    archiveId: string,
    items: readonly ArchiveDigestItem[],
    nowIso = new Date().toISOString()
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const restorable = items.filter((item) => Boolean(item?.sessionId) && item.kind !== 'pm');
    if (restorable.length === 0) return meta;
    const merged = mergeRecentAutoArchivedItems(restorable, meta.recentAutoArchivedItems);
    return this.saveMeta({
      ...meta,
      recentAutoArchivedItems: merged,
      updatedAt: nowIso
    });
  }

  public removeArchivedSessionFromHistoryAndDigest(
    archiveId: string,
    sessionId: string,
    nowIso = new Date().toISOString()
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const prevRecent = meta.recentAutoArchivedItems ?? [];
    const nextRecent = prevRecent.filter((item) => item.sessionId !== sessionId);
    const recentChanged = nextRecent.length !== prevRecent.length;

    let nextDigest = meta.archiveDigest;
    let digestChanged = false;
    if (meta.archiveDigest) {
      const hadArcId = meta.archiveDigest.archivedSessionIds.includes(sessionId);
      const hadArcItem = Boolean(
        meta.archiveDigest.archivedItems?.some((item) => item.sessionId === sessionId)
      );
      if (hadArcId || hadArcItem) {
        const nextArchivedIds = meta.archiveDigest.archivedSessionIds.filter((id) => id !== sessionId);
        const nextArchivedItems = (meta.archiveDigest.archivedItems ?? []).filter(
          (item) => item.sessionId !== sessionId
        );
        const hasRemainingVisible =
          nextArchivedItems.length > 0 ||
          (meta.archiveDigest.suggestedItems ?? []).length > 0 ||
          (meta.archiveDigest.debtItems ?? []).length > 0;
        nextDigest = {
          ...meta.archiveDigest,
          archivedSessionIds: nextArchivedIds,
          archivedItems: nextArchivedItems,
          dismissedAt: hasRemainingVisible
            ? (meta.archiveDigest.dismissedAt ?? null)
            : (meta.archiveDigest.dismissedAt ?? nowIso)
        };
        digestChanged = true;
      }
    }

    if (!recentChanged && !digestChanged) return meta;
    return this.saveMeta({
      ...meta,
      ...(recentChanged ? { recentAutoArchivedItems: nextRecent } : {}),
      ...(digestChanged ? { archiveDigest: nextDigest } : {}),
      updatedAt: nowIso
    });
  }

  public dismissArchiveDigest(archiveId: string, nowIso = new Date().toISOString()): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    if (!meta.archiveDigest) return meta;
    const digestSuggestedIds = uniqueStrings([
      ...meta.archiveDigest.suggestedSessionIds,
      ...(meta.archiveDigest.suggestedItems ?? []).map((item) => item.sessionId)
    ]);
    const hasArchivedReceipt =
      meta.archiveDigest.archivedSessionIds.length > 0 ||
      (meta.archiveDigest.archivedItems ?? []).length > 0;
    const nextDismissedIds = uniqueStrings([
      ...(meta.dismissedArchiveSuggestionIds ?? []),
      ...digestSuggestedIds
    ]);
    let nextLifecycles = meta.sessionLifecycles;
    if (nextLifecycles && digestSuggestedIds.length > 0) {
      let mutated = false;
      const cloned: Record<string, WorkspaceSessionLifecycle> = { ...nextLifecycles };
      for (const sid of digestSuggestedIds) {
        const existing = cloned[sid];
        if (existing && !existing.suggestionDismissedAt) {
          cloned[sid] = {
            ...existing,
            suggestionDismissedAt: nowIso
          };
          mutated = true;
        }
      }
      if (mutated) {
        nextLifecycles = cloned;
      }
    }
    const saved = this.saveMeta({
      ...meta,
      ...(nextLifecycles ? { sessionLifecycles: nextLifecycles } : {}),
      ...(nextDismissedIds.length > 0 ? { dismissedArchiveSuggestionIds: nextDismissedIds } : {}),
      ...(hasArchivedReceipt ? { autoArchiveDigestDismissedAt: nowIso } : {}),
      archiveDigest: {
        ...meta.archiveDigest,
        dismissedAt: nowIso
      },
      updatedAt: nowIso
    });
    if (hasArchivedReceipt) {
      const overrides = this.readPrefOverrides(archiveId);
      if (overrides.autoArchiveDigestNotice === 'show') {
        const nextOverrides: PmPreferenceOverrides = { ...overrides };
        delete nextOverrides.autoArchiveDigestNotice;
        this.writePrefOverrides(archiveId, nextOverrides);
      }
      const currentGlobal = this.getGlobalPreferences();
      this.saveGlobalPreferences({
        ...currentGlobal,
        autoArchiveDigestNotice: 'hide'
      });
    }
    return saved;
  }

  public pruneSuggestedSessionFromDigest(
    archiveId: string,
    sessionId: string,
    nowIso = new Date().toISOString()
  ): PmMeta {
    return this.pruneSuggestedSessionsFromDigest(archiveId, [sessionId], nowIso);
  }

  public pruneSuggestedSessionsFromDigest(
    archiveId: string,
    sessionIds: readonly string[],
    nowIso = new Date().toISOString()
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    if (!meta.archiveDigest || sessionIds.length === 0) return meta;
    const removeSet = new Set(sessionIds);
    const hadAny =
      meta.archiveDigest.suggestedSessionIds.some((id) => removeSet.has(id)) ||
      Boolean(meta.archiveDigest.suggestedItems?.some((item) => removeSet.has(item.sessionId))) ||
      meta.archiveDigest.debtSessionIds.some((id) => removeSet.has(id)) ||
      Boolean(meta.archiveDigest.debtItems?.some((item) => removeSet.has(item.sessionId)));
    if (!hadAny) return meta;
    const nextSuggestedIds = meta.archiveDigest.suggestedSessionIds.filter((id) => !removeSet.has(id));
    const nextSuggestedItems = (meta.archiveDigest.suggestedItems ?? []).filter(
      (item) => !removeSet.has(item.sessionId)
    );
    const nextDebtIds = meta.archiveDigest.debtSessionIds.filter((id) => !removeSet.has(id));
    const nextDebtItems = (meta.archiveDigest.debtItems ?? []).filter(
      (item) => !removeSet.has(item.sessionId)
    );
    const archivedVisible = this.isAutoArchiveDigestSuppressed(archiveId)
      ? false
      : meta.archiveDigest.archivedItems !== undefined
        ? meta.archiveDigest.archivedItems.length > 0
        : meta.archiveDigest.archivedSessionIds.length > 0;
    const suggestedVisible =
      meta.archiveDigest.suggestedItems !== undefined
        ? nextSuggestedItems.length > 0
        : nextSuggestedIds.length > 0;
    const debtVisible =
      meta.archiveDigest.debtItems !== undefined
        ? nextDebtItems.length > 0
        : nextDebtIds.length > 0;
    const hasRemainingVisible = archivedVisible || suggestedVisible || debtVisible;
    return this.saveMeta({
      ...meta,
      archiveDigest: {
        ...meta.archiveDigest,
        suggestedSessionIds: nextSuggestedIds,
        suggestedItems: nextSuggestedItems,
        debtSessionIds: nextDebtIds,
        debtItems: nextDebtItems,
        dismissedAt: hasRemainingVisible
          ? (meta.archiveDigest.dismissedAt ?? null)
          : (meta.archiveDigest.dismissedAt ?? nowIso)
      },
      updatedAt: nowIso
    });
  }

  public archiveOldPmSessions(
    archiveId: string,
    oldPmSessionIds: readonly string[],
    nowIso = new Date().toISOString()
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const filtered = uniqueStrings(oldPmSessionIds).filter((id) => id !== meta.pmSessionId);
    if (filtered.length === 0) return meta;
    const archivedPmSessions = uniqueStrings([...(meta.archivedPmSessions ?? []), ...filtered]).filter(
      (id) => id !== meta.pmSessionId
    );
    const archivedSet = new Set(archivedPmSessions);
    const previousPmSessionIds = (meta.previousPmSessionIds ?? []).filter((id) => !archivedSet.has(id));
    // Timeline segments are created exclusively by real rotations, so no `seg-legacy-*` shell is written here.
    return this.saveMeta({
      ...meta,
      archivedPmSessions,
      previousPmSessionIds,
      updatedAt: nowIso
    });
  }

  public restoreArchiveFilesFromBackup(archiveId: string, backupDir: string): PmMeta {
    this.flushDeferredWrites();
    const dir = this.findArchiveDir(archiveId);
    const backupMetaPath = path.join(backupDir, 'meta.json');
    if (!fs.existsSync(backupMetaPath)) {
      throw new Error(`Backup meta.json not found in ${backupDir}`);
    }
    const parsedMeta = assertValidContract(
      PmMetaSchema,
      JSON.parse(fs.readFileSync(backupMetaPath, 'utf8')) as unknown,
      `BackupPmMeta(${archiveId})`
    );
    const backupHistoryDir = path.join(backupDir, 'history');
    const targetHistoryDir = path.join(dir, 'history');
    if (fs.existsSync(backupHistoryDir)) {
      fs.mkdirSync(targetHistoryDir, { recursive: true });
      for (const entry of fs.readdirSync(backupHistoryDir)) {
        const src = path.join(backupHistoryDir, entry);
        const dst = path.join(targetHistoryDir, entry);
        if (fs.statSync(src).isFile()) {
          this.writeFileAtomic(dst, fs.readFileSync(src, 'utf8'));
        }
      }
    }
    const saved = this.saveMeta(parsedMeta, {
      allowBindingChange: true,
      allowCreatedAtChange: true
    });
    this.invalidateReadCaches();
    return saved;
  }

  public setQuickQaSessionId(archiveId: string, sessionId: string | null): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    return this.saveMeta({
      ...meta,
      quickQaSessionId: sessionId,
      updatedAt: new Date().toISOString()
    });
  }

  public findMetaByPmSessionId(sessionId: string): PmMeta | null {
    const metas = this.listAllMetas();
    return (
      metas.find(
        (m) =>
          m.unboundAt === null &&
          !m.mergedIntoArchiveId &&
          m.pmSessionId === sessionId
      ) ??
      metas.find((m) => !m.mergedIntoArchiveId && m.pmSessionId === sessionId) ??
      null
    );
  }

  public findMetaByQuickQaSessionId(sessionId: string): PmMeta | null {
    return (
      this.listAllMetas().find(
        (m) => m.unboundAt === null && !m.mergedIntoArchiveId && this.isQuickQaSession(m, sessionId)
      ) ?? null
    );
  }

  public trackDispatchedSession(
    archiveId: string,
    sessionId: string,
    kind: 'qa' | 'desk',
    title: string,
    mutationClass?: TaskMutationClass,
    options?: {
      readonly reportAfterUserSeq?: number;
      readonly clearLastMergedCommit?: boolean;
    }
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const existingMap = meta.dispatchedSessions ?? {};
    const prev = existingMap[sessionId];
    const resolvedMutationClass = mutationClass ?? prev?.mutationClass;
    const now = new Date().toISOString();
    const resolvedTitle =
      cleanRealSessionTitle(title) ??
      cleanRealSessionTitle(prev?.title) ??
      (kind === 'qa' ? '只读调研' : '开发任务');
    const resolvedReportAfterUserSeq =
      options?.reportAfterUserSeq !== undefined
        ? Math.max(0, Math.trunc(options.reportAfterUserSeq))
        : prev?.reportAfterUserSeq;
    const nextEntries = trimDispatchedSessionEntries(
      Object.entries({
        ...existingMap,
        [sessionId]: {
          kind,
          title: resolvedTitle,
          awaitingReport: true,
          ...(resolvedMutationClass ? { mutationClass: resolvedMutationClass } : {}),
          ...(prev?.lastReportedSeq !== undefined ? { lastReportedSeq: prev.lastReportedSeq } : {}),
          ...(resolvedReportAfterUserSeq !== undefined
            ? { reportAfterUserSeq: resolvedReportAfterUserSeq }
            : {}),
          ...(!options?.clearLastMergedCommit && prev?.lastMergedCommit
            ? { lastMergedCommit: prev.lastMergedCommit }
            : {}),
          ...(prev?.lastUserDirectSeq !== undefined ? { lastUserDirectSeq: prev.lastUserDirectSeq } : {}),
          dispatchedAt: now
        }
      })
    );
    let deskSeatOrder = meta.deskSeatOrder;
    let nextDeskSeatOrder = meta.nextDeskSeatOrder;
    if (kind === 'desk') {
      const existingOrder = { ...(meta.deskSeatOrder ?? {}) };
      if (!(sessionId in existingOrder)) {
        const maxVal = Object.values(existingOrder).reduce((acc, v) => (v > acc ? v : acc), 0);
        const assigned = Math.max(meta.nextDeskSeatOrder ?? 1, maxVal + 1);
        existingOrder[sessionId] = assigned;
        deskSeatOrder = existingOrder;
        nextDeskSeatOrder = assigned + 1;
      }
    }
    const dispatchedSessionIds = uniqueStrings([...(meta.dispatchedSessionIds ?? []), sessionId]);
    // A new dispatch/followup lifts any PM stop freeze: the desk is running again by explicit request.
    const stoppedSessions = { ...(meta.stoppedSessions ?? {}) };
    delete stoppedSessions[sessionId];
    const prevLc = meta.sessionLifecycles?.[sessionId];
    const sessionLifecycles: Record<string, WorkspaceSessionLifecycle> = {
      ...(meta.sessionLifecycles ?? {}),
      [sessionId]: {
        ...(prevLc ?? { sessionId, dispatchedByPm: true }),
        sessionId,
        dispatchedByPm: true,
        role: kind,
        acknowledgedAt: null,
        lastTouchedAt: now,
        ...(meta.workRound?.roundId ? { lastTouchedRoundId: meta.workRound.roundId } : {}),
        missionEnded: null,
        archivedAt: null,
        archivedBy: null
      }
    };
    return this.saveMeta({
      ...meta,
      dispatchedSessions: Object.fromEntries(nextEntries),
      dispatchedSessionIds,
      sessionLifecycles,
      ...(meta.stoppedSessions ? { stoppedSessions } : {}),
      ...(deskSeatOrder ? { deskSeatOrder } : {}),
      ...(nextDeskSeatOrder !== undefined ? { nextDeskSeatOrder } : {}),
      updatedAt: now
    });
  }

  public findDispatchedSession(
    sessionId: string
  ): { readonly meta: PmMeta; readonly record: PmDispatchedSessionRecord } | null {
    for (const meta of this.listAllMetas()) {
      if (meta.unboundAt !== null || meta.mergedIntoArchiveId) continue;
      const rec = meta.dispatchedSessions?.[sessionId];
      if (rec) {
        return { meta, record: rec };
      }
      const standingQa = this.getStandingQuickQas(meta).find((q) => q.sessionId === sessionId);
      if (standingQa) {
        return {
          meta,
          record: {
            kind: 'qa',
            title: standingQa.title,
            awaitingReport: standingQa.status !== 'done',
            dispatchedAt: standingQa.updatedAt
          }
        };
      }
      if (meta.quickQaSessionId === sessionId && meta.quickQa) {
        return {
          meta,
          record: {
            kind: 'qa',
            title: meta.quickQa.title,
            awaitingReport: meta.quickQa.status !== 'done',
            dispatchedAt: meta.quickQa.updatedAt
          }
        };
      }
    }
    return null;
  }

  public markDispatchedSessionReported(
    archiveId: string,
    sessionId: string,
    lastReportedSeq?: number
  ): void {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return;
    const existingMap = meta.dispatchedSessions ?? {};
    const cur = existingMap[sessionId];
    const now = new Date().toISOString();
    const nextRecord: PmDispatchedSessionRecord = {
      kind: cur?.kind ?? (meta.quickQaSessionId === sessionId ? 'qa' : 'desk'),
      title: cleanRealSessionTitle(cur?.title) ?? cleanRealSessionTitle(meta.quickQa?.title) ?? '任务',
      awaitingReport: false,
      ...(cur?.mutationClass ? { mutationClass: cur.mutationClass } : {}),
      ...(lastReportedSeq !== undefined
        ? { lastReportedSeq }
        : cur?.lastReportedSeq !== undefined
          ? { lastReportedSeq: cur.lastReportedSeq }
          : {}),
      ...(cur?.reportAfterUserSeq !== undefined ? { reportAfterUserSeq: cur.reportAfterUserSeq } : {}),
      ...(cur?.lastMergedCommit ? { lastMergedCommit: cur.lastMergedCommit } : {}),
      ...(cur?.lastUserDirectSeq !== undefined ? { lastUserDirectSeq: cur.lastUserDirectSeq } : {}),
      dispatchedAt: cur?.dispatchedAt ?? now
    };
    this.saveMeta({
      ...meta,
      dispatchedSessions: {
        ...existingMap,
        [sessionId]: nextRecord
      },
      updatedAt: now
    });
  }

  public recordDispatchedSessionMergedCommit(
    archiveId: string,
    sessionId: string,
    headCommit: string
  ): void {
    const cleanCommit = headCommit.trim();
    if (!cleanCommit || !sessionId) return;
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return;
    const existingMap = meta.dispatchedSessions ?? {};
    const cur = existingMap[sessionId];
    if (cur?.lastMergedCommit === cleanCommit) return;
    const now = new Date().toISOString();
    const nextRecord: PmDispatchedSessionRecord = {
      kind: cur?.kind ?? 'desk',
      title: cleanRealSessionTitle(cur?.title) ?? '任务',
      awaitingReport: cur?.awaitingReport ?? false,
      ...(cur?.mutationClass ? { mutationClass: cur.mutationClass } : {}),
      ...(cur?.lastReportedSeq !== undefined ? { lastReportedSeq: cur.lastReportedSeq } : {}),
      ...(cur?.reportAfterUserSeq !== undefined ? { reportAfterUserSeq: cur.reportAfterUserSeq } : {}),
      lastMergedCommit: cleanCommit,
      ...(cur?.lastUserDirectSeq !== undefined ? { lastUserDirectSeq: cur.lastUserDirectSeq } : {}),
      dispatchedAt: cur?.dispatchedAt ?? now
    };
    this.saveMeta({
      ...meta,
      dispatchedSessions: {
        ...existingMap,
        [sessionId]: nextRecord
      },
      updatedAt: now
    });
  }

  public markDispatchedSessionDirectFollowup(
    archiveId: string,
    sessionId: string,
    title: string,
    userSeq?: number
  ): void {
    if (!sessionId) return;
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return;
    const existingMap = meta.dispatchedSessions ?? {};
    const cur = existingMap[sessionId];
    const now = new Date().toISOString();
    const cleanSeq =
      typeof userSeq === 'number' && Number.isFinite(userSeq) && userSeq >= 0
        ? Math.trunc(userSeq)
        : cur?.lastUserDirectSeq;
    const nextRecord: PmDispatchedSessionRecord = {
      kind: cur?.kind ?? (this.isQuickQaSession(meta, sessionId) ? 'qa' : 'desk'),
      title: cleanRealSessionTitle(cur?.title) ?? cleanRealSessionTitle(title) ?? '开发任务',
      awaitingReport: true,
      ...(cur?.mutationClass ? { mutationClass: cur.mutationClass } : {}),
      ...(cur?.lastReportedSeq !== undefined ? { lastReportedSeq: cur.lastReportedSeq } : {}),
      ...(cur?.reportAfterUserSeq !== undefined ? { reportAfterUserSeq: cur.reportAfterUserSeq } : {}),
      ...(cur?.lastMergedCommit ? { lastMergedCommit: cur.lastMergedCommit } : {}),
      ...(cleanSeq !== undefined ? { lastUserDirectSeq: cleanSeq } : {}),
      dispatchedAt: now
    };
    const nextEntries = trimDispatchedSessionEntries(
      Object.entries({
        ...existingMap,
        [sessionId]: nextRecord
      })
    );
    this.saveMeta({
      ...meta,
      dispatchedSessions: Object.fromEntries(nextEntries),
      updatedAt: now
    });
  }

  /**
   * Atomically switch a read-only research session (active or historical) into a seated desk.
   * Role pointers, dispatched record and read flag are committed in one meta.json write so the
   * session can never be mounted simultaneously as both a standing QA figure and a desk, or vanish.
   */
  public promoteQuickQaToDesk(
    archiveId: string,
    sessionId: string,
    options?: {
      readonly title?: string;
      readonly reportAfterUserSeq?: number;
      readonly mutationClass?: TaskMutationClass;
      readonly silentStandby?: boolean;
    }
  ): QuickQaPromotionTransition {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const standingList = this.getStandingQuickQas(meta);
    const matchedStanding = standingList.find((item) => item.sessionId === sessionId);
    const activeQuickQa = Boolean(matchedStanding) || meta.quickQaSessionId === sessionId;
    const existingMap = meta.dispatchedSessions ?? {};
    const prev = existingMap[sessionId];
    if (!this.isQuickQaSession(meta, sessionId)) {
      throw new Error('目标会话不是当前或历史只读调研会话，无法转正');
    }

    const now = new Date().toISOString();
    const isSilentStandby = options?.silentStandby === true;
    const title = (
      cleanRealSessionTitle(options?.title) ??
      cleanRealSessionTitle(matchedStanding?.title) ??
      (meta.quickQaSessionId === sessionId ? cleanRealSessionTitle(meta.quickQa?.title) : undefined) ??
      cleanRealSessionTitle(prev?.title) ??
      '开发任务'
    ).slice(0, 120);
    const nextRecord: PmDispatchedSessionRecord = {
      kind: 'desk',
      title,
      awaitingReport: !isSilentStandby,
      ...(options?.mutationClass ? { mutationClass: options.mutationClass } : {}),
      ...(prev?.lastReportedSeq !== undefined ? { lastReportedSeq: prev.lastReportedSeq } : {}),
      ...(options?.reportAfterUserSeq !== undefined
        ? { reportAfterUserSeq: Math.max(0, Math.trunc(options.reportAfterUserSeq)) }
        : {}),
      dispatchedAt: now
    };
    const rest: [string, PmDispatchedSessionRecord][] = Object.entries(existingMap).filter(
      ([sid]) => sid !== sessionId
    );
    const nextEntries = trimDispatchedSessionEntries([[sessionId, nextRecord], ...rest]);

    const snapshot: QuickQaPromotionSnapshot = {
      quickQa: meta.quickQa,
      quickQaSessionId: meta.quickQaSessionId ?? null,
      quickQas: meta.quickQas,
      dispatchedSessions: meta.dispatchedSessions,
      sessionLifecycles: meta.sessionLifecycles,
      readCompletedSessionIds: meta.readCompletedSessionIds
    };
    const remainingQuickQas = activeQuickQa
      ? standingList.filter((item) => item.sessionId !== sessionId)
      : standingList;
    const latestRemaining = remainingQuickQas[remainingQuickQas.length - 1] ?? null;

    const promotedDispatchedIds = uniqueStrings([...(meta.dispatchedSessionIds ?? []), sessionId]);
    const prevLc = meta.sessionLifecycles?.[sessionId];
    const promotedLifecycles: Record<string, WorkspaceSessionLifecycle> = {
      ...(meta.sessionLifecycles ?? {}),
      [sessionId]: {
        ...(prevLc ?? { sessionId, dispatchedByPm: true }),
        sessionId,
        dispatchedByPm: true,
        role: 'desk',
        acknowledgedAt: isSilentStandby ? now : null,
        lastTouchedAt: now,
        ...(meta.workRound?.roundId ? { lastTouchedRoundId: meta.workRound.roundId } : {}),
        missionEnded: null,
        archivedAt: null,
        archivedBy: null
      }
    };
    const nextReadCompletedSessionIds = isSilentStandby
      ? uniqueStrings([...meta.readCompletedSessionIds, sessionId]).slice(-500)
      : meta.readCompletedSessionIds.filter((sid) => sid !== sessionId);
    const saved = this.saveMeta({
      ...meta,
      ...(activeQuickQa
        ? {
            quickQas: remainingQuickQas,
            quickQa: latestRemaining,
            quickQaSessionId: latestRemaining?.sessionId ?? null
          }
        : {}),
      dispatchedSessions: Object.fromEntries(nextEntries),
      dispatchedSessionIds: promotedDispatchedIds,
      sessionLifecycles: promotedLifecycles,
      readCompletedSessionIds: nextReadCompletedSessionIds,
      updatedAt: now
    });
    return { meta: saved, previous: snapshot, activeQuickQa };
  }

  /** Compensating rollback used when post-commit guard lifting or prompt delivery fails. */
  public rollbackQuickQaPromotion(
    archiveId: string,
    sessionId: string,
    previous: QuickQaPromotionSnapshot
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const current = meta.dispatchedSessions?.[sessionId];
    if (current && current.kind !== 'desk') {
      throw new Error('会话已不再是待回滚的工位状态，拒绝覆盖');
    }
    return this.saveMeta({
      ...meta,
      quickQa: previous.quickQa,
      quickQaSessionId: previous.quickQaSessionId,
      ...(previous.quickQas !== undefined ? { quickQas: previous.quickQas } : {}),
      dispatchedSessions: previous.dispatchedSessions,
      ...(previous.sessionLifecycles !== undefined ? { sessionLifecycles: previous.sessionLifecycles } : {}),
      readCompletedSessionIds: [...previous.readCompletedSessionIds],
      updatedAt: new Date().toISOString()
    });
  }

  public ensureDeskSeatOrders(
    archiveId: string,
    orderedSessionIds: readonly string[],
    preserveSessionIds?: ReadonlySet<string>
  ): { readonly deskSeatOrder: Record<string, number>; readonly nextDeskSeatOrder: number } {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const currentMap: Record<string, number> = { ...(meta.deskSeatOrder ?? {}) };
    let maxVal = 0;
    for (const val of Object.values(currentMap)) {
      if (typeof val === 'number' && Number.isInteger(val) && val > maxVal) {
        maxVal = val;
      }
    }
    let nextOrder = Math.max(meta.nextDeskSeatOrder ?? 1, maxVal + 1);
    let changed = false;
    for (const sid of orderedSessionIds) {
      if (!sid || sid in currentMap) continue;
      currentMap[sid] = nextOrder;
      nextOrder += 1;
      changed = true;
    }

    const keys = Object.keys(currentMap);
    if (keys.length > 500) {
      const keep = new Set<string>(orderedSessionIds);
      if (preserveSessionIds) {
        for (const sid of preserveSessionIds) keep.add(sid);
      }
      const evictable = keys
        .filter((sid) => !keep.has(sid))
        .sort((a, b) => (currentMap[a] ?? 0) - (currentMap[b] ?? 0));
      let excess = keys.length - 500;
      for (const sid of evictable) {
        if (excess <= 0) break;
        delete currentMap[sid];
        excess -= 1;
        changed = true;
      }
    }

    if (changed) {
      this.saveMeta({
        ...meta,
        deskSeatOrder: currentMap,
        nextDeskSeatOrder: nextOrder,
        updatedAt: new Date().toISOString()
      });
    }
    return { deskSeatOrder: currentMap, nextDeskSeatOrder: nextOrder };
  }

  public markSessionCompletedRead(archiveId: string, sessionId: string, completedTurn?: number): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const alreadyRead = meta.readCompletedSessionIds.includes(sessionId);
    const previousTurn = meta.readCompletedSessionTurns?.[sessionId];
    const nextTurn =
      typeof completedTurn === 'number' && Number.isFinite(completedTurn) && completedTurn >= 0
        ? Math.max(previousTurn ?? 0, Math.floor(completedTurn))
        : previousTurn;
    if (alreadyRead && nextTurn === previousTurn) return meta;
    const readCompletedSessionIds = alreadyRead
      ? meta.readCompletedSessionIds
      : [...meta.readCompletedSessionIds.slice(-499), sessionId];
    const turns = { ...(meta.readCompletedSessionTurns ?? {}) };
    if (nextTurn !== undefined) turns[sessionId] = nextTurn;
    for (const id of Object.keys(turns)) {
      if (!readCompletedSessionIds.includes(id)) delete turns[id];
    }
    return this.saveMeta({
      ...meta,
      readCompletedSessionIds,
      readCompletedSessionTurns: turns,
      updatedAt: new Date().toISOString()
    });
  }

  public clearSessionCompletedRead(archiveId: string, sessionId: string): void {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta || !meta.readCompletedSessionIds.includes(sessionId)) return;
    // A session that previously left the office (was marked read) and now starts a genuinely new
    // turn re-enters at the tail of the seated order rather than splicing into the middle.
    const nextSeatMap = meta.deskSeatOrder ? { ...meta.deskSeatOrder } : undefined;
    let nextDeskSeatOrder = meta.nextDeskSeatOrder;
    if (nextSeatMap && sessionId in nextSeatMap) {
      const maxVal = Object.values(nextSeatMap).reduce((acc, v) => (v > acc ? v : acc), 0);
      const reassigned = Math.max(meta.nextDeskSeatOrder ?? 1, maxVal + 1);
      nextSeatMap[sessionId] = reassigned;
      nextDeskSeatOrder = reassigned + 1;
    }
    const turns = { ...(meta.readCompletedSessionTurns ?? {}) };
    delete turns[sessionId];
    this.saveMeta({
      ...meta,
      readCompletedSessionIds: meta.readCompletedSessionIds.filter((id) => id !== sessionId),
      readCompletedSessionTurns: turns,
      ...(nextSeatMap ? { deskSeatOrder: nextSeatMap } : {}),
      ...(nextDeskSeatOrder !== undefined ? { nextDeskSeatOrder } : {}),
      updatedAt: new Date().toISOString()
    });
  }

  /** Persist the PM stop freeze for a session (lifted by the next dispatch/followup or a new turn). */
  public markSessionStoppedByPm(archiveId: string, sessionId: string, branch?: string | null): PmMeta | null {
    if (!sessionId) return null;
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) return null;
    const now = new Date().toISOString();
    const marker: PmStoppedSession = {
      sessionId,
      stoppedAt: now,
      ...(branch !== undefined ? { branch } : {})
    };
    const stoppedSessions = trimSessionMarkers<PmStoppedSession>(
      { ...(meta.stoppedSessions ?? {}), [sessionId]: marker },
      (entry) => entry.stoppedAt
    );
    return this.saveMeta({ ...meta, stoppedSessions, updatedAt: now });
  }

  public clearSessionStoppedByPm(archiveId: string, sessionId: string): void {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta?.stoppedSessions?.[sessionId]) return;
    const stoppedSessions = { ...meta.stoppedSessions };
    delete stoppedSessions[sessionId];
    this.saveMeta({ ...meta, stoppedSessions, updatedAt: new Date().toISOString() });
  }

  public isSessionStoppedByPm(meta: PmMeta | null | undefined, sessionId: string): boolean {
    return Boolean(meta?.stoppedSessions?.[sessionId]);
  }

  /** True when a branch belongs to a session frozen by `stop_session` (never auto-merge / GC it). */
  public isBranchFrozenByPmStop(meta: PmMeta | null | undefined, branch: string): boolean {
    if (!meta?.stoppedSessions || !branch) return false;
    return Object.values(meta.stoppedSessions).some((marker) => marker.branch === branch);
  }

  public isSessionRevoked(meta: PmMeta | null | undefined, sessionId: string): boolean {
    return Boolean(meta?.revokedSessions?.[sessionId]);
  }

  /**
   * Drop every persisted trace of a revoked desk (seat order, read state, lifecycle, dispatched record,
   * truncation/child activity, acceptance cards) and record a tombstone so `followup_desk` can never
   * silently revive it.
   */
  public revokeDispatchedSession(
    archiveId: string,
    sessionId: string,
    options?: {
      readonly branch?: string | null;
      readonly title?: string;
      /** Earlier workers of the same handoff chain whose residual traces must be dropped too. */
      readonly alsoForgetSessionIds?: readonly string[];
    }
  ): { readonly cardsRemoved: number } {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta || !sessionId) return { cardsRemoved: 0 };
    const now = new Date().toISOString();
    const branch = options?.branch ?? null;
    const forgetIds = new Set<string>([sessionId, ...(options?.alsoForgetSessionIds ?? [])]);

    const dispatchedSessions = { ...(meta.dispatchedSessions ?? {}) };
    const sessionLifecycles = { ...(meta.sessionLifecycles ?? {}) };
    const sessionTruncations = { ...(meta.sessionTruncations ?? {}) };
    const sessionChildActivities = { ...(meta.sessionChildActivities ?? {}) };
    const stoppedSessions = { ...(meta.stoppedSessions ?? {}) };
    const readCompletedSessionTurns = { ...(meta.readCompletedSessionTurns ?? {}) };
    const deskSeatOrder = { ...(meta.deskSeatOrder ?? {}) };
    for (const id of forgetIds) {
      delete dispatchedSessions[id];
      delete sessionLifecycles[id];
      delete sessionTruncations[id];
      delete sessionChildActivities[id];
      delete stoppedSessions[id];
      delete readCompletedSessionTurns[id];
      delete deskSeatOrder[id];
    }

    const readyWorktrees = meta.readyWorktrees.filter(
      (card) =>
        !(card.sourceSessionId !== undefined && forgetIds.has(card.sourceSessionId)) &&
        !(branch !== null && card.branch === branch)
    );
    const cardsRemoved = meta.readyWorktrees.length - readyWorktrees.length;

    const tombstone: PmRevokedSession = {
      sessionId,
      revokedAt: now,
      ...(branch !== null ? { branch } : {}),
      ...(options?.title ? { title: options.title } : {})
    };
    const revokedSessions = trimSessionMarkers<PmRevokedSession>(
      { ...(meta.revokedSessions ?? {}), [sessionId]: tombstone },
      (entry) => entry.revokedAt
    );

    this.saveMeta({
      ...meta,
      dispatchedSessions,
      dispatchedSessionIds: (meta.dispatchedSessionIds ?? []).filter((id) => !forgetIds.has(id)),
      sessionLifecycles,
      sessionTruncations,
      sessionChildActivities,
      stoppedSessions,
      revokedSessions,
      readyWorktrees,
      readCompletedSessionIds: meta.readCompletedSessionIds.filter((id) => !forgetIds.has(id)),
      readCompletedSessionTurns,
      deskSeatOrder,
      updatedAt: now
    });
    return { cardsRemoved };
  }

  public getTaskDispatchLedgerEntry(archiveId: string, fingerprint: string): TaskDispatchLedgerEntry | null {
    const meta = this.getMetaByArchiveId(archiveId);
    return meta?.taskDispatchLedger?.[fingerprint] ?? null;
  }

  /** Append one dispatch attempt to the task ledger (creating the fingerprint entry on first dispatch). */
  public recordTaskDispatchAttempt(
    archiveId: string,
    input: {
      readonly fingerprint: string;
      readonly title: string;
      readonly mutationClass?: TaskMutationClass;
      readonly sessionId: string;
      readonly branch?: string;
      readonly artifactPaths?: readonly string[];
      readonly redispatchOf?: string;
      readonly redispatchReason?: string;
    }
  ): void {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta || !input.fingerprint || !input.sessionId) return;
    const now = new Date().toISOString();
    const ledger = { ...(meta.taskDispatchLedger ?? {}) };
    const prev = ledger[input.fingerprint];
    const isRedispatch = Boolean(prev && prev.attempts.length > 0);
    const attempt: TaskDispatchAttempt = {
      sessionId: input.sessionId,
      dispatchedAt: now,
      outcome: 'running',
      ...(input.branch ? { branch: input.branch } : {}),
      ...(input.artifactPaths && input.artifactPaths.length > 0
        ? { artifactPaths: [...input.artifactPaths].slice(0, 10) }
        : {}),
      ...(isRedispatch && input.redispatchOf ? { redispatchOf: input.redispatchOf } : {}),
      ...(isRedispatch && input.redispatchReason ? { redispatchReason: input.redispatchReason.slice(0, 400) } : {})
    };
    const mutationClass = prev?.mutationClass ?? input.mutationClass;
    ledger[input.fingerprint] = {
      fingerprint: input.fingerprint,
      title: (prev?.title ?? input.title).slice(0, 120),
      ...(mutationClass ? { mutationClass } : {}),
      attempts: [...(prev?.attempts ?? []), attempt].slice(-MAX_TASK_LEDGER_ATTEMPTS),
      redispatchCount: (prev?.redispatchCount ?? 0) + (isRedispatch ? 1 : 0)
    };
    this.saveMeta({ ...meta, taskDispatchLedger: trimTaskLedger(ledger), updatedAt: now });
  }

  private mutateTaskAttempt(
    archiveId: string,
    sessionId: string,
    mutate: (attempt: TaskDispatchAttempt) => TaskDispatchAttempt | null
  ): boolean {
    const meta = this.getMetaByArchiveId(archiveId);
    const ledger = meta?.taskDispatchLedger;
    if (!meta || !ledger || !sessionId) return false;
    let changed = false;
    const next: Record<string, TaskDispatchLedgerEntry> = {};
    for (const [fingerprint, entry] of Object.entries(ledger)) {
      const idx = entry.attempts.findIndex((attempt) => attempt.sessionId === sessionId);
      if (idx < 0) {
        next[fingerprint] = entry;
        continue;
      }
      const current = entry.attempts[idx];
      if (!current) {
        next[fingerprint] = entry;
        continue;
      }
      const mutated = mutate(current);
      if (!mutated) {
        next[fingerprint] = entry;
        continue;
      }
      const attempts = [...entry.attempts];
      attempts[idx] = mutated;
      next[fingerprint] = { ...entry, attempts };
      changed = true;
    }
    if (changed) {
      this.saveMeta({ ...meta, taskDispatchLedger: next, updatedAt: new Date().toISOString() });
    }
    return changed;
  }

  /** Record a failure notification as a signal only (never a failure verdict on its own). */
  public recordTaskAttemptFailureSignal(
    archiveId: string,
    sessionId: string,
    reason: string,
    failureClass: TaskFailureClass
  ): void {
    const clean = reason.trim().slice(0, 400);
    if (!clean) return;
    this.mutateTaskAttempt(archiveId, sessionId, (attempt) => ({
      ...attempt,
      failureReason: clean,
      failureClass
    }));
  }

  public recordTaskAttemptSettled(
    archiveId: string,
    sessionId: string,
    input: {
      readonly outcome: TaskDispatchAttemptOutcome;
      readonly branch?: string;
      readonly artifactPaths?: readonly string[];
    }
  ): void {
    const now = new Date().toISOString();
    this.mutateTaskAttempt(archiveId, sessionId, (attempt) => {
      const artifactPaths = [
        ...new Set([...(attempt.artifactPaths ?? []), ...(input.artifactPaths ?? [])])
      ].slice(0, 10);
      return {
        ...attempt,
        outcome: input.outcome,
        endedAt: now,
        ...(input.branch ? { branch: input.branch } : {}),
        ...(artifactPaths.length > 0 ? { artifactPaths } : {})
      };
    });
  }

  /** Mark an attempt as explicitly revoked by PM (a human decision: never self-healable). */
  public recordTaskAttemptRevoked(archiveId: string, sessionId: string): void {
    const now = new Date().toISOString();
    this.mutateTaskAttempt(archiveId, sessionId, (attempt) => ({
      ...attempt,
      outcome: 'failed',
      endedAt: now,
      failureReason: '已由 PM 撤销（revoke_desk）',
      failureClass: 'not_self_healable'
    }));
  }

  private readTimelineFromDisk(archiveId: string): PmHistorySegment[] {
    const histDir = path.join(this.findArchiveDir(archiveId), 'history');
    const indexFile = path.join(histDir, 'segments.json');
    if (!fs.existsSync(indexFile)) return [];
    try {
      const ids = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as unknown;
      if (!Array.isArray(ids)) return [];
      const segments: PmHistorySegment[] = [];
      for (const segId of ids) {
        if (typeof segId !== 'string') continue;
        const segPath = path.join(histDir, `${segId}.json`);
        if (!fs.existsSync(segPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(segPath, 'utf8')) as unknown;
        segments.push(assertValidContract(PmHistorySegmentSchema, parsed, `PmHistorySegment(${segId})`));
      }
      return segments;
    } catch {
      return [];
    }
  }

  public readTimeline(archiveId: string, workspaceName: string): PmHistorySegment[] {
    this.ensureCacheFresh();
    const cached = this.timelineCache.get(archiveId);
    if (cached) return cached;
    const histDir = path.join(this.findArchiveDir(archiveId), 'history');
    const indexFile = path.join(histDir, 'segments.json');
    if (!fs.existsSync(indexFile)) {
      const now = new Date();
      const initial: PmHistorySegment = {
        id: `seg-${now.getTime()}`,
        dateLabel: formatDateLabel(now),
        title: '今日工作流',
        createdAt: now.toISOString(),
        messages: [
          {
            id: `msg-welcome-${now.getTime()}`,
            role: 'ai',
            text: `已就绪，我是 ${workspaceName} 的项目经理。直接发需求或问题，我会按工作连续性调度工位或桌旁简单问答。`,
            timestamp: now.toISOString()
          }
        ]
      };
      this.writeTimeline(archiveId, [initial]);
      this.timelineCache.set(archiveId, [initial]);
      return [initial];
    }
    try {
      const ids = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as string[];
      const segments: PmHistorySegment[] = [];
      for (const segId of ids) {
        const segPath = path.join(histDir, `${segId}.json`);
        if (!fs.existsSync(segPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(segPath, 'utf8')) as unknown;
        segments.push(assertValidContract(PmHistorySegmentSchema, parsed, `PmHistorySegment(${segId})`));
      }
      if (segments.length > 0) {
        this.timelineCache.set(archiveId, segments);
        return segments;
      }
    } catch {
      // Fallback to fresh segment below
    }
    const now = new Date();
    const fallback: PmHistorySegment = {
      id: `seg-${now.getTime()}`,
      dateLabel: formatDateLabel(now),
      title: '今日工作流',
      createdAt: now.toISOString(),
      messages: []
    };
    this.writeTimeline(archiveId, [fallback]);
    this.timelineCache.set(archiveId, [fallback]);
    return [fallback];
  }

  public writeTimeline(archiveId: string, segments: PmHistorySegment[]): void {
    const histDir = path.join(this.findArchiveDir(archiveId), 'history');
    fs.mkdirSync(histDir, { recursive: true });
    const ids: string[] = [];
    for (const seg of segments) {
      const validated = assertValidContract(PmHistorySegmentSchema, seg, `PmHistorySegment(${seg.id})`);
      ids.push(validated.id);
      this.writeFileAtomic(
        path.join(histDir, `${validated.id}.json`),
        JSON.stringify(validated, null, 2)
      );
    }
    this.writeFileAtomic(path.join(histDir, 'segments.json'), JSON.stringify(ids, null, 2));
    this.invalidateReadCaches();
  }

  private writeSingleTimelineSegment(
    archiveId: string,
    segments: PmHistorySegment[],
    activeSegment: PmHistorySegment,
    updateIndex: boolean
  ): void {
    const histDir = path.join(this.findArchiveDir(archiveId), 'history');
    fs.mkdirSync(histDir, { recursive: true });
    const validated = assertValidContract(
      PmHistorySegmentSchema,
      activeSegment,
      `PmHistorySegment(${activeSegment.id})`
    );
    this.writeFileAtomic(
      path.join(histDir, `${validated.id}.json`),
      JSON.stringify(validated, null, 2)
    );
    const indexPath = path.join(histDir, 'segments.json');
    if (updateIndex || !fs.existsSync(indexPath)) {
      const ids = segments.map((s) => s.id);
      this.writeFileAtomic(indexPath, JSON.stringify(ids, null, 2));
    }
    this.timelineCache.set(archiveId, segments);
    this.bumpSharedEpochKeepingSelfFresh();
  }

  private segmentSnapshotPath(archiveId: string, segId: string): string {
    return path.join(this.findArchiveDir(archiveId), 'history', `${segId}.messages.json`);
  }

  private writeSegmentSnapshot(
    archiveId: string,
    segment: PmHistorySegment,
    messages: readonly PmSegmentSnapshotMessage[],
    nowIso: string
  ): PmSegmentSnapshotMeta {
    const bounded = buildBoundedSegmentSnapshot({ messages });
    const first = bounded.messages[0];
    const last = bounded.messages[bounded.messages.length - 1];
    const snapshot = assertValidContract(
      PmSegmentSnapshotSchema,
      {
        schemaVersion: 1,
        segId: segment.id,
        ...(segment.pmSessionId ? { sourceSessionId: segment.pmSessionId } : {}),
        ...(segment.rolloverReason ? { rolloverReason: segment.rolloverReason } : {}),
        snapshotCreatedAt: nowIso,
        originalMessageCount: bounded.originalMessageCount,
        messageCount: bounded.messages.length,
        truncatedCount: bounded.truncatedCount,
        byteSize: bounded.byteSize,
        byteCap: bounded.byteCap,
        messages: bounded.messages
      },
      `PmSegmentSnapshot(${segment.id})`
    );
    const histDir = path.join(this.findArchiveDir(archiveId), 'history');
    fs.mkdirSync(histDir, { recursive: true });
    this.writeFileAtomic(this.segmentSnapshotPath(archiveId, segment.id), JSON.stringify(snapshot, null, 2));
    return {
      capturedAt: nowIso,
      startedAt: first?.ts ?? nowIso,
      endedAt: last?.ts ?? nowIso,
      ...(segment.pmSessionId ? { sourceSessionId: segment.pmSessionId } : {}),
      messageCount: bounded.messages.length,
      originalMessageCount: bounded.originalMessageCount,
      truncatedCount: bounded.truncatedCount,
      byteSize: bounded.byteSize,
      byteCap: bounded.byteCap
    };
  }

  /**
   * Single on-demand read of one segment's static conversation snapshot.
   * Returns null for unsafe ids, missing files and files that fail contract validation.
   */
  public readSegmentSnapshot(archiveId: string, segId: string): PmSegmentSnapshot | null {
    if (!SEGMENT_ID_FILE_PATTERN.test(segId)) return null;
    const snapshotPath = this.segmentSnapshotPath(archiveId, segId);
    if (!fs.existsSync(snapshotPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as unknown;
      return assertValidContract(PmSegmentSnapshotSchema, parsed, `PmSegmentSnapshot(${segId})`);
    } catch {
      return null;
    }
  }

  private classifySegmentForCleanup(
    archiveId: string,
    segment: PmHistorySegment
  ): { readonly reason: PmSegmentCleanupReason; readonly detail: string } | null {
    if (segment.snapshot || fs.existsSync(this.segmentSnapshotPath(archiveId, segment.id))) return null;
    if (
      ACTION_PSEUDO_CUT_TITLES.includes(segment.title) ||
      (segment.rolloverReason !== undefined && ACTION_PSEUDO_CUT_REASONS.includes(segment.rolloverReason))
    ) {
      return {
        reason: 'action-pseudo-cut',
        detail: `动作伪切段（标题「${segment.title}」；换段原因「${segment.rolloverReason ?? '无'}」），非真实会话轮换产生且无静态快照`
      };
    }
    if (segment.id.startsWith(LEGACY_SEGMENT_ID_PREFIX) && segment.messages.length === 0) {
      return {
        reason: 'legacy-shell',
        detail: '存量迁移生成的 seg-legacy-* 空壳分段（messages 为空且无静态快照）'
      };
    }
    if (!segment.pmSessionId && segment.messages.length === 0) {
      return {
        reason: 'no-session-empty',
        detail: '无关联真实 PM 会话 ID 且 messages 为空'
      };
    }
    return null;
  }

  /**
   * Physically removes empty shells and action-driven pseudo-cut segments from one archive.
   * The pending-delete manifest is persisted to `history/cleanup-reports/` BEFORE any file is
   * removed; returns null when there is nothing to delete (no report is written then).
   */
  public purgeEmptyShellSegments(
    archiveId: string,
    nowIso = new Date().toISOString()
  ): PmSegmentCleanupReport | null {
    const segments = this.readTimelineFromDisk(archiveId);
    if (segments.length <= 1) return null;
    const activeIndex = segments.length - 1;
    const histDir = path.join(this.findArchiveDir(archiveId), 'history');
    const kept: PmHistorySegment[] = [];
    const deletions: {
      readonly segment: PmHistorySegment;
      readonly item: PmSegmentCleanupItem;
      readonly order: number;
    }[] = [];

    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      const verdict = i === activeIndex ? null : this.classifySegmentForCleanup(archiveId, segment);
      if (!verdict) {
        kept.push(segment);
        continue;
      }
      const segmentPath = path.join(histDir, `${segment.id}.json`);
      const snapshotPath = this.segmentSnapshotPath(archiveId, segment.id);
      deletions.push({
        segment,
        order: i,
        item: {
          segId: segment.id,
          reason: verdict.reason,
          detail: verdict.detail,
          title: segment.title,
          createdAt: segment.createdAt,
          ...(segment.pmSessionId ? { pmSessionId: segment.pmSessionId } : {}),
          files: fs.existsSync(snapshotPath) ? [segmentPath, snapshotPath] : [segmentPath]
        }
      });
    }
    if (deletions.length === 0) return null;

    // Hand the handover summary of a deleted pseudo-cut segment back to its nearest kept predecessor.
    const isPseudoReason = (reason?: string): boolean =>
      reason !== undefined && ACTION_PSEUDO_CUT_REASONS.includes(reason);
    const rankOf = (segment: PmHistorySegment, order: number): number =>
      (isPseudoReason(segment.rolloverReason) ? 0 : 100_000) + order;
    const keptIds = new Set(kept.map((segment) => segment.id));
    const chosenByTarget = new Map<string, { readonly item: PmSegmentCleanupItem; readonly rank: number }>();
    let lastKept: PmHistorySegment | null = null;
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      if (keptIds.has(segment.id)) {
        lastKept = segment;
        continue;
      }
      const deletion = deletions.find((entry) => entry.segment.id === segment.id);
      const summary = segment.summary?.trim();
      if (!deletion || deletion.item.reason !== 'action-pseudo-cut' || !lastKept || !summary) continue;
      if (lastKept.summary?.trim() && !isPseudoReason(lastKept.rolloverReason)) continue;
      const rank = rankOf(segment, i);
      const chosen = chosenByTarget.get(lastKept.id);
      if (chosen && chosen.rank >= rank) continue;
      lastKept.summary = summary;
      if (segment.rolloverReason) lastKept.rolloverReason = segment.rolloverReason;
      chosenByTarget.set(lastKept.id, { item: deletion.item, rank });
    }
    for (const [targetId, chosen] of chosenByTarget) chosen.item.summaryBackfilledTo = targetId;

    const report = assertValidContract(
      PmSegmentCleanupReportSchema,
      {
        schemaVersion: 1,
        archiveId,
        createdAt: nowIso,
        inspectedCount: segments.length,
        deletedCount: deletions.length,
        items: deletions.map((entry) => entry.item)
      },
      `PmSegmentCleanupReport(${archiveId})`
    );
    const reportDir = path.join(histDir, 'cleanup-reports');
    fs.mkdirSync(reportDir, { recursive: true });
    this.writeFileAtomic(
      path.join(reportDir, `segment-cleanup-${nowIso.replace(/[:.]/g, '-')}.json`),
      JSON.stringify(report, null, 2)
    );

    for (const entry of deletions) {
      for (const file of entry.item.files) fs.rmSync(file, { force: true });
    }
    this.writeTimeline(archiveId, kept);
    return report;
  }

  public appendPmMessage(
    archiveId: string,
    workspaceName: string,
    message: ChatMessage
  ): PmHistorySegment[] {
    const segments = this.readTimeline(archiveId, workspaceName);
    const now = new Date();
    const current = segments[segments.length - 1];
    if (!current) return segments;
    // Action log only: this never opens a segment; only a real rotation (`commitPmRotation`) does.
    current.messages = boundActiveSegmentLog([
      ...current.messages,
      {
        ...message,
        id: message.id ?? `msg-${now.getTime()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: message.timestamp ?? now.toISOString()
      }
    ]);
    this.writeSingleTimelineSegment(archiveId, segments, current, false);
    return segments;
  }

  public upsertSessionTruncation(
    archiveId: string,
    sessionId: string,
    state: OutputTruncationState
  ): PmMeta | null {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta || !sessionId) return null;
    const prevMap = meta.sessionTruncations ?? {};
    const nextEntries = Object.entries({
      ...prevMap,
      [sessionId]: state
    })
      .sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt))
      .slice(0, 80);
    return this.saveMeta({
      ...meta,
      sessionTruncations: Object.fromEntries(nextEntries),
      updatedAt: new Date().toISOString()
    });
  }

  public clearSessionTruncation(archiveId: string, sessionId: string): PmMeta | null {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta || !sessionId || !meta.sessionTruncations || !(sessionId in meta.sessionTruncations)) {
      return meta;
    }
    const nextMap = { ...meta.sessionTruncations };
    delete nextMap[sessionId];
    return this.saveMeta({
      ...meta,
      sessionTruncations: nextMap,
      updatedAt: new Date().toISOString()
    });
  }

  public upsertSessionChildActivity(
    archiveId: string,
    sessionId: string,
    state: SessionChildActivity
  ): PmMeta | null {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta || !sessionId) return null;
    const prevMap = meta.sessionChildActivities ?? {};
    const nextEntries = Object.entries({
      ...prevMap,
      [sessionId]: state
    })
      .sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt))
      .slice(0, 80);
    return this.saveMeta({
      ...meta,
      sessionChildActivities: Object.fromEntries(nextEntries),
      updatedAt: new Date().toISOString()
    });
  }

  public clearSessionChildActivity(archiveId: string, sessionId: string): PmMeta | null {
    const meta = this.getMetaByArchiveId(archiveId);
    if (
      !meta ||
      !sessionId ||
      !meta.sessionChildActivities ||
      !(sessionId in meta.sessionChildActivities)
    ) {
      return meta;
    }
    const nextMap = { ...meta.sessionChildActivities };
    delete nextMap[sessionId];
    return this.saveMeta({
      ...meta,
      sessionChildActivities: nextMap,
      updatedAt: new Date().toISOString()
    });
  }
}
