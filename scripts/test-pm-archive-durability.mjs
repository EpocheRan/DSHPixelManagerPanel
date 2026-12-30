import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM Archive Durability Test Failed: ${msg}`);
  }
}

function sha1Short(seed) {
  return crypto.createHash('sha1').update(seed).digest('hex').slice(0, 8);
}

function legacyArchiveId(name, workspaceId, repoPath, rootCommit) {
  return `${sanitizeSlug(name)}--${sha1Short(`${workspaceId}:${repoPath}:${rootCommit ?? ''}`)}`;
}

function stableArchiveId(name, workspaceId) {
  return `${sanitizeSlug(name)}--${sha1Short(`pixel-pm-workspace-v2:${workspaceId}`)}`;
}

function sanitizeSlug(name) {
  return (
    name
      .trim()
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'workspace'
  );
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function initRepo(root, label) {
  const repoPath = path.join(root, label);
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, ['init', '-b', 'main']);
  git(repoPath, ['config', 'user.email', 'test@example.com']);
  git(repoPath, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoPath, 'README.md'), `# ${label}\n`, 'utf8');
  git(repoPath, ['add', 'README.md']);
  git(repoPath, ['commit', '-m', 'chore: init']);
  return { path: repoPath, rootCommit: git(repoPath, ['rev-parse', 'HEAD']) };
}

function initUnbornRepo(root, label) {
  const repoPath = path.join(root, label);
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, ['init', '-b', 'main']);
  git(repoPath, ['config', 'user.email', 'test@example.com']);
  git(repoPath, ['config', 'user.name', 'Test User']);
  return repoPath;
}

function commitNewFile(repoPath, fileName, content, message) {
  fs.writeFileSync(path.join(repoPath, fileName), content, 'utf8');
  git(repoPath, ['add', fileName]);
  git(repoPath, ['commit', '-m', message]);
  return git(repoPath, ['rev-parse', 'HEAD']);
}

function welcomeSegment(segId, createdAt, name) {
  return {
    id: segId,
    dateLabel: '12/29',
    title: '今日工作流',
    createdAt,
    messages: [
      {
        id: `msg-welcome-${segId}`,
        role: 'ai',
        text: `已就绪，我是 ${name} 的项目经理。`,
        timestamp: createdAt
      }
    ]
  };
}

function welcomeMessage(segId, createdAt, name) {
  return {
    id: `msg-welcome-${segId}`,
    role: 'ai',
    text: `已就绪，我是 ${name} 的项目经理。`,
    timestamp: createdAt
  };
}

function card(branch, updatedAt, status = 'merged') {
  return {
    branch,
    worktreePath: path.join('C:\\fake', branch),
    baseBranch: 'main',
    titles: [`task ${branch}`],
    changedFiles: 2,
    conflicts: 0,
    testsPassed: true,
    status,
    updatedAt
  };
}

function dispatched(kind, title, dispatchedAt, awaitingReport = false) {
  return { kind, title, awaitingReport, dispatchedAt };
}

function defaultProjectMarkdown(name) {
  return [
    `# ${name}`,
    '',
    '## 当前主线',
    '- 暂无',
    '',
    '## 核心模块地图',
    '- `README.md`',
    '',
    '## 近期交付',
    '- 暂无',
    ''
  ].join('\n');
}

function defaultMemoryMarkdown(name) {
  return [
    `# ${name} Memory`,
    '',
    '## 协作口径与长期习惯',
    '- 按工作连续性调度工作区一级会话，减少无谓上下文割裂',
    ''
  ].join('\n');
}

function makeMeta(overrides) {
  const createdAt = overrides.createdAt ?? new Date().toISOString();
  return {
    archiveId: overrides.archiveId,
    workspaceId: overrides.workspaceId ?? null,
    workspaceName: overrides.workspaceName ?? 'MainApp',
    lastPath: overrides.lastPath,
    gitRemoteUrl: overrides.gitRemoteUrl ?? null,
    repoRootCommit: overrides.repoRootCommit ?? null,
    unboundAt: overrides.unboundAt ?? null,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
    customRepoSources: overrides.customRepoSources ?? [],
    excludedRepoSources: overrides.excludedRepoSources ?? [],
    pendingNotes: overrides.pendingNotes ?? [],
    readyWorktrees: overrides.readyWorktrees ?? [],
    readCompletedSessionIds: overrides.readCompletedSessionIds ?? [],
    quickQa: overrides.quickQa ?? null,
    ...(overrides.pmSessionId !== undefined ? { pmSessionId: overrides.pmSessionId } : {}),
    ...(overrides.pmModelLabel !== undefined ? { pmModelLabel: overrides.pmModelLabel } : {}),
    ...(overrides.quickQaSessionId !== undefined ? { quickQaSessionId: overrides.quickQaSessionId } : {}),
    ...(overrides.dispatchedSessions !== undefined
      ? { dispatchedSessions: overrides.dispatchedSessions }
      : {})
  };
}

function seedArchive(store, meta, files = {}) {
  store.saveMeta(meta);
  const dir = store.findArchiveDir(meta.archiveId);
  fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
  if (files.projectMd !== undefined) {
    fs.writeFileSync(path.join(dir, 'project.md'), files.projectMd, 'utf8');
  }
  if (files.memoryMd !== undefined) {
    fs.writeFileSync(path.join(dir, 'memory.md'), files.memoryMd, 'utf8');
  }
  if (files.prefs !== undefined && Object.keys(files.prefs).length > 0) {
    store.writePrefOverrides(meta.archiveId, files.prefs);
  }
  if (files.timeline) {
    store.writeTimeline(meta.archiveId, files.timeline);
  }
}

function readMetaRaw(store, archiveId) {
  return fs.readFileSync(path.join(store.findArchiveDir(archiveId), 'meta.json'), 'utf8');
}

function readTimelineRaw(store, archiveId) {
  const historyDir = path.join(store.findArchiveDir(archiveId), 'history');
  const files = fs
    .readdirSync(historyDir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  return files.map((name) => [name, fs.readFileSync(path.join(historyDir, name), 'utf8')]);
}

async function createImports() {
  const load = async (rel) => import(pathToFileURL(path.join(ROOT, 'dist', rel)).href);
  const [{ PmStore }, { RuntimeHub }, { WorktreeOrchestrator }, { ContextGovernor }] = await Promise.all([
    load('storage/pm-store.js'),
    load('host/runtime-hub.js'),
    load('host/worktree-orchestrator.js'),
    load('host/context-governor.js')
  ]);
  return { PmStore, RuntimeHub, WorktreeOrchestrator, ContextGovernor };
}

function createHarness(imports, home, workspaceDefs, options = {}) {
  const { PmStore, RuntimeHub, WorktreeOrchestrator, ContextGovernor } = imports;
  const entries = workspaceDefs.map((def) => {
    const defaultEnvironmentId = def.defaultEnvironmentId ?? `env-${def.id}`;
    return {
      id: def.id,
      title: def.title,
      path: def.path,
      listed: def.listed !== false,
      gettable: def.gettable !== false,
      pathUnavailable: def.pathUnavailable === true,
      entity: {
        id: def.id,
        defaultEnvironmentId,
        title: def.title,
        sessionIds: def.sessionIds ?? [],
        createdAt: '2026-12-29T02:59:30.986Z',
        updatedAt: '2026-12-29T15:09:17.897Z'
      }
    };
  });
  const state = { available: options.available !== false };
  const listeners = new Map();
  const services = {};
  const wsReg = {
    list: () => entries.filter((entry) => entry.listed).map((entry) => entry.entity),
    get: (id) => {
      const entry = entries.find((item) => item.id === id);
      return entry && entry.gettable ? entry.entity : undefined;
    },
    resolveBySession: () => undefined,
    archiveSession: async () => undefined,
    unarchiveSession: async () => undefined,
    environments: {
      mainDirectory: (envId) => {
        const entry = entries.find((item) => item.entity.defaultEnvironmentId === envId);
        if (!entry || entry.pathUnavailable) {
          throw new Error('workspace environment unavailable');
        }
        return entry.path;
      }
    }
  };
  const ctx = {
    get: (name) => {
      if (name === 'workspaceRegistry') return state.available ? wsReg : undefined;
      return services[name];
    },
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    effect: (callback) => {
      const dispose = callback();
      return typeof dispose === 'function' ? dispose : () => undefined;
    }
  };
  const store = new PmStore(home);
  const orchestrator = new WorktreeOrchestrator(ctx, store);
  const governor = new ContextGovernor(ctx, store);
  const hub = new RuntimeHub(ctx, store, orchestrator, governor);
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(...args);
    }
  };
  return { store, hub, orchestrator, state, entries, emit, ctx };
}

