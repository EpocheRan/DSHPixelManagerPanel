import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PmHistorySegmentSchema,
  PmMetaSchema,
  PmPreferenceOverridesSchema,
  PmPreferencesSchema,
  type ChatMessage,
  type PendingNoteTarget,
  type PmDispatchedSessionRecord,
  type PmHistorySegment,
  type PmMeta,
  type PmPendingNote,
  type PmPreferenceOverrides,
  type PmPreferences,
  type QuickQaSession,
  type RepoSourceRef,
  type TaskModelPreference,
  type UnboundArchiveSummary,
  type WorktreeAcceptanceCard
} from '../contracts/office-panel.schema.js';
import { assertValidContract } from '../contracts/validator.js';

export const DEFAULT_GLOBAL_PREFERENCES: PmPreferences = {
  isolation: 'worktree',
  mergePolicy: 'confirm',
  contextPolicy: 'auto',
  archivePolicy: 'on_read',
  reportStyle: 'urgent',
  pmRollover: 'day_and_ctx',
  taskModel: { mode: 'follow_pm' }
};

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
  readonly dispatchedSessions: PmMeta['dispatchedSessions'];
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

const GIT_ANCHOR_CACHE = new Map<
  string,
  { readonly at: number; readonly value: { gitRemoteUrl: string | null; repoRootCommit: string | null } }
>();
const GIT_ANCHOR_REFRESH_INFLIGHT = new Set<string>();
const GIT_ANCHOR_TTL_MS = 10 * 60 * 1000;

