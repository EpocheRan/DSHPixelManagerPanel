#!/usr/bin/env node
/**
 * perf-repro.mjs - reproducible performance baseline for the Pixel PM panel.
 *
 * Sections:
 *   1. StudioSnapshot serialization/parsing: real PM archives + synthetic history growth.
 *   2. Session history reads: replay session.v4.jsonl.zstd (full read vs tail window).
 *   3. Git command costs: main repo and task worktrees.
 *   4. Title-refresh amplification model derived from sections 2 and 3.
 *
 * Read-only, Node built-ins only, no DSH runtime imports. Not part of `pnpm verify`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ZSTD_AVAILABLE = typeof zlib.zstdDecompressSync === 'function';
const MIB = 1024 * 1024;
const DEFAULT_DSH_HOME = path.join(os.homedir(), '.dsh');
const DEFAULT_PM_DIR = path.join(DEFAULT_DSH_HOME, 'plugins', 'pixel-pm', 'projects');
const DEFAULT_SESSIONS_DIR = path.join(
  DEFAULT_DSH_HOME,
  'sessions',
  '--D-DSHPixelManagerPanel--'
);
const TAIL_PREFIXES = ['session-b7595f5c', 'session-9cf03a07'];

const DEFAULT_GLOBAL_PREFERENCES = {
  isolation: 'worktree',
  mergePolicy: 'confirm',
  contextPolicy: 'auto',
  archivePolicy: 'on_read',
  reportStyle: 'urgent',
  pmRollover: 'day_and_ctx',
  taskModel: { mode: 'follow_pm' }
};

const LEADER_PALETTES = [
  { accent: '#5b8def', shirt: '#3a66c4', hair: '#2a2232', skin: '#f3c6a5' },
  { accent: '#a78bfa', shirt: '#7c5ce6', hair: '#1f2335', skin: '#f0bfa0' },
  { accent: '#34d399', shirt: '#218c66', hair: '#3b271c', skin: '#e6b18a' },
  { accent: '#f59e0b', shirt: '#b87014', hair: '#241c1a', skin: '#f4caa8' },
  { accent: '#f472b6', shirt: '#b5437c', hair: '#2b1e2e', skin: '#f2c4a6' },
  { accent: '#38bdf8', shirt: '#2178a8', hair: '#1d2636', skin: '#ecc09f' }
];

// Shared pool keeps synthetic messages deterministic and roughly Chinese-PM-like.
const TEXT_POOL =
  '项目任务会话历史性能快照基线序列化解析深度求索调度工位工作树管理器测试验证代码文件目录分支合并且冲突排队消息上下文压缩缓存增量读取事件标题刷新响应延迟吞吐负载内存队列超时重试状态错误确认完成待查阅已读未读，。；：、';

const HELP = `Performance repro baseline for Pixel PM (DSHPixelManagerPanel).

Usage:
  node scripts/perf-repro.mjs [options]

Sections (all run by default):
  1. StudioSnapshot serialization/parsing: real PM archives + synthetic histories
  2. Session history reads: zstd JSONL full parse vs tail-window read
  3. Git command cost: main repo + task worktrees
  4. Title refresh amplification model (readEvents per snapshot)

Options:
  --json                 Print machine-readable JSON only
  --iterations <n>       Median repetitions (default 5; real snapshot >=25; >100 MiB payloads <=3)
  --messages <list>      Synthetic PM message counts (default 1000,5000,20000)
  --tasks <list>         Task counts aligned with --messages (default 8,32,64)
  --workspaces <n>       Workspaces for the extra split scenario (default 4)
  --concurrency <list>   Concurrent untitled sessions for section 4 (default 1,4,8,15)
  --intervals <list>     Snapshot interval in ms for section 4 (default 120,1500)
  --tail-events <n>      Tail window in JSONL events (default 500)
  --top-sessions <n>     List N largest session files (default 10)
  --worktree <name>      Git target under .agents/worktrees/pm (repeatable)
  --all-worktrees        Measure every linked git worktree under .agents/worktrees/pm
  --repo <path>          Main repository root (default: detected from git)
  --base <branch>        Diff base branch (default main)
  --dsh-home <path>      DSH home containing plugins/ and sessions/ (default ~/.dsh)
  --pm-dir <path>        PM archives dir (default <dsh-home>/plugins/pixel-pm/projects)
  --sessions-dir <path>  Workspace sessions dir (default <dsh-home>/sessions/--D-DSHPixelManagerPanel--)
  --skip <list>          Skip sections: snapshot,sessions,git,amplification
  -h, --help             Show this help

Notes:
  - Read-only. Git runs with GIT_OPTIONAL_LOCKS=0; no index/lock writes are requested.
  - No dependencies beyond Node built-ins; zstd needs zlib.zstdDecompressSync (Node 22.15+/24).
  - Synthetic messages are 500-2000 characters each and are serialized twice (chat + timeline).
  - Session timings replay the full on-disk zstd pipeline per call. Live DSH readEvents may cache
    events in memory; treat section 4 as a disk-replay/upper-bound model, not an in-process profile.
`;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function fail(message) {
  throw new Error(message);
}

function parseIntOption(value, flag, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    fail(`${flag} expects an integer in [${min}, ${max}] (got: ${JSON.stringify(value)})`);
  }
  return n;
}

function parseIntList(value, flag, min, max) {
  const parts = String(value)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) fail(`${flag} expects a comma-separated list of integers`);
  return parts.map((part) => parseIntOption(part, flag, min, max));
}

function parseArgs(argv) {
  const opts = {
    help: false,
    json: false,
    iterations: 5,
    messages: [1000, 5000, 20000],
    tasks: [8, 32, 64],
    workspaces: 4,
    concurrency: [1, 4, 8, 15],
    intervals: [120, 1500],
    tailEvents: 500,
    topSessions: 10,
    worktrees: [],
    allWorktrees: false,
    repo: null,
    base: 'main',
    dshHome: null,
    pmDir: null,
    sessionsDir: null,
    skip: new Set()
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('-')) fail(`Unexpected argument: ${raw}`);
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const take = () => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) fail(`Missing value for ${flag}`);
      i += 1;
      return next;
    };

    switch (flag) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--iterations':
        opts.iterations = parseIntOption(take(), flag, 1, 20);
        break;
      case '--messages':
        opts.messages = parseIntList(take(), flag, 1, 200000);
        break;
      case '--tasks':
        opts.tasks = parseIntList(take(), flag, 0, 5000);
        break;
      case '--workspaces':
        opts.workspaces = parseIntOption(take(), flag, 1, 16);
        break;
      case '--concurrency':
        opts.concurrency = parseIntList(take(), flag, 1, 1024);
        break;
      case '--intervals':
        opts.intervals = parseIntList(take(), flag, 10, 60000);
        break;
      case '--tail-events':
        opts.tailEvents = parseIntOption(take(), flag, 1, 100000);
        break;
      case '--top-sessions':
        opts.topSessions = parseIntOption(take(), flag, 1, 200);
        break;
      case '--worktree':
        opts.worktrees.push(take());
        break;
      case '--all-worktrees':
        opts.allWorktrees = true;
        break;
      case '--repo':
        opts.repo = take();
        break;
      case '--base':
        opts.base = take();
        break;
      case '--dsh-home':
        opts.dshHome = take();
        break;
      case '--pm-dir':
        opts.pmDir = take();
        break;
      case '--sessions-dir':
        opts.sessionsDir = take();
        break;
      case '--skip': {
        const allowed = new Set(['snapshot', 'sessions', 'git', 'amplification']);
        for (const part of take().split(',').map((item) => item.trim()).filter(Boolean)) {
          if (!allowed.has(part)) fail(`--skip accepts: ${[...allowed].join(', ')} (got: ${part})`);
          opts.skip.add(part);
        }
        break;
      }
      default:
        fail(`Unknown option: ${flag}`);
    }
  }

  const dshHome = opts.dshHome ? path.resolve(opts.dshHome) : DEFAULT_DSH_HOME;
  opts.dshHome = dshHome;
  opts.pmDir = path.resolve(opts.pmDir ?? path.join(dshHome, 'plugins', 'pixel-pm', 'projects'));
  opts.sessionsDir = path.resolve(
    opts.sessionsDir ?? path.join(dshHome, 'sessions', '--D-DSHPixelManagerPanel--')
  );
  if (opts.repo) opts.repo = path.resolve(opts.repo);
  return opts;
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarize(samples) {
  if (!samples || samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    iterations: sorted.length,
    medianMs: round(median(sorted), 3),
    minMs: round(sorted[0], 3),
    maxMs: round(sorted[sorted.length - 1], 3)
  };
}

function fmtMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'n/a';
  if (Math.abs(ms) >= 100) return ms.toFixed(1);
  if (Math.abs(ms) >= 10) return ms.toFixed(2);
  return ms.toFixed(3);
}

function fmtBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'n/a';
  if (Math.abs(bytes) >= MIB) return `${(bytes / MIB).toFixed(2)} MiB`;
  if (Math.abs(bytes) >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function fmtNum(value, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

function fmtInt(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  return Math.round(value).toLocaleString('en-US');
}

function printHeader(title) {
  console.log(`\n=== ${title} ===`);
}

function printTable(headers, rows) {
  const cells = rows.map((row) => row.map((cell) => (cell === null || cell === undefined ? '' : String(cell))));
  const widths = headers.map((header, i) =>
    Math.max(String(header).length, ...cells.map((row) => (row[i] ?? '').length))
  );
  const line = (values) =>
    values
      .map((value, i) => String(value ?? '').padEnd(widths[i]))
      .join('  ')
      .trimEnd();
  console.log(line(headers));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  for (const row of cells) console.log(line(row));
}

function safeSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function readJsonFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readTextFile(filePath) {
  if (!fs.existsSync(filePath)) return '';
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function countNonEmptyLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => line.length > 0).length;
}

function samePath(a, b) {
  return path.resolve(a) === path.resolve(b);
}

function isSubpathOrSame(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function maybeGc() {
  if (typeof globalThis.gc === 'function') globalThis.gc();
}

// ---------------------------------------------------------------------------
// Section 1: StudioSnapshot
// ---------------------------------------------------------------------------

function shortenName(name) {
  const clean = String(name ?? '').trim();
  return clean.length <= 14 ? clean : `${clean.slice(0, 13)}~`;
}

function hashIndex(seed, mod) {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h % mod;
}

function paletteFor(seed) {
  return LEADER_PALETTES[hashIndex(seed, LEADER_PALETTES.length)] ?? LEADER_PALETTES[0];
}

/**
 * Rebuild an approximate StudioSnapshot from on-disk PM archives.
 * Mirrors buildSnapshot field names, but uses offline stand-ins for live-only data:
 * tasks come from meta.dispatchedSessions, repoSources is empty, pmModelSelection is null.
 */