async function testUnloadRestartAndPathFailure(imports, tmpRoot) {
  const home = path.join(tmpRoot, 'home-unload');
  const pathA = path.join(tmpRoot, 'unload-a');
  const pathB = path.join(tmpRoot, 'unload-b');
  fs.mkdirSync(pathA, { recursive: true });
  fs.mkdirSync(pathB, { recursive: true });
  const workspaceDefs = [
    { id: 'ws-unload-a', title: 'Alpha', path: pathA },
    { id: 'ws-unload-b', title: 'Beta', path: pathB }
  ];
  const harness = createHarness(imports, home, workspaceDefs);
  const { store, hub, state, entries } = harness;
  const first = hub.buildSnapshot();
  assert(first.leaders.length === 2, 'expected two workspaces after initial snapshot');
  const archiveByWs = new Map(first.leaders.map((leader) => [leader.workspaceId, leader.archiveId]));
  const archiveA = archiveByWs.get('ws-unload-a');
  const archiveB = archiveByWs.get('ws-unload-b');

  store.setPmSessionId(archiveA, 'pm-session-a');
  store.trackDispatchedSession(archiveA, 'desk-session-a', 'desk', 'Unload task A');
  store.addPendingNote(archiveA, 'keep note', 'test');
  store.upsertReadyWorktree(archiveA, card('pm/a', '2026-12-29T14:00:00.000Z'));
  store.markSessionCompletedRead(archiveA, 'desk-session-a');
  store.writeManagedFile(archiveA, 'project.md', '# Alpha custom\n\nkeep me\n');
  store.writeManagedFile(archiveA, 'memory.md', '# Alpha Memory\n\n- keep memory\n');
  store.writePrefOverrides(archiveA, { isolation: 'shared' });
  store.appendPmMessage(archiveA, 'Alpha', { role: 'user', text: 'unload-marker' });
  store.setPmSessionId(archiveB, 'pm-session-b');
  store.appendPmMessage(archiveB, 'Beta', { role: 'user', text: 'beta-marker' });

  const beforeA = readMetaRaw(store, archiveA);
  const beforeB = readMetaRaw(store, archiveB);
  const historyA = readTimelineRaw(store, archiveA);
  const historyB = readTimelineRaw(store, archiveB);

  // 1. Registry leaves ACTIVE during host shutdown: strict ctx.get() returns undefined.
  state.available = false;
  const staleDuringUnload = hub.buildSnapshot();
  assert(staleDuringUnload.leaders.length === 2, 'unavailable registry should reuse the last healthy snapshot');
  hub.notifyChanged();
  hub.scheduleBroadcast();
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert(readMetaRaw(store, archiveA) === beforeA, 'unload window changed archive A metadata');
  assert(readMetaRaw(store, archiveB) === beforeB, 'unload window changed archive B metadata');
  assert(store.getMetaByArchiveId(archiveA).workspaceId === 'ws-unload-a', 'A was unbound during unload');
  assert(store.getMetaByArchiveId(archiveB).workspaceId === 'ws-unload-b', 'B was unbound during unload');
  assert(store.listUnboundArchives().length === 0, 'unload window created unbound archives');

  // 2. Registry is ACTIVE but one workspace environment path is temporarily unresolvable.
  state.available = true;
  entries[1].pathUnavailable = true;
  const staleOnIncomplete = hub.buildSnapshot();
  assert(staleOnIncomplete.leaders.length === 2, 'incomplete registry projection should reuse the last healthy snapshot');
  entries[1].pathUnavailable = false;
  assert(readMetaRaw(store, archiveA) === beforeA, 'incomplete projection wrote archive A');
  assert(store.getMetaByArchiveId(archiveB).workspaceId === 'ws-unload-b', 'incomplete projection unbound B');

  // 3. Restart from disk with a fresh plugin instance and the same registry.
  const restarted = createHarness(imports, home, workspaceDefs);
  const snapshot = restarted.hub.buildSnapshot();
  assert(snapshot.leaders.length === 2, 'restart lost workspace leaders');
  const restartedArchiveByWs = new Map(
    snapshot.leaders.map((leader) => [leader.workspaceId, leader.archiveId])
  );
  assert(restartedArchiveByWs.get('ws-unload-a') === archiveA, 'restart changed archive A id');
  assert(restartedArchiveByWs.get('ws-unload-b') === archiveB, 'restart changed archive B id');
  assert(readMetaRaw(restarted.store, archiveA) === beforeA, 'restart changed archive A metadata');
  assert(readMetaRaw(restarted.store, archiveB) === beforeB, 'restart changed archive B metadata');
  assert(JSON.stringify(readTimelineRaw(restarted.store, archiveA)) === JSON.stringify(historyA), 'restart changed A history');
  assert(JSON.stringify(readTimelineRaw(restarted.store, archiveB)) === JSON.stringify(historyB), 'restart changed B history');
  const restartedMetaA = restarted.store.getMetaByArchiveId(archiveA);
  assert(restartedMetaA.pmSessionId === 'pm-session-a', 'pmSessionId lost across restart');
  assert(restartedMetaA.dispatchedSessions?.['desk-session-a']?.title === 'Unload task A', 'dispatched session lost');
  assert(restartedMetaA.pendingNotes.length === 1, 'pending note lost');
  assert(restartedMetaA.readyWorktrees.length === 1, 'ready worktree lost');
  assert(restartedMetaA.readCompletedSessionIds.includes('desk-session-a'), 'read flag lost');
  assert(snapshot.leaders.every((leader) => leader.suggestedRecovery === null), 'healthy restart suggested recovery');
}

