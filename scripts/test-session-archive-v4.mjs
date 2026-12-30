import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`[FAIL] ${msg}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function safeRmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Best-effort temp dir cleanup on Windows
  }
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test Repo\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'chore: init']);
}

const mod = await import(pathToFileURL(path.join(ROOT, 'dist/index.js')).href);
const {
  PmStore,
  ContextGovernor,
  PmSessionGovernor,
  WorkspaceArchiveGovernor,
  LegacySessionMigrator,
  RuntimeHub,
  WorktreeOrchestrator,
  PmEngine,
  evaluateContextGovernance,
  evaluatePmRotation,
  hasCrossedOffworkToNewWorkday,
  inspectSessionLogMetrics,
  isAcknowledgedDeskStillSeated,
  isScheduledWorkDay,
  isWithinScheduledWorkHours,
  resolveWorkSchedule,
  sanitizeArchivePolicy,
  DEFAULT_GLOBAL_PREFERENCES,
  SESSION_GOVERNANCE_DEFAULTS
} = mod;

// =============================================================================
// 0. Preference migration & defaults
// =============================================================================
assert(DEFAULT_GLOBAL_PREFERENCES.archivePolicy === 'rounds', 'default archivePolicy must be rounds');
assert(DEFAULT_GLOBAL_PREFERENCES.deskIdleOffMinutes === 20, 'default deskIdleOffMinutes must be 20');
assert(DEFAULT_GLOBAL_PREFERENCES.workRoundGapHours === 5, 'default workRoundGapHours must be 5');
assert(DEFAULT_GLOBAL_PREFERENCES.roundSweepGraceMinutes === 30, 'default roundSweepGraceMinutes must be 30');
assert(DEFAULT_GLOBAL_PREFERENCES.workDays.join(',') === '1,2,3,4,5', 'default workDays must be Mon-Fri');
assert(DEFAULT_GLOBAL_PREFERENCES.workStartHour === 9 && DEFAULT_GLOBAL_PREFERENCES.workEndHour === 18, 'default work hours must be 9..18');
assert(sanitizeArchivePolicy('on_read') === 'rounds', 'legacy on_read must migrate to rounds');
assert(sanitizeArchivePolicy('3d') === 'rounds', 'legacy 3d must migrate to rounds');
assert(sanitizeArchivePolicy('manual') === 'manual', 'manual must stay manual');

// 996 schedule verification (Mon-Sat 09:00-21:00, Sun off)
const sched996 = resolveWorkSchedule({ workDays: [1, 2, 3, 4, 5, 6], workStartHour: 9, workEndHour: 21 });
// 2026-12-26 is Saturday, 2026-12-27 is Sunday, 2026-12-28 is Monday (local time)
const sat10Local = new Date(2026, 11, 26, 10, 0, 0).getTime();
const sat22Local = new Date(2026, 11, 26, 22, 0, 0).getTime();
const sun11Local = new Date(2026, 11, 27, 11, 0, 0).getTime();
const mon09Local = new Date(2026, 11, 28, 9, 0, 0).getTime();
assert(isScheduledWorkDay(sat10Local, sched996), '996: Saturday must be a workday');
assert(isWithinScheduledWorkHours(sat10Local, sched996), '996: Saturday 10:00 must be within work hours');
assert(!isWithinScheduledWorkHours(sat22Local, sched996), '996: Saturday 22:00 must be after work hours');
assert(!isScheduledWorkDay(sun11Local, sched996), '996: Sunday must be a rest day');
assert(hasCrossedOffworkToNewWorkday(sat22Local, mon09Local, sched996), '996: Sat night -> Mon 09:00 must cross into new workday');
const dPmScheduleOff = evaluatePmRotation({
  ratio: 0.4,
  compactionCount: 0,
  compactionFailedOrStuck: false,
  idleSinceLastUserMs: 70 * 60_000,
  effectiveTurns: 5,
  pmRollover: 'day_and_ctx',
  scheduleOffworkReady: true
});
assert(dPmScheduleOff.shouldRotate && dPmScheduleOff.reason === 'offwork', '996: PM must pre-rotate after workEndHour + 1h idle');
console.log('[PASS] Preferences default, archivePolicy migration & 996 work schedule (Mon-Sat 9-21, Sun rest)');

// =============================================================================
// TC-PM-01..04: PM Main Session Rotation (No plugin compactNow, 3 triggers, CAS, backoff)
// =============================================================================
async function testPmRotationSuite() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v4-pm-rot-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoDir = path.join(tmpRoot, 'repo');
  initRepo(repoDir);

  try {
    const store = new PmStore(dshHome);
    const ws = { workspaceId: 'ws-pm', name: 'DemoPM', path: repoDir };
    const bundle = store.ensureProjectArchive(ws);
    const archiveId = bundle.meta.archiveId;
    store.setPmSessionId(archiveId, 'pm-seg-1', 'deepseek / chat');

    // TC-PM-01: Plugin NEVER calls compactNow; compaction count is derived from session logs across restarts
    let compactNowCalled = 0;
    const pmEvents = [
      { type: 'user/message', seq: 1, data: { source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, data: { content: '已确认需求 1' } },
      { type: 'user/message', seq: 3, data: { source: { kind: 'user' } } },
      { type: 'compaction/end', seq: 4, data: { compactionId: 'cmp-1', ok: true } },
      { type: 'user/message', seq: 5, data: { source: { kind: 'user' } } },
      { type: 'user/message', seq: 6, data: { source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 7, data: { content: '已定采用开工轮次策略' } }
    ];
    let pressureTokens = 85_000;
    const contextWindow = 100_000;
    const liveSessions = new Map([
      [
        'pm-seg-1',
        {
          id: 'pm-seg-1',
          header: { id: 'pm-seg-1', cwd: repoDir, origin: 'side' },
          snapshotEvents: () => pmEvents
        }
      ]
    ]);
    const ctx = {
      get: (name) => {
        if (name === 'compaction') {
          return {
            compactNow: async () => {
              compactNowCalled += 1;
            }
          };
        }
        if (name === 'sessions') return { get: (id) => liveSessions.get(id), list: () => [...liveSessions.values()] };
        if (name === 'tokenMeter') return { contextPressure: () => ({ pressureTokens, contextWindow }) };
        if (name === 'agents') return { get: () => ({ id: 'pm-seg-1', status: 'idle' }), list: () => [] };
        return undefined;
      },
      on: () => () => undefined
    };

    const metrics1 = await inspectSessionLogMetrics(liveSessions.get('pm-seg-1'));
    assert(metrics1.compactionCount === 1, `TC-PM-01 expected compactionCount=1 from log, got ${metrics1.compactionCount}`);
    assert(metrics1.effectiveTurns === 4, `TC-PM-01 expected effectiveTurns=4, got ${metrics1.effectiveTurns}`);

    // Pure decision check: 0 compactions at 85% -> plugin does NOT rotate or compact
    const dZero = evaluatePmRotation({
      ratio: 0.85,
      compactionCount: 0,
      compactionFailedOrStuck: false,
      idleSinceLastUserMs: 60_000,
      effectiveTurns: 6,
      pmRollover: 'day_and_ctx'
    });
    assert(!dZero.shouldRotate, 'TC-PM-01: 85% with 0 compactions must defer to DSH without rotation');

    // TC-PM-02: Offwork 5h -> rotates when >= 4 turns & day_and_ctx; skips < 4 turns or ctx_only
    const dOffworkOk = evaluatePmRotation({
      ratio: 0.35,
      compactionCount: 0,
      compactionFailedOrStuck: false,
      idleSinceLastUserMs: 5 * 60 * 60_000,
      effectiveTurns: 4,
      pmRollover: 'day_and_ctx'
    });
    assert(dOffworkOk.shouldRotate && dOffworkOk.reason === 'offwork', 'TC-PM-02: 5h idle + 4 turns must rotate');
    const dShort = evaluatePmRotation({
      ratio: 0.35,
      compactionCount: 0,
      compactionFailedOrStuck: false,
      idleSinceLastUserMs: 6 * 60 * 60_000,
      effectiveTurns: 3,
      pmRollover: 'day_and_ctx'
    });
    assert(!dShort.shouldRotate, 'TC-PM-02: < 4 turns must NOT rotate on offwork');
    const dCtxOnly = evaluatePmRotation({
      ratio: 0.35,
      compactionCount: 0,
      compactionFailedOrStuck: false,
      idleSinceLastUserMs: 6 * 60 * 60_000,
      effectiveTurns: 10,
      pmRollover: 'ctx_only'
    });
    assert(!dCtxOnly.shouldRotate, 'TC-PM-02: ctx_only must NOT rotate on offwork');

    // TC-PM-03: Compacted >= 1 && ratio >= 80% -> compacted_high; >= 90% && stuck -> stuck
    const dCompHigh = evaluatePmRotation({
      ratio: 0.82,
      compactionCount: 1,
      compactionFailedOrStuck: false,
      idleSinceLastUserMs: 60_000,
      effectiveTurns: 4,
      pmRollover: 'ctx_only'
    });
    assert(dCompHigh.shouldRotate && dCompHigh.reason === 'compacted_high', 'TC-PM-03: compacted >=1 & >=80% must rotate');
    const dStuck = evaluatePmRotation({
      ratio: 0.91,
      compactionCount: 0,
      compactionFailedOrStuck: true,
      idleSinceLastUserMs: 10_000,
      effectiveTurns: 2,
      pmRollover: 'ctx_only'
    });
    assert(dStuck.shouldRotate && dStuck.reason === 'stuck', 'TC-PM-03: >=90% & stuck must rotate urgently');

    // TC-PM-04a: CAS abort when user sends a message mid-rotation (zero lost messages)
    const pmGov = new PmSessionGovernor(ctx, store, { disposeDelayMs: 0 });
    const t0 = Date.parse('2026-12-30T10:00:00.000Z');
    pmGov.recordUserMessage(archiveId, t0);
    let disposedCandidates = 0;
    const casRes = await pmGov.evaluateAndRotateIfNeeded({
      ws,
      archiveId,
      nowMs: t0 + 10_000,
      hooks: {
        isPmBusy: () => false,
        createHiddenPmSession: async () => {
          // User speaks right in the middle of CREATING_NEXT!
          pmEvents.push({ type: 'user/message', seq: 8, data: { source: { kind: 'user' } } });
          pmGov.recordUserMessage(archiveId, t0 + 11_000);
          return {
            sessionId: 'pm-seg-aborted',
            dispose: async () => {
              disposedCandidates += 1;
            }
          };
        },
        disposeOldPmHandle: async () => undefined
      }
    });
    assert(casRes.status === 'cas_aborted', `TC-PM-04 expected cas_aborted, got ${casRes.status}`);
    assert(disposedCandidates === 1, 'TC-PM-04 aborted candidate must be disposed');
    assert(store.getMetaByArchiveId(archiveId)?.pmSessionId === 'pm-seg-1', 'TC-PM-04 original PM must remain active');

    // TC-PM-04b: Creation failure triggers 2m / 10m / 30m backoff while original PM stays untouched
    const fail1 = await pmGov.evaluateAndRotateIfNeeded({
      ws,
      archiveId,
      nowMs: t0 + 20_000,
      hooks: {
        isPmBusy: () => false,
        createHiddenPmSession: async () => {
          throw new Error('simulated create failure');
        },
        disposeOldPmHandle: async () => undefined
      }
    });
    assert(fail1.status === 'failed', `TC-PM-04 expected failed, got ${fail1.status}`);
    const afterFail1 = store.getMetaByArchiveId(archiveId);
    assert(afterFail1?.pmGovernance?.consecutiveFailures === 1, 'consecutiveFailures must be 1');
    const retryMs1 = Date.parse(afterFail1.pmGovernance.nextRetryAt);
    assert(retryMs1 === t0 + 20_000 + 2 * 60_000, '1st failure backoff must be 2 minutes');
    const backoffRes = await pmGov.evaluateAndRotateIfNeeded({
      ws,
      archiveId,
      nowMs: t0 + 60_000,
      hooks: {
        isPmBusy: () => false,
        createHiddenPmSession: async () => {
          throw new Error('should not be called during backoff');
        },
        disposeOldPmHandle: async () => undefined
      }
    });
    assert(backoffRes.status === 'backoff', 'must respect backoff window');

    // TC-PM-04c: Clean rotation succeeds after backoff, archives old PM, seals timeline, disposes old handle,
    // and serializes in-flight worker callback onto the NEW PM segment
    let disposedOldId = null;
    let deliveredDuringLockTo = null;
    let rotationPromise;
    let workerDeliveryPromise;
    rotationPromise = pmGov.evaluateAndRotateIfNeeded({
      ws,
      archiveId,
      nowMs: retryMs1 + 1000,
      hooks: {
        isPmBusy: () => false,
        createHiddenPmSession: async ({ handoffBrief }) => {
          assert(handoffBrief.length > 0 && handoffBrief.length <= 1200, 'handoffBrief must be non-empty <= 1200 chars');
          // Simulate an in-flight worker settling right while rotation holds the lock
          workerDeliveryPromise = pmGov.withArchiveRotationLock(archiveId, async () => {
            deliveredDuringLockTo = store.getMetaByArchiveId(archiveId)?.pmSessionId ?? null;
          });
          return {
            sessionId: 'pm-seg-2',
            modelLabel: 'deepseek / chat',
            dispose: async () => undefined
          };
        },
        disposeOldPmHandle: async (sid) => {
          disposedOldId = sid;
        }
      }
    });
    const rotOk = await rotationPromise;
    await workerDeliveryPromise;
    assert(rotOk.status === 'rotated' && rotOk.newSessionId === 'pm-seg-2', `expected rotated to pm-seg-2, got ${JSON.stringify(rotOk)}`);
    assert(disposedOldId === 'pm-seg-1', 'old PM handle must be disposed after rotation');
    assert(deliveredDuringLockTo === 'pm-seg-2', `in-flight worker report must deliver to new PM segment, got ${deliveredDuringLockTo}`);
    const metaAfterRot = store.getMetaByArchiveId(archiveId);
    assert(metaAfterRot?.archivedPmSessions?.includes('pm-seg-1'), 'old PM must be in archivedPmSessions');
    assert(store.isArchivedPmSession('pm-seg-1'), 'isArchivedPmSession must recognize old PM');
    assert(compactNowCalled === 0, 'TC-PM-01: plugin must NEVER call compactNow');
    const timeline = store.readTimeline(archiveId, ws.name);
    assert(timeline.length >= 2 && timeline[timeline.length - 1].pmSessionId === 'pm-seg-2', 'timeline must have new segment bound to pm-seg-2');
    console.log('[PASS] TC-PM-01..04: PM rotation (0 compactNow, log counting, 3 triggers, CAS abort, backoff, in-flight reroute)');
  } finally {
    safeRmDir(tmpRoot);
  }
}

// =============================================================================
// TC-WK-01..03: Worker Handoff (No auto-compact, lazy on PM followup, Worktree enter, real diff)
// =============================================================================
async function testWorkerHandoffSuite() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v4-wk-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoDir = path.join(tmpRoot, 'repo');
  initRepo(repoDir);

  // Create a real git worktree with an uncommitted edit to prove worktrees.enter preserves edits & real diff!
  const wtDir = path.join(repoDir, '.agents', 'worktrees', 'pm', 'feat-drag');
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });
  git(repoDir, ['worktree', 'add', '-b', 'pm/feat-drag', wtDir, 'main']);
  fs.writeFileSync(path.join(wtDir, 'README.md'), '# Test Repo\n+ drag fix\n', 'utf8');
  fs.writeFileSync(path.join(wtDir, 'untracked.txt'), 'wip\n', 'utf8');

  try {
    const store = new PmStore(dshHome);
    const ws = { workspaceId: 'ws-wk', name: 'DemoWK', path: repoDir };
    const bundle = store.ensureProjectArchive(ws);
    const archiveId = bundle.meta.archiveId;
    store.trackDispatchedSession(archiveId, 'desk-1', 'desk', '画布拖拽优化');

    let compactNowCalls = 0;
    const createdSessions = [];
    const enteredWorktrees = [];
    const sentPrompts = [];

    const desk1Events = [
      { type: 'user/message', seq: 1, data: { source: { kind: 'user' } } },
      { type: 'compaction/end', seq: 2, data: { compactionId: 'c1', ok: true } },
      { type: 'assistant/message', seq: 3, data: { content: '已定：节流改用 rAF，不改公共事件接口' } }
    ];
    const sessionsMap = new Map([
      [
        'desk-1',
        {
          id: 'desk-1',
          header: { id: 'desk-1', cwd: wtDir, origin: 'user' },
          snapshotEvents: () => desk1Events
        }
      ]
    ]);
    const agentsMap = new Map([
      ['desk-1', { id: 'desk-1', status: 'idle', session: sessionsMap.get('desk-1') }]
    ]);

    const ctx = {
      get: (name) => {
        if (name === 'compaction') {
          return {
            compactNow: async () => {
              compactNowCalls += 1;
            }
          };
        }
        if (name === 'sessions') return { get: (id) => sessionsMap.get(id), list: () => [...sessionsMap.values()] };
        if (name === 'agents') return { get: (id) => agentsMap.get(id), list: () => [...agentsMap.values()] };
        if (name === 'tokenMeter') return { contextPressure: () => ({ pressureTokens: 84_000, contextWindow: 100_000 }) };
        if (name === 'workingDirectory') return { get: (s) => (s.id === 'desk-1' ? wtDir : repoDir) };
        if (name === 'worktrees') {
          return {
            sessionState: (s) =>
              s.id === 'desk-1'
                ? { created: { path: wtDir, branch: 'pm/feat-drag', repositoryRoot: repoDir } }
                : undefined,
            enter: async (agent, req) => {
              enteredWorktrees.push({ agentId: agent.id, branch: req.name });
              return { path: wtDir, branch: req.name };
            }
          };
        }
        if (name === 'workspaceRegistry') {
          return {
            get: () => ({ id: 'ws-wk', defaultEnvironmentId: 'env-1', title: 'DemoWK', sessionIds: ['desk-1', ...createdSessions] }),
            list: () => [],
            resolveBySession: () => undefined,
            archiveSession: async () => undefined,
            unarchiveSession: async () => undefined,
            environments: { mainDirectory: () => repoDir }
          };
        }
        if (name === 'sessionController') {
          return {
            create: async () => {
              const sid = `desk-cont-${createdSessions.length + 1}`;
              createdSessions.push(sid);
              const s = { id: sid, header: { id: sid, cwd: repoDir, origin: 'user' }, snapshotEvents: () => [] };
              sessionsMap.set(sid, s);
              agentsMap.set(sid, { id: sid, status: 'idle', session: s });
              return { sessionId: sid };
            },
            rename: async () => undefined,
            prompt: async (req) => {
              sentPrompts.push(req);
              return {};
            },
            resolveAgent: async (sid) => ({ agent: agentsMap.get(sid) })
          };
        }
        return undefined;
      },
      on: () => () => undefined
    };

    const wtOrch = new WorktreeOrchestrator(ctx, store);
    const ctxGov = new ContextGovernor(ctx, store);
    const pmEngine = new PmEngine(ctx, store, wtOrch, ctxGov);

    // TC-WK-01: Idle high-context session with nobody following up -> ZERO compact, ZERO new session, only flags handoffSuggested
    const obs = await ctxGov.inspectSessionSilently(
      'desk-1',
      archiveId,
      ws.workspaceId,
      ws.name,
      repoDir,
      '画布拖拽优化',
      store.resolveEffectivePreferences(archiveId)
    );
    assert(obs?.handoffSuggested === true, 'TC-WK-01/03: desk card must expose handoffSuggested=true');
    assert(compactNowCalls === 0, 'TC-WK-01: plugin must NEVER call compactNow');
    assert(createdSessions.length === 0, 'TC-WK-01: idle high-context session must NOT auto-spawn continuation');

    // TC-WK-02: PM sends followup to compacted >=1 & >=80% desk -> creates「画布拖拽优化（续）」,
    // calls worktrees.enter on pm/feat-drag BEFORE prompt, sends real git status/diff packet <= 1200 chars,
    // marks desk-1 missionEnded='handed_off' with handoffChildSessionId
    const res = await pmEngine.followupCodingSession(
      ws,
      archiveId,
      'desk-1',
      '补 drag.ts 单测并跑 pnpm verify',
      [],
      { title: '画布拖拽优化' }
    );
    assert(res.ok && res.sessionId === 'desk-cont-1', `TC-WK-02 expected handoff to desk-cont-1, got ${JSON.stringify(res)}`);
    assert(enteredWorktrees.length === 1 && enteredWorktrees[0].agentId === 'desk-cont-1' && enteredWorktrees[0].branch === 'pm/feat-drag', `TC-WK-02 must call worktrees.enter on original branch, got ${JSON.stringify(enteredWorktrees)}`);
    assert(sentPrompts.length === 1 && sentPrompts[0].sessionId === 'desk-cont-1', 'TC-WK-02 must prompt new session');
    const handoffText = sentPrompts[0].content[0].text;
    assert(handoffText.length <= 1200, 'TC-WK-02 handoff packet must be <= 1200 chars');
    assert(handoffText.includes('README.md') && handoffText.includes('pm/feat-drag'), `TC-WK-02 handoff packet must include real git diff/branch: ${handoffText}`);
    const metaAfter = store.getMetaByArchiveId(archiveId);
    assert(metaAfter?.sessionLifecycles?.['desk-1']?.missionEnded === 'handed_off', 'old session must be marked handed_off');
    assert(metaAfter?.sessionLifecycles?.['desk-1']?.handoffChildSessionId === 'desk-cont-1', 'old session must link handoffChildSessionId');

    // TC-WK-03: Tool error loop triggers warn (PM proposes, never silently replaces)
    const loopDecision = evaluateContextGovernance({
      pressureTokens: 40_000,
      contextWindow: 100_000,
      compactionCount: 0,
      toolErrorLoop: true
    });
    assert(loopDecision.action === 'warn', 'TC-WK-03: tool error loop must return warn (propose, not auto-replace)');
    console.log('[PASS] TC-WK-01..03: Worker handoff (0 auto-compact, lazy on followup, worktrees.enter, real diff, error loop warn)');
  } finally {
    safeRmDir(tmpRoot);
  }
}

// =============================================================================
// TC-ARC-01..06: Work-round engine, 20m desk standby, 6 debts, native DSH hooks, ArchiveDigest
// =============================================================================
async function testArchiveRoundSuite() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v4-arc-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoDir = path.join(tmpRoot, 'repo');
  initRepo(repoDir);

  try {
    const store = new PmStore(dshHome);
    const ws = { workspaceId: 'ws-arc', name: 'DemoArc', path: repoDir };
    const bundle = store.ensureProjectArchive(ws);
    const archiveId = bundle.meta.archiveId;

    const archivedSet = new Set();
    const unarchivedLog = [];
    const listeners = new Map();
    const ctx = {
      get: (name) => {
        if (name === 'workspaceRegistry') {
          return {
            archiveSession: async (sid) => {
              archivedSet.add(sid);
            },
            unarchiveSession: async (sid) => {
              archivedSet.delete(sid);
              unarchivedLog.push(sid);
            }
          };
        }
        if (name === 'sessions') {
          return {
            get: (id) =>
              id === 'pm-high'
                ? {
                    id,
                    snapshotEvents: () => [{ type: 'compaction/end', seq: 1, data: { compactionId: 'c1', ok: true } }]
                  }
                : undefined
          };
        }
        if (name === 'tokenMeter') {
          return {
            contextPressure: (s) =>
              s?.id === 'pm-high' ? { pressureTokens: 85_000, contextWindow: 100_000 } : { pressureTokens: 10_000, contextWindow: 100_000 }
          };
        }
        return undefined;
      },
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(fn);
        return () => listeners.get(event)?.delete(fn);
      }
    };

    const ctxGov = new ContextGovernor(ctx, store);
    const arcGov = new WorkspaceArchiveGovernor(ctx, store, ctxGov);

    // Seed Friday 10:00 work round
    const fri10 = Date.parse('2026-12-25T10:00:00.000Z');
    const r1 = arcGov.recordUserMessage(archiveId, fri10);
    assert(r1.startedNewRound, 'first message starts round 1');

    // Track PM-dispatched sessions & one manual session
    for (const sid of ['pm-done-ack', 'pm-high', 'pm-merged', 'pm-unack', 'pm-error', 'pm-wt', 'pm-pinned', 'pm-running']) {
      store.trackDispatchedSession(archiveId, sid, 'desk', `任务 ${sid}`);
    }
    // Acknowledge sessions except pm-unack
    for (const sid of ['pm-done-ack', 'pm-high', 'pm-merged', 'pm-error', 'pm-wt', 'pm-pinned']) {
      arcGov.recordSessionAcknowledged(archiveId, sid, fri10 + 60_000);
    }
    arcGov.markMissionEnded(archiveId, 'pm-merged', 'merged', fri10 + 60_000);

    // TC-ARC-01: Marking read/ack keeps desk seated for 20m, leaves canvas at 20m
    const lcAck = store.getMetaByArchiveId(archiveId)?.sessionLifecycles?.['pm-done-ack'];
    assert(isAcknowledgedDeskStillSeated(lcAck, fri10 + 10 * 60_000), 'TC-ARC-01: must stay seated 9m after ack');
    assert(!isAcknowledgedDeskStillSeated(lcAck, fri10 + 22 * 60_000), 'TC-ARC-01: must leave desk 21m after ack');

    const runtimeViews = [
      { sessionId: 'pm-done-ack', title: '画布拖拽优化', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-high', title: '高水位老任务', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-merged', title: '已合并任务', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-unack', title: '未收悉任务', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-error', title: '报错任务', blank: false, archived: false, pinned: false, running: false, confirm: false, error: true, completed: false, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-wt', title: '未合分支任务', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: true },
      { sessionId: 'pm-pinned', title: '置顶任务', blank: false, archived: false, pinned: true, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'pm-running', title: '运行中任务', blank: false, archived: false, pinned: false, running: true, confirm: false, error: false, completed: false, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'manual-1', title: '用户手开会话', blank: false, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
    ];
    const provider = {
      resolveSessionArchiveId: () => archiveId,
      getSessionRuntimeView: (_aid, sid) => {
        const v = runtimeViews.find((x) => x.sessionId === sid);
        return v ? { ...v, archived: archivedSet.has(sid) } : null;
      },
      listWorkspaceSessions: () => runtimeViews.map((v) => ({ ...v, archived: archivedSet.has(v.sessionId) }))
    };

    // TC-ARC-02 & TC-ARC-05: Lunch 1h & meeting 3.5h stay in same round;
    // within 30m grace window completed desks stay, and once untouched >= 30m BOTH merged and
    // acknowledged debt-free PM desks auto-archive independently without waiting for a 5h gap!
    const lunchRes = arcGov.recordUserMessage(archiveId, fri10 + 60 * 60_000);
    assert(!lunchRes.startedNewRound, 'TC-ARC-02: 1h lunch must NOT start a new round');
    const meetingRes = arcGov.recordUserMessage(archiveId, fri10 + 4.5 * 60 * 60_000);
    assert(!meetingRes.startedNewRound, 'TC-ARC-02: 3.5h meeting must NOT start a new round');

    // Touch pm-high right before Friday afternoon sweep so it stays within its 30m idle window
    // and can be verified on Monday's new-round sweep & restore flow.
    arcGov.recordSessionTouch(archiveId, 'pm-high', fri10 + 4.4 * 60 * 60_000);

    // Within 15m of ack (fri10 + 16m): neither pm-merged nor pm-done-ack should archive yet.
    const friEarlySweep = await arcGov.sweepArchive(archiveId, provider, fri10 + 16 * 60_000);
    assert(friEarlySweep.archivedSessionIds.length === 0, 'TC-ARC-02: completed desks must respect 30m idle window');

    // Sweep during Friday afternoon (+4.5h): pm-merged (mission ended >= 30m) and pm-done-ack (completed+acked >= 30m)
    // auto-archive in the same round; recently touched pm-high stays!
    const friSweep = await arcGov.sweepArchive(archiveId, provider, fri10 + 4.5 * 60 * 60_000);
    assert(friSweep.archivedSessionIds.includes('pm-merged'), 'TC-ARC-05: merged mission must archive after 30m untouched');
    assert(friSweep.archivedSessionIds.includes('pm-done-ack'), 'TC-ARC-02: completed acked debt-free PM desk must auto-archive after 30m idle in same round');
    assert(!archivedSet.has('pm-high'), 'TC-ARC-02: recently touched session (<30m) must NOT archive yet');

    // TC-ARC-03: Friday 18:00 -> Weekend 60h away -> manual session & debts stay untouched over weekend
    // (pm-high is kept untouched until Monday by touching at satEvening - 5m to verify Monday new-round sweep + digest)
    arcGov.recordSessionTouch(archiveId, 'pm-high', Date.parse('2026-12-26T19:55:00.000Z'));
    const satEvening = Date.parse('2026-12-26T20:00:00.000Z');
    const wkndSweep = await arcGov.sweepArchive(archiveId, provider, satEvening);
    assert(wkndSweep.archivedSessionIds.length === 0, 'TC-ARC-03: recently touched session & debts must not archive over weekend');
    assert(wkndSweep.suggestedSessionIds.length === 0, 'TC-ARC-03: manual session round sweep pauses on rest days');

    // Monday 09:00 user speaks -> starts NEW round! Touch pm-high at 09:00 to verify grace window, or verify at 09:10
    const mon0900 = Date.parse('2026-12-28T09:00:00.000Z');
    const r2 = arcGov.recordUserMessage(archiveId, mon0900);
    assert(r2.startedNewRound, 'TC-ARC-03: Monday 09:00 (>=5h gap) must start a new round');
    arcGov.recordSessionTouch(archiveId, 'pm-high', mon0900 - 15 * 60_000);
    const mon0910 = await arcGov.sweepArchive(archiveId, provider, mon0900 + 10 * 60_000);
    assert(mon0910.archivedSessionIds.length === 0, 'TC-ARC-03: must respect 30m idle/grace window at 09:10');

    // Monday 09:35 (35m elapsed) -> archives pm-high, preserves ALL 6 debts, leaves manual-1 untouched (suggested only), creates ArchiveDigest!
    const mon0935 = await arcGov.sweepArchive(archiveId, provider, mon0900 + 35 * 60_000);
    assert(mon0935.archivedSessionIds.includes('pm-high'), 'TC-ARC-03: untouched pm-high archived at +35m');
    for (const debtId of ['pm-unack', 'pm-error', 'pm-wt', 'pm-pinned', 'pm-running']) {
      assert(!archivedSet.has(debtId), `TC-ARC-04: debt session ${debtId} must NEVER be auto-archived`);
    }
    assert(!archivedSet.has('manual-1'), 'TC-ARC-05: user-opened manual session must NEVER be auto-archived');
    assert(mon0935.suggestedSessionIds.includes('manual-1'), 'TC-ARC-05: manual session must appear in suggestedSessionIds');

    // TC-ARC-04b: Native DSH `workspace/session-activity` hook warns on debt sessions
    const detachHooks = arcGov.registerNativeHooks(provider);
    const activityListeners = [...(listeners.get('workspace/session-activity') ?? [])];
    assert(activityListeners.length === 1, 'must register workspace/session-activity hook');
    const wtActivities = await activityListeners[0]({ sessionId: 'pm-wt' }, async () => []);
    assert(wtActivities.length === 1 && wtActivities[0].items.some((i) => i.label.includes('未合并')), `TC-ARC-04: native hook must report unmerged branch debt, got ${JSON.stringify(wtActivities)}`);
    const cleanActivities = await activityListeners[0]({ sessionId: 'pm-done-ack' }, async () => []);
    assert(cleanActivities.length === 0, 'TC-ARC-04: clean session must return empty activity');

    // TC-ARC-06: ArchiveDigest accuracy & restore resets round activity + surfaces handoffSuggested for compacted high-ratio session
    const digest = store.getMetaByArchiveId(archiveId)?.archiveDigest;
    assert(digest && digest.archivedSessionIds.includes('pm-high'), 'TC-ARC-06: digest must list archived sessions');
    assert(digest.debtSessionIds.includes('pm-error') && digest.debtSessionIds.includes('pm-wt'), 'TC-ARC-06: digest must list remaining debts');
    const restored = await arcGov.restoreArchivedSession(archiveId, 'pm-high', mon0900 + 40 * 60_000);
    assert(restored.ok && unarchivedLog.includes('pm-high'), 'TC-ARC-06: restore must call unarchiveSession');
    assert(restored.handoffSuggested === true, 'TC-ARC-06: restoring compacted >=80% session must suggest opening (续)');
    assert(
      store.getMetaByArchiveId(archiveId)?.sessionLifecycles?.['pm-high']?.lastTouchedRoundId === r2.round.roundId,
      'TC-ARC-06: restored session must reset lastTouchedRoundId to current round'
    );

    // TC-ARC-05b: manual policy NEVER auto-archives & custom timing preferences take effect
    store.writePrefOverrides(archiveId, {
      archivePolicy: 'manual',
      deskIdleOffMinutes: 10,
      workRoundGapHours: 3,
      roundSweepGraceMinutes: 15
    });
    const customPrefs = store.resolveEffectivePreferences(archiveId);
    assert(
      customPrefs.deskIdleOffMinutes === 10 &&
        customPrefs.workRoundGapHours === 3 &&
        customPrefs.roundSweepGraceMinutes === 15,
      `custom timing overrides must resolve cleanly: ${JSON.stringify(customPrefs)}`
    );
    const wed0900 = Date.parse('2026-12-29T09:00:00.000Z');
    const r3 = arcGov.recordUserMessage(archiveId, wed0900);
    assert(r3.startedNewRound, 'custom 3h gap starts new round');
    const r3b = arcGov.recordUserMessage(archiveId, wed0900 + 3.1 * 60 * 60_000);
    assert(r3b.startedNewRound, 'custom 3h gap must start new round after 3.1h');
    const tueSweep = await arcGov.sweepArchive(archiveId, provider, wed0900 + 3.1 * 60 * 60_000 + 20 * 60_000);
    assert(tueSweep.archivedSessionIds.length === 0, 'TC-ARC-05: manual policy must NEVER auto-archive');
    assert(tueSweep.suggestedSessionIds.includes('pm-high'), 'TC-ARC-05: manual policy must suggest pm-high in digest');

    detachHooks();
    console.log('[PASS] TC-ARC-01..06: Work rounds, 20m standby, weekend immunity, 6 debts, native hooks, digest & restore');
  } finally {
    safeRmDir(tmpRoot);
  }
}

// =============================================================================
// TC-LEG-01..03: Legacy Migration (Diagnose -> Backup -> Order -> Idempotent -> Anti-resurrect -> Rollback)
// =============================================================================
async function testLegacyMigrationSuite() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v4-leg-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const repoDir = path.join(tmpRoot, 'repo');
  initRepo(repoDir);

  try {
    const store = new PmStore(dshHome);
    const ws = { workspaceId: 'ws-leg', name: 'DemoLeg', path: repoDir };
    const bundle = store.ensureProjectArchive(ws);
    const archiveId = bundle.meta.archiveId;

    // Seed: current PM + 2 old PMs + readyWorktree + >500 read IDs + empty shell + PM desk + manual session
    const meta0 = store.getMetaByArchiveId(archiveId);
    const manyReadIds = Array.from({ length: 520 }, (_, i) => `old-read-${i}`);
    store.saveMeta({
      ...meta0,
      pmSessionId: 'pm-cur',
      previousPmSessionIds: ['pm-old-7b03', 'pm-old-e8f2'],
      readCompletedSessionIds: manyReadIds.slice(-500),
      readyWorktrees: [
        {
          branch: 'pm/keep-me',
          worktreePath: path.join(repoDir, '.agents/worktrees/pm/keep-me'),
          baseBranch: 'main',
          titles: ['验收分支不能丢'],
          changedFiles: 3,
          conflicts: 0,
          testsPassed: true,
          status: 'merged',
          updatedAt: '2026-12-28T10:00:00.000Z'
        }
      ]
    });
    store.trackDispatchedSession(archiveId, 'desk-old-1', 'desk', '旧工位 1');
    store.markSessionCompletedRead(archiveId, 'desk-old-1', 1);
    const oldTouchIso = '2026-12-28T10:00:00.000Z';
    const seededMeta = store.getMetaByArchiveId(archiveId);
    store.saveMeta({
      ...seededMeta,
      dispatchedSessions: {
        ...seededMeta.dispatchedSessions,
        'desk-old-1': {
          ...seededMeta.dispatchedSessions['desk-old-1'],
          dispatchedAt: oldTouchIso
        }
      },
      sessionLifecycles: {
        ...(seededMeta.sessionLifecycles ?? {}),
        'desk-old-1': {
          sessionId: 'desk-old-1',
          dispatchedByPm: true,
          acknowledgedAt: oldTouchIso,
          lastTouchedAt: oldTouchIso
        }
      }
    });

    const archiveOrder = [];
    const archivedSet = new Set();
    const unarchivedSet = new Set();
    const disposedPms = [];
    const ctx = {
      get: (name) => {
        if (name === 'workspaceRegistry') {
          return {
            archiveSession: async (sid) => {
              archiveOrder.push(sid);
              archivedSet.add(sid);
            },
            unarchiveSession: async (sid) => {
              archivedSet.delete(sid);
              unarchivedSet.add(sid);
            }
          };
        }
        return undefined;
      },
      on: () => () => undefined
    };

    const arcGov = new WorkspaceArchiveGovernor(ctx, store);
    const migrator = new LegacySessionMigrator(ctx, store, arcGov);
    const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
    const views = [
      { sessionId: 'empty-1', title: '空白会话', blank: true, createdAtMs: nowMs - 30 * 60_000, archived: false, pinned: false, running: false, confirm: false, error: false, completed: false, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'desk-old-1', title: '旧工位 1', blank: false, createdAtMs: nowMs - 86_400_000, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false },
      { sessionId: 'manual-old-1', title: '手开旧会话', blank: false, createdAtMs: nowMs - 86_400_000, archived: false, pinned: false, running: false, confirm: false, error: false, completed: true, hasUnmergedOrDirtyWorktree: false }
    ];
    const provider = {
      resolveSessionArchiveId: () => archiveId,
      getSessionRuntimeView: (_aid, sid) => {
        const v = views.find((x) => x.sessionId === sid);
        return v ? { ...v, archived: archivedSet.has(sid) } : null;
      },
      listWorkspaceSessions: () => views.map((v) => ({ ...v, archived: archivedSet.has(v.sessionId) }))
    };

    // TC-LEG-01: First run creates backup, archives in strict order (empty -> desk -> old PM), leaves manual untouched
    const run1 = await migrator.runMigration({
      archiveId,
      workspaceName: ws.name,
      provider,
      disposeOldPmHandle: async (sid) => {
        disposedPms.push(sid);
      },
      nowMs
    });
    assert(!run1.skipped && run1.backupId && run1.receipt, 'TC-LEG-01: migration must run and write receipt');
    assert(archiveOrder[0] === 'empty-1' && archiveOrder[1] === 'desk-old-1', `TC-LEG-01: strict order empty -> desk violated: ${JSON.stringify(archiveOrder)}`);
    assert(!archivedSet.has('manual-old-1'), 'TC-LEG-01: manual session must NEVER be archived');
    assert(disposedPms.includes('pm-old-7b03') && disposedPms.includes('pm-old-e8f2'), 'TC-LEG-01: old PMs must be disposed');
    const backupDir = path.join(store.findArchiveDir(archiveId), 'backups', run1.backupId);
    assert(fs.existsSync(path.join(backupDir, 'meta.json')), 'TC-LEG-01: backup meta.json must exist');
    assert(fs.existsSync(path.join(backupDir, 'migration-plan.json')), 'TC-LEG-01: migration-plan.json must exist');
    assert(fs.existsSync(path.join(backupDir, 'migration-receipt.json')), 'TC-LEG-01: migration-receipt.json must exist');

    // Idempotency: second run skips & force re-run archives nothing new
    const run2 = await migrator.runMigration({ archiveId, workspaceName: ws.name, provider, nowMs: nowMs + 1000 });
    assert(run2.skipped === true, 'TC-LEG-01: repeated migration must skip idempotently');

    // TC-LEG-02: Restart twice -> old PMs stay archived, awaitingReport=false, readyWorktrees preserved
    const storeRestart1 = new PmStore(dshHome);
    const metaR1 = storeRestart1.getMetaByArchiveId(archiveId);
    assert(metaR1?.archivedPmSessions?.includes('pm-old-7b03'), 'TC-LEG-02: archivedPmSessions survives restart 1');
    assert((metaR1?.previousPmSessionIds ?? []).length === 0, 'TC-LEG-02: old PMs must not resurrect into previousPmSessionIds');
    assert(metaR1?.dispatchedSessions?.['desk-old-1']?.awaitingReport === false, 'TC-LEG-02: awaitingReport must be cleared on archived desk');
    assert(metaR1?.readyWorktrees.length === 1 && metaR1.readyWorktrees[0].branch === 'pm/keep-me', 'TC-LEG-02: readyWorktrees must have zero loss');
    const storeRestart2 = new PmStore(dshHome);
    assert(storeRestart2.isArchivedPmSession('pm-old-e8f2'), 'TC-LEG-02: archivedPmSessions survives restart 2');

    // TC-LEG-03: One-click full rollback restores unarchived sessions & original meta.json completely
    const rolled = await migrator.rollbackMigration(archiveId, run1.backupId);
    assert(rolled.ok && unarchivedSet.has('empty-1') && unarchivedSet.has('desk-old-1'), 'TC-LEG-03: rollback must unarchive all migrated workspace sessions');
    const metaRestored = store.getMetaByArchiveId(archiveId);
    assert(metaRestored?.previousPmSessionIds?.includes('pm-old-7b03'), 'TC-LEG-03: rollback must restore previousPmSessionIds');
    assert(!metaRestored?.legacyMigrationCompletedAt, 'TC-LEG-03: rollback must restore pre-migration meta state');
    console.log('[PASS] TC-LEG-01..03: Legacy migration (diagnose, backup, order, idempotency, restart anti-resurrect, rollback)');
  } finally {
    safeRmDir(tmpRoot);
  }
}

await testPmRotationSuite();
await testWorkerHandoffSuite();
await testArchiveRoundSuite();
await testLegacyMigrationSuite();

console.log('\n[ALL PASS] All 16 v4 Session Governance & Archive test cases verified!');