function buildRealSnapshot(pmDir, warnings) {
  if (!fs.existsSync(pmDir)) {
    warnings.push(`PM projects dir not found: ${pmDir}`);
    return null;
  }

  const globalPrefsPath = path.join(path.dirname(pmDir), 'global-preferences.json');
  let globalPreferences = { ...DEFAULT_GLOBAL_PREFERENCES, taskModel: { ...DEFAULT_GLOBAL_PREFERENCES.taskModel } };
  let sourceBytes = 0;
  let preferenceSource = 'defaults';
  if (fs.existsSync(globalPrefsPath)) {
    const parsed = readJsonFile(globalPrefsPath);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      globalPreferences = { ...globalPreferences, ...parsed };
      preferenceSource = globalPrefsPath;
      sourceBytes += safeSize(globalPrefsPath);
    }
  }

  let archiveCount = 0;
  let messageCount = 0;
  let readyWorktreeCount = 0;
  const leaders = [];
  const tasks = [];
  const unboundArchives = [];

  const dirs = fs
    .readdirSync(pmDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  for (const dirName of dirs) {
    const dir = path.join(pmDir, dirName);
    const metaPath = path.join(dir, 'meta.json');
    if (!fs.existsSync(metaPath)) continue;
    const meta = readJsonFile(metaPath);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      warnings.push(`Skipping unreadable meta.json: ${metaPath}`);
      continue;
    }

    archiveCount += 1;
    sourceBytes += safeSize(metaPath);

    const readArchiveFile = (name) => {
      const filePath = path.join(dir, name);
      if (!fs.existsSync(filePath)) return '';
      sourceBytes += safeSize(filePath);
      return readTextFile(filePath);
    };

    const projectFile = readArchiveFile('project.md');
    const memoryFile = readArchiveFile('memory.md');

    let prefOverrides = {};
    const prefPath = path.join(dir, 'preferences.json');
    if (fs.existsSync(prefPath)) {
      const parsed = readJsonFile(prefPath);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prefOverrides = parsed;
      sourceBytes += safeSize(prefPath);
    }

    const historyDir = path.join(dir, 'history');
    let segmentIds = [];
    const index = readJsonFile(path.join(historyDir, 'segments.json'));
    if (Array.isArray(index)) {
      segmentIds = index.filter((id) => typeof id === 'string' && id.length > 0);
    }
    if (segmentIds.length === 0 && fs.existsSync(historyDir)) {
      segmentIds = fs
        .readdirSync(historyDir)
        .filter((name) => /^seg-.+\.json$/.test(name))
        .map((name) => name.replace(/\.json$/, ''))
        .sort();
    }

    const timeline = [];
    for (const segId of segmentIds) {
      const segPath = path.join(historyDir, `${segId}.json`);
      if (!fs.existsSync(segPath)) continue;
      sourceBytes += safeSize(segPath);
      const seg = readJsonFile(segPath);
      if (seg && typeof seg === 'object' && !Array.isArray(seg)) {
        timeline.push(seg);
      } else {
        warnings.push(`Skipping unreadable history segment: ${segPath}`);
      }
    }
    const chat = timeline.flatMap((seg) => (Array.isArray(seg.messages) ? seg.messages : []));
    messageCount += chat.length;

    const workspaceId = typeof meta.workspaceId === 'string' && meta.workspaceId ? meta.workspaceId : null;
    const archiveId = typeof meta.archiveId === 'string' && meta.archiveId ? meta.archiveId : dirName;
    const name =
      typeof meta.workspaceName === 'string' && meta.workspaceName ? meta.workspaceName : dirName;
    const leaderId = `pm-${workspaceId ?? archiveId}`;
    const readyWorktrees = Array.isArray(meta.readyWorktrees) ? meta.readyWorktrees : [];
    readyWorktreeCount += readyWorktrees.length;
    const palette = paletteFor(workspaceId ?? archiveId);

    leaders.push({
      id: leaderId,
      ...(workspaceId ? { workspaceId } : {}),
      ...(typeof meta.lastPath === 'string' && meta.lastPath ? { workspacePath: meta.lastPath } : {}),
      archiveId,
      name,
      short: shortenName(name),
      accent: palette.accent,
      shirt: palette.shirt,
      hair: palette.hair,
      skin: palette.skin,
      quickQa: meta.quickQa ?? null,
      chat,
      timeline,
      projectFile,
      memoryFile,
      pendingNotes: Array.isArray(meta.pendingNotes) ? meta.pendingNotes : [],
      // Offline approximation: buildSnapshot scans repo sources against the live workspace.
      repoSources: [],
      prefOverrides,
      readyWorktrees,
      suggestedRecovery: null,
      pmSessionId: typeof meta.pmSessionId === 'string' ? meta.pmSessionId : null,
      pmModelLabel: typeof meta.pmModelLabel === 'string' ? meta.pmModelLabel : null,
      pmModelSelection: null,
      quickQaSessionId: typeof meta.quickQaSessionId === 'string' ? meta.quickQaSessionId : null
    });

    const readSet = new Set(
      Array.isArray(meta.readCompletedSessionIds)
        ? meta.readCompletedSessionIds.filter((id) => typeof id === 'string')
        : []
    );
    const dispatched =
      meta.dispatchedSessions && typeof meta.dispatchedSessions === 'object' && !Array.isArray(meta.dispatchedSessions)
        ? meta.dispatchedSessions
        : {};
    for (const [sessionId, record] of Object.entries(dispatched)) {
      if (!record || typeof record !== 'object') continue;
      const awaitingReport = Boolean(record.awaitingReport);
      // buildSnapshot only surfaces running/error/confirm/done-unread tasks.
      if (!awaitingReport && readSet.has(sessionId)) continue;
      const title =
        typeof record.title === 'string' && record.title.length > 0
          ? record.title.slice(0, 120)
          : `会话 ${sessionId.replace(/^session-/, '').slice(0, 8)}`;
      tasks.push({
        id: sessionId,
        pmId: leaderId,
        sessionId,
        status: awaitingReport ? 'running' : 'done',
        subagents: 0,
        title,
        progress: awaitingReport ? '执行中' : '已完成，待你查阅',
        ...(typeof record.dispatchedAt === 'string' ? { updatedAt: record.dispatchedAt } : {}),
        logs: []
      });
    }

    if (!workspaceId) {
      const fallbackTime =
        typeof meta.updatedAt === 'string' && meta.updatedAt
          ? meta.updatedAt
          : new Date(0).toISOString();
      unboundArchives.push({
        archiveId,
        workspaceName: name,
        lastPath: typeof meta.lastPath === 'string' && meta.lastPath ? meta.lastPath : dirName,
        gitRemoteUrl: typeof meta.gitRemoteUrl === 'string' ? meta.gitRemoteUrl : null,
        repoRootCommit: typeof meta.repoRootCommit === 'string' ? meta.repoRootCommit : null,
        unboundAt:
          typeof meta.unboundAt === 'string' && meta.unboundAt ? meta.unboundAt : fallbackTime
      });
    }
  }

  if (leaders.length === 0) {
    warnings.push(`No readable PM archives under: ${pmDir}`);
    return null;
  }

  const snapshot = {
    revision: 0,
    dshVersion: '0.4.0-rc.1',
    globalPreferences,
    leaders,
    tasks,
    unboundArchives
  };

  return {
    snapshot,
    stats: {
      archives: archiveCount,
      leaders: leaders.length,
      messages: messageCount,
      tasks: tasks.length,
      readyWorktrees: readyWorktreeCount,
      unboundArchives: unboundArchives.length,
      sourceBytes,
      preferenceSource
    },
    notes: [
      'Offline approximation: all on-disk archives become leaders; tasks are derived from meta.dispatchedSessions (running if awaitingReport, done-unread otherwise).',
      'repoSources is empty and pmModelSelection is null because they need the live host/workspace registry; project/memory files are the stored markdown content, as buildSnapshot does.'
    ]
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeMessageText(rng, chars) {
  let out = '';
  for (let i = 0; i < chars; i += 1) out += TEXT_POOL[Math.floor(rng() * TEXT_POOL.length)];
  return out;
}

function distribute(total, buckets) {
  const base = Math.floor(total / buckets);
  const remainder = total % buckets;
  return Array.from({ length: buckets }, (_, i) => base + (i < remainder ? 1 : 0));
}

/**
 * Deterministic synthetic StudioSnapshot with the expensive real-world shape:
 * leaders[].chat duplicates leaders[].timeline messages, plus readyWorktrees/tasks/metadata.
 */
function buildSyntheticSnapshot(config) {
  const { totalMessages, workspaces: requestedWorkspaces, tasks: totalTasks, seed = 20261229 } = config;
  const workspaces = Math.max(1, Math.min(requestedWorkspaces, totalMessages));
  const messageCounts = distribute(totalMessages, workspaces);
  const taskCounts = distribute(totalTasks, workspaces);
  const baseTime = 1798550000000;
  const leaders = [];
  const tasks = [];
  let messages = 0;
  let tasksBuilt = 0;

  for (let w = 0; w < workspaces; w += 1) {
    const rng = mulberry32(seed + w * 7919);
    const count = messageCounts[w];
    const segCount = Math.max(1, Math.min(10, Math.ceil(count / 500)));
    const perSeg = Math.ceil(count / segCount);
    const segments = [];
    const chat = [];
    let index = 0;
    for (let s = 0; s < segCount && index < count; s += 1) {
      const segMessages = [];
      const segSize = Math.min(perSeg, count - index);
      for (let i = 0; i < segSize; i += 1) {
        const chars = 500 + Math.floor(rng() * 1501);
        const message = {
          id: `msg-w${w}-${index}`,
          role: index % 4 === 0 ? 'user' : 'ai',
          text: makeMessageText(rng, chars),
          timestamp: new Date(baseTime + index * 1000).toISOString()
        };
        segMessages.push(message);
        chat.push(message);
        index += 1;
      }
      segments.push({
        id: `seg-w${w}-${s}`,
        dateLabel: '12/29',
        title: '今日工作流',
        createdAt: new Date(baseTime + s * 1000).toISOString(),
        messages: segMessages
      });
    }
    messages += chat.length;

    const workspaceId = `ws-${w}`;
    const archiveId = `archive-${w}`;
    const palette = paletteFor(workspaceId);
    const readyWorktrees = [
      {
        branch: `pm/task-${w}-a`,
        worktreePath: `D:\\workspaces\\ws-${w}\\.agents\\worktrees\\pm\\task-${w}-a`,
        baseBranch: 'main',
        titles: [`任务 ${w}-a 性能验证`],
        changedFiles: 12,
        conflicts: 0,
        testsPassed: true,
        status: 'pending',
        updatedAt: new Date(baseTime).toISOString()
      },
      {
        branch: `pm/task-${w}-b`,
        worktreePath: `D:\\workspaces\\ws-${w}\\.agents\\worktrees\\pm\\task-${w}-b`,
        baseBranch: 'main',
        titles: [`任务 ${w}-b 性能验证`],
        changedFiles: 4,
        conflicts: 0,
        testsPassed: true,
        status: 'merged',
        updatedAt: new Date(baseTime).toISOString()
      }
    ];

    leaders.push({
      id: `pm-${workspaceId}`,
      workspaceId,
      workspacePath: `D:\\workspaces\\ws-${w}`,
      archiveId,
      name: `Workspace ${w}`,
      short: `WS-${w}`,
      accent: palette.accent,
      shirt: palette.shirt,
      hair: palette.hair,
      skin: palette.skin,
      quickQa: null,
      chat,
      timeline: segments,
      projectFile: `# Workspace ${w}\n\nProject brief for the synthetic performance baseline.\n`,
      memoryFile: `# Workspace ${w} Memory\n\nRepeated context retained across sessions.\n`,
      pendingNotes: [
        {
          id: `note-${w}-1`,
          text: '检查长会话标题刷新对快照频率的影响',
          source: 'performance-test',
          target: 'memory.md',
          createdAt: new Date(baseTime).toISOString()
        }
      ],
      repoSources: [],
      prefOverrides: {},
      readyWorktrees,
      suggestedRecovery: null,
      pmSessionId: null,
      pmModelLabel: 'deepseek-flash',
      pmModelSelection: null,
      quickQaSessionId: null
    });

    for (let t = 0; t < taskCounts[w]; t += 1) {
      const taskIndex = tasksBuilt;
      const status = ['running', 'done', 'error', 'confirm'][taskIndex % 4];
      tasks.push({
        id: `task-${taskIndex}`,
        pmId: `pm-${workspaceId}`,
        sessionId: `session-task-${taskIndex}`,
        status,
        subagents: taskIndex % 4,
        title: `任务 ${taskIndex} - 长会话性能基线验证与调度分析`,
        progress: status === 'running' ? '执行中' : status === 'error' ? '执行中断' : '已完成，待你查阅',
        updatedAt: new Date(baseTime + taskIndex * 1000).toISOString(),
        worktree: {
          branch: `pm/task-${taskIndex}`,
          path: `D:\\workspaces\\ws-${w}\\.agents\\worktrees\\pm\\task-${taskIndex}`,
          baseBranch: 'main',
          changedFiles: taskIndex % 12,
          conflicts: 0,
          testsPassed: true,
          waitingMerge: false
        },
        logs: []
      });
      tasksBuilt += 1;
    }
  }

  return {
    revision: 0,
    dshVersion: '0.4.0-rc.1',
    globalPreferences: {
      ...DEFAULT_GLOBAL_PREFERENCES,
      taskModel: { ...DEFAULT_GLOBAL_PREFERENCES.taskModel }
    },
    leaders,
    tasks,
    unboundArchives: []
  };
}

function measureSnapshot(snapshot, iterations, label) {
  let warm = JSON.stringify(snapshot);
  const payloadBytes = Buffer.byteLength(warm, 'utf8');
  JSON.parse(warm);
  warm = null;

  let payloadWithoutChatBytes = null;
  const hasChat = snapshot.leaders.some(
    (leader) => Array.isArray(leader.chat) && leader.chat.length > 0
  );
  if (hasChat) {
    const stripped = {
      ...snapshot,
      leaders: snapshot.leaders.map((leader) => ({ ...leader, chat: [] }))
    };
    const strippedJson = JSON.stringify(stripped);
    payloadWithoutChatBytes = Buffer.byteLength(strippedJson, 'utf8');
  }
  maybeGc();

  const messageCount = snapshot.leaders.reduce(
    (sum, leader) => sum + (Array.isArray(leader.chat) ? leader.chat.length : 0),
    0
  );
  let textChars = 0;
  let textBytes = 0;
  for (const leader of snapshot.leaders) {
    for (const message of leader.chat ?? []) {
      if (typeof message?.text === 'string') {
        textChars += message.text.length;
        textBytes += Buffer.byteLength(message.text, 'utf8');
      }
    }
  }

  const stringifySamples = [];
  const parseSamples = [];
  const roundtripSamples = [];
  for (let i = 0; i < iterations; i += 1) {
    const started = performance.now();
    const json = JSON.stringify(snapshot);
    const stringifyMs = performance.now() - started;
    const parseStarted = performance.now();
    JSON.parse(json);
    const parseMs = performance.now() - parseStarted;
    stringifySamples.push(stringifyMs);
    parseSamples.push(parseMs);
    roundtripSamples.push(stringifyMs + parseMs);
  }

  const duplicateChatBytes =
    payloadWithoutChatBytes === null ? null : payloadBytes - payloadWithoutChatBytes;

  return {
    label,
    workspaces: snapshot.leaders.length,
    messages: messageCount,
    tasks: snapshot.tasks.length,
    payloadBytes,
    payloadMiB: round(payloadBytes / MIB, 2),
    payloadWithoutChatBytes,
    duplicateChatBytes,
    duplicateSharePct:
      duplicateChatBytes === null ? null : round((duplicateChatBytes / payloadBytes) * 100, 1),
    contentTextMiB: round(textBytes / MIB, 2),
    payloadToTextRatio: textBytes > 0 ? round(payloadBytes / textBytes, 2) : null,
    contentChars: textChars,
    iterations,
    stringifyMs: summarize(stringifySamples),
    parseMs: summarize(parseSamples),
    roundtripMs: summarize(roundtripSamples)
  };
}

function runSnapshotSection(opts, warnings) {
  const realSource = buildRealSnapshot(opts.pmDir, warnings);
  let real = null;
  if (realSource) {
    // The real snapshot is tiny; use more repetitions so sub-millisecond medians
    // are not dominated by scheduler noise on a shared machine.
    const measured = measureSnapshot(
      realSource.snapshot,
      Math.max(opts.iterations, 25),
      'real PM archives'
    );
    real = {
      ...measured,
      archives: realSource.stats.archives,
      readyWorktrees: realSource.stats.readyWorktrees,
      unboundArchives: realSource.stats.unboundArchives,
      sourceBytes: realSource.stats.sourceBytes,
      sourceMiB: round(realSource.stats.sourceBytes / MIB, 3),
      expansionRatio: round(measured.payloadBytes / Math.max(1, realSource.stats.sourceBytes), 2),
      preferenceSource: realSource.stats.preferenceSource,
      notes: realSource.notes
    };
  }

  const synthetic = [];
  const scenarios = [];
  for (let i = 0; i < opts.messages.length; i += 1) {
    const totalMessages = opts.messages[i];
    const tasks = opts.tasks[Math.min(i, opts.tasks.length - 1)] ?? 8;
    scenarios.push({ label: `${fmtInt(totalMessages)} msgs / 1 ws`, totalMessages, workspaces: 1, tasks });
  }
  const largestMessages = opts.messages[opts.messages.length - 1];
  const splitWorkspaces = Math.max(1, Math.min(opts.workspaces, largestMessages));
  if (splitWorkspaces > 1) {
    const tasks = opts.tasks[opts.tasks.length - 1] ?? 8;
    scenarios.push({
      label: `${fmtInt(largestMessages)} msgs / ${splitWorkspaces} ws`,
      totalMessages: largestMessages,
      workspaces: splitWorkspaces,
      tasks
    });
  }

  for (const scenario of scenarios) {
    const buildStarted = performance.now();
    const snapshot = buildSyntheticSnapshot({
      totalMessages: scenario.totalMessages,
      workspaces: scenario.workspaces,
      tasks: scenario.tasks
    });
    const buildMs = performance.now() - buildStarted;
    const heavy = scenario.totalMessages >= 20000;
    const iterations = heavy ? Math.min(opts.iterations, 3) : opts.iterations;
    const measured = measureSnapshot(snapshot, iterations, scenario.label);
    synthetic.push({
      ...measured,
      requestedMessages: scenario.totalMessages,
      requestedWorkspaces: scenario.workspaces,
      buildMs: round(buildMs, 1)
    });
  }

  return { real, synthetic, scenarioCount: scenarios.length };
}

// ---------------------------------------------------------------------------
// Section 2: Session history
// ---------------------------------------------------------------------------

function walkSessionFiles(dir) {
  const found = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && (entry.name === 'session.v4.jsonl.zstd' || entry.name === 'session.v4.jsonl')) {
        found.push({
          path: fullPath,
          name: entry.name,
          dirName: path.basename(current),
          size: safeSize(fullPath)
        });
      }
    }
  }
  return found;
}