function runGitAnchorAsync(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true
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
  const runGit = (args: string[]): string | null => {
    try {
      const out = execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      return out || null;
    } catch {
      return null;
    }
  };
  const gitRemoteUrl = runGit(['config', '--get', 'remote.origin.url']);
  const rootRaw = runGit(['rev-list', '--max-parents=0', 'HEAD']);
  const repoRootCommit = rootRaw ? rootRaw.split(/\r?\n/)[0]?.trim() ?? null : null;
  const value = { gitRemoteUrl, repoRootCommit };
  GIT_ANCHOR_CACHE.set(cacheKey, { at: Date.now(), value });
  return value;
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

function formatDateLabel(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${m}/${day}`;
}

export class PmStore {
  public readonly rootDir: string;
  public readonly projectsDir: string;
  private readonly globalPrefsFile: string;

  constructor(dshHome?: string) {
    const resolvedHome = dshHome ?? process.env['DSH_HOME'] ?? path.join(os.homedir(), '.dsh');
    this.rootDir = path.join(resolvedHome, 'plugins', 'pixel-pm');
    this.projectsDir = path.join(this.rootDir, 'projects');
    this.globalPrefsFile = path.join(this.rootDir, 'global-preferences.json');
    fs.mkdirSync(this.projectsDir, { recursive: true });
  }

  public getGlobalPreferences(): PmPreferences {
    if (!fs.existsSync(this.globalPrefsFile)) {
      return { ...DEFAULT_GLOBAL_PREFERENCES, taskModel: { ...DEFAULT_GLOBAL_PREFERENCES.taskModel } };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.globalPrefsFile, 'utf8')) as unknown;
      const raw = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? { ...(parsed as Record<string, unknown>) }
        : {};
      const migratedTaskModel = sanitizeTaskModelPreference(raw['taskModel']) ?? { mode: 'follow_pm' as const };
      return assertValidContract(
        PmPreferencesSchema,
        { ...DEFAULT_GLOBAL_PREFERENCES, ...raw, taskModel: migratedTaskModel },
        'GlobalPreferences'
      );
    } catch {
      return { ...DEFAULT_GLOBAL_PREFERENCES, taskModel: { ...DEFAULT_GLOBAL_PREFERENCES.taskModel } };
    }
  }

  public saveGlobalPreferences(prefs: PmPreferences): PmPreferences {
    const validated = assertValidContract(PmPreferencesSchema, prefs, 'GlobalPreferences');
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.writeFileSync(this.globalPrefsFile, JSON.stringify(validated, null, 2), 'utf8');
    return validated;
  }

  public listAllMetas(): PmMeta[] {
    if (!fs.existsSync(this.projectsDir)) return [];
    const dirs = fs.readdirSync(this.projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    const metas: PmMeta[] = [];
    for (const d of dirs) {
      const metaPath = path.join(this.projectsDir, d.name, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as unknown;
        metas.push(assertValidContract(PmMetaSchema, raw, `PmMeta(${d.name})`));
      } catch {
        // Ignore corrupted directory rather than crashing host
      }
    }
    return metas;
  }

  public findArchiveDir(archiveId: string): string {
    return path.join(this.projectsDir, archiveId);
  }

  public getMetaByArchiveId(archiveId: string): PmMeta | null {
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

  public saveMeta(meta: PmMeta): PmMeta {
    const validated = assertValidContract(PmMetaSchema, meta, `PmMeta(${meta.archiveId})`);
    const dir = this.findArchiveDir(validated.archiveId);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'meta.json');
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      // Write-then-rename so a crash can never leave a truncated meta.json that silently drops the archive.
      fs.writeFileSync(temp, JSON.stringify(validated, null, 2), 'utf8');
      fs.renameSync(temp, target);
    } catch (err) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
    return validated;
  }

  public findMetaByWorkspaceId(workspaceId: string): PmMeta | null {
    return this.listAllMetas().find((m) => m.workspaceId === workspaceId && m.unboundAt === null) ?? null;
  }

  public listUnboundArchives(forWorkspace?: WorkspaceDescriptor): UnboundArchiveSummary[] {
    const unbound = this.listAllMetas().filter((m) => m.unboundAt !== null);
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
          updatedAt: now
        });
      }
    }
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
    } else {
      const archiveId = `${sanitizeSlug(ws.name)}--${shortHash(
        `${ws.workspaceId}:${ws.path}:${anchors.repoRootCommit ?? ''}`
      )}`;
      const dir = this.findArchiveDir(archiveId);
      fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
      meta = this.saveMeta({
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

    const dir = this.findArchiveDir(meta.archiveId);
    fs.mkdirSync(path.join(dir, 'history'), { recursive: true });

    const projectFilePath = path.join(dir, 'project.md');
    if (!fs.existsSync(projectFilePath)) {
      fs.writeFileSync(projectFilePath, defaultProjectMarkdown(ws), 'utf8');
    }
    const memoryFilePath = path.join(dir, 'memory.md');
    if (!fs.existsSync(memoryFilePath)) {
      fs.writeFileSync(memoryFilePath, defaultMemoryMarkdown(ws), 'utf8');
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
    const now = new Date().toISOString();
    const current = this.findMetaByWorkspaceId(ws.workspaceId);
    if (current && current.archiveId !== archiveId) {
      this.saveMeta({
        ...current,
        workspaceId: null,
        unboundAt: now,
        updatedAt: now
      });
    }
    const anchors = readGitAnchor(ws.path);
    this.saveMeta({
      ...target,
      workspaceId: ws.workspaceId,
      workspaceName: ws.name,
      lastPath: ws.path,
      gitRemoteUrl: anchors.gitRemoteUrl ?? target.gitRemoteUrl,
      repoRootCommit: anchors.repoRootCommit ?? target.repoRootCommit,
      unboundAt: null,
      updatedAt: now
    });
    return this.ensureProjectArchive(ws);
  }

  public readManagedFile(archiveId: string, fileName: 'project.md' | 'memory.md'): string {
    const filePath = path.join(this.findArchiveDir(archiveId), fileName);
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8');
  }

  public writeManagedFile(archiveId: string, fileName: 'project.md' | 'memory.md', content: string): string {
    const dir = this.findArchiveDir(archiveId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, fileName), content, 'utf8');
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
    const prefPath = path.join(this.findArchiveDir(archiveId), 'preferences.json');
    if (!fs.existsSync(prefPath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(prefPath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const raw = { ...(parsed as Record<string, unknown>) };
      if ('taskModel' in raw) {
        const sanitized = sanitizeTaskModelPreference(raw['taskModel']);
        if (sanitized) raw['taskModel'] = sanitized;
        else delete raw['taskModel'];
      }
      return assertValidContract(PmPreferenceOverridesSchema, raw, `PmPrefOverrides(${archiveId})`);
    } catch {
      return {};
    }
  }

  public writePrefOverrides(archiveId: string, overrides: PmPreferenceOverrides): PmPreferenceOverrides {
    const validated = assertValidContract(PmPreferenceOverridesSchema, overrides, `PmPrefOverrides(${archiveId})`);
    const dir = this.findArchiveDir(archiveId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'preferences.json'), JSON.stringify(validated, null, 2), 'utf8');
    return validated;
  }

  public resolveEffectivePreferences(archiveId: string): PmPreferences {
    const globalPrefs = this.getGlobalPreferences();
    const overrides = this.readPrefOverrides(archiveId);
    return { ...globalPrefs, ...overrides };
  }

  public scanRepoSources(workspacePath: string, meta: PmMeta): RepoSourceRef[] {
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

  public setQuickQa(archiveId: string, quickQa: QuickQaSession | null): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    return this.saveMeta({
      ...meta,
      quickQa,
      updatedAt: new Date().toISOString()
    });
  }

  public setPmSessionId(archiveId: string, sessionId: string | null, modelLabel?: string | null): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    return this.saveMeta({
      ...meta,
      pmSessionId: sessionId,
      ...(modelLabel !== undefined ? { pmModelLabel: modelLabel } : {}),
      updatedAt: new Date().toISOString()
    });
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
    return this.listAllMetas().find((m) => m.pmSessionId === sessionId) ?? null;
  }

  public findMetaByQuickQaSessionId(sessionId: string): PmMeta | null {
    return this.listAllMetas().find((m) => m.quickQaSessionId === sessionId) ?? null;
  }

  public trackDispatchedSession(
    archiveId: string,
    sessionId: string,
    kind: 'qa' | 'desk',
    title: string
  ): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const existingMap = meta.dispatchedSessions ?? {};
    const prev = existingMap[sessionId];
    const now = new Date().toISOString();
    const nextEntries = Object.entries({
      ...existingMap,
      [sessionId]: {
        kind,
        title: title.slice(0, 120) || (kind === 'qa' ? '只读调研' : '开发任务'),
        awaitingReport: true,
        ...(prev?.lastReportedSeq !== undefined ? { lastReportedSeq: prev.lastReportedSeq } : {}),
        ...(prev?.reportAfterUserSeq !== undefined
          ? { reportAfterUserSeq: prev.reportAfterUserSeq }
          : {}),
        dispatchedAt: now
      }
    })
      .sort((a, b) => b[1].dispatchedAt.localeCompare(a[1].dispatchedAt))
      .slice(0, 50);
    return this.saveMeta({
      ...meta,
      dispatchedSessions: Object.fromEntries(nextEntries),
      updatedAt: now
    });
  }

  public findDispatchedSession(
    sessionId: string
  ): { readonly meta: PmMeta; readonly record: PmDispatchedSessionRecord } | null {
    for (const meta of this.listAllMetas()) {
      const rec = meta.dispatchedSessions?.[sessionId];
      if (rec) {
        return { meta, record: rec };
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
      title: cur?.title ?? meta.quickQa?.title ?? '任务',
      awaitingReport: false,
      ...(lastReportedSeq !== undefined
        ? { lastReportedSeq }
        : cur?.lastReportedSeq !== undefined
          ? { lastReportedSeq: cur.lastReportedSeq }
          : {}),
      ...(cur?.reportAfterUserSeq !== undefined ? { reportAfterUserSeq: cur.reportAfterUserSeq } : {}),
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
    }
  ): QuickQaPromotionTransition {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    const activeQuickQa = meta.quickQaSessionId === sessionId;
    const existingMap = meta.dispatchedSessions ?? {};
    const prev = existingMap[sessionId];
    if (!activeQuickQa && prev?.kind !== 'qa') {
      throw new Error('目标会话不是当前或历史只读调研会话，无法转正');
    }

    const now = new Date().toISOString();
    const title = (
      options?.title?.trim() ||
      (activeQuickQa ? meta.quickQa?.title?.trim() : '') ||
      prev?.title?.trim() ||
      '开发任务'
    ).slice(0, 120);
    const nextRecord: PmDispatchedSessionRecord = {
      kind: 'desk',
      title,
      awaitingReport: true,
      ...(prev?.lastReportedSeq !== undefined ? { lastReportedSeq: prev.lastReportedSeq } : {}),
      ...(options?.reportAfterUserSeq !== undefined
        ? { reportAfterUserSeq: Math.max(0, Math.trunc(options.reportAfterUserSeq)) }
        : {}),
      dispatchedAt: now
    };
    const rest: [string, PmDispatchedSessionRecord][] = Object.entries(existingMap)
      .filter(([sid]) => sid !== sessionId)
      .sort((a, b) => b[1].dispatchedAt.localeCompare(a[1].dispatchedAt));
    const ordered: [string, PmDispatchedSessionRecord][] = [];
    ordered.push([sessionId, nextRecord], ...rest);
    const nextEntries = ordered.slice(0, 50);

    const snapshot: QuickQaPromotionSnapshot = {
      quickQa: meta.quickQa,
      quickQaSessionId: meta.quickQaSessionId ?? null,
      dispatchedSessions: meta.dispatchedSessions,
      readCompletedSessionIds: meta.readCompletedSessionIds
    };
    const saved = this.saveMeta({
      ...meta,
      ...(activeQuickQa ? { quickQa: null, quickQaSessionId: null } : {}),
      dispatchedSessions: Object.fromEntries(nextEntries),
      readCompletedSessionIds: meta.readCompletedSessionIds.filter((sid) => sid !== sessionId),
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
      dispatchedSessions: previous.dispatchedSessions,
      readCompletedSessionIds: [...previous.readCompletedSessionIds],
      updatedAt: new Date().toISOString()
    });
  }

  public markSessionCompletedRead(archiveId: string, sessionId: string): PmMeta {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta) throw new Error(`Archive not found: ${archiveId}`);
    if (meta.readCompletedSessionIds.includes(sessionId)) return meta;
    return this.saveMeta({
      ...meta,
      readCompletedSessionIds: [...meta.readCompletedSessionIds.slice(-100), sessionId],
      updatedAt: new Date().toISOString()
    });
  }

  public clearSessionCompletedRead(archiveId: string, sessionId: string): void {
    const meta = this.getMetaByArchiveId(archiveId);
    if (!meta || !meta.readCompletedSessionIds.includes(sessionId)) return;
    this.saveMeta({
      ...meta,
      readCompletedSessionIds: meta.readCompletedSessionIds.filter((id) => id !== sessionId),
      updatedAt: new Date().toISOString()
    });
  }

  public readTimeline(archiveId: string, workspaceName: string): PmHistorySegment[] {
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
      if (segments.length > 0) return segments;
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
    return [fallback];
  }

  public writeTimeline(archiveId: string, segments: PmHistorySegment[]): void {
    const histDir = path.join(this.findArchiveDir(archiveId), 'history');
    fs.mkdirSync(histDir, { recursive: true });
    const ids: string[] = [];
    for (const seg of segments) {
      const validated = assertValidContract(PmHistorySegmentSchema, seg, `PmHistorySegment(${seg.id})`);
      ids.push(validated.id);
      fs.writeFileSync(path.join(histDir, `${validated.id}.json`), JSON.stringify(validated, null, 2), 'utf8');
    }
    fs.writeFileSync(path.join(histDir, 'segments.json'), JSON.stringify(ids, null, 2), 'utf8');
  }

  public appendPmMessage(
    archiveId: string,
    workspaceName: string,
    message: ChatMessage,
    rolloverPolicy: PmPreferences['pmRollover'] = 'day_and_ctx'
  ): PmHistorySegment[] {
    const segments = this.readTimeline(archiveId, workspaceName);
    const now = new Date();
    const todayLabel = formatDateLabel(now);
    const current = segments[segments.length - 1];

    const charCount = current
      ? current.messages.reduce((sum, m) => sum + m.text.length, 0)
      : 0;
    const needDayRollover =
      rolloverPolicy === 'day_and_ctx' &&
      current !== undefined &&
      current.dateLabel !== todayLabel &&
      current.messages.length >= 4;
    const needCtxRollover = current !== undefined && (current.messages.length >= 36 || charCount >= 22000);

    if (!current || needDayRollover || needCtxRollover) {
      const summary = current
        ? current.messages
            .filter((m) => m.role === 'user' || m.role === 'ai')
            .slice(-4)
            .map((m) => `${m.role === 'user' ? '需求' : '结论'}：${m.text.slice(0, 64)}`)
            .join('；')
        : undefined;
      const nextSeg: PmHistorySegment = {
        id: `seg-${now.getTime()}`,
        dateLabel: todayLabel,
        title: needDayRollover ? `${todayLabel} 新时段` : '后台衔接新段',
        summary: summary || '前文已自动归档并保留上下文要点。',
        rolloverReason: needDayRollover ? '跨天自动轻装衔接' : '对话较长，后台自动轻装衔接',
        createdAt: now.toISOString(),
        messages: [
          {
            ...message,
            id: message.id ?? `msg-${now.getTime()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: message.timestamp ?? now.toISOString()
          }
        ]
      };
      segments.push(nextSeg);
    } else {
      current.messages.push({
        ...message,
        id: message.id ?? `msg-${now.getTime()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: message.timestamp ?? now.toISOString()
      });
    }

    this.writeTimeline(archiveId, segments);
    return segments;
  }
}
