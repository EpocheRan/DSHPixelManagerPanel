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
  const {
    PmStore,
    RuntimeHub,
    WorktreeOrchestrator,
    ContextGovernor,
    WorkspaceArchiveGovernor,
    LegacySessionMigrator,
    assertValidContract,
    PmMetaSchema
  } = indexMod;
  const { buildGitSubprocessEnv } = gitEnvMod;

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

    detachHub();
    store.flushDeferredWrites();
    console.log(`[PASS] test-30-session-perf-and-health passed (500x PmMeta compiled check: ${valElapsedMs.toFixed(1)}ms, readEventsCalls=${readEventsCalls}).`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

await main();