function splitJsonl(text) {
  const lines = text.split('\n');
  const out = [];
  for (const line of lines) {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (clean.length > 0) out.push(clean);
  }
  return out;
}

function collectSessionMeta(lines, tailEvents) {
  const typeCounts = new Map();
  let malformedLines = 0;
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  let firstTime = null;
  let lastTime = null;
  let firstUserTime = null;
  let lastUserTime = null;
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    const type = typeof event.type === 'string' ? event.type : '(missing type)';
    typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
    if (typeof event.time === 'number' && Number.isFinite(event.time)) {
      firstTime = firstTime === null ? event.time : Math.min(firstTime, event.time);
      lastTime = lastTime === null ? event.time : Math.max(lastTime, event.time);
    }
    if (type === 'user/message') {
      userMessageCount += 1;
      if (typeof event.time === 'number' && Number.isFinite(event.time)) {
        firstUserTime = firstUserTime === null ? event.time : Math.min(firstUserTime, event.time);
        lastUserTime = lastUserTime === null ? event.time : Math.max(lastUserTime, event.time);
      }
    } else if (type === 'assistant/message') {
      assistantMessageCount += 1;
    }
  }

  const totalLineBytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8'), 0);
  const tail = lines.slice(Math.max(0, lines.length - tailEvents));
  const tailBytes = tail.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8'), 0);
  const sessionDurationMs =
    firstTime !== null && lastTime !== null ? Math.max(0, lastTime - firstTime) : null;
  const userSpanMs =
    firstUserTime !== null && lastUserTime !== null ? Math.max(0, lastUserTime - firstUserTime) : null;
  const userMessagesPerMinute =
    userSpanMs !== null && userSpanMs > 0 ? userMessageCount / (userSpanMs / 60000) : null;

  return {
    eventCount: lines.length,
    validEvents: lines.length - malformedLines,
    malformedLines,
    eventTypes: [...typeCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([type, count]) => ({ type, count })),
    userMessageCount,
    assistantMessageCount,
    totalLineBytes,
    tail: {
      events: tail.length,
      bytes: tailBytes,
      sharePct: totalLineBytes > 0 ? round((tailBytes / totalLineBytes) * 100, 2) : null
    },
    sessionStartedAt: firstTime === null ? null : new Date(firstTime).toISOString(),
    sessionEndedAt: lastTime === null ? null : new Date(lastTime).toISOString(),
    sessionDurationMinutes: sessionDurationMs === null ? null : round(sessionDurationMs / 60000, 1),
    userSpanMinutes: userSpanMs === null ? null : round(userSpanMs / 60000, 1),
    userMessagesPerMinute: userMessagesPerMinute === null ? null : round(userMessagesPerMinute, 2)
  };
}