async function testMigrateActiveWithNewData(imports, tmpRoot) {
  const home = path.join(tmpRoot, 'home-migrate-data');
  const repo = initRepo(tmpRoot, 'migrate-data-repo');
  const workspaceDef = { id: 'ws-migrate-data', title: 'MainApp', path: repo.path };
  const ws = { workspaceId: workspaceDef.id, name: workspaceDef.title, path: repo.path };
  const oldId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, '');
  const newId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, repo.rootCommit);
  const oldCreated = '2026-12-29T08:52:24.869Z';
  const oldUnbound = '2026-12-29T14:57:10.430Z';
  const newCreated = '2026-12-29T14:57:23.830Z';
  const harness = createHarness(imports, home, [workspaceDef]);
  const { store, hub } = harness;

  seedArchive(
    store,
    makeMeta({
      archiveId: oldId,
      workspaceId: null,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: oldUnbound,
      createdAt: oldCreated,
      updatedAt: oldUnbound,
      pmSessionId: 'pm-old',
      pmModelLabel: 'old-model',
      dispatchedSessions: {
        'desk-old-1': dispatched('desk', 'old desk 1', '2026-12-29T14:54:00.000Z', false),
        'qa-old-1': dispatched('qa', 'old qa 1', '2026-12-29T14:40:00.000Z', false),
        'shared-desk': {
          ...dispatched('desk', 'shared desk', '2026-12-29T14:50:00.000Z', false),
          lastReportedSeq: 42
        }
      },
      pendingNotes: [
        {
          id: 'pn-old-1',
          text: 'old pending note',
          source: 'test',
          target: 'memory.md',
          createdAt: '2026-12-29T14:30:00.000Z'
        }
      ],
      readyWorktrees: [
        card('pm/old-1', '2026-12-29T14:48:55.271Z'),
        card('pm/old-2', '2026-12-29T14:42:16.327Z')
      ],
      customRepoSources: ['docs/old.md', 'shared.md'],
      excludedRepoSources: ['docs/excluded-by-old.md'],
      readCompletedSessionIds: ['desk-old-1'],
      mergedFromArchiveIds: []
    }),
    {
      projectMd: '# MainApp\n\n## 当前主线\n- 已完成旧工位合并\n\n## 近期交付\n- 已合并 `pm/old-1`\n',
      memoryMd: '# MainApp Memory\n\n## 协作口径与长期习惯\n- 旧记忆必须保留\n',
      prefs: {
        taskModel: { mode: 'custom', provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' }
      },
      timeline: [
        {
          id: 'seg-old',
          dateLabel: '12/29',
          title: '今日工作流',
          createdAt: oldCreated,
          messages: [
            welcomeMessage('seg-old', oldCreated, workspaceDef.title),
            {
              id: 'msg-old-ai',
              role: 'ai',
              text: '旧档案里的 AI 结论',
              timestamp: '2026-12-29T14:42:16.328Z'
            },
            {
              id: 'msg-old-sys',
              role: 'sys',
              text: '旧档案里的系统纪要',
              timestamp: '2026-12-29T14:42:20.000Z'
            }
          ]
        }
      ]
    }
  );

  seedArchive(
    store,
    makeMeta({
      archiveId: newId,
      workspaceId: workspaceDef.id,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: null,
      createdAt: newCreated,
      updatedAt: '2026-12-29T15:09:17.920Z',
      pmSessionId: 'pm-new',
      pmModelLabel: 'new-model',
      quickQaSessionId: 'qa-session-live',
      quickQa: {
        title: '当前只读调研',
        updatedAt: '2026-12-29T15:09:17.908Z',
        status: 'running',
        logs: [{ role: 'user', text: '调研问题', timestamp: '2026-12-29T15:09:17.908Z' }]
      },
      dispatchedSessions: {
        'desk-new-1': dispatched('desk', 'new desk 1', '2026-12-29T15:07:16.765Z', true),
        'qa-session-live': dispatched('qa', '当前只读调研', '2026-12-29T15:09:17.920Z', true),
        // Same dispatchedAt as the legacy record: the reported/false state must win.
        'shared-desk': dispatched('desk', 'shared desk', '2026-12-29T14:50:00.000Z', true)
      },
      pendingNotes: [
        {
          id: 'pn-new-1',
          text: 'new pending note',
          source: 'test',
          target: 'project.md',
          createdAt: '2026-12-29T15:01:00.000Z'
        }
      ],
      readyWorktrees: [],
      customRepoSources: ['docs/new.md', 'shared.md'],
      excludedRepoSources: ['docs/old.md'],
      readCompletedSessionIds: ['qa-old-1']
    }),
    {
      projectMd: defaultProjectMarkdown(workspaceDef.title),
      memoryMd: defaultMemoryMarkdown(workspaceDef.title),
      prefs: {},
      timeline: [
        {
          id: 'seg-new',
          dateLabel: '12/29',
          title: '今日工作流',
          createdAt: newCreated,
          messages: [
            welcomeMessage('seg-new', newCreated, workspaceDef.title),
            {
              id: 'msg-new-user',
              role: 'user',
              text: '重启之后的新消息不能丢',
              timestamp: '2026-12-29T15:08:00.000Z'
            }
          ]
        }
      ]
    }
  );

  const bundle = store.ensureProjectArchive(ws);
  assert(bundle.meta.archiveId === newId, `active archive was switched unexpectedly: ${bundle.meta.archiveId}`);
  assert(bundle.meta.workspaceId === workspaceDef.id && bundle.meta.unboundAt === null, 'active binding not preserved');
  assert(bundle.meta.pmSessionId === 'pm-new', 'current pmSessionId was replaced');
  assert(bundle.meta.previousPmSessionIds?.includes('pm-old'), 'old pmSessionId reference was lost');
  assert(bundle.meta.mergedFromArchiveIds?.includes(oldId), 'mergedFromArchiveIds missing legacy id');
  assert(bundle.meta.createdAt === oldCreated, 'createdAt was not recovered to the legacy creation time');
  assert(
    Object.keys(bundle.meta.dispatchedSessions ?? {}).length === 5,
    `dispatched session union mismatch: ${JSON.stringify(Object.keys(bundle.meta.dispatchedSessions ?? {}))}`
  );
  assert(bundle.meta.dispatchedSessions?.['desk-old-1'] && bundle.meta.dispatchedSessions?.['desk-new-1'], 'dispatched union missing entries');
  assert(
    bundle.meta.dispatchedSessions?.['shared-desk']?.awaitingReport === false &&
      bundle.meta.dispatchedSessions?.['shared-desk']?.lastReportedSeq === 42,
    'same-timestamp dispatched merge regressed reported state'
  );
  assert(
    bundle.meta.customRepoSources.includes('docs/new.md') &&
      bundle.meta.customRepoSources.includes('shared.md') &&
      !bundle.meta.customRepoSources.includes('docs/old.md'),
    'repo source conflict resolution lost target precedence'
  );
  assert(
    bundle.meta.excludedRepoSources.includes('docs/old.md') &&
      bundle.meta.excludedRepoSources.includes('docs/excluded-by-old.md'),
    'repo source exclusions were not merged'
  );
  assert(
    bundle.meta.customRepoSources.every((pathName) => !bundle.meta.excludedRepoSources.includes(pathName)),
    'merged repo sources still contain custom/excluded conflicts'
  );
  assert(bundle.meta.readyWorktrees.length === 2, 'readyWorktrees were not merged');
  assert(bundle.meta.pendingNotes.length === 2, 'pendingNotes were not merged');
  assert(
    bundle.meta.readCompletedSessionIds.includes('desk-old-1') &&
      bundle.meta.readCompletedSessionIds.includes('qa-old-1'),
    'readCompletedSessionIds were not merged'
  );
  assert(bundle.meta.quickQa?.title === '当前只读调研', 'current quickQa was replaced by legacy data');
  assert(bundle.meta.quickQaSessionId === 'qa-session-live', 'current quickQaSessionId was replaced');
  assert(bundle.projectMd.includes('已完成旧工位合并'), 'legacy project.md content was lost');
  assert(bundle.memoryMd.includes('旧记忆必须保留'), 'legacy memory.md content was lost');
  assert(
    bundle.prefOverrides.taskModel?.mode === 'custom' &&
      bundle.prefOverrides.taskModel?.model === 'gemini-4-neon',
    'legacy preferences were not merged'
  );
  const allMessages = bundle.timeline.flatMap((segment) => segment.messages);
  const messageIds = new Set(allMessages.map((message) => message.id));
  assert(messageIds.has('msg-old-ai') && messageIds.has('msg-old-sys') && messageIds.has('msg-new-user'), 'timeline merge lost a message');
  assert(allMessages.filter((message) => message.id?.startsWith('msg-welcome-')).length === 1, 'timeline contains duplicate welcome messages');
  assert(bundle.suggestedRecovery === null, 'migration still suggested recovery');

  const legacyMeta = store.getMetaByArchiveId(oldId);
  assert(legacyMeta.mergedIntoArchiveId === newId, 'legacy backup was not marked merged');
  assert(legacyMeta.workspaceId === null && legacyMeta.unboundAt === oldUnbound, 'legacy backup binding changed unexpectedly');
  assert(fs.readFileSync(path.join(store.findArchiveDir(oldId), 'project.md'), 'utf8').includes('已完成旧工位合并'), 'legacy backup files were altered');
  assert(store.listUnboundArchives().length === 0, 'merged legacy archive still appears as recoverable');
  assert(store.findDispatchedSession('desk-old-1')?.meta.archiveId === newId, 'dispatched session resolved to merged backup');
  assert(store.findMetaByQuickQaSessionId('qa-session-live')?.archiveId === newId, 'quick QA resolved to merged backup');

  const snapshot = hub.buildSnapshot();
  assert(snapshot.leaders[0].suggestedRecovery === null, 'snapshot suggested recovery after migration');
  assert(snapshot.leaders[0].archiveId === newId, 'snapshot lost active archive id');
  const second = store.ensureProjectArchive(ws);
  assert(second.meta.archiveId === newId && second.timeline.flatMap((segment) => segment.messages).length === allMessages.length, 'migration was not idempotent');
  assert(store.listUnboundArchives().length === 0, 'second ensure exposed merged backup');
}

