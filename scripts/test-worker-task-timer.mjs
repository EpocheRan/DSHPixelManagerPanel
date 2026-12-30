import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distEntry = pathToFileURL(path.resolve(process.cwd(), 'dist/index.js')).href;
const mod = await import(distEntry);

const {
  OfficeTaskSchema,
  QuickQaSessionSchema,
  StudioSnapshotSchema,
  TaskTimerStateSchema,
  assertValidContract,
  SessionTimerTracker,
  RuntimeHub,
  PmStore,
  WorktreeOrchestrator,
  ContextGovernor,
  createClockAnchor,
  computeTaskElapsedMs,
  formatWorkerTimerText,
  resolveWorkerTimerTier
} = mod;

// 1. Contract validation & backward compatibility
{
  const legacyTask = {
    id: 'sess-legacy',
    pmId: 'pm-1',
    status: 'running',
    subagents: 0,
    title: '旧快照任务',
    progress: '执行中',
    logs: []
  };
  assertValidContract(OfficeTaskSchema, legacyTask, 'legacyTask');

  const timedTask = {
    ...legacyTask,
    id: 'sess-timed',
    timer: {
      startedAtMs: 1_700_000_000_000,
      runningSinceMs: 1_700_000_000_000,
      accumulatedMs: 0,
      source: 'turn_start'
    }
  };
  assertValidContract(OfficeTaskSchema, timedTask, 'timedTask');
  assertValidContract(TaskTimerStateSchema, timedTask.timer, 'taskTimer');

  const timedQa = {
    sessionId: 'qa-1',
    title: '查日志',
    updatedAt: '2026-12-30T05:00:00.000Z',
    status: 'running',
    timer: {
      startedAtMs: 1_700_000_010_000,
      runningSinceMs: 1_700_000_010_000,
      accumulatedMs: 0,
      source: 'dispatch'
    },
    logs: []
  };
  assertValidContract(QuickQaSessionSchema, timedQa, 'timedQa');

  const snap = {
    revision: 1,
    serverTimeMs: 1_700_000_020_000,
    dshVersion: '0.4.0-rc.1',
    globalPreferences: mod.DEFAULT_GLOBAL_PREFERENCES,
    leaders: [
      {
        id: 'pm-1',
        name: 'Demo',
        short: 'DEMO',
        accent: '#5b8def',
        quickQa: timedQa,
        quickQas: [timedQa]
      }
    ],
    tasks: [timedTask],
    unboundArchives: []
  };
  assertValidContract(StudioSnapshotSchema, snap, 'timedSnapshot');
}