function measureSessionFile(file, iterations, tailEvents) {
  const isZstd = file.name.endsWith('.zstd');
  const result = {
    directoryName: file.dirName,
    file: file.path,
    fileName: file.name,
    compressedBytes: file.size,
    compressedMiB: round(file.size / MIB, 2),
    zstd: isZstd,
    unsupported: false
  };
  if (isZstd && !ZSTD_AVAILABLE) {
    result.unsupported = true;
    result.reason = 'zlib.zstdDecompressSync is unavailable in this Node.js runtime';
    return result;
  }

  const samples = {
    read: [],
    decompress: [],
    decode: [],
    split: [],
    parse: [],
    total: [],
    tailParse: [],
    decodeAndTailParse: []
  };
  let meta = null;
  let decompressedBytes = null;
  const effectiveIterations = isZstd && file.size > 20 * MIB ? Math.min(iterations, 3) : iterations;

  for (let i = 0; i < effectiveIterations; i += 1) {
    const started = performance.now();
    let t = performance.now();
    const raw = fs.readFileSync(file.path);
    samples.read.push(performance.now() - t);
    t = performance.now();
    const buffer = isZstd ? zlib.zstdDecompressSync(raw) : raw;
    samples.decompress.push(performance.now() - t);
    t = performance.now();
    const text = buffer.toString('utf8');
    samples.decode.push(performance.now() - t);
    t = performance.now();
    const lines = splitJsonl(text);
    samples.split.push(performance.now() - t);
    t = performance.now();
    for (let j = 0; j < lines.length; j += 1) {
      try {
        JSON.parse(lines[j]);
      } catch {
        // Malformed lines are counted in the metadata pass.
      }
    }
    samples.parse.push(performance.now() - t);
    samples.total.push(performance.now() - started);

    const tailStart = Math.max(0, lines.length - tailEvents);
    t = performance.now();
    for (let j = tailStart; j < lines.length; j += 1) JSON.parse(lines[j]);
    samples.tailParse.push(performance.now() - t);

    // Optimistic "tail only" read: still pays full zstd decode + UTF-8 decode + split.
    const decodeStarted = performance.now();
    const raw2 = fs.readFileSync(file.path);
    const buffer2 = isZstd ? zlib.zstdDecompressSync(raw2) : raw2;
    const text2 = buffer2.toString('utf8');
    const lines2 = splitJsonl(text2);
    const tailStart2 = Math.max(0, lines2.length - tailEvents);
    for (let j = tailStart2; j < lines2.length; j += 1) JSON.parse(lines2[j]);
    samples.decodeAndTailParse.push(performance.now() - decodeStarted);

    if (i === 0) {
      decompressedBytes = buffer.length;
      meta = collectSessionMeta(lines, tailEvents);
    }
  }

  const fullRead = {
    readMs: summarize(samples.read),
    decompressMs: summarize(samples.decompress),
    decodeMs: summarize(samples.decode),
    splitMs: summarize(samples.split),
    parseMs: summarize(samples.parse),
    totalMs: summarize(samples.total)
  };
  const tail = {
    requestedEvents: tailEvents,
    ...meta.tail,
    parseMs: summarize(samples.tailParse),
    decodeAndTailParseMs: summarize(samples.decodeAndTailParse)
  };

  return {
    ...result,
    iterations: effectiveIterations,
    decompressedBytes,
    decompressedMiB: decompressedBytes === null ? null : round(decompressedBytes / MIB, 2),
    compressionRatio:
      decompressedBytes === null ? null : round(decompressedBytes / Math.max(1, file.size), 2),
    ...meta,
    tail,
    fullRead
  };
}