async function testMigrateBlankReplacementRestoresLegacy(imports, tmpRoot) {
  const home = path.join(tmpRoot, 'home-migrate-blank');
  const repo = initRepo(tmpRoot, 'migrate-blank-repo');
  const workspaceDef = { id: 'ws-migrate-blank', title: 'BlankFix', path: repo.path };
  const ws = { workspaceId: workspaceDef.id, name: workspaceDef.title, path: repo.path };
  const oldId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, '');
  const newId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, repo.rootCommit);
  const oldCreated = '2026-12-29T06:36:33.049Z';
  const oldUnbound = '2026-12-29T14:57:10.430Z';
  const newCreated = '2026-12-29T14:57:23.830Z';
  const harness = createHarness(imports, home, [workspaceDef]);
  const { store } = harness;

  seedArchive(
    store,
    makeMeta({
      archiveId: oldId,
      workspaceId: null,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: oldUnbound,
      createdAt: oldCreated,
      pmSessionId: 'pm-legacy',
      pmModelLabel: 'legacy-model',
      dispatchedSessions: {
        'desk-legacy': dispatched('desk', 'legacy task', '2026-12-29T14:00:00.000Z', false)
      },
      readyWorktrees: [card('pm/legacy', '2026-12-29T13:00:00.000Z')],
      readCompletedSessionIds: ['desk-legacy']
    }),
    {
      projectMd: '# BlankFix\n\n## 当前主线\n- 旧主线真实内容\n\n## 近期交付\n- 旧交付\n',
      memoryMd: '# BlankFix Memory\n\n## 协作口径与长期习惯\n- 旧口径\n',
      prefs: { isolation: 'ask' },
      timeline: [
        {
          id: 'seg-legacy',
          dateLabel: '12/29',
          title: '今日工作流',
          createdAt: oldCreated,
          messages: [
            welcomeMessage('seg-legacy', oldCreated, workspaceDef.title),
            {
              id: 'msg-legacy-user',
              role: 'user',
              text: '旧档历史消息',
              timestamp: '2026-12-29T14:00:00.000Z'
            },
            {
              id: 'msg-legacy-ai',
              role: 'ai',
              text: '旧档历史结论',
              timestamp: '2026-12-29T14:01:00.000Z'
            }
          ]
        }
      ]
    }
  );

  seedArchive(
    store,
    makeMeta({
      archiveId: newId,
      workspaceId: workspaceDef.id,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: null,
      createdAt: newCreated,
      updatedAt: newCreated,
      // An auto-created PM session id alone must NOT make a blank replacement look like user activity.
      pmSessionId: 'pm-auto-new',
      pmModelLabel: 'new-model'
    }),
    {
      projectMd: defaultProjectMarkdown(workspaceDef.title),
      memoryMd: defaultMemoryMarkdown(workspaceDef.title),
      prefs: {},
      timeline: [welcomeSegment('seg-new', newCreated, workspaceDef.title)]
    }
  );

  const bundle = store.ensureProjectArchive(ws);
  assert(bundle.meta.archiveId === oldId, `blank replacement should restore legacy archive, got ${bundle.meta.archiveId}`);
  assert(bundle.meta.workspaceId === workspaceDef.id && bundle.meta.unboundAt === null, 'legacy archive was not rebound');
  assert(bundle.meta.pmSessionId === 'pm-legacy', 'legacy pmSessionId was not restored');
  assert(bundle.meta.previousPmSessionIds?.includes('pm-auto-new'), 'auto-created replacement PM session reference was lost');
  assert(bundle.meta.createdAt === oldCreated, 'legacy createdAt was not preserved');
  assert(bundle.projectMd.includes('旧主线真实内容'), 'legacy project.md was lost');
  assert(bundle.memoryMd.includes('旧口径'), 'legacy memory.md was lost');
  assert(bundle.prefOverrides.isolation === 'worktree', `legacy isolation=ask should migrate transparently to worktree, got ${bundle.prefOverrides.isolation}`);
  const messages = bundle.timeline.flatMap((segment) => segment.messages);
  assert(messages.some((message) => message.id === 'msg-legacy-user') && messages.some((message) => message.id === 'msg-legacy-ai'), 'legacy timeline was lost');
  assert(bundle.suggestedRecovery === null, 'blank replacement migration still suggested recovery');
  const replacement = store.getMetaByArchiveId(newId);
  assert(replacement.workspaceId === null && replacement.mergedIntoArchiveId === oldId, 'blank replacement was not retired as merged backup');
  assert(store.listUnboundArchives().length === 0, 'merged blank replacement still visible as recoverable');
}

async function testMergeAfterManualRestoreBackToLegacy(imports, tmpRoot) {
  const home = path.join(tmpRoot, 'home-manual-restore');
  const repo = initRepo(tmpRoot, 'manual-restore-repo');
  const workspaceDef = { id: 'ws-manual-restore', title: 'ManualRestore', path: repo.path };
  const ws = { workspaceId: workspaceDef.id, name: workspaceDef.title, path: repo.path };
  const oldId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, '');
  const newId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, repo.rootCommit);
  const oldCreated = '2026-12-29T08:52:24.869Z';
  const newCreated = '2026-12-29T14:57:23.830Z';
  const harness = createHarness(imports, home, [workspaceDef]);
  const { store } = harness;

  seedArchive(
    store,
    makeMeta({
      archiveId: oldId,
      workspaceId: workspaceDef.id,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: null,
      createdAt: oldCreated,
      pmSessionId: 'pm-old',
      dispatchedSessions: {
        'desk-old': dispatched('desk', 'old task', '2026-12-29T14:00:00.000Z', false)
      },
      readyWorktrees: [card('pm/old', '2026-12-29T13:59:00.000Z')],
      readCompletedSessionIds: ['desk-old']
    }),
    {
      projectMd: '# ManualRestore\n\n## 当前主线\n- 旧档主线\n\n## 近期交付\n- 旧交付\n',
      memoryMd: '# ManualRestore Memory\n\n## 协作口径与长期习惯\n- 旧记忆\n',
      prefs: { isolation: 'shared' },
      timeline: [
        {
          id: 'seg-old',
          dateLabel: '12/29',
          title: '今日工作流',
          createdAt: oldCreated,
          messages: [
            welcomeMessage('seg-old', oldCreated, workspaceDef.title),
            {
              id: 'msg-old-user',
              role: 'user',
              text: '旧会话消息',
              timestamp: '2026-12-29T14:00:00.000Z'
            }
          ]
        }
      ]
    }
  );

  seedArchive(
    store,
    makeMeta({
      archiveId: newId,
      workspaceId: null,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: '2026-12-29T15:22:47.572Z',
      createdAt: newCreated,
      updatedAt: '2026-12-29T15:22:47.572Z',
      pmSessionId: 'pm-new',
      quickQaSessionId: 'qa-new',
      quickQa: {
        title: '新档调研',
        updatedAt: '2026-12-29T15:22:40.000Z',
        status: 'running',
        logs: [{ role: 'user', text: '新档问题', timestamp: '2026-12-29T15:22:40.000Z' }]
      },
      dispatchedSessions: {
        'desk-new': dispatched('desk', 'new task', '2026-12-29T15:22:00.000Z', true)
      },
      readCompletedSessionIds: ['desk-new']
    }),
    {
      projectMd: defaultProjectMarkdown(workspaceDef.title),
      memoryMd: defaultMemoryMarkdown(workspaceDef.title),
      prefs: {},
      timeline: [welcomeSegment('seg-new', newCreated, workspaceDef.title)]
    }
  );

  const bundle = store.ensureProjectArchive(ws);
  assert(bundle.meta.archiveId === oldId, `manual restore state should keep the active legacy archive, got ${bundle.meta.archiveId}`);
  assert(bundle.meta.pmSessionId === 'pm-old', 'manual restore state replaced the active legacy pmSessionId');
  assert(bundle.meta.previousPmSessionIds?.includes('pm-new'), 'unbound replacement pmSessionId was not retained');
  assert(bundle.meta.quickQaSessionId === 'qa-new' && bundle.meta.quickQa?.title === '新档调研', 'unbound replacement quickQa was lost');
  assert(bundle.meta.dispatchedSessions?.['desk-old'] && bundle.meta.dispatchedSessions?.['desk-new'], 'manual restore state lost dispatched sessions');
  assert(bundle.meta.readyWorktrees.length === 1, 'manual restore state lost ready worktrees');
  assert(bundle.meta.readCompletedSessionIds.includes('desk-old') && bundle.meta.readCompletedSessionIds.includes('desk-new'), 'manual restore state lost read flags');
  assert(bundle.projectMd.includes('旧档主线') && bundle.memoryMd.includes('旧记忆'), 'manual restore state lost legacy files');
  const mergedMessages = bundle.timeline.flatMap((segment) => segment.messages);
  assert(mergedMessages.some((message) => message.id === 'msg-old-user'), 'manual restore state lost legacy timeline');
  const replacement = store.getMetaByArchiveId(newId);
  assert(replacement.workspaceId === null && replacement.mergedIntoArchiveId === oldId, 'unbound replacement was not marked merged');
  assert(bundle.suggestedRecovery === null, 'manual restore migration still suggested recovery');
}