// 2. Host SessionTimerTracker state machine semantics
{
  const tracker = new SessionTimerTracker();
  const t0 = 1_700_000_000_000;

  // Dispatch prewarm -> turn/start upgrades smoothly without resetting 00:06 back to 00:00
  tracker.markDispatched('desk-1', t0);
  assert.equal(tracker.get('desk-1')?.source, 'dispatch');
  tracker.onTurnStart('desk-1', t0 + 6_000, t0 + 6_000);
  assert.equal(tracker.get('desk-1')?.startedAtMs, t0);
  assert.equal(tracker.get('desk-1')?.runningSinceMs, t0);
  assert.equal(tracker.get('desk-1')?.source, 'turn_start');

  // Idempotent duplicate running event during open turn
  const changedDup = tracker.onRunningObserved('desk-1', t0 + 15_000);
  assert.equal(changedDup, false);
  assert.equal(tracker.get('desk-1')?.startedAtMs, t0);

  // Pause at +30s (confirm) freezes accumulatedMs=30s and clears runningSinceMs
  tracker.onPaused('desk-1', t0 + 30_000);
  const pausedState = tracker.get('desk-1');
  assert.equal(pausedState?.paused, true);
  assert.equal(pausedState?.accumulatedMs, 30_000);
  assert.equal(pausedState?.runningSinceMs, undefined);

  // Resume 1 hour later (+3630s): wait time NOT counted, continues from 30s
  tracker.onResumed('desk-1', t0 + 3_630_000);
  const resumedState = tracker.get('desk-1');
  assert.equal(resumedState?.paused, undefined);
  assert.equal(resumedState?.accumulatedMs, 30_000);
  assert.equal(resumedState?.runningSinceMs, t0 + 3_630_000);

  // End turn 15s after resume -> net duration = 45s (NOT 3645s!)
  tracker.onTurnEnd('desk-1', t0 + 3_645_000, t0 + 3_645_000);
  const doneState = tracker.get('desk-1');
  assert.equal(doneState?.accumulatedMs, 45_000);
  assert.equal(doneState?.runningSinceMs, undefined);
  assert.equal(doneState?.endedAtMs, t0 + 3_645_000);

  // Followup resets cleanly to 00:00
  tracker.onTurnStart('desk-1', t0 + 4_000_000, t0 + 4_000_000);
  const followupState = tracker.get('desk-1');
  assert.equal(followupState?.accumulatedMs, 0);
  assert.equal(followupState?.startedAtMs, t0 + 4_000_000);
  assert.equal(followupState?.runningSinceMs, t0 + 4_000_000);
  assert.equal(followupState?.endedAtMs, undefined);

  // Error settles elapsed and retry resets
  tracker.onError('desk-1', t0 + 4_022_000);
  assert.equal(tracker.get('desk-1')?.accumulatedMs, 22_000);
  assert.equal(tracker.get('desk-1')?.runningSinceMs, undefined);
  tracker.markDispatched('desk-1', t0 + 4_050_000);
  assert.equal(tracker.get('desk-1')?.accumulatedMs, 0);
  assert.equal(tracker.get('desk-1')?.runningSinceMs, t0 + 4_050_000);

  // Quick QA promotion: preserves active in-flight turn; resets if prior turn ended
  tracker.onTurnStart('qa-live', t0 + 1_000, t0 + 1_000);
  const preserved = tracker.markDispatched('qa-live', t0 + 9_000);
  assert.equal(preserved, false);
  assert.equal(tracker.get('qa-live')?.startedAtMs, t0 + 1_000);

  tracker.onTurnStart('qa-done', t0 + 1_000, t0 + 1_000);
  tracker.onTurnEnd('qa-done', t0 + 12_000, t0 + 12_000);
  const restarted = tracker.markDispatched('qa-done', t0 + 20_000);
  assert.equal(restarted, true);
  assert.equal(tracker.get('qa-done')?.accumulatedMs, 0);
  assert.equal(tracker.get('qa-done')?.startedAtMs, t0 + 20_000);

  // Cleanup on delete
  tracker.delete('qa-done');
  assert.equal(tracker.get('qa-done'), undefined);
}

// 3. Restart / hot-reload rehydration from session.snapshotEvents()
{
  const tracker = new SessionTimerTracker();
  const base = 1_700_010_000_000;
  const events = [
    { type: 'turn/start', seq: 1, time: base - 3_600_000 }, // old closed turn 1h ago
    { type: 'turn/end', seq: 2, time: base - 3_540_000 },
    { type: 'user/message', seq: 3, time: base - 45_000 },
    { type: 'turn/start', seq: 4, time: base - 42_000 } // currently open turn 42s ago
  ];
  const recovered = tracker.rehydrateFromEvents('sess-rehydrate', events, true, { nowMs: base });
  assert.equal(recovered?.startedAtMs, base - 42_000);
  assert.equal(recovered?.runningSinceMs, base - 42_000);
  assert.equal(recovered?.source, 'turn_start');

  // Fallback to dispatchedAtIso when no turn/start event exists yet
  const fallbackDispatched = tracker.rehydrateFromEvents('sess-wt', [], true, {
    dispatchedAtIso: new Date(base - 8_000).toISOString(),
    nowMs: base
  });
  assert.equal(fallbackDispatched?.startedAtMs, base - 8_000);
  assert.equal(fallbackDispatched?.source, 'dispatch');

  // Settled unread session recovers completed duration for hover card
  const closedEvents = [
    { type: 'turn/start', seq: 1, time: base - 120_000 },
    { type: 'turn/end', seq: 2, time: base - 30_000 }
  ];
  const settled = tracker.rehydrateFromEvents('sess-closed', closedEvents, false, { nowMs: base });
  assert.equal(settled?.accumulatedMs, 90_000);
  assert.equal(settled?.runningSinceMs, undefined);
  assert.equal(settled?.endedAtMs, base - 30_000);
}