function runSessionsSection(opts, warnings) {
  const info = {
    directory: opts.sessionsDir,
    available: false,
    zstdSupported: ZSTD_AVAILABLE,
    fileCount: 0,
    totalCompressedBytes: 0,
    totalCompressedMiB: 0,
    tailEvents: opts.tailEvents,
    topFiles: [],
    largest: null,
    detailed: [],
    notes: [
      'fullRead replays: readFileSync + zstd decompress + UTF-8 decode + split + JSON.parse every line.',
      'tail.parseMs parses the last N events from already-decoded lines (indexed/cached-decoded lower bound).',
      'tail.decodeAndTailParseMs still reads and decodes the whole zstd frame, but parses only the last N events.',
      'maxMessages=500 / turnWindow is modeled as the last 500 JSONL event lines; each line is one event.'
    ]
  };
  if (!fs.existsSync(opts.sessionsDir)) {
    warnings.push(`Sessions dir not found: ${opts.sessionsDir}`);
    return info;
  }

  const files = walkSessionFiles(opts.sessionsDir).sort(
    (a, b) => b.size - a.size || a.path.localeCompare(b.path)
  );
  info.available = true;
  info.fileCount = files.length;
  info.totalCompressedBytes = files.reduce((sum, file) => sum + file.size, 0);
  info.totalCompressedMiB = round(info.totalCompressedBytes / MIB, 2);
  info.topFiles = files.slice(0, opts.topSessions).map((file) => ({
    directoryName: file.dirName,
    file: file.path,
    compressedBytes: file.size,
    compressedMiB: round(file.size / MIB, 2)
  }));

  if (files.length === 0) {
    warnings.push(`No session.v4.jsonl(.zstd) files found under: ${opts.sessionsDir}`);
    return info;
  }

  const largestFile = files[0];
  info.largest = {
    directoryName: largestFile.dirName,
    file: largestFile.path,
    compressedBytes: largestFile.size,
    compressedMiB: round(largestFile.size / MIB, 2)
  };

  if (!ZSTD_AVAILABLE) {
    warnings.push(
      'zlib.zstdDecompressSync is unavailable; session content could not be decompressed. Use Node 22.15+/24 or run with the bundled DSH Node.'
    );
    return info;
  }

  const selected = [];
  const seen = new Set();
  const select = (file) => {
    if (!file || seen.has(file.path)) return;
    seen.add(file.path);
    selected.push(file);
  };
  select(largestFile);
  for (const prefix of TAIL_PREFIXES) {
    const match = files.find((file) => file.dirName.startsWith(prefix));
    if (match) select(match);
  }

  info.detailed = selected.map((file) => measureSessionFile(file, opts.iterations, opts.tailEvents));
  return info;
}

// ---------------------------------------------------------------------------
// Section 3: Git commands
// ---------------------------------------------------------------------------

function gitEnv() {
  return {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat'
  };
}

function runGit(cwd, args, timeoutMs = 15000) {
  const started = performance.now();
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: gitEnv(),
    maxBuffer: 32 * MIB
  });
  const ms = performance.now() - started;
  let error = null;
  if (result.error) {
    error = result.error.code === 'ENOENT' ? 'git executable not found' : result.error.message;
  }
  return {
    ms,
    ok: !error && result.status === 0,
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr.trim() : '',
    error
  };
}

function gitVersion() {
  const result = runGit(ROOT, ['--version'], 5000);
  return result.ok ? result.stdout.trim() : null;
}

function parseWorktreeList(stdout) {
  const list = [];
  const blocks = stdout.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    let entry = null;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        entry = {
          path: path.resolve(line.slice('worktree '.length).trim()),
          branch: null,
          head: null,
          bare: false,
          detached: false
        };
      } else if (entry && line.startsWith('branch ')) {
        entry.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      } else if (entry && line.startsWith('HEAD ')) {
        entry.head = line.slice('HEAD '.length).trim();
      } else if (entry && line === 'bare') {
        entry.bare = true;
      } else if (entry && line === 'detached') {
        entry.detached = true;
      }
    }
    if (entry) list.push(entry);
  }
  return list;
}

function listWorktrees(startDir) {
  const result = runGit(startDir, ['worktree', 'list', '--porcelain']);
  return result.ok ? parseWorktreeList(result.stdout) : [];
}

function gitToplevel(cwd) {
  const result = runGit(cwd, ['rev-parse', '--show-toplevel']);
  return result.ok && result.stdout.trim() ? path.resolve(result.stdout.trim()) : null;
}

/**
 * Detect which title-refresh path the current checkout uses.
 * The amplification section is a pre-fix regression model; this probe keeps the
 * report honest when the source has already moved to a bounded-tail / event path.
 */