async function testQuickQaSessionIdStaysOwnedByActive(imports, tmpRoot) {
  const { PmStore } = imports;
  const repo = initRepo(tmpRoot, 'quickqa-id-repo');
  const workspaceDef = { id: 'ws-quickqa-id', title: 'QuickQaId', path: repo.path };
  const ws = { workspaceId: workspaceDef.id, name: workspaceDef.title, path: repo.path };
  const oldId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, '');
  const newId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, repo.rootCommit);
  const store = new PmStore(path.join(tmpRoot, 'home-quickqa-id'));
  seedArchive(
    store,
    makeMeta({
      archiveId: oldId,
      workspaceId: null,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: '2026-12-29T14:57:10.430Z',
      createdAt: '2026-12-29T08:00:00.000Z',
      quickQaSessionId: 'qa-source-orphan'
    }),
    {
      projectMd: defaultProjectMarkdown(workspaceDef.title),
      memoryMd: defaultMemoryMarkdown(workspaceDef.title),
      timeline: [welcomeSegment('seg-old-qa', '2026-12-29T08:00:00.000Z', workspaceDef.title)]
    }
  );
  seedArchive(
    store,
    makeMeta({
      archiveId: newId,
      workspaceId: workspaceDef.id,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: null,
      createdAt: '2026-12-29T14:57:23.830Z',
      quickQaSessionId: 'qa-target-active',
      quickQa: null,
      dispatchedSessions: {
        'desk-active': dispatched('desk', 'active task', '2026-12-29T15:00:00.000Z', false)
      }
    }),
    {
      projectMd: defaultProjectMarkdown(workspaceDef.title),
      memoryMd: defaultMemoryMarkdown(workspaceDef.title),
      timeline: [welcomeSegment('seg-new-qa', '2026-12-29T14:57:23.830Z', workspaceDef.title)]
    }
  );
  const bundle = store.ensureProjectArchive(ws);
  assert(bundle.meta.archiveId === newId, 'quickQa ownership fixture switched archive unexpectedly');
  assert(
    bundle.meta.quickQaSessionId === 'qa-target-active',
    'merge overwrote the active archive quickQaSessionId with an orphan id from the legacy archive'
  );
  assert(store.getMetaByArchiveId(oldId).mergedIntoArchiveId === newId, 'legacy quickQa archive was not marked merged');
}

async function testManualRebindDoesNotAutoMerge(imports, tmpRoot) {
  const { PmStore } = imports;
  const repo = initRepo(tmpRoot, 'manual-rebind-repo');
  const workspaceDef = { id: 'ws-manual-rebind', title: 'ManualRebind', path: repo.path };
  const ws = { workspaceId: workspaceDef.id, name: workspaceDef.title, path: repo.path };
  const oldId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, '');
  const newId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, repo.rootCommit);
  const store = new PmStore(path.join(tmpRoot, 'home-manual-rebind'));

  seedArchive(
    store,
    makeMeta({
      archiveId: oldId,
      workspaceId: workspaceDef.id,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: null,
      createdAt: '2026-12-29T08:00:00.000Z',
      pmSessionId: 'pm-old',
      dispatchedSessions: {
        'desk-old': dispatched('desk', 'old task', '2026-12-29T08:01:00.000Z', false)
      }
    }),
    {
      projectMd: '# ManualRebind\n\n## 当前主线\n- 旧主线\n\n## 近期交付\n- 旧交付\n',
      memoryMd: '# ManualRebind Memory\n\n## 协作口径与长期习惯\n- 旧记忆\n',
      timeline: [
        {
          id: 'seg-old',
          dateLabel: '12/29',
          title: '今日工作流',
          createdAt: '2026-12-29T08:00:00.000Z',
          messages: [
            welcomeMessage('seg-old', '2026-12-29T08:00:00.000Z', workspaceDef.title),
            { id: 'msg-old', role: 'user', text: '旧档消息', timestamp: '2026-12-29T08:01:00.000Z' }
          ]
        }
      ]
    }
  );
  seedArchive(
    store,
    makeMeta({
      archiveId: newId,
      workspaceId: null,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: '2026-12-29T14:57:10.430Z',
      createdAt: '2026-12-29T14:57:23.830Z',
      // Only an auto-created PM session id (no other activity): the old bug would bounce back to A.
      pmSessionId: 'pm-new'
    }),
    {
      projectMd: defaultProjectMarkdown(workspaceDef.title),
      memoryMd: defaultMemoryMarkdown(workspaceDef.title),
      timeline: [welcomeSegment('seg-new', '2026-12-29T14:57:23.830Z', workspaceDef.title)]
    }
  );

  const switched = store.rebindArchive(ws, newId);
  assert(switched.meta.archiveId === newId, 'manual rebind did not keep the chosen archive active');
  assert(switched.meta.unboundAt === null && switched.meta.unboundBy === null, 'manual rebind did not clear the chosen archive unbound state');
  assert(switched.meta.pmSessionId === 'pm-new', 'manual rebind was bounced back to the old archive');
  const retired = store.getMetaByArchiveId(oldId);
  assert(retired.workspaceId === null && retired.unboundBy === 'manual', 'manual rebind did not mark the replaced archive as manual');
  assert(!retired.mergedIntoArchiveId, 'manual rebind incorrectly marked the replaced archive as merged');
  assert(!switched.meta.mergedFromArchiveIds?.includes(oldId), 'manual rebind merged the previous active archive');
  assert(store.listUnboundArchives().some((archive) => archive.archiveId === oldId), 'manual-unbound archive is not available for manual recovery');

  const ensured = store.ensureProjectArchive(ws);
  assert(ensured.meta.archiveId === newId, 'ensureProjectArchive bounced back after manual rebind');
  assert(!store.getMetaByArchiveId(oldId).mergedIntoArchiveId, 'ensureProjectArchive auto-merged a manual-unbound archive');

  // Switching back must also work and must not silently absorb the other archive.
  const back = store.rebindArchive(ws, oldId);
  assert(back.meta.archiveId === oldId && back.meta.pmSessionId === 'pm-old', 'manual switch back failed');
  assert(store.getMetaByArchiveId(newId).unboundBy === 'manual', 'switch back did not mark the replaced archive manual');
  assert(!store.getMetaByArchiveId(newId).mergedIntoArchiveId, 'switch back auto-merged the replaced archive');
  assert(store.ensureProjectArchive(ws).meta.archiveId === oldId, 'ensureProjectArchive bounced after switching back');

  // New stable (v2) archive ids must never be auto-merged either.
  const repo2 = initRepo(tmpRoot, 'manual-rebind-v2-repo');
  const def2 = { id: 'ws-manual-rebind-v2', title: 'ManualRebindV2', path: repo2.path };
  const ws2 = { workspaceId: def2.id, name: def2.title, path: repo2.path };
  const store2 = new PmStore(path.join(tmpRoot, 'home-manual-rebind-v2'));
  const v2Bundle = store2.ensureProjectArchive(ws2);
  const v2Id = v2Bundle.meta.archiveId;
  store2.setPmSessionId(v2Id, 'pm-v2');
  const legacyId2 = legacyArchiveId(def2.title, def2.id, def2.path, repo2.rootCommit);
  seedArchive(
    store2,
    makeMeta({
      archiveId: legacyId2,
      workspaceId: null,
      workspaceName: def2.title,
      lastPath: def2.path,
      repoRootCommit: repo2.rootCommit,
      unboundAt: '2026-12-29T14:57:10.430Z',
      createdAt: '2026-12-29T14:57:23.830Z',
      pmSessionId: 'pm-legacy-v2'
    }),
    {
      projectMd: defaultProjectMarkdown(def2.title),
      memoryMd: defaultMemoryMarkdown(def2.title),
      timeline: [welcomeSegment('seg-legacy-v2', '2026-12-29T14:57:23.830Z', def2.title)]
    }
  );
  const switched2 = store2.rebindArchive(ws2, legacyId2);
  assert(switched2.meta.archiveId === legacyId2, 'v2 manual rebind did not keep the chosen legacy archive active');
  assert(store2.getMetaByArchiveId(v2Id).unboundBy === 'manual', 'v2 replaced archive was not marked manual');
  assert(!store2.getMetaByArchiveId(v2Id).mergedIntoArchiveId, 'v2 stable archive was auto-merged after manual rebind');
  assert(store2.ensureProjectArchive(ws2).meta.archiveId === legacyId2, 'v2 stable archive bounced back after manual rebind');
}

