import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanRealSessionTitle,
  formatFallbackSessionTitle,
  resolveTaskDisplayTitle,
  summarizePromptAsTempTitle
} from '../dist/contracts/session-title.js';
import { PmStore } from '../dist/storage/pm-store.js';
import { RuntimeHub } from '../dist/host/runtime-hub.js';
import { PmEngine } from '../dist/host/pm-engine.js';
import { WorktreeOrchestrator } from '../dist/host/worktree-orchestrator.js';
import { ContextGovernor } from '../dist/host/context-governor.js';
import { synthesizeDeskTasks } from '../dist/client/task-synthesis.js';

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeContext(opts = {}) {
  const listeners = new Map();
  const projectionListeners = new Set();
  const sessionsMap = new Map(opts.liveSessions ?? []);
  const summaryList = [...(opts.summaries ?? [])];
  const titleSnapshotsMap = new Map(opts.titleSnapshots ?? []);
  const projectionsBySid = new Map(opts.projections ?? []);
  const workspaces = [...(opts.workspaces ?? [])];
  const renamedCalls = [];
  const promptCalls = [];

  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) ?? []) {
      fn(...args);
    }
  };

  const emitProjectionChange = (session, key, value, seq = 1) => {
    for (const fn of projectionListeners) {
      fn(session, key, value, seq);
    }
  };

  let createdSeq = 0;

  const services = {
    workspaceRegistry: {
      environments: {
        mainDirectory: (envId) => workspaces.find((w) => w.defaultEnvironmentId === envId)?.path ?? opts.workspacePath
      },
      list: () => workspaces,
      get: (id) => workspaces.find((w) => w.id === id),
      resolveBySession: (sid) => workspaces.find((w) => w.sessionIds.includes(sid)),
      archiveSession: async () => undefined,
      unarchiveSession: async () => undefined
    },
    sessions: {
      list: () => [...sessionsMap.values()],
      get: (sid) => sessionsMap.get(sid)
    },
    agents: {
      get: () => undefined
    },
    sessionProjections: {
      getProjections: (session, keys) => {
        const all = projectionsBySid.get(session.id) ?? {};
        const values = {};
        for (const k of keys ?? Object.keys(all)) {
          if (k in all) values[k] = all[k];
        }
        return { values };
      },
      onChanged: (fn) => {
        projectionListeners.add(fn);
        return () => projectionListeners.delete(fn);
      }
    },
    sessionController: {
      list: async () => ({ items: summaryList }),
      create: async (req) => {
        createdSeq += 1;
        const sid = `session-new${String(createdSeq).padStart(5, '0')}-dead-beef`;
        const ws = workspaces.find((w) => w.id === req.workspaceId) ?? workspaces[0];
        if (ws && !ws.sessionIds.includes(sid)) ws.sessionIds.push(sid);
        sessionsMap.set(sid, { id: sid, header: { id: sid }, snapshotEvents: () => [] });
        return { sessionId: sid };
      },
      rename: async ({ sessionId, title }) => {
        renamedCalls.push({ sessionId, title });
        return { title, seq: 1 };
      },
      prompt: async (req) => {
        promptCalls.push(req);
        return { accepted: true };
      }
    },
    sessionQuery: {
      readTitleSnapshots: async (sessionIds) => {
        return sessionIds.map((sid) => {
          const title = titleSnapshotsMap.get(sid);
          return title ? { sessionId: sid, title: { title } } : { sessionId: sid };
        });
      }
    },
    profileContext: {
      runtimeVersion: '0.4.0-rc.1'
    }
  };

  const ctx = {
    get: (key) => services[key],
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    }
  };

  return {
    ctx,
    emit,
    emitProjectionChange,
    sessionsMap,
    summaryList,
    titleSnapshotsMap,
    projectionsBySid,
    workspaces,
    renamedCalls,
    promptCalls
  };
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// 1. Unit tests for pure shared title helpers
// ---------------------------------------------------------------------------
{
  assert.equal(formatFallbackSessionTitle('session-1a53ab94-b6ae-4c0b'), '会话 1a53ab94');
  assert.equal(formatFallbackSessionTitle('1a53ab94-b6ae-4c0b'), '会话 1a53ab94');
  assert.equal(cleanRealSessionTitle('会话 1a53ab94'), undefined);
  assert.equal(cleanRealSessionTitle('会话 session-'), undefined);
  assert.equal(cleanRealSessionTitle('New Chat'), undefined);
  assert.equal(cleanRealSessionTitle('新对话'), undefined);
  assert.equal(cleanRealSessionTitle('  Neon设计PM会话与归档  '), 'Neon设计PM会话与归档');

  assert.equal(
    summarizePromptAsTempTitle('<system-reminder>ignore</system-reminder>\n## 排查任务标题变成会话 ID 的问题'),
    '排查任务标题变成会话 ID 的问题'
  );
  assert.equal(summarizePromptAsTempTitle('[系统自动回传·工位任务已完成] 内部载荷'), undefined);

  // Priority: currentTaskTitle > sessionTitle > dispatchedTitle > promptSummary > fallback
  assert.equal(
    resolveTaskDisplayTitle({
      sessionId: 'session-1a53ab94-b6ae',
      currentTaskTitle: '重构任务标题链路',
      sessionTitle: 'Neon设计PM会话与归档',
      dispatchedTitle: 'PM派发标题',
      promptSummary: '用户首条请求'
    }),
    '重构任务标题链路'
  );
  assert.equal(
    resolveTaskDisplayTitle({
      sessionId: 'session-1a53ab94-b6ae',
      sessionTitle: 'Neon设计PM会话与归档',
      dispatchedTitle: '会话 1a53ab94',
      promptSummary: '用户首条请求'
    }),
    'Neon设计PM会话与归档'
  );
  assert.equal(
    resolveTaskDisplayTitle({
      sessionId: 'session-1a53ab94-b6ae',
      sessionTitle: '会话 1a53ab94',
      dispatchedTitle: 'PM派发标题',
      promptSummary: '用户首条请求'
    }),
    'PM派发标题'
  );
  assert.equal(
    resolveTaskDisplayTitle({
      sessionId: 'session-1a53ab94-b6ae',
      sessionTitle: '',
      dispatchedTitle: '会话 1a53ab94',
      promptSummary: '修复底部任务抽屉标题显示为会话ID'
    }),
    '修复底部任务抽屉标题显示为会话ID'
  );
  assert.equal(
    resolveTaskDisplayTitle({
      sessionId: 'session-1a53ab94-b6ae',
      sessionTitle: '',
      dispatchedTitle: '',
      promptSummary: ''
    }),
    '会话 1a53ab94'
  );
}

