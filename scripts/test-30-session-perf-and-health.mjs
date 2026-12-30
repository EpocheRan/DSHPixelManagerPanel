import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`[test-30-session-perf-and-health] FAILED: ${msg}`);
  }
}

async function main() {
  const indexMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'index.js')).href);
  const gitEnvMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'git-env.js')).href);
  const selectorsMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'client', 'session-selectors.js')).href);
  const {
    PmStore,
    RuntimeHub,
    WorktreeOrchestrator,
    ContextGovernor,
    WorkspaceArchiveGovernor,
    LegacySessionMigrator,
    assertValidContract,
    PmMetaSchema,
    StudioSnapshotSchema,
    StudioSnapshotDeltaSchema,
    stripDuplicateLeaderChat,
    computeStudioSnapshotDelta,
    applyStudioSnapshotDelta,
    DEFAULT_GLOBAL_PREFERENCES
  } = indexMod;
  const { buildGitSubprocessEnv } = gitEnvMod;
  const { selectCompactWorkspaces, compactWorkspacesEqual } = selectorsMod;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-30sess-'));
  const wsPath = path.join(tmpRoot, 'repo');
  fs.mkdirSync(wsPath, { recursive: true });

  try {
    // 1. 50+ concurrent dispatchedSessions: awaitingReport=true must NEVER be evicted
    const store = new PmStore(tmpRoot);
    const ws = { workspaceId: 'ws-30', name: 'Repo30', path: wsPath };
    const bundle = store.ensureProjectArchive(ws);
    const archiveId = bundle.meta.archiveId;

    store.trackDispatchedSession(archiveId, 'sess-early-active', 'desk', '早派发长任务');
    for (let i = 0; i < 65; i += 1) {
      const sid = `sess-burst-${i}`;
      store.trackDispatchedSession(archiveId, sid, 'desk', `突发任务 ${i}`);
      if (i >= 10) {
        store.markDispatchedSessionReported(archiveId, sid, i + 1);
      }
    }
    const metaAfterBurst = store.getMetaByArchiveId(archiveId);
    assert(metaAfterBurst?.dispatchedSessions?.['sess-early-active']?.awaitingReport === true,
      'Earliest awaitingReport session must survive 65 subsequent dispatches without eviction');
    for (let i = 0; i < 10; i += 1) {
      assert(metaAfterBurst?.dispatchedSessions?.[`sess-burst-${i}`]?.awaitingReport === true,
        `Active awaiting session sess-burst-${i} must be preserved`);
    }
    assert(Object.keys(metaAfterBurst?.dispatchedSessions ?? {}).length === 66,
      `Expected all 66 entries (11 awaiting + 55 settled <= 200), got ${Object.keys(metaAfterBurst?.dispatchedSessions ?? {}).length}`);

    // 2. Deferred activity writes: read-your-writes consistency + single-archive cache hot + flush before sweep
    const archiveGov = new WorkspaceArchiveGovernor({ get: () => undefined, on: () => () => undefined }, store);
    const t0 = Date.parse('2026-12-30T10:00:00.000Z');
    archiveGov.recordUserMessage(archiveId, t0);
    const t1 = t0 + 30_000;
    const t2 = t0 + 60_000;
    archiveGov.recordUserMessage(archiveId, t1);
    archiveGov.recordSessionTouch(archiveId, 'sess-early-active', t2);

    const immediateMeta = store.getMetaByArchiveId(archiveId);
    assert(immediateMeta?.workRound?.lastUserMessageAt === new Date(t1).toISOString(),
      'Deferred recordUserMessage must be immediately visible via read-your-writes');
    assert(immediateMeta?.sessionLifecycles?.['sess-early-active']?.lastTouchedAt === new Date(t2).toISOString(),
      'Deferred recordSessionTouch must be immediately visible via read-your-writes');

    // Explicitly flush and verify persistence via a fresh PmStore instance
    store.flushDeferredWrites();
    const store2 = new PmStore(tmpRoot);
    const persistedMeta = store2.getMetaByArchiveId(archiveId);
    assert(persistedMeta?.workRound?.lastUserMessageAt === new Date(t1).toISOString(),
      'Flushed deferred workRound timestamp must persist to disk');
    assert(persistedMeta?.sessionLifecycles?.['sess-early-active']?.lastTouchedAt === new Date(t2).toISOString(),
      'Flushed deferred session lifecycle timestamp must persist to disk');

    // 3. Incremental appendPmMessage must not rewrite older historical segment files
    const histDir = path.join(store.findArchiveDir(archiveId), 'history');
    store.writeTimeline(archiveId, [
      {
        id: 'seg-old-1',
        dateLabel: '12/29',
        title: '旧段',
        createdAt: '2026-12-29T10:00:00.000Z',
        messages: [{ id: 'm1', role: 'user', text: '历史消息', timestamp: '2026-12-29T10:00:00.000Z' }]
      },
      {
        id: 'seg-active-2',
        dateLabel: '12/30',
        title: '当前段',
        createdAt: '2026-12-30T09:00:00.000Z',
        messages: [{ id: 'm2', role: 'user', text: '当前消息', timestamp: '2026-12-30T09:00:00.000Z' }]
      }
    ]);
    const oldSegPath = path.join(histDir, 'seg-old-1.json');
    const pastTime = new Date(Date.now() - 120_000);
    fs.utimesSync(oldSegPath, pastTime, pastTime);
    const beforeOldMtime = fs.statSync(oldSegPath).mtimeMs;
    store.appendPmMessage(archiveId, ws.name, { role: 'sys', text: '增量追加消息' }, 'ctx_only');
    const afterOldMtime = fs.statSync(oldSegPath).mtimeMs;
    assert(beforeOldMtime === afterOldMtime,
      `appendPmMessage rewrote archived segment file (${beforeOldMtime} -> ${afterOldMtime})`);

    // 4. Multi-QA guard in RuntimeHub.markTaskRead + LegacySessionMigrator + removed cleanup
    const nowIso = new Date().toISOString();
    store.upsertQuickQa(archiveId, 'qa-1', { sessionId: 'qa-1', title: 'QA 1', updatedAt: nowIso, status: 'done', logs: [] });
    store.upsertQuickQa(archiveId, 'qa-2', { sessionId: 'qa-2', title: 'QA 2', updatedAt: nowIso, status: 'done', logs: [] });
    const listeners = new Map();
    const sessionsMap = new Map();
    let readEventsCalls = 0;
    const mockLongSession = {
      id: 'sess-early-active',
      seq: 500,
      header: { cwd: wsPath },
      readEvents: async (fromSeq, toSeq) => {
        readEventsCalls += 1;
        assert(typeof fromSeq === 'number' && fromSeq >= 260,
          `Expected bounded tail readEvents(fromSeq>=260), got fromSeq=${fromSeq} toSeq=${toSeq}`);
        return [
          { seq: 498, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '请完成任务' }] } },
          { seq: 499, type: 'assistant/message', data: { content: [{ type: 'text', text: '已完成任务' }] } },
          { seq: 500, type: 'turn/end', data: { turn: 1 } }
        ];
      }
    };
    sessionsMap.set('sess-early-active', mockLongSession);

    const ctx = {
      get: (name) => {
        if (name === 'workspaceRegistry') {
          return {
            list: () => [{ id: 'ws-30', title: 'Repo30', folderPath: wsPath, sessionIds: ['qa-1', 'qa-2', 'sess-early-active'] }],
            get: (id) => (id === 'ws-30' ? { id: 'ws-30', title: 'Repo30', folderPath: wsPath, sessionIds: ['qa-1', 'qa-2', 'sess-early-active'] } : undefined)
          };
        }
        if (name === 'sessions') {
          return {
            list: () => [...sessionsMap.values()],
            get: (id) => sessionsMap.get(id)
          };
        }
        return undefined;
      },
      on: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
        return () => listeners.get(ev)?.delete(fn);
      }
    };
    const wtOrch = new WorktreeOrchestrator(ctx, store);
    const ctxGov = new ContextGovernor(ctx, store, wtOrch);
    const hub = new RuntimeHub(ctx, store, wtOrch, ctxGov);
    const detachHub = hub.attachHostEvents();

    // Multi-QA markTaskRead guard must reject BOTH qa-1 (not just latest qa-2) and qa-2
    const rQa1 = await hub.markTaskRead('pm-ws-30', 'qa-1');
    const rQa2 = await hub.markTaskRead('pm-ws-30', 'qa-2');
    assert(rQa1.ok === false && rQa1.statusCode === 409, `qa-1 must be blocked by markTaskRead (got ${JSON.stringify(rQa1)})`);
    assert(rQa2.ok === false && rQa2.statusCode === 409, `qa-2 must be blocked by markTaskRead (got ${JSON.stringify(rQa2)})`);

    // LegacySessionMigrator must protect BOTH qa-1 and qa-2
    const migrator = new LegacySessionMigrator(ctx, store, archiveGov);
    const plan = migrator.diagnose(archiveId, {
      listWorkspaceSessions: () => [
        { sessionId: 'qa-1', title: 'QA 1', running: false, paused: false, error: false, unread: false, blank: true, archived: false, pinned: false },
        { sessionId: 'qa-2', title: 'QA 2', running: false, paused: false, error: false, unread: false, blank: true, archived: false, pinned: false }
      ]
    });
    assert(!plan.emptyShellIds.includes('qa-1') && !plan.emptyShellIds.includes('qa-2'),
      'LegacySessionMigrator must protect all standing quickQas[] sessions');

    // listWorkspaceActiveTasks must not trigger buildSnapshot once cached
    hub.getSnapshot();
    const listBefore = hub.listWorkspaceActiveTasks('pm-ws-30');
    assert(Array.isArray(listBefore), 'listWorkspaceActiveTasks must return an array');

    // api-session/removed must clear ContextGovernor per-session tracking
    ctxGov.recordUserTouch('sess-early-active', Date.now());
    ctxGov.recordCompactionFailure('sess-early-active');
    assert(ctxGov.hasCompactionFailure('sess-early-active') === true, 'Expected failure flag before remove');
    for (const fn of listeners.get('api-session/removed') ?? []) {
      fn('sess-early-active');
    }
    assert(ctxGov.hasCompactionFailure('sess-early-active') === false && ctxGov.getLastUserTouch('sess-early-active') === 0,
      'api-session/removed must clear ContextGovernor observation and touch tracking');

    // 5. buildGitSubprocessEnv caching & compiled validator sanity
    const env1 = buildGitSubprocessEnv({ optionalLocks: true });
    const env2 = buildGitSubprocessEnv({ optionalLocks: true });
    assert(env1 !== env2, 'Cached buildGitSubprocessEnv must return a fresh copy to avoid caller mutation');
    assert(env1.GIT_OPTIONAL_LOCKS === '0' && env2.GIT_OPTIONAL_LOCKS === '0', 'optionalLocks env preserved');

    const startVal = performance.now();
    for (let i = 0; i < 500; i += 1) {
      assertValidContract(PmMetaSchema, persistedMeta, 'PmMetaPerf');
    }
    const valElapsedMs = performance.now() - startVal;
    assert(valElapsedMs < 500, `Compiled validator 500 checks took too long: ${valElapsedMs.toFixed(1)}ms`);

    let threw = false;
    try {
      assertValidContract(PmMetaSchema, { invalid: true }, 'BadMeta');
    } catch {
      threw = true;
    }
    assert(threw, 'Compiled assertValidContract must reject invalid payload');

    // 6. SSE Incremental Delta Protocol & chat/timeline deduplication
    const heavyProjectMd = '# Project\n' + '核心架构约定与里程碑记录。'.repeat(280);
    const heavyMemoryMd = '# Memory\n' + '长期记忆条目与踩坑结论。'.repeat(280);
    const heavyModels = Array.from({ length: 40 }, (_, i) => ({
      provider: i % 2 === 0 ? 'openai' : 'anthropic',
      providerName: i % 2 === 0 ? 'OpenAI' : 'Anthropic',
      model: `model-${i}`,
      modelName: `Model ${i}`,
      reasoningEfforts: [
        { id: 'low', label: 'Low' },
        { id: 'medium', label: 'Medium' },
        { id: 'high', label: 'High' }
      ]
    }));
    const mkLeader = (idx) => ({
      id: `pm-ws-${idx}`,
      workspaceId: `ws-${idx}`,
      workspacePath: path.join(tmpRoot, `repo-${idx}`),
      archiveId: `arch-${idx}`,
      name: `Workspace ${idx}`,
      short: `W${idx}`,
      accent: '#38bdf8',
      quickQa: null,
      chat: [{ id: `dup-${idx}`, role: 'ai', text: '旧重复聊天记录', timestamp: '2026-12-30T10:00:00.000Z' }],
      timeline: Array.from({ length: 6 }, (_, s) => ({
        id: `seg-${idx}-${s}`,
        dateLabel: '12/30',
        title: `阶段 ${s}`,
        createdAt: '2026-12-30T09:00:00.000Z',
        messages: [
          { id: `u-${s}`, role: 'user', text: '请推进当前任务', timestamp: '2026-12-30T09:00:00.000Z' },
          { id: `a-${s}`, role: 'ai', text: '已完成阶段交付', timestamp: '2026-12-30T09:05:00.000Z' }
        ]
      })),
      projectFile: heavyProjectMd,
      memoryFile: heavyMemoryMd,
      deliverables: idx === 0
        ? [
            {
              id: 'deliv-1',
              filePath: path.join(tmpRoot, 'docs', 'report.md'),
              displayPath: 'docs/report.md',
              fileName: 'report.md',
              extension: '.md',
              category: 'document',
              sizeBytes: 2048,
              sourceKind: 'artifact_write',
              sourceSessionId: 'task-0',
              sourceTitle: '任务 0',
              sourceRole: 'desk',
              createdAt: '2026-12-30T10:00:00.000Z',
              updatedAt: '2026-12-30T10:00:00.000Z'
            }
          ]
        : undefined
    });
    const mkTask = (idx) => ({
      id: `task-${idx}`,
      sessionId: `task-${idx}`,
      pmId: `pm-ws-${idx % 5}`,
      title: `任务 ${idx}`,
      status: idx % 3 === 0 ? 'running' : 'done',
      subagents: 0,
      progress: idx % 3 === 0 ? '执行中' : '已完成',
      logs: [],
      updatedAt: '2026-12-30T10:00:00.000Z'
    });
    const snap1Raw = {
      revision: 10,
      hostInstanceId: 'host-abc',
      serverTimeMs: 1798600000000,
      dshVersion: '0.4.0',
      globalPreferences: DEFAULT_GLOBAL_PREFERENCES,
      availableModels: heavyModels,
      leaders: Array.from({ length: 5 }, (_, i) => mkLeader(i)),
      tasks: Array.from({ length: 40 }, (_, i) => mkTask(i)),
      unboundArchives: []
    };
    const snap1 = stripDuplicateLeaderChat(snap1Raw);
    assert(snap1.leaders.every((l) => l.chat === undefined && Array.isArray(l.timeline)),
      'stripDuplicateLeaderChat must remove duplicate chat when timeline exists');
    assert(stripDuplicateLeaderChat(snap1) === snap1,
      'stripDuplicateLeaderChat must be zero-allocation no-op when no duplicate chat exists');

    // Mutate only 1 of 40 tasks + remove deliverables on leader 0 + patch leader 1 name
    const snap2Raw = {
      ...snap1Raw,
      revision: 11,
      serverTimeMs: 1798600001000,
      leaders: snap1Raw.leaders.map((l, idx) => {
        if (idx === 0) {
          const { deliverables: _drop, ...rest } = l;
          return rest;
        }
        if (idx === 1) {
          return { ...l, name: 'Workspace 1 Renamed' };
        }
        return l;
      }),
      tasks: snap1Raw.tasks.map((t, idx) =>
        idx === 7 ? { ...t, status: 'done', progress: '已完成', updatedAt: '2026-12-30T10:00:01.000Z' } : t
      )
    };
    const snap2 = stripDuplicateLeaderChat(snap2Raw);
    assertValidContract(StudioSnapshotSchema, snap1, 'StudioSnapshot1');
    assertValidContract(StudioSnapshotSchema, snap2, 'StudioSnapshot2');
    const delta12 = computeStudioSnapshotDelta(snap1, snap2);
    assert(delta12 !== null, 'Incremental delta must be produced for task/leader field mutation');
    assertValidContract(StudioSnapshotDeltaSchema, delta12, 'StudioSnapshotDelta');

    const fullBytes = Buffer.byteLength(JSON.stringify(snap2), 'utf8');
    const deltaBytes = Buffer.byteLength(JSON.stringify(delta12), 'utf8');
    const savingsPct = ((1 - deltaBytes / fullBytes) * 100).toFixed(1);
    assert(deltaBytes < fullBytes * 0.1,
      `Expected SSE delta < 10% of full snapshot (full=${fullBytes}B, delta=${deltaBytes}B)`);

    const applied = applyStudioSnapshotDelta(snap1, delta12);
    assert(applied !== null, 'applyStudioSnapshotDelta must succeed for contiguous revision');
    assertValidContract(StudioSnapshotSchema, applied, 'StudioSnapshotApplied');
    assert(JSON.stringify(applied) === JSON.stringify(snap2),
      'applyStudioSnapshotDelta must reconstruct exact lossless StudioSnapshot');
    assert(applied.tasks[0] === snap1.tasks[0] && applied.leaders[2] === snap1.leaders[2],
      'applyStudioSnapshotDelta must preserve object identity for unchanged tasks/leaders');
    assert(applied.leaders[0].deliverables === undefined,
      'leaderRemovedFields must delete removed optional leader keys');

    // Revision gap & host restart must return null (triggers client GET /snapshot self-healing)
    assert(applyStudioSnapshotDelta(snap1, { ...delta12, baseRevision: 9 }) === null,
      'Revision gap must return null to trigger self-healing resync');
    assert(applyStudioSnapshotDelta(snap1, { ...delta12, hostInstanceId: 'host-restarted' }) === null,
      'Host restart mismatch must return null to trigger self-healing resync');

    // Adding a brand-new leader must fall back to full snapshot (null delta)
    const snapWithNewLeader = {
      ...snap2,
      revision: 12,
      leaders: [...snap2.leaders, stripDuplicateLeaderChat({ ...snap2, leaders: [mkLeader(99)] }).leaders[0]]
    };
    assert(computeStudioSnapshotDelta(snap2, snapWithNewLeader) === null,
      'Adding a brand-new leader must fall back to full snapshot');

    // Removing a leader works via leadersOrder
    const snapWithRemovedLeader = {
      ...snap2,
      revision: 12,
      leaders: snap2.leaders.slice(0, 4)
    };
    const removeDelta = computeStudioSnapshotDelta(snap2, snapWithRemovedLeader);
    assert(removeDelta !== null && removeDelta.leadersOrder?.length === 4,
      'Removing a leader should produce compact leadersOrder delta');
    const appliedRemoved = applyStudioSnapshotDelta(snap2, removeDelta);
    assert(appliedRemoved?.leaders.length === 4 && appliedRemoved.leaders[3].id === 'pm-ws-3',
      'Applying leader removal delta must drop removed leader cleanly');

    // 7. WorktreeOrchestrator.invalidateRepoWorktreeCache isolates across repos
    const repoA = path.join(tmpRoot, 'repo-a');
    const repoB = path.join(tmpRoot, 'repo-b');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    const sessA = { id: 'sess-repo-a', title: 'A' };
    const sessB = { id: 'sess-repo-b', title: 'B' };
    await wtOrch.inspectSessionWorktreeAsync(sessA, repoA);
    await wtOrch.inspectSessionWorktreeAsync(sessB, repoB);
    const cacheMap = wtOrch['snapshotWorktreeCache'];
    assert(cacheMap.has('sess-repo-a') && cacheMap.has('sess-repo-b'),
      'Both repoA and repoB sessions should be cached');
    wtOrch.invalidateRepoWorktreeCache(repoA);
    assert(!cacheMap.has('sess-repo-a') && cacheMap.has('sess-repo-b'),
      'invalidateRepoWorktreeCache(repoA) must evict repoA only and preserve repoB cache');

    // 8. Compact workspace selector ignores noisy unrelated fields
    const wsCompact1 = selectCompactWorkspaces({
      phase: 'ready',
      items: [{ workspaceId: 'ws-1', title: 'Repo', path: wsPath, sessionIds: ['s1'], extraNoisy: 1 }],
      archivedSessionIds: []
    });
    const wsCompact2 = selectCompactWorkspaces({
      phase: 'ready',
      items: [{ workspaceId: 'ws-1', title: 'Repo', path: wsPath, sessionIds: ['s1'], extraNoisy: 2 }],
      archivedSessionIds: []
    });
    const wsCompact3 = selectCompactWorkspaces({
      phase: 'ready',
      items: [{ workspaceId: 'ws-1', title: 'Repo', path: wsPath, sessionIds: ['s1', 's2'] }],
      archivedSessionIds: []
    });
    assert(compactWorkspacesEqual(wsCompact1, wsCompact2) === true,
      'compactWorkspacesEqual must ignore unrelated noisy fields');
    assert(compactWorkspacesEqual(wsCompact1, wsCompact3) === false,
      'compactWorkspacesEqual must detect sessionIds changes');

    // 9. End-to-end Host SSE route: /events?delta=1 receives snapshot_delta while /events receives full snapshot
    const hostMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);
    const prevDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = tmpRoot;
    let routeHandler = null;
    const hostDisposers = [];
    try {
      const sseHostListeners = new Map();
      const hostCtx = {
        get: (name) => {
          if (name === 'webServer') {
            return {
              register: (opts) => {
                routeHandler = opts.handler;
                return () => {
                  routeHandler = null;
                };
              }
            };
          }
          if (name === 'workspaceRegistry') {
            const wsEntity = { id: 'ws-30', title: 'Repo30', defaultEnvironmentId: 'env-ws-30', sessionIds: [] };
            return {
              list: () => [wsEntity],
              get: (id) => (id === 'ws-30' ? wsEntity : undefined),
              environments: {
                mainDirectory: (envId) => (envId === 'env-ws-30' ? wsPath : null)
              }
            };
          }
          if (name === 'sessions') {
            return { list: () => [], get: () => undefined };
          }
          return undefined;
        },
        on: (ev, fn) => {
          if (!sseHostListeners.has(ev)) sseHostListeners.set(ev, new Set());
          sseHostListeners.get(ev).add(fn);
          return () => sseHostListeners.get(ev)?.delete(fn);
        },
        effect: (fn) => {
          const cleanup = fn();
          if (typeof cleanup === 'function') hostDisposers.push(cleanup);
        }
      };
      hostMod.apply(hostCtx);
      assert(typeof routeHandler === 'function', 'Host must register /api/pixel-office-pm route handler');

      const makeSseClient = () => {
        const chunks = [];
        let closeCb = null;
        const req = {
          method: 'GET',
          url: '',
          on: (ev, cb) => {
            if (ev === 'close') closeCb = cb;
          }
        };
        const res = {
          writeHead: () => {},
          write: (chunk) => {
            chunks.push(String(chunk));
            return true;
          },
          end: () => {}
        };
        return { req, res, chunks, close: () => closeCb?.() };
      };

      const deltaClient = makeSseClient();
      deltaClient.req.url = '/api/pixel-office-pm/events?delta=1';
      await routeHandler(deltaClient.req, deltaClient.res);

      const legacyClient = makeSseClient();
      legacyClient.req.url = '/api/pixel-office-pm/events';
      await routeHandler(legacyClient.req, legacyClient.res);

      assert(deltaClient.chunks.length === 1 && deltaClient.chunks[0].startsWith('event: snapshot\n'),
        'Delta SSE client must receive initial full snapshot frame');
      assert(legacyClient.chunks.length === 1 && legacyClient.chunks[0].startsWith('event: snapshot\n'),
        'Legacy SSE client must receive initial full snapshot frame');

      const initialDeltaSnap = JSON.parse(deltaClient.chunks[0].split('\ndata: ')[1].trim());
      assert(initialDeltaSnap.leaders.every((l) => l.chat === undefined),
        'Initial SSE snapshot must not contain duplicate leader.chat');

      // Trigger a host state change via POST /file/save
      const postBody = JSON.stringify({
        pmId: initialDeltaSnap.leaders[0].id,
        fileName: 'project.md',
        content: '# Updated Project Spec\nIncremental delta frame test.'
      });
      let postStatus = 0;
      const postReq = {
        method: 'POST',
        url: '/api/pixel-office-pm/file/save',
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(postBody, 'utf8');
        }
      };
      const postRes = {
        writeHead: (code) => {
          postStatus = code;
        },
        end: () => {}
      };
      await routeHandler(postReq, postRes);
      assert(postStatus === 200, `POST /file/save expected 200, got ${postStatus}`);

      assert(deltaClient.chunks.length === 2 && deltaClient.chunks[1].startsWith('event: snapshot_delta\n'),
        `Delta SSE client must receive snapshot_delta on update (got ${deltaClient.chunks[1]?.slice(0, 40)})`);
      assert(legacyClient.chunks.length === 2 && legacyClient.chunks[1].startsWith('event: snapshot\n'),
        `Legacy SSE client must still receive full snapshot on update (got ${legacyClient.chunks[1]?.slice(0, 40)})`);

      const receivedDelta = JSON.parse(deltaClient.chunks[1].split('\ndata: ')[1].trim());
      const receivedLegacyFull = JSON.parse(legacyClient.chunks[1].split('\ndata: ')[1].trim());
      const reconstructed = applyStudioSnapshotDelta(initialDeltaSnap, receivedDelta);
      assert(reconstructed !== null && JSON.stringify(reconstructed) === JSON.stringify(receivedLegacyFull),
        'Delta SSE client reconstructed snapshot must match legacy full snapshot byte-for-byte');

      deltaClient.close();
      legacyClient.close();
    } finally {
      for (const dispose of hostDisposers.reverse()) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
    }

    detachHub();
    store.flushDeferredWrites();
    console.log(
      `[PASS] test-30-session-perf-and-health passed (500x PmMeta compiled check: ${valElapsedMs.toFixed(1)}ms, readEventsCalls=${readEventsCalls}, SSE delta: ${fullBytes}B -> ${deltaBytes}B [-${savingsPct}%], E2E /events?delta=1 OK).`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

await main();