async function testAmbiguousLegacyCandidatesStayManual(imports, tmpRoot) {
  const { PmStore } = imports;
  const repo = initRepo(tmpRoot, 'ambiguous-repo');
  const workspaceDef = { id: 'ws-ambiguous', title: 'AmbiguousApp', path: repo.path };
  const ws = { workspaceId: workspaceDef.id, name: workspaceDef.title, path: repo.path };
  const emptyRootId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, '');
  const rootId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, repo.rootCommit);
  const store = new PmStore(path.join(tmpRoot, 'home-ambiguous'));
  for (const [archiveId, createdAt] of [
    [emptyRootId, '2026-12-29T08:00:00.000Z'],
    [rootId, '2026-12-29T14:57:23.830Z']
  ]) {
    seedArchive(
      store,
      makeMeta({
        archiveId,
        workspaceId: null,
        workspaceName: workspaceDef.title,
        lastPath: workspaceDef.path,
        repoRootCommit: repo.rootCommit,
        unboundAt: '2026-12-29T14:57:10.430Z',
        createdAt
      }),
      {
        projectMd: defaultProjectMarkdown(workspaceDef.title),
        memoryMd: defaultMemoryMarkdown(workspaceDef.title),
        timeline: [welcomeSegment(`seg-${archiveId}`, createdAt, workspaceDef.title)]
      }
    );
  }
  const bundle = store.ensureProjectArchive(ws);
  assert(bundle.meta.archiveId === stableArchiveId(ws.name, ws.workspaceId), 'ambiguous candidates should create a new stable archive');
  assert(bundle.meta.archiveId !== emptyRootId && bundle.meta.archiveId !== rootId, 'ambiguous migration auto-selected a candidate');
  assert(!store.getMetaByArchiveId(emptyRootId).mergedIntoArchiveId, 'ambiguous migration merged the empty-root candidate');
  assert(!store.getMetaByArchiveId(rootId).mergedIntoArchiveId, 'ambiguous migration merged the root-commit candidate');
  assert(store.listUnboundArchives().length === 2, 'ambiguous candidates should remain available for manual recovery');
  assert(bundle.suggestedRecovery !== null, 'ambiguous candidates should still offer recovery fallback');
}

async function testFirstCommitAcrossUnloadRestart(imports, tmpRoot) {
  const home = path.join(tmpRoot, 'home-first-commit');
  const repoPath = initUnbornRepo(tmpRoot, 'first-commit-repo');
  const workspaceDef = { id: 'ws-first-commit', title: 'FirstCommit', path: repoPath };
  const harness = createHarness(imports, home, [workspaceDef]);
  const first = harness.hub.buildSnapshot();
  const archiveId = first.leaders[0].archiveId;
  harness.store.setPmSessionId(archiveId, 'pm-first');
  harness.store.trackDispatchedSession(archiveId, 'desk-first', 'desk', 'before first commit');
  harness.store.appendPmMessage(archiveId, workspaceDef.title, { role: 'user', text: 'pre-commit history' });
  const metaBefore = readMetaRaw(harness.store, archiveId);
  const historyBefore = readTimelineRaw(harness.store, archiveId);

  const rootCommit = commitNewFile(repoPath, 'README.md', '# FirstCommit\n', 'chore: first commit');
  assert(rootCommit.length === 40, 'first commit fixture did not create a root commit');

  harness.state.available = false;
  harness.hub.buildSnapshot();
  assert(readMetaRaw(harness.store, archiveId) === metaBefore, 'unload after first commit changed archive metadata');
  harness.state.available = true;

  const restarted = createHarness(imports, home, [workspaceDef]);
  const snapshot = restarted.hub.buildSnapshot();
  assert(snapshot.leaders.length === 1 && snapshot.leaders[0].archiveId === archiveId, 'first commit restart changed archive id');
  assert(readMetaRaw(restarted.store, archiveId) === metaBefore, 'first commit restart changed archive metadata');
  assert(JSON.stringify(readTimelineRaw(restarted.store, archiveId)) === JSON.stringify(historyBefore), 'first commit restart changed history');
  assert(snapshot.unboundArchives.length === 0, 'first commit restart left stale unbound archives');
  assert(snapshot.leaders[0].suggestedRecovery === null, 'first commit restart suggested recovery');
}

async function testMultiWorkspaceDeletionAndFallback(imports, tmpRoot) {
  const home = path.join(tmpRoot, 'home-multi');
  const repo = initRepo(tmpRoot, 'multi-repo');
  const wsA = { id: 'ws-multi-a', title: 'MultiRepo', path: repo.path };
  const wsB = { id: 'ws-multi-b', title: 'MultiRepo', path: repo.path };
  const harness = createHarness(imports, home, [wsA, wsB]);
  const { store, hub, entries } = harness;

  const snapshot = hub.buildSnapshot();
  assert(snapshot.leaders.length === 2, 'two workspaces sharing a path should both load');
  const idA = snapshot.leaders.find((leader) => leader.workspaceId === wsA.id).archiveId;
  const idB = snapshot.leaders.find((leader) => leader.workspaceId === wsB.id).archiveId;
  assert(idA !== idB, 'workspaces sharing a path must not share an archive');
  store.appendPmMessage(idA, wsA.title, { role: 'user', text: 'A history' });
  store.appendPmMessage(idB, wsB.title, { role: 'user', text: 'B history' });
  store.setPmSessionId(idB, 'pm-b');
  const rawB = readMetaRaw(store, idB);

  // A appears deleted from list() while get() still returns it: pending/rollback deletion must not unbind.
  entries[0].listed = false;
  entries[0].gettable = true;
  hub.buildSnapshot();
  assert(store.getMetaByArchiveId(idA).workspaceId === wsA.id, 'pending delete unbound workspace A');
  assert(readMetaRaw(store, idB) === rawB, 'multi-workspace pending delete touched B');

  // Authoritative deletion: absent from both list() and get().
  entries[0].gettable = false;
  hub.buildSnapshot();
  const unboundA = store.getMetaByArchiveId(idA);
  assert(unboundA.workspaceId === null && unboundA.unboundAt !== null, 'confirmed deletion did not soft-unbind A');
  assert(unboundA.unboundAt === unboundA.updatedAt, 'soft-unbind timestamps mismatch');
  assert(readMetaRaw(store, idB) === rawB, 'deleting A changed B metadata');
  const historyA = store.readTimeline(idA, wsA.title);
  assert(historyA.flatMap((segment) => segment.messages).some((message) => message.text === 'A history'), 'deleting A destroyed its history');
  assert(store.listUnboundArchives().length === 1, 'deleted A not listed as unbound');

  // Re-open the same repo with a brand-new workspaceId: suggestion fallback must still work.
  const wsReopened = { id: 'ws-multi-reopened', title: 'MultiRepo', path: repo.path };
  entries.push({
    id: wsReopened.id,
    title: wsReopened.title,
    path: wsReopened.path,
    listed: true,
    gettable: true,
    pathUnavailable: false,
    entity: {
      id: wsReopened.id,
      defaultEnvironmentId: `env-${wsReopened.id}`,
      title: wsReopened.title,
      sessionIds: [],
      createdAt: '2026-12-29T16:00:00.000Z',
      updatedAt: '2026-12-29T16:00:00.000Z'
    }
  });
  const reopenedSnapshot = hub.buildSnapshot();
  const reopenedLeader = reopenedSnapshot.leaders.find((leader) => leader.workspaceId === wsReopened.id);
  assert(reopenedLeader && reopenedLeader.archiveId !== idA, 'reopened workspace reused deleted archive');
  assert(reopenedLeader.suggestedRecovery?.archiveId === idA, 'deleted archive was not offered as recovery fallback');
  assert(reopenedLeader.suggestedRecovery?.matchReason === 'git' || reopenedLeader.suggestedRecovery?.matchReason === 'path', 'fallback match reason missing');
  assert(store.getMetaByArchiveId(idA).workspaceId === null, 'fallback suggestion auto-bound the old archive');
  assert(readMetaRaw(store, idB) === rawB, 'reopened workspace touched an unrelated archive');

  // An authoritative empty registry (all workspaces really removed) must still soft-unbind remaining archives.
  entries.forEach((entry) => {
    entry.listed = false;
    entry.gettable = false;
  });
  hub.buildSnapshot();
  assert(store.getMetaByArchiveId(idB).workspaceId === null, 'authoritative empty registry did not unbind B');
  assert(
    store.getMetaByArchiveId(reopenedLeader.archiveId).workspaceId === null,
    'authoritative empty registry did not unbind reopened workspace'
  );
}