function probeRuntimeHubSource() {
  const file = path.join(ROOT, 'src', 'host', 'runtime-hub.ts');
  const state = {
    file,
    available: false,
    buildSnapshotTriggersTitleRefresh: null,
    fullReadEventsInRefresh: null,
    boundedTailReadInRefresh: null,
    titleTailReadEvents: null,
    sessionEventGeneratesTitleDirectly: null
  };
  const source = readTextFile(file);
  if (!source) return state;
  state.available = true;

  const buildStart = source.indexOf('public buildSnapshot(');
  if (buildStart >= 0) {
    const end = source.indexOf('public getSnapshot(', buildStart);
    const body = source.slice(buildStart, end > buildStart ? end : undefined);
    state.buildSnapshotTriggersTitleRefresh = /refreshCurrentTaskTitle\s*\(/.test(body);
  }

  const refreshStart = source.indexOf('private async refreshCurrentTaskTitle(');
  if (refreshStart >= 0) {
    let end = source.indexOf('private async generateTaskTitleFromPrompt(', refreshStart);
    if (end < 0) end = source.indexOf('\n  private ', refreshStart + 10);
    const body = source.slice(refreshStart, end > refreshStart ? end : undefined);
    state.fullReadEventsInRefresh = /readEvents\s*\(\s*\)/.test(body);
    state.boundedTailReadInRefresh = /readEvents\s*\(\s*fromSeq\s*,\s*seq\s*\)/.test(body);
  }

  const tailMatch = /const\s+TITLE_TAIL_READ_EVENTS\s*=\s*(\d+)/.exec(source);
  if (tailMatch) state.titleTailReadEvents = Number(tailMatch[1]);

  const eventStart = source.indexOf("on('session/event'");
  if (eventStart >= 0) {
    const nextOn = source.indexOf("\n    on('", eventStart + 10);
    const handler = source.slice(eventStart, nextOn > eventStart ? nextOn : undefined);
    state.sessionEventGeneratesTitleDirectly =
      /generateTaskTitleFromPrompt\s*\(/.test(handler) &&
      !/refreshCurrentTaskTitle\s*\(/.test(handler);
  }
  return state;
}

function resolveGitTargets(opts, warnings) {
  let mainRepo = opts.repo;
  let registered = [];
  if (!mainRepo) {
    registered = listWorktrees(ROOT);
    mainRepo = registered[0]?.path ?? null;
    if (!mainRepo) return { mainRepo: null, registered: [], targets: [] };
  } else {
    registered = listWorktrees(mainRepo);
  }
  if (!fs.existsSync(mainRepo)) {
    warnings.push(`Git repo root not found: ${mainRepo}`);
    return { mainRepo: null, registered, targets: [] };
  }

  const targets = [{ label: 'main repo', path: mainRepo, kind: 'main' }];
  const pmPool = path.join(mainRepo, '.agents', 'worktrees', 'pm');
  const selected = [];

  if (opts.worktrees.length > 0) {
    for (const name of opts.worktrees) {
      selected.push({
        label: path.basename(name),
        path: path.isAbsolute(name) ? name : path.join(pmPool, name)
      });
    }
  } else if (opts.allWorktrees) {
    for (const worktree of registered) {
      if (samePath(worktree.path, mainRepo)) continue;
      if (!isSubpathOrSame(pmPool, worktree.path)) continue;
      selected.push({ label: path.basename(worktree.path), path: worktree.path });
    }
  } else {
    const preferred = ['task-lhrlcd', 'task-2b0li9'];
    for (const name of preferred) {
      selected.push({ label: name, path: path.join(pmPool, name) });
    }
    const current = gitToplevel(ROOT);
    const hasPreferred = preferred.some((name) => fs.existsSync(path.join(pmPool, name)));
    if (!hasPreferred && current && !samePath(current, mainRepo)) {
      selected.push({ label: path.basename(current), path: current });
    }
  }

  const seen = new Set(targets.map((target) => path.resolve(target.path)));
  for (const target of selected) {
    const resolved = path.resolve(target.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (!fs.existsSync(resolved)) {
      warnings.push(`Git target missing, skipped: ${resolved}`);
      continue;
    }
    targets.push({ ...target, path: resolved, kind: 'worktree' });
  }

  return { mainRepo, registered, targets };
}

function measureGitTarget(target, opts, context) {
  const base = {
    label: target.label,
    path: target.path,
    kind: target.kind,
    exists: fs.existsSync(target.path),
    registered: context.registeredPaths.has(path.resolve(target.path))
  };
  if (!base.exists) return { ...base, skipped: true };

  const effectiveRoot = gitToplevel(target.path);
  let isEmptyDir = false;
  try {
    isEmptyDir = fs.readdirSync(target.path).length === 0;
  } catch {
    isEmptyDir = false;
  }

  const notes = [];
  if (target.kind === 'main') {
    notes.push('main worktree');
  } else if (!base.registered) {
    if (effectiveRoot && !samePath(effectiveRoot, target.path)) {
      notes.push(`not registered; git resolves to ${effectiveRoot}`);
    } else {
      notes.push('not registered as a linked worktree');
    }
  }
  if (isEmptyDir) notes.push('directory is empty');

  const commands = {
    diff: ['diff', '--name-only', `${opts.base}...HEAD`],
    status: ['status', '--porcelain'],
    revParseHead: ['rev-parse', 'HEAD'],
    revParseBranch: ['rev-parse', '--abbrev-ref', 'HEAD']
  };
  const results = {};

  for (const [key, args] of Object.entries(commands)) {
    const warmup = runGit(target.path, args);
    if (!warmup.ok) {
      const reason = warmup.error ?? (warmup.stderr || `exit ${warmup.status}`);
      results[key] = { ok: false, args, error: reason, iterations: 0, medianMs: null, minMs: null, maxMs: null };
      context.warnings.push(`git ${key} failed in ${target.label}: ${reason}`);
      continue;
    }
    const samples = [];
    let first = warmup;
    for (let i = 0; i < context.iterations; i += 1) {
      const result = runGit(target.path, args);
      if (!result.ok) {
        context.warnings.push(`git ${key} failed during measurement in ${target.label}`);
        break;
      }
      samples.push(result.ms);
      if (i === 0) first = result;
    }
    const stat = summarize(samples);
    const entry = {
      ok: samples.length > 0,
      args,
      iterations: samples.length,
      medianMs: stat?.medianMs ?? null,
      minMs: stat?.minMs ?? null,
      maxMs: stat?.maxMs ?? null
    };
    if (key === 'diff' || key === 'status') entry.changedFiles = countNonEmptyLines(first.stdout);
    if (key === 'revParseHead') entry.head = first.stdout.trim();
    if (key === 'revParseBranch') entry.branch = first.stdout.trim();
    results[key] = entry;
  }

  const diffFiles = results.diff?.ok ? results.diff.changedFiles : null;
  const statusFiles = results.status?.ok ? results.status.changedFiles : null;
  const changedFiles =
    diffFiles !== null || statusFiles !== null
      ? Math.max(diffFiles ?? 0, statusFiles ?? 0)
      : null;

  return {
    ...base,
    effectiveRoot,
    branch: results.revParseBranch?.branch ?? null,
    head: results.revParseHead?.head ?? null,
    diffFiles,
    statusFiles,
    changedFiles,
    commands: results,
    notes
  };
}

function runGitSection(opts, warnings) {
  const info = {
    available: false,
    base: opts.base,
    repoRoot: null,
    nodeIterations: opts.iterations,
    targets: [],
    twelveFileScenario: null,
    notes: [
      'Orchestrator formula (src/host/worktree-orchestrator.ts): changedFiles = max(committed diff files, dirty status files); diff and status are launched in parallel.',
      'getCachedSessionWorktree uses a 5 s TTL and refreshes asynchronously, so git cost is not on the synchronous buildSnapshot path.',
      'git status runs with GIT_OPTIONAL_LOCKS=0 instead of --no-optional-locks (git 2.56 rejects that flag for status).'
    ]
  };

  const probe = resolveGitTargets(opts, warnings);
  if (!probe.mainRepo) {
    warnings.push('Git repository not detected; git section skipped.');
    return info;
  }

  info.available = true;
  info.repoRoot = probe.mainRepo;
  info.registeredWorktrees = probe.registered.map((worktree) => ({
    path: worktree.path,
    branch: worktree.branch,
    head: worktree.head
  }));
  const registeredPaths = new Set(probe.registered.map((worktree) => path.resolve(worktree.path)));

  for (const target of probe.targets) {
    info.targets.push(
      measureGitTarget(target, opts, {
        warnings,
        registeredPaths,
        iterations: Math.min(opts.iterations, 5)
      })
    );
  }

  const twelve = info.targets.find((target) => target.statusFiles === 12) ?? null;
  if (twelve) {
    const main = info.targets.find((target) => target.kind === 'main');
    info.twelveFileScenario = {
      label: twelve.label,
      path: twelve.path,
      diffFiles: twelve.diffFiles,
      statusFiles: twelve.statusFiles,
      changedFiles: twelve.changedFiles,
      statusMedianMs: twelve.commands.status?.medianMs ?? null,
      diffMedianMs: twelve.commands.diff?.medianMs ?? null,
      mainStatusMedianMs: main?.commands.status?.medianMs ?? null,
      mainDiffMedianMs: main?.commands.diff?.medianMs ?? null,
      diffStatusParallelEstimateMs:
        twelve.commands.diff?.medianMs != null && twelve.commands.status?.medianMs != null
          ? round(Math.max(twelve.commands.diff.medianMs, twelve.commands.status.medianMs), 2)
          : null
    };
  }
  return info;
}

// ---------------------------------------------------------------------------
// Section 4: Amplification model
// ---------------------------------------------------------------------------

function buildAmplificationModel(session, opts, extras) {
  if (!session || !session.fullRead) {
    return {
      available: false,
      reason:
        'No decompressed session measurement available (sessions section skipped, unsupported, or no files).',
      model: []
    };
  }
  const fullMs = session.fullRead.totalMs.medianMs;
  const tailMs = session.tail.parseMs.medianMs;
  const decodeTailMs = session.tail.decodeAndTailParseMs.medianMs;
  const compressedBytes = session.compressedBytes;
  const decompressedBytes = session.decompressedBytes ?? 0;

  const scenarios = [];
  for (const intervalMs of opts.intervals) {
    for (const concurrency of opts.concurrency) {
      const callsPerSec = (1000 / intervalMs) * concurrency;
      const callsPerMin = callsPerSec * 60;
      const cpuMsPerSec = callsPerSec * fullMs;
      const cpuMsPerMin = cpuMsPerSec * 60;
      const perSnapshotMs = concurrency * fullMs;
      scenarios.push({
        intervalMs,
        concurrency,
        callsPerSec: round(callsPerSec, 2),
        callsPerMin: round(callsPerMin, 2),
        cpuMsPerSec: round(cpuMsPerSec, 1),
        cpuMsPerMin: round(cpuMsPerMin, 1),
        coreSharePct: round((cpuMsPerSec / 1000) * 100, 1),
        perSnapshotMs: round(perSnapshotMs, 1),
        perSnapshotBudgetSharePct: round((perSnapshotMs / intervalMs) * 100, 1),
        compressedReadMiBPerSec: round((callsPerSec * compressedBytes) / MIB, 2),
        compressedReadMiBPerMin: round((callsPerMin * compressedBytes) / MIB, 2),
        decodedMiBPerSec: round((callsPerSec * decompressedBytes) / MIB, 2),
        decodedMiBPerMin: round((callsPerMin * decompressedBytes) / MIB, 2)
      });
    }
  }

  // Optimized estimates at the busy 120 ms cadence, one untitled session.
  const baseCallsPerMin = (1000 / 120) * 60;
  const fullCpuMsPerMin = baseCallsPerMin * fullMs;
  const optimization = [];
  optimization.push({
    name: 'tail-parse-only (decoded index/cache)',
    assumption:
      'The decoded event tail is already available; each call only parses the last N events. This removes zstd decode, UTF-8 decode, split, and full JSON.parse.',
    perCallMs: round(tailMs, 3),
    callsPerMin: round(baseCallsPerMin, 1),
    cpuMsPerMin: round(baseCallsPerMin * tailMs, 1),
    reductionVsFull: tailMs > 0 ? round(fullMs / tailMs, 1) : null,
    estimated: true
  });
  optimization.push({
    name: 'full-decode + tail-parse',
    assumption:
      'The whole zstd frame is still read, decompressed, decoded, and split per call; only JSON.parse is limited to the tail.',
    perCallMs: round(decodeTailMs, 3),
    callsPerMin: round(baseCallsPerMin, 1),
    cpuMsPerMin: round(baseCallsPerMin * decodeTailMs, 1),
    reductionVsFull: decodeTailMs > 0 ? round(fullMs / decodeTailMs, 2) : null,
    estimated: true
  });
  const ttlCallsPerMin = 6; // one full read per 10 s per session
  optimization.push({
    name: 'ttl-cache-10s',
    assumption:
      'A full readEvents result is cached for an assumed 10 s per session; freshness/consistency is not modeled.',
    perCallMs: round(fullMs, 3),
    callsPerMin: ttlCallsPerMin,
    cpuMsPerMin: round(ttlCallsPerMin * fullMs, 1),
    reductionVsFull: round(baseCallsPerMin / ttlCallsPerMin, 1),
    estimated: true
  });
  if (typeof session.userMessagesPerMinute === 'number' && session.userMessagesPerMinute > 0) {
    const rate = session.userMessagesPerMinute;
    optimization.push({
      name: 'event-driven cache (one full read per user/message)',
      assumption: `Cache readEvents and refresh once per new user/message event. Measured average: ${session.userMessageCount} user/message events over ${fmtNum(session.userSpanMinutes, 1)} min = ${rate}/min (average, not burst, rate).`,
      perCallMs: round(fullMs, 3),
      callsPerMin: round(rate, 2),
      cpuMsPerMin: round(rate * fullMs, 2),
      reductionVsFull: round(baseCallsPerMin / rate, 1),
      estimated: true
    });
  }

  for (const row of optimization) {
    row.coreSharePct = round((row.cpuMsPerMin / 60 / 1000) * 100, 2);
    row.cpuMsPerSec = round(row.cpuMsPerMin / 60, 1);
  }

  const crossChecks = {};
  if (extras.realSnapshot) {
    crossChecks.realSnapshotStringifyX = round(fullMs / extras.realSnapshot.stringifyMs.medianMs, 1);
    crossChecks.realSnapshotParseX = round(fullMs / extras.realSnapshot.parseMs.medianMs, 1);
    crossChecks.realSnapshotPayloadX =
      extras.realSnapshot.payloadBytes > 0
        ? round(decompressedBytes / extras.realSnapshot.payloadBytes, 1)
        : null;
  }
  if (extras.git?.twelveFileScenario) {
    const twelve = extras.git.twelveFileScenario;
    if (twelve.statusMedianMs) crossChecks.gitStatus12X = round(fullMs / twelve.statusMedianMs, 1);
    if (twelve.diffStatusParallelEstimateMs) {
      crossChecks.gitDiffStatus12X = round(fullMs / twelve.diffStatusParallelEstimateMs, 1);
    }
  }

  const sourceState = extras.sourceState ?? {
    available: false,
    buildSnapshotTriggersTitleRefresh: null,
    fullReadEventsInRefresh: null,
    boundedTailReadInRefresh: null,
    titleTailReadEvents: null,
    sessionEventGeneratesTitleDirectly: null
  };
  const matchesCurrentSource =
    sourceState.available === true &&
    sourceState.buildSnapshotTriggersTitleRefresh === true &&
    sourceState.fullReadEventsInRefresh === true;
  const model = [
    'Pre-fix baseline quantified here: buildSnapshot triggered refreshCurrentTaskTitle for every active task without a generated title, and refreshCurrentTaskTitle called liveSession.readEvents() with no bounds before checking cached/attempted/inflight seq.',
    'Cadence model: scheduleBroadcast coalesces broadcasts at a 120 ms floor; scheduleActivityBroadcast waits 120-1500 ms. Each trigger assumes one full read per untitled active session.',
    'refreshCurrentTaskTitle is also called from session/agent status events; those calls follow the same read path.',
    'Once a generated title is cached, the pre-fix buildSnapshot trigger stopped for that session; failures or in-flight titles kept re-reading the full history. Session read costs are a disk-replay model; the live DSH readEvents implementation was not profiled in-process.',
    'Concurrency 15 matches the dispatched session count observed in the largest PM archive (live data changes).'
  ];
  if (sourceState.available) {
    model.push(
      `Source probe (${path.relative(ROOT, sourceState.file)}): buildSnapshot triggers title refresh = ${String(sourceState.buildSnapshotTriggersTitleRefresh)}; refreshCurrentTaskTitle full readEvents = ${String(sourceState.fullReadEventsInRefresh)}; bounded tail read = ${String(sourceState.boundedTailReadInRefresh)}${sourceState.titleTailReadEvents === null ? '' : ` (TITLE_TAIL_READ_EVENTS=${sourceState.titleTailReadEvents})`}; session/event generates title directly = ${String(sourceState.sessionEventGeneratesTitleDirectly)}.`
    );
  }
  if (!matchesCurrentSource) {
    model.push(
      sourceState.available
        ? 'Current checkout no longer matches the pre-fix baseline path; sections 1-3 remain direct measurements, while this section is kept as an explicit pre-fix regression reference. Use --tail-events equal to the current bounded tail to approximate the remaining fallback read.'
        : 'Source probe unavailable; this section is kept as an explicit pre-fix regression reference.'
    );
  }
  if (sourceState.boundedTailReadInRefresh === true) {
    model.push(
      'Current refreshCurrentTaskTitle reads a bounded tail once per resumed session; the tail rows above (parse-only / decode+tail) bracket that read, and the full-read amplification table is the pre-fix regression reference.'
    );
  }
  if (sourceState.sessionEventGeneratesTitleDirectly === true) {
    model.push(
      'Current session/event user/message handling generates the title directly from the event payload, so live prompts no longer trigger a history read on that path.'
    );
  }

  return {
    available: true,
    basis: matchesCurrentSource
      ? 'current-source (buildSnapshot -> refreshCurrentTaskTitle -> full readEvents detected)'
      : 'pre-fix-regression-reference',
    sourceState,
    session: {
      directoryName: session.directoryName,
      file: session.file,
      compressedBytes: session.compressedBytes,
      decompressedBytes,
      eventCount: session.eventCount,
      userMessageCount: session.userMessageCount,
      userMessagesPerMinute: session.userMessagesPerMinute,
      fullReadMs: fullMs,
      tailEvents: session.tail.events,
      tailParseMs: tailMs,
      decodeAndTailParseMs: decodeTailMs
    },
    assumptions: {
      readCallsPerSnapshot: 1,
      snapshotIntervalsMs: opts.intervals,
      concurrency: opts.concurrency,
      snapshotIntervalBasis:
        '120 ms = scheduleBroadcast debounce floor (busy event stream); 1500 ms = scheduleActivityBroadcast ceiling (quiet activity).',
      readCostModel:
        'One full disk replay (read + zstd decompress + UTF-8 decode + split + JSON.parse all events) per readEvents call.',
      cpuModel:
        'CPU ms assume readEvents performs the measured work on the calling thread; if DSH offloads parsing, the CPU is still spent, but event-loop blocking may differ.'
    },
    scenarios,
    optimization,
    crossChecks,
    model
  };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function printHuman(report) {
  const env = report.environment;
  console.log('Perf baseline (scripts/perf-repro.mjs)');
  console.log(`Generated: ${report.generatedAt}`);
  console.log(
    `Node ${env.node} (${env.platform}) | zstd: ${env.zstd} | git: ${env.git ?? 'n/a'}`
  );
  console.log(`Checkout: ${env.checkout}`);
  console.log(
    `Iterations: default ${report.options.iterations}; real snapshot at least 25; >100 MiB payloads capped at 3; git targets use up to 5.`
  );

  if (report.snapshot) {
    printHeader('1. StudioSnapshot serialization / parsing');
    const real = report.snapshot.real;
    if (real) {
      console.log(
        `Real PM data: ${real.archives} archives, ${real.workspaces} leaders, ${real.messages} messages, ${real.readyWorktrees} ready worktrees, ${real.tasks} tasks`
      );
      console.log(
        `  source ${fmtBytes(real.sourceBytes)} -> payload ${fmtBytes(real.payloadBytes)} (${real.expansionRatio}x) | stringify ${fmtMs(real.stringifyMs.medianMs)} ms | parse ${fmtMs(real.parseMs.medianMs)} ms | chat duplication ${real.duplicateSharePct}% (${fmtBytes(real.duplicateChatBytes)})`
      );
      console.log(
        `  stringify range ${fmtMs(real.stringifyMs.minMs)}-${fmtMs(real.stringifyMs.maxMs)} ms; parse range ${fmtMs(real.parseMs.minMs)}-${fmtMs(real.parseMs.maxMs)} ms; ${real.iterations} iterations`
      );
    } else {
      console.log('Real PM data: not available (see warnings).');
    }

    if (report.snapshot.synthetic.length > 0) {
      printTable(
        ['Scenario', 'WS', 'Msgs', 'Tasks', 'Payload MiB', 'Dup %', 'Stringify ms', 'Parse ms', 'Roundtrip ms'],
        report.snapshot.synthetic.map((row) => [
          row.label,
          row.workspaces,
          fmtInt(row.messages),
          fmtInt(row.tasks),
          row.payloadMiB.toFixed(2),
          row.duplicateSharePct === null ? 'n/a' : row.duplicateSharePct.toFixed(1),
          fmtMs(row.stringifyMs.medianMs),
          fmtMs(row.parseMs.medianMs),
          fmtMs(row.roundtripMs.medianMs)
        ])
      );
      console.log(
        'Synthetic messages are deterministic 500-2000 chars each; each message is serialized twice (leader.chat + leader.timeline). >100 MiB payload scenarios use at most 3 iterations.'
      );
    }
  }

  if (report.sessions) {
    printHeader('2. Session history reads (session.v4.jsonl.zstd)');
    const sessions = report.sessions;
    if (!sessions.available) {
      console.log(`Sessions dir not found: ${sessions.directory}`);
    } else {
      console.log(`Directory: ${sessions.directory}`);
      console.log(
        `Found ${sessions.fileCount} files, ${fmtBytes(sessions.totalCompressedBytes)} total; largest: ${sessions.largest?.directoryName ?? 'n/a'} (${fmtBytes(sessions.largest?.compressedBytes)})`
      );
      printTable(
        ['Session file (dir)', 'Compressed KiB'],
        sessions.topFiles.map((file) => [file.directoryName, (file.compressedBytes / 1024).toFixed(1)])
      );
      if (sessions.detailed.length > 0) {
        printTable(
          ['Session', 'Compressed KiB', 'JSONL MiB', 'Events', 'User msgs', 'Decompress ms', 'Parse ms', 'Full read ms', 'Iters'],
          sessions.detailed.map((row) => [
            row.directoryName,
            (row.compressedBytes / 1024).toFixed(1),
            row.decompressedMiB === null ? 'n/a' : row.decompressedMiB.toFixed(2),
            fmtInt(row.eventCount),
            fmtInt(row.userMessageCount),
            fmtMs(row.fullRead.decompressMs.medianMs),
            fmtMs(row.fullRead.parseMs.medianMs),
            fmtMs(row.fullRead.totalMs.medianMs),
            row.iterations
          ])
        );
        printTable(
          ['Session', 'Tail events', 'Tail KiB', 'Tail %', 'Tail parse ms', 'Decode+tail ms'],
          sessions.detailed.map((row) => [
            row.directoryName,
            fmtInt(row.tail.events),
            (row.tail.bytes / 1024).toFixed(1),
            row.tail.sharePct === null ? 'n/a' : row.tail.sharePct.toFixed(2),
            fmtMs(row.tail.parseMs.medianMs),
            fmtMs(row.tail.decodeAndTailParseMs.medianMs)
          ])
        );
        console.log(
          `Full read = read + zstd decompress + UTF-8 decode + split + JSON.parse(all lines). Tail = last ${sessions.tailEvents} JSONL events. Decode+tail still decodes the whole frame but parses only the tail.`
        );
      }
      if (!sessions.zstdSupported) console.log('zstd: native zlib.zstdDecompressSync unavailable.');
    }
  }

  if (report.git) {
    printHeader('3. Git command cost');
    const git = report.git;
    if (!git.available) {
      console.log('Git not available: repository not detected.');
    } else {
      console.log(
        `Repo: ${git.repoRoot} | base: ${git.base} | GIT_OPTIONAL_LOCKS=0 | medians over up to 5 runs`
      );
      printTable(
        [
          'Target',
          'Branch',
          'diff files',
          'status files',
          'changedFiles',
          'diff ms',
          'status ms',
          'rev-parse ms',
          'Note'
        ],
        git.targets.map((target) => [
          target.label,
          target.branch ?? 'n/a',
          target.diffFiles ?? 'n/a',
          target.statusFiles ?? 'n/a',
          target.changedFiles ?? 'n/a',
          fmtMs(target.commands?.diff?.medianMs),
          fmtMs(target.commands?.status?.medianMs),
          fmtMs(target.commands?.revParseHead?.medianMs),
          (target.notes ?? []).join('; ')
        ])
      );
      if (git.twelveFileScenario) {
        const twelve = git.twelveFileScenario;
        const statusDelta =
          twelve.mainStatusMedianMs !== null && twelve.statusMedianMs !== null
            ? round(twelve.statusMedianMs - twelve.mainStatusMedianMs, 2)
            : null;
        console.log(
          `12-file scenario: ${twelve.label} reports status=${twelve.statusFiles}, diff=${twelve.diffFiles} -> changedFiles=${twelve.changedFiles} (orchestrator max formula); status ${fmtMs(twelve.statusMedianMs)} ms vs main ${fmtMs(twelve.mainStatusMedianMs)} ms (delta ${statusDelta === null ? 'n/a' : `${statusDelta} ms`}); diff+status parallel wall estimate ~${fmtMs(twelve.diffStatusParallelEstimateMs)} ms.`
        );
      }
      for (const note of git.notes) console.log(`- ${note}`);
    }
  }

  if (report.amplification) {
    printHeader('4. Title-refresh amplification model (disk-replay estimate)');
    const amp = report.amplification;
    if (!amp.available) {
      console.log(`Not available: ${amp.reason}`);
    } else {
      console.log(
        `Largest session: ${amp.session.directoryName} (${fmtBytes(amp.session.compressedBytes)} zstd -> ${fmtBytes(amp.session.decompressedBytes)}, ${fmtInt(amp.session.eventCount)} events, ${fmtInt(amp.session.userMessageCount)} user/message)`
      );
      console.log(
        `Measured full readEvents: ${fmtMs(amp.session.fullReadMs)} ms | tail(${amp.session.tailEvents}) parse: ${fmtMs(amp.session.tailParseMs)} ms | decode+tail: ${fmtMs(amp.session.decodeAndTailParseMs)} ms`
      );
      console.log(`Basis: ${amp.basis}`);
      if (amp.sourceState?.available) {
        console.log(
          `Source probe: buildSnapshot title trigger=${String(amp.sourceState.buildSnapshotTriggersTitleRefresh)}; refresh full read=${String(amp.sourceState.fullReadEventsInRefresh)}; bounded tail=${String(amp.sourceState.boundedTailReadInRefresh)}${amp.sourceState.titleTailReadEvents === null ? '' : ` (${amp.sourceState.titleTailReadEvents} events)`}; session/event direct title=${String(amp.sourceState.sessionEventGeneratesTitleDirectly)}`
        );
      }
      console.log(
        'Model: one full readEvents per snapshot per untitled active session; 120 ms = busy broadcast floor, 1500 ms = quiet activity ceiling.'
      );
      printTable(
        ['Interval ms', 'Sessions', 'Calls/min', 'CPU ms/s', 'CPU ms/min', 'Core %', 'Per-snapshot ms', 'Budget %'],
        amp.scenarios.map((row) => [
          row.intervalMs,
          row.concurrency,
          fmtNum(row.callsPerMin, 1),
          fmtNum(row.cpuMsPerSec, 0),
          fmtNum(row.cpuMsPerMin, 0),
          fmtNum(row.coreSharePct, 1),
          fmtNum(row.perSnapshotMs, 0),
          fmtNum(row.perSnapshotBudgetSharePct, 0)
        ])
      );
      printTable(
        ['Interval ms', 'Sessions', 'Calls/min', 'Compressed MiB/s', 'Compressed MiB/min', 'Decoded MiB/s', 'Decoded MiB/min'],
        amp.scenarios.map((row) => [
          row.intervalMs,
          row.concurrency,
          fmtNum(row.callsPerMin, 1),
          fmtNum(row.compressedReadMiBPerSec, 1),
          fmtNum(row.compressedReadMiBPerMin, 1),
          fmtNum(row.decodedMiBPerSec, 1),
          fmtNum(row.decodedMiBPerMin, 1)
        ])
      );
      console.log(
        'Core % = CPU ms/s / 1000 * 100 (share of one core). Budget % = per-snapshot CPU / snapshot interval. Values above 100% mean more than one core of measured work per interval.'
      );

      printTable(
        ['Option', 'Per call ms', 'Calls/min', 'CPU ms/min', 'Core %', 'Reduction vs full'],
        amp.optimization.map((row) => [
          row.name,
          fmtMs(row.perCallMs),
          fmtNum(row.callsPerMin, 2),
          fmtNum(row.cpuMsPerMin, 1),
          fmtNum(row.coreSharePct, 2),
          row.reductionVsFull === null ? 'n/a' : `${row.reductionVsFull}x`
        ])
      );
      for (const row of amp.optimization) {
        console.log(`- ${row.name}: ${row.assumption}`);
      }

      if (Object.keys(amp.crossChecks).length > 0) {
        const cc = amp.crossChecks;
        const parts = [];
        if (cc.realSnapshotStringifyX) parts.push(`${cc.realSnapshotStringifyX}x real snapshot stringify`);
        if (cc.realSnapshotParseX) parts.push(`${cc.realSnapshotParseX}x real snapshot parse`);
        if (cc.realSnapshotPayloadX) parts.push(`${cc.realSnapshotPayloadX}x real snapshot payload (bytes)`);
        if (cc.gitStatus12X) parts.push(`${cc.gitStatus12X}x 12-file git status`);
        if (cc.gitDiffStatus12X) parts.push(`${cc.gitDiffStatus12X}x 12-file diff+status parallel`);
        console.log(`Cross-check: full readEvents = ${parts.join(', ')}.`);
      }
      console.log('Model notes:');
      for (const note of amp.model) console.log(`- ${note}`);
    }
  }

  if (report.warnings.length > 0) {
    printHeader('Warnings');
    for (const warning of report.warnings) console.log(`- ${warning}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  const warnings = [];
  const report = {
    tool: 'scripts/perf-repro.mjs',
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      zstd: ZSTD_AVAILABLE ? 'node:zlib.zstdDecompressSync' : 'unavailable',
      git: gitVersion(),
      checkout: ROOT,
      cwd: process.cwd(),
      dshHome: opts.dshHome
    },
    options: {
      iterations: opts.iterations,
      messages: opts.messages,
      tasks: opts.tasks,
      workspaces: opts.workspaces,
      concurrency: opts.concurrency,
      intervals: opts.intervals,
      tailEvents: opts.tailEvents,
      topSessions: opts.topSessions,
      worktrees: opts.worktrees,
      allWorktrees: opts.allWorktrees,
      repo: opts.repo,
      base: opts.base,
      pmDir: opts.pmDir,
      sessionsDir: opts.sessionsDir,
      skip: [...opts.skip]
    },
    snapshot: null,
    sessions: null,
    git: null,
    sourceState: probeRuntimeHubSource(),
    amplification: null,
    warnings
  };

  if (!opts.skip.has('snapshot')) {
    report.snapshot = runSnapshotSection(opts, warnings);
  }
  if (!opts.skip.has('sessions')) {
    report.sessions = runSessionsSection(opts, warnings);
  }
  if (!opts.skip.has('git')) {
    report.git = runGitSection(opts, warnings);
  }
  if (!opts.skip.has('amplification') && !opts.skip.has('sessions')) {
    let largestDetail = null;
    if (report.sessions?.detailed?.length) {
      const largest = report.sessions.largest;
      largestDetail =
        report.sessions.detailed.find((session) => largest && samePath(session.file, largest.file)) ??
        report.sessions.detailed[0];
    }
    report.amplification = buildAmplificationModel(largestDetail, opts, {
      realSnapshot: report.snapshot?.real ?? null,
      git: report.git,
      sourceState: report.sourceState
    });
    if (!report.amplification.available) {
      warnings.push('Amplification model skipped: no measurable session was available.');
    }
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printHuman(report);
  }
}

try {
  main();
} catch (error) {
  console.error(`perf-repro failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