// 4. Client clock-skew calibration, formatting & tier thresholds
{
  // Server clock is 10 minutes ahead of browser clock
  const serverSnapTime = 1_700_020_600_000;
  const anchor = createClockAnchor(serverSnapTime, 5_000);
  const timer = {
    startedAtMs: serverSnapTime - 12_000,
    runningSinceMs: serverSnapTime - 12_000,
    accumulatedMs: 0,
    source: 'turn_start'
  };
  // 5 seconds later on client monotonic clock -> elapsed must be 17s regardless of browser Date.now()
  assert.equal(computeTaskElapsedMs(timer, anchor, 10_000), 17_000);

  // Frozen / paused ignores monotonic advance
  assert.equal(computeTaskElapsedMs(timer, anchor, 99_000, true), 0);

  // Formatting across durations and scales
  assert.equal(formatWorkerTimerText(12_000, 'pill', 1.75), '00:12');
  assert.equal(formatWorkerTimerText(12_000, 'ultra', 1.75), '12s');
  assert.equal(formatWorkerTimerText(225_000, 'pill', 1.75), '03:45');
  assert.equal(formatWorkerTimerText(225_000, 'ultra', 1.75), '3m45');
  assert.equal(formatWorkerTimerText(3_723_000, 'pill', 2.15), '1:02:03');
  assert.equal(formatWorkerTimerText(3_723_000, 'pill', 1.75), '1h02m');
  assert.equal(formatWorkerTimerText(3_723_000, 'pill', 1.45), '1h02m');
  assert.equal(formatWorkerTimerText(3_723_000, 'full', 1.45), '1:02:03');
  assert.equal(formatWorkerTimerText(43_518_000, 'pill', 1.75), '12h05');
  assert.equal(formatWorkerTimerText(94_530_000, 'pill', 1.75), '1d02h');
  assert.equal(formatWorkerTimerText(94_530_000, 'full', 1.75), '1d 02:15:30');

  assert.equal(resolveWorkerTimerTier(5 * 60_000), 'normal');
  assert.equal(resolveWorkerTimerTier(10 * 60_000), 'warm');
  assert.equal(resolveWorkerTimerTier(30 * 60_000), 'hot');
}