async function testSaveMetaGuardsAndStableId(imports, tmpRoot) {
  const { PmStore } = imports;
  const homeA = path.join(tmpRoot, 'home-guard-a');
  const homeB = path.join(tmpRoot, 'home-guard-b');
  const repoA = initRepo(tmpRoot, 'guard-repo-a');
  const repoB = initRepo(tmpRoot, 'guard-repo-b');
  const wsA = { workspaceId: 'ws-stable', name: 'StableApp', path: repoA.path };
  const wsB = { workspaceId: 'ws-stable', name: 'StableApp', path: repoB.path };
  const storeA = new PmStore(homeA);
  const storeB = new PmStore(homeB);
  const bundleA = storeA.ensureProjectArchive(wsA);
  const bundleB = storeB.ensureProjectArchive(wsB);
  assert(bundleA.meta.archiveId === bundleB.meta.archiveId, 'new archive id still depends on path/root commit');
  assert(bundleA.meta.archiveId === stableArchiveId(wsA.name, wsA.workspaceId), 'stable archive id formula mismatch');
  const firstRaw = readMetaRaw(storeA, bundleA.meta.archiveId);

  let threw = false;
  try {
    storeA.saveMeta({ ...bundleA.meta, createdAt: '2099-01-01T00:00:00.000Z' });
  } catch {
    threw = true;
  }
  assert(threw, 'saveMeta allowed createdAt overwrite');
  assert(readMetaRaw(storeA, bundleA.meta.archiveId) === firstRaw, 'failed createdAt overwrite changed meta.json');

  threw = false;
  try {
    storeA.saveMeta({ ...bundleA.meta, workspaceId: 'ws-other' });
  } catch {
    threw = true;
  }
  assert(threw, 'saveMeta allowed cross-workspace takeover');
  assert(readMetaRaw(storeA, bundleA.meta.archiveId) === firstRaw, 'failed binding overwrite changed meta.json');

  threw = false;
  try {
    storeA.saveMeta(
      { ...bundleA.meta, workspaceId: 'ws-other' },
      { allowBindingChange: true }
    );
  } catch {
    threw = true;
  }
  assert(threw, 'allowBindingChange bypassed active cross-workspace transfer protection');
  assert(readMetaRaw(storeA, bundleA.meta.archiveId) === firstRaw, 'bypassed binding transfer changed meta.json');

  // Corrupted metadata must never be silently overwritten by a create-like save.
  const corruptId = 'CorruptApp--deadbeef';
  const corruptDir = storeA.findArchiveDir(corruptId);
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'meta.json'), '{not valid json', 'utf8');
  threw = false;
  try {
    storeA.saveMeta(
      makeMeta({
        archiveId: corruptId,
        workspaceId: 'ws-corrupt',
        workspaceName: 'CorruptApp',
        lastPath: wsA.path,
        createdAt: '2026-12-29T16:00:00.000Z'
      })
    );
  } catch {
    threw = true;
  }
  assert(threw, 'saveMeta overwrote unreadable metadata');
  assert(fs.readFileSync(path.join(corruptDir, 'meta.json'), 'utf8') === '{not valid json', 'corrupt meta file was modified');

  // Existing directory collision with a foreign archive must divert to a new directory.
  const homeC = path.join(tmpRoot, 'home-collision');
  const storeC = new PmStore(homeC);
  const wsC = { workspaceId: 'ws-collision', name: 'CollisionApp', path: repoA.path };
  const collisionId = stableArchiveId(wsC.name, wsC.workspaceId);
  seedArchive(
    storeC,
    makeMeta({
      archiveId: collisionId,
      workspaceId: 'ws-foreign',
      workspaceName: wsC.name,
      lastPath: repoA.path,
      createdAt: '2026-12-29T12:00:00.000Z'
    }),
    { projectMd: '# foreign\n', memoryMd: '# foreign memory\n' }
  );
  const foreignRaw = readMetaRaw(storeC, collisionId);
  const created = storeC.ensureProjectArchive(wsC);
  assert(created.meta.archiveId !== collisionId, 'new archive adopted a foreign existing directory');
  assert(created.meta.archiveId.startsWith(`${stableArchiveId(wsC.name, wsC.workspaceId)}-`), 'collision fallback id shape unexpected');
  assert(readMetaRaw(storeC, collisionId) === foreignRaw, 'collision overwrote foreign archive metadata');
}