// ---------------------------------------------------------------------------
// 2. Restart / hot-reload recovery (exact 1a53ab94 scenario):
//    DSH SessionSummary has NO top-level `.title`, only `projections.values.title`
// ---------------------------------------------------------------------------
{
  const tmpHome = createTempDir('pixel-title-repro-');
  const wsPath = path.join(tmpHome, 'repo');
  fs.mkdirSync(wsPath, { recursive: true });
  const store = new PmStore(tmpHome);
  const wsId = 'ws-pixel-main';
  const sid1a = 'session-1a53ab94-b6ae-4c0b-ba1d-ed9e1242a15c';
  const sidCold = 'session-5a2b83d4-ef57-421f-9ffc-06a41aaf2050';
  const sidLiveProj = 'session-7bf193e5-1b86-4ed8-b60c-cce86b1df44b';
  const sidBlankUntitled = 'session-0000abcd-1111-2222-3333-444455556666';

  const bundle = store.ensureProjectArchive({
    workspaceId: wsId,
    name: 'DSHPixelManagerPanel',
    path: wsPath
  });
  // Persist 1a53ab94 as dispatched desk and 5a2b83d4 with a pre-existing polluted placeholder title
  store.trackDispatchedSession(bundle.meta.archiveId, sid1a, 'desk', '用户对工作区归档规则反馈');
  const rawMeta = store.getMetaByArchiveId(bundle.meta.archiveId);
  store.saveMeta({
    ...rawMeta,
    dispatchedSessions: {
      ...(rawMeta.dispatchedSessions ?? {}),
      [sidCold]: {
        kind: 'desk',
        title: '会话 5a2b83d4', // pre-existing polluted record from old bug
        awaitingReport: false,
        dispatchedAt: new Date().toISOString()
      },
      [sidLiveProj]: {
        kind: 'desk',
        title: '旧派发标题',
        awaitingReport: false,
        dispatchedAt: new Date().toISOString()
      }
    }
  });

  const env = createFakeContext({
    workspacePath: wsPath,
    workspaces: [
      {
        id: wsId,
        defaultEnvironmentId: 'env-1',
        title: 'DSHPixelManagerPanel',
        path: wsPath,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        sessionIds: [sid1a, sidCold, sidLiveProj, sidBlankUntitled]
      }
    ],
    liveSessions: [
      [sidLiveProj, { id: sidLiveProj, header: { id: sidLiveProj }, snapshotEvents: () => [] }],
      [sidBlankUntitled, { id: sidBlankUntitled, header: { id: sidBlankUntitled }, snapshotEvents: () => [] }]
    ],
    projections: [[sidLiveProj, { title: '隐藏PM对话左侧栏' }]],
    summaries: [
      // Real DSH shape: NO top-level `title`, only `projections.values.title`!
      {
        sessionId: sid1a,
        running: false,
        blank: false,
        updatedAt: Date.now(),
        projections: {
          kind: 'cached',
          asOfSeq: 4987,
          values: {
            title: 'Neon设计PM会话与归档'
          }
        }
      },
      // Cold session whose summary lacks projections.values.title -> hydrated via sessionQuery.readTitleSnapshots
      {
        sessionId: sidCold,
        running: false,
        blank: false,
        updatedAt: Date.now()
      },
      {
        sessionId: sidLiveProj,
        running: true,
        blank: false,
        updatedAt: Date.now()
      },
      // Truly untitled session with no title, no dispatch record, no user prompt
      {
        sessionId: sidBlankUntitled,
        running: true,
        blank: false,
        updatedAt: Date.now()
      }
    ],
    titleSnapshots: [[sidCold, '工作区会话归档设计实现']]
  });

  const wtOrch = new WorktreeOrchestrator(env.ctx, store);
  const ctxGov = new ContextGovernor(env.ctx, store);
  const hub = new RuntimeHub(env.ctx, store, wtOrch, ctxGov);
  const dispose = hub.attachHostEvents();
  try {
    await sleep(60);
    const snap = hub.buildSnapshot();
    const t1a = snap.tasks.find((t) => t.id === sid1a);
    const tCold = snap.tasks.find((t) => t.id === sidCold);
    const tLive = snap.tasks.find((t) => t.id === sidLiveProj);
    const tUntitled = snap.tasks.find((t) => t.id === sidBlankUntitled);

    assert.equal(t1a?.title, 'Neon设计PM会话与归档', '1a53ab94 must restore real DSH projection title after restart');
    assert.equal(tCold?.title, '工作区会话归档设计实现', 'Cold session with polluted dispatched title must recover real DSH title from sessionQuery');
    assert.equal(tLive?.title, '隐藏PM对话左侧栏', 'Live session must restore title from sessionProjections');
    assert.equal(tUntitled?.title, '会话 0000abcd', 'Truly untitled session must safely fall back to stripped 8-char short ID');

    // ArchiveDigest / WorkspaceRuntimeStateProvider must use the same resolved real titles
    const provider = hub.createWorkspaceStateProvider();
    const view1a = provider.getSessionRuntimeView(bundle.meta.archiveId, sid1a);
    assert.equal(view1a?.title, 'Neon设计PM会话与归档');

    // -------------------------------------------------------------------------
    // 3. New manual task: temp title from first user prompt before title exists,
    //    then live update + broadcast when DSH projection emits real title
    // -------------------------------------------------------------------------
    const sidManual = 'session-feed1234-aaaa-bbbb-cccc-ddddeeeeffff';
    env.workspaces[0].sessionIds.push(sidManual);
    const manualSession = { id: sidManual, header: { id: sidManual }, snapshotEvents: () => [] };
    env.sessionsMap.set(sidManual, manualSession);

    const broadcasts = [];
    const unsub = hub.subscribe((s) => broadcasts.push(s));
    env.emit('api-session/added', { sessionId: sidManual, running: true, blank: false, updatedAt: Date.now() });
    env.emit('session/event', manualSession, {
      type: 'user/message',
      seq: 3,
      data: {
        source: { kind: 'user' },
        message: { role: 'user', content: [{ type: 'text', text: '帮我排查新任务标题为什么显示成会话ID' }] }
      }
    });
    const beforeRealTitle = hub.buildSnapshot().tasks.find((t) => t.id === sidManual);
    assert.equal(
      beforeRealTitle?.title,
      '帮我排查新任务标题为什么显示成会话ID',
      'New manual task must show readable prompt summary before real DSH title arrives'
    );
    assert.ok(!beforeRealTitle?.title.startsWith('会话 '), 'New manual task must NOT show generic session ID');

    // Now DSH projection generates real title -> updates and broadcasts
    const prevBroadcastCount = broadcasts.length;
    env.emitProjectionChange(manualSession, 'title', '排查任务标题回落会话ID', 6);
    await sleep(180);
    assert.ok(broadcasts.length > prevBroadcastCount, 'Title projection update must trigger snapshot broadcast');
    const afterRealTitle = hub.buildSnapshot().tasks.find((t) => t.id === sidManual);
    assert.equal(afterRealTitle?.title, '排查任务标题回落会话ID', 'Task title must switch to generated DSH title');

    // -------------------------------------------------------------------------
    // 4. Archive -> Unarchive restores real title without falling back to ID
    // -------------------------------------------------------------------------
    const sidArch = 'session-cafe9876-1111-2222-3333-444455556666';
    env.workspaces[0].sessionIds.push(sidArch);
    env.titleSnapshotsMap.set(sidArch, '归档后恢复的真实标题');
    env.emit('workspace/session-archived', { sessionId: sidArch });
    env.emit('api-session/removed', sidArch);
    env.emit('workspace/session-unarchiving', { sessionId: sidArch });
    env.emit('api-session/added', { sessionId: sidArch, running: true, blank: false, updatedAt: Date.now() });
    await sleep(60);
    const unarchivedTask = hub.buildSnapshot().tasks.find((t) => t.id === sidArch);
    assert.equal(unarchivedTask?.title, '归档后恢复的真实标题', 'Unarchived session must restore real DSH title');

    // -------------------------------------------------------------------------
    // 5. PM dispatch + followup must preserve real title and reject placeholders
    // -------------------------------------------------------------------------
    const engine = new PmEngine(env.ctx, store, wtOrch, ctxGov);
    const wsDesc = { workspaceId: wsId, name: 'DSHPixelManagerPanel', path: wsPath };
    const dispatchRes = await engine.dispatchCodingSession(
      wsDesc,
      bundle.meta.archiveId,
      '实现任务标题可靠性修复',
      '请修复任务标题回落为会话ID的问题',
      () => hub.getSnapshot().tasks
    );
    assert.equal(dispatchRes.ok, true);
    hub.rememberSessionTitle(dispatchRes.sessionId, '实现任务标题可靠性修复');
    env.emit('api-session/status', dispatchRes.sessionId, true);
    const dispatchedSnapTask = hub.buildSnapshot().tasks.find((t) => t.id === dispatchRes.sessionId);
    assert.equal(
      dispatchedSnapTask?.title,
      '实现任务标题可靠性修复',
      'PM-dispatched new task must immediately show PM title'
    );

    // Followup with a polluted placeholder title must NEVER overwrite real persisted title
    const followRes = await engine.followupCodingSession(
      wsDesc,
      bundle.meta.archiveId,
      dispatchRes.sessionId,
      '顺便补一个自动化测试',
      () => hub.getSnapshot().tasks,
      { title: `会话 ${dispatchRes.sessionId.replace(/^session-/, '').slice(0, 8)}` }
    );
    assert.equal(followRes.ok, true);
    const persistedAfterFollowup = store.getMetaByArchiveId(bundle.meta.archiveId)?.dispatchedSessions?.[dispatchRes.sessionId];
    assert.equal(
      persistedAfterFollowup?.title,
      '实现任务标题可靠性修复',
      'followup_desk must NOT overwrite real dispatched title with placeholder session ID'
    );

    // Direct store guard: trackDispatchedSession rejects placeholder overwrite
    store.trackDispatchedSession(bundle.meta.archiveId, dispatchRes.sessionId, 'desk', '会话 deadbeef');
    assert.equal(
      store.getMetaByArchiveId(bundle.meta.archiveId)?.dispatchedSessions?.[dispatchRes.sessionId]?.title,
      '实现任务标题可靠性修复',
      'PmStore.trackDispatchedSession must preserve existing real title when given a placeholder'
    );

    // Explicit user rename after a turn overrides stale currentTaskTitle
    env.emit('session/event', manualSession, {
      type: 'session/title',
      seq: 20,
      data: { title: '用户手动重命名的标题', source: { kind: 'user' } }
    });
    assert.equal(
      hub.buildSnapshot().tasks.find((t) => t.id === sidManual)?.title,
      '用户手动重命名的标题',
      'Explicit user rename must immediately update task title'
    );

    unsub();
  } finally {
    dispose();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 6. Client synthesizeDeskTasks consistency (live + preserved Host tasks)
// ---------------------------------------------------------------------------
{
  const wsId = 'ws-1';
  const pmId = 'pm-ws-1';
  const sidPreserved = 'session-1a53ab94-b6ae-4c0b-ba1d-ed9e1242a15c';
  const sidNewGeneric = 'session-99887766-1111-2222-3333-444455556666';
  const sidUntitled = 'session-aa11bb22-1111-2222-3333-444455556666';

  const tasks = synthesizeDeskTasks({
    leaders: [
      {
        id: pmId,
        workspaceId: wsId,
        name: 'DSHPixelManagerPanel',
        short: 'DSHPixelManag~',
        accent: '#5b8def',
        status: 'idle',
        readCompletedSessionIds: []
      }
    ],
    hostTasks: [
      // Host preserved unread task whose Host title was stale placeholder -> Client merges real displayTitle!
      {
        id: sidPreserved,
        pmId,
        sessionId: sidPreserved,
        title: '会话 1a53ab94',
        status: 'done',
        progress: '已完成，待你查阅',
        subagents: 0,
        logs: []
      },
      // New task where Host already knows PM title while Client still has generic "New Chat"
      {
        id: sidNewGeneric,
        pmId,
        sessionId: sidNewGeneric,
        title: 'PM派发的新功能开发',
        status: 'running',
        progress: '执行中',
        subagents: 0,
        logs: []
      }
    ],
    workspaces: {
      phase: 'ready',
      items: [{ workspaceId: wsId, sessionIds: [sidPreserved, sidNewGeneric, sidUntitled] }]
    },
    sessions: {
      phase: 'ready',
      byId: {
        [sidPreserved]: {
          title: 'Neon设计PM会话与归档',
          displayTitle: 'Neon设计PM会话与归档',
          running: false,
          blank: false
        },
        [sidNewGeneric]: {
          displayTitle: 'New Chat',
          running: true,
          blank: false
        },
        [sidUntitled]: {
          displayTitle: '',
          running: true,
          blank: false
        }
      }
    },
    statuses: {
      byId: {
        // Notice sidPreserved has unread=false in client status (restart scenario!), so it enters preserved hostTasks path
        [sidPreserved]: { running: false, pending: false, unread: false, failed: false },
        [sidNewGeneric]: { running: true, pending: false, unread: false, failed: false },
        [sidUntitled]: { running: true, pending: false, unread: false, failed: false }
      }
    },
    locallyReadIds: [],
    activeTarget: null
  });

  assert.equal(
    tasks.find((t) => t.id === sidPreserved)?.title,
    'Neon设计PM会话与归档',
    'Preserved Host task must merge real DSH client displayTitle instead of keeping 会话 1a53ab94'
  );
  assert.equal(
    tasks.find((t) => t.id === sidNewGeneric)?.title,
    'PM派发的新功能开发',
    'Live task with generic client New Chat title must fall back to Host PM/temp title'
  );
  assert.equal(
    tasks.find((t) => t.id === sidUntitled)?.title,
    '会话 aa11bb22',
    'Truly untitled live task must safely fall back to stripped 8-char short ID'
  );
}

console.log('[PASS] All task title fallback, hydration, archive/unarchive, followup, broadcast, and client synthesis tests passed!');