// 5. RuntimeHub end-to-end integration (events, Quick QA, pause/resume, followup, rehydration)
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-worker-timer-hub-'));
  const fakeRepo = path.join(tmpRoot, 'repo');
  fs.mkdirSync(fakeRepo, { recursive: true });
  try {
    const listeners = new Map();
    const emit = (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    };

    const sessionsMap = new Map();
    const ws = {
      id: 'ws-timer',
      defaultEnvironmentId: 'env-1',
      title: 'TimerRepo',
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
      sessionIds: ['desk-a', 'qa-a']
    };
    const now = Date.now();
    sessionsMap.set('desk-a', {
      id: 'desk-a',
      header: { id: 'desk-a', cwd: fakeRepo },
      snapshotEvents: () => [{ type: 'turn/start', seq: 1, time: now - 25_000 }]
    });
    sessionsMap.set('qa-a', {
      id: 'qa-a',
      header: { id: 'qa-a', cwd: fakeRepo },
      snapshotEvents: () => [{ type: 'turn/start', seq: 1, time: now - 11_000 }]
    });

    const services = new Map([
      [
        'workspaceRegistry',
        {
          environments: { mainDirectory: () => fakeRepo },
          list: () => [ws],
          get: (id) => (id === ws.id ? ws : undefined),
          resolveBySession: (sid) => (ws.sessionIds.includes(sid) ? ws : undefined),
          archiveSession: async () => undefined,
          unarchiveSession: async () => undefined
        }
      ],
      [
        'sessions',
        {
          get: (id) => sessionsMap.get(id),
          list: () => [...sessionsMap.values()]
        }
      ],
      [
        'sessionController',
        {
          list: async () => [
            { sessionId: 'desk-a', title: 'Desk A', running: true, createdAt: now - 3_600_000, updatedAt: now - 1_000 },
            { sessionId: 'qa-a', title: 'QA A', running: true, createdAt: now - 600_000, updatedAt: now - 500 }
          ]
        }
      ]
    ]);

    const ctx = {
      get: (name) => services.get(name),
      on: (event, fn) => {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
        return () => set.delete(fn);
      },
      effect: () => () => undefined
    };

    const store = new PmStore(path.join(tmpRoot, 'dsh-home'));
    const bundle = store.ensureProjectArchive({ workspaceId: ws.id, name: ws.title, path: fakeRepo });
    store.upsertQuickQa(bundle.meta.archiveId, 'qa-a', {
      sessionId: 'qa-a',
      title: '快速调研',
      updatedAt: new Date(now).toISOString(),
      status: 'running',
      logs: []
    });

    const hub = new RuntimeHub(ctx, store, new WorktreeOrchestrator(ctx, store), new ContextGovernor());
    const dispose = hub.attachHostEvents();
    // Wait a microtask tick for async hydrateLiveSessions() to finish
    await new Promise((r) => setTimeout(r, 40));

    const snap1 = hub.buildSnapshot();
    assert.ok(typeof snap1.serverTimeMs === 'number' && snap1.serverTimeMs > 0);
    const desk1 = snap1.tasks.find((t) => t.id === 'desk-a');
    const qa1 = snap1.leaders[0]?.quickQas?.find((q) => q.sessionId === 'qa-a');
    assert.equal(desk1?.status, 'running');
    assert.equal(desk1?.timer?.startedAtMs, now - 25_000, 'Rehydrated desk must use open turn/start.time, NOT 1h-old createdAt');
    assert.equal(qa1?.status, 'running');
    assert.equal(qa1?.timer?.startedAtMs, now - 11_000, 'Rehydrated QA must use open turn/start.time');

    // Pause -> confirm freezes timer
    emit('agent/paused', { agent: { id: 'desk-a' } });
    const snapPaused = hub.buildSnapshot();
    const deskPaused = snapPaused.tasks.find((t) => t.id === 'desk-a');
    assert.equal(deskPaused?.status, 'confirm');
    assert.equal(deskPaused?.timer?.paused, true);
    assert.equal(deskPaused?.timer?.runningSinceMs, undefined);
    assert.ok((deskPaused?.timer?.accumulatedMs ?? 0) >= 25_000);

    // Resume -> running continues
    emit('agent/resumed', { agent: { id: 'desk-a' } });
    const snapResumed = hub.buildSnapshot();
    const deskResumed = snapResumed.tasks.find((t) => t.id === 'desk-a');
    assert.equal(deskResumed?.status, 'running');
    assert.equal(deskResumed?.timer?.paused, undefined);
    assert.ok(typeof deskResumed?.timer?.runningSinceMs === 'number');

    // Turn end + Followup turn/start resets timer
    emit('session/event', sessionsMap.get('desk-a'), { type: 'turn/end', seq: 2, time: now + 5_000, data: { turn: 1 } });
    emit('agent/status', { agent: { id: 'desk-a' }, status: 'idle' });
    emit('session/event', sessionsMap.get('desk-a'), { type: 'turn/start', seq: 3, time: now + 10_000, data: { turn: 2 } });
    emit('agent/status', { agent: { id: 'desk-a' }, status: 'running' });
    const snapFollowup = hub.buildSnapshot();
    const deskFollowup = snapFollowup.tasks.find((t) => t.id === 'desk-a');
    assert.equal(deskFollowup?.timer?.startedAtMs, now + 10_000);
    assert.equal(deskFollowup?.timer?.accumulatedMs, 0);

    // Quick QA timer cleanup on close
    hub.clearSessionTimer('qa-a');
    store.removeQuickQa(bundle.meta.archiveId, 'qa-a');
    const snapAfterClose = hub.buildSnapshot();
    assert.equal(snapAfterClose.leaders[0]?.quickQas?.length ?? 0, 0);

    dispose();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 6. 30+ Concurrent performance benchmark (40 active workers x 1000 frames)
{
  const anchor = createClockAnchor(1_700_050_000_000, 100);
  const timers = Array.from({ length: 40 }, (_, i) => ({
    startedAtMs: 1_700_050_000_000 - (i * 47 + 12) * 1000,
    runningSinceMs: 1_700_050_000_000 - (i * 47 + 12) * 1000,
    accumulatedMs: 0,
    source: 'turn_start'
  }));
  const frames = 1000;
  const startPerf = performance.now();
  let checksum = 0;
  for (let frame = 0; frame < frames; frame++) {
    const mono = 100 + frame * 125;
    for (let i = 0; i < timers.length; i++) {
      const el = computeTaskElapsedMs(timers[i], anchor, mono);
      const txt = formatWorkerTimerText(el ?? 0, i < 6 ? 'ultra' : 'pill', 1.75);
      const tier = resolveWorkerTimerTier(el ?? 0);
      checksum += txt.length + tier.length;
    }
  }
  const totalMs = performance.now() - startPerf;
  const perFrameMs = totalMs / frames;
  assert.ok(checksum > 0);
  assert.ok(perFrameMs < 0.5, `Expected 40-worker timer compute < 0.5ms/frame, got ${perFrameMs.toFixed(4)}ms`);
  console.log(
    `[OK] Worker task timer suite passed (contracts, FSM, rehydration, skew, RuntimeHub E2E, 40-worker avg ${perFrameMs.toFixed(4)} ms/frame).`
  );
}