async function testDomainDeleteEventAndDisposal(imports, tmpRoot) {
  const home = path.join(tmpRoot, 'home-events');
  const repo = initRepo(tmpRoot, 'events-repo');
  const wsA = { id: 'ws-event-a', title: 'EventRepo', path: repo.path };
  const wsB = { id: 'ws-event-b', title: 'EventRepo', path: repo.path };
  const harness = createHarness(imports, home, [wsA, wsB]);
  const { store, entries, emit } = harness;
  const detach = harness.hub.attachHostEvents();
  const snapshot = harness.hub.buildSnapshot();
  const idA = snapshot.leaders.find((leader) => leader.workspaceId === wsA.id).archiveId;
  const idB = snapshot.leaders.find((leader) => leader.workspaceId === wsB.id).archiveId;
  store.setPmSessionId(idA, 'pm-a');
  store.setPmSessionId(idB, 'pm-b');
  store.appendPmMessage(idA, wsA.title, { role: 'user', text: 'event A' });
  const rawB = readMetaRaw(store, idB);

  // Authoritative durability event: only the deleted workspace is unbound.
  emit('domain/changed', {
    domain: 'workspace',
    table: 'workspaces',
    operation: 'deleted',
    key: wsA.id
  });
  assert(store.getMetaByArchiveId(idA).workspaceId === null, 'workspace delete event did not unbind A');
  assert(store.getMetaByArchiveId(idA).unboundAt !== null, 'workspace delete event did not stamp A');
  assert(readMetaRaw(store, idB) === rawB, 'workspace delete event touched B');
  assert(store.readTimeline(idA, wsA.title).flatMap((segment) => segment.messages).some((message) => message.text === 'event A'), 'delete event lost A history');

  // After plugin teardown, late timers/late HTTP callbacks must not trigger writes or revive bindings.
  detach();
  store.appendPmMessage(idB, wsB.title, { role: 'user', text: 'after detach' });
  const rawBeforeLateCalls = readMetaRaw(store, idB);
  harness.hub.scheduleBroadcast();
  harness.hub.notifyChanged();
  harness.hub.buildSnapshot();
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert(readMetaRaw(store, idB) === rawBeforeLateCalls, 'late callbacks after detach wrote metadata');
  assert(store.getMetaByArchiveId(idB).workspaceId === wsB.id, 'late callbacks changed active binding');

  // Registry still lists both ids in the fake; A must stay unbound (no auto-rebind from stale timer).
  entries.forEach((entry) => {
    entry.listed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert(store.getMetaByArchiveId(idA).workspaceId === null, 'late callbacks rebound deleted workspace');
}

async function testPmSessionHistoryAndSwitch(imports, tmpRoot) {
  const home = path.join(tmpRoot, 'home-session-history');
  const repo = initRepo(tmpRoot, 'session-history-repo');
  const workspaceDef = { id: 'ws-session-history', title: 'SessionHistory', path: repo.path };
  const ws = { workspaceId: workspaceDef.id, name: workspaceDef.title, path: repo.path };
  const currentArchiveId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, '');
  const recentArchiveId = legacyArchiveId(workspaceDef.title, workspaceDef.id, workspaceDef.path, repo.rootCommit);
  const harness = createHarness(imports, home, [workspaceDef]);
  const { store, hub } = harness;

  seedArchive(
    store,
    makeMeta({
      archiveId: currentArchiveId,
      workspaceId: workspaceDef.id,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: null,
      createdAt: '2026-12-29T08:52:24.869Z',
      pmSessionId: 'pm-current',
      pmModelLabel: 'current-model',
      dispatchedSessions: {
        'desk-current': dispatched('desk', 'current task', '2026-12-29T15:00:00.000Z', false)
      },
      readyWorktrees: [card('pm/current', '2026-12-29T14:55:00.000Z', 'pending')],
      readCompletedSessionIds: ['desk-current']
    }),
    {
      projectMd: '# SessionHistory\n\n## 当前主线\n- 当前档案\n\n## 近期交付\n- 当前交付\n',
      memoryMd: '# SessionHistory Memory\n\n## 协作口径与长期习惯\n- 当前记忆\n',
      timeline: [
        {
          id: 'seg-current',
          dateLabel: '12/29',
          title: '今日工作流',
          createdAt: '2026-12-29T08:52:24.869Z',
          messages: [
            welcomeMessage('seg-current', '2026-12-29T08:52:24.869Z', workspaceDef.title),
            { id: 'msg-current', role: 'user', text: '当前会话记录', timestamp: '2026-12-29T15:00:00.000Z' }
          ]
        }
      ]
    }
  );
  seedArchive(
    store,
    makeMeta({
      archiveId: recentArchiveId,
      workspaceId: null,
      workspaceName: workspaceDef.title,
      lastPath: workspaceDef.path,
      repoRootCommit: repo.rootCommit,
      unboundAt: '2026-12-29T15:22:47.572Z',
      createdAt: '2026-12-29T14:57:23.830Z',
      pmSessionId: 'pm-recent',
      pmModelLabel: 'recent-model',
      dispatchedSessions: {
        'desk-recent': dispatched('desk', 'recent task', '2026-12-29T15:10:00.000Z', true)
      },
      readyWorktrees: [],
      readCompletedSessionIds: ['desk-recent']
    }),
    {
      projectMd: defaultProjectMarkdown(workspaceDef.title),
      memoryMd: defaultMemoryMarkdown(workspaceDef.title),
      timeline: [welcomeSegment('seg-recent', '2026-12-29T14:57:23.830Z', workspaceDef.title)]
    }
  );

  const bundle = store.ensureProjectArchive(ws);
  assert(bundle.meta.archiveId === currentArchiveId, 'session-history migration changed the active archive');
  assert(bundle.meta.pmSessionId === 'pm-current', 'session-history migration dropped the active PM session');
  assert(bundle.meta.previousPmSessionIds?.includes('pm-recent'), 'previous PM session was not recorded');
  assert(bundle.meta.mergedFromArchiveIds?.includes(recentArchiveId), 'recent archive was not merged into the active archive');
  assert(bundle.meta.readyWorktrees.length === 1, 'session-history migration lost readyWorktrees');
  assert(Object.keys(bundle.meta.dispatchedSessions ?? {}).length === 2, 'session-history migration lost dispatched sessions');

  let snapshot = hub.buildSnapshot();
  let leader = snapshot.leaders[0];
  assert(leader.pmSessionId === 'pm-current', 'snapshot did not expose the current PM session');
  assert(leader.pmSessionHistory?.length === 2, 'snapshot did not expose PM session history');
  assert(
    leader.pmSessionHistory?.some((option) => option.sessionId === 'pm-current' && option.current) &&
      leader.pmSessionHistory?.some((option) => option.sessionId === 'pm-recent' && !option.current),
    'snapshot PM session history flags are wrong'
  );

  const switched = store.switchPmSession(currentArchiveId, 'pm-recent');
  assert(switched.pmSessionId === 'pm-recent', 'switchPmSession did not update the active PM session');
  assert(switched.previousPmSessionIds?.includes('pm-current'), 'switchPmSession did not preserve the replaced session');
  assert(switched.previousPmSessionIds?.includes('pm-recent') === false, 'switchPmSession kept the new current session in history');
  assert(switched.archiveId === currentArchiveId && switched.workspaceId === workspaceDef.id, 'switchPmSession changed the archive binding');
  assert(switched.readyWorktrees.length === 1, 'switchPmSession changed readyWorktrees');
  assert(switched.dispatchedSessions?.['desk-recent']?.title === 'recent task', 'switchPmSession changed dispatched sessions');
  assert(switched.readCompletedSessionIds.includes('desk-current'), 'switchPmSession changed read flags');

  snapshot = hub.buildSnapshot();
  leader = snapshot.leaders[0];
  assert(
    leader.pmSessionHistory?.some((option) => option.sessionId === 'pm-recent' && option.current) &&
      leader.pmSessionHistory?.some((option) => option.sessionId === 'pm-current' && !option.current),
    'snapshot did not reflect the switched PM session history'
  );

  const switchedBack = store.switchPmSession(currentArchiveId, 'pm-current');
  assert(switchedBack.pmSessionId === 'pm-current', 'switchPmSession could not switch back');
  assert(switchedBack.previousPmSessionIds?.includes('pm-recent'), 'switching back lost the previous session');
  let rejected = false;
  try {
    store.switchPmSession(currentArchiveId, 'pm-unknown');
  } catch {
    rejected = true;
  }
  assert(rejected, 'switchPmSession accepted an unknown session');
  assert(store.getMetaByArchiveId(currentArchiveId).pmSessionId === 'pm-current', 'rejected switch changed the active session');
}

async function testMergePreflightRejectsZeroDiff(imports, tmpRoot) {
  const home = path.join(tmpRoot, 'home-merge-guard');
  const repo = initRepo(tmpRoot, 'merge-guard-repo');
  const workspaceDef = { id: 'ws-merge-guard', title: 'MergeGuard', path: repo.path };
  const harness = createHarness(imports, home, [workspaceDef]);
  const snapshot = harness.hub.buildSnapshot();
  const archiveId = snapshot.leaders[0].archiveId;
  harness.store.upsertReadyWorktree(
    archiveId,
    card('pm/zero', '2026-12-29T15:40:00.000Z', 'pending')
  );
  git(repo.path, ['branch', 'pm/zero']);

  const zeroPreflight = await harness.orchestrator.preflightMergeAsync(repo.path, 'pm/zero', 'main');
  assert(zeroPreflight.ok === false, 'zero-diff branch passed merge preflight');
  assert(zeroPreflight.changedFiles === 0, 'zero-diff preflight reported changed files');
  assert(/没有可合并的提交变更/.test(zeroPreflight.message), `unexpected zero-diff message: ${zeroPreflight.message}`);

  const zeroMerge = await harness.orchestrator.mergeApprovedBranch(
    archiveId,
    workspaceDef.title,
    repo.path,
    'pm/zero'
  );
  assert(zeroMerge.ok === false, 'mergeApprovedBranch accepted a zero-diff branch');
  assert(zeroMerge.cardRemoved === true, 'stale zero-diff pending card was not removed');
  assert(!/请先提交工位改动/.test(zeroMerge.message), `misleading commit prompt on zero-diff branch: ${zeroMerge.message}`);
  const afterZero = harness.store.getMetaByArchiveId(archiveId);
  assert(
    !afterZero.readyWorktrees.some((item) => item.branch === 'pm/zero'),
    'zero-diff merge must clear stale card and never mark readyWorktrees as merged'
  );
  assert(
    !harness.store.readTimeline(archiveId, workspaceDef.title)
      .flatMap((segment) => segment.messages)
      .some((message) => message.text.includes('已将 `pm/zero` 合并')),
    'zero-diff merge appended a false merged timeline message'
  );

  git(repo.path, ['checkout', '-b', 'pm/real']);
  commitNewFile(repo.path, 'REAL_CHANGE.md', '# real change\n', 'feat: real merge candidate');
  git(repo.path, ['checkout', 'main']);
  const realPreflight = await harness.orchestrator.preflightMergeAsync(repo.path, 'pm/real', 'main');
  assert(realPreflight.ok === true && realPreflight.changedFiles > 0, 'real branch did not pass merge preflight');
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-archive-durability-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;
  try {
    const imports = await createImports();
    await testUnloadRestartAndPathFailure(imports, tmpRoot);
    await testMigrateActiveWithNewData(imports, tmpRoot);
    await testMigrateBlankReplacementRestoresLegacy(imports, tmpRoot);
    await testMergeAfterManualRestoreBackToLegacy(imports, tmpRoot);
    await testQuickQaSessionIdStaysOwnedByActive(imports, tmpRoot);
    await testManualRebindDoesNotAutoMerge(imports, tmpRoot);
    await testAmbiguousLegacyCandidatesStayManual(imports, tmpRoot);
    await testFirstCommitAcrossUnloadRestart(imports, tmpRoot);
    await testMultiWorkspaceDeletionAndFallback(imports, tmpRoot);
    await testSaveMetaGuardsAndStableId(imports, tmpRoot);
    await testDomainDeleteEventAndDisposal(imports, tmpRoot);
    await testPmSessionHistoryAndSwitch(imports, tmpRoot);
    await testMergePreflightRejectsZeroDiff(imports, tmpRoot);
    console.log(
      '[PASS] PM archive durability tests passed (unload/restart, first commit, legacy migration, PM session history/switch, manual rebind, ambiguous candidates, multi-workspace, deletion, overwrite guards, merge guard).'
    );
  } finally {
    if (prevDshHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevDshHome;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch {
      // Best-effort temp cleanup on Windows.
    }
  }
}

await main();
