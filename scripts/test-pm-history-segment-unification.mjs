import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const rootDir = process.cwd();
const tableMod = await import(pathToFileURL(path.resolve(rootDir, 'dist/client/status-record-table.js')).href);
const storeMod = await import(pathToFileURL(path.resolve(rootDir, 'dist/storage/pm-store.js')).href);
const hubMod = await import(pathToFileURL(path.resolve(rootDir, 'dist/host/runtime-hub.js')).href);

const { buildUnifiedHistorySegments, normalizeHistorySegmentRows, stripLeadingDateLabel } = tableMod;
const { PmStore } = storeMod;
const { RuntimeHub } = hubMod;

function runModelUnificationTests() {
  // 1. stripLeadingDateLabel removes single and repeated date prefixes cleanly
  assert.equal(stripLeadingDateLabel('12/30 新时段', '12/30'), '新时段');
  assert.equal(stripLeadingDateLabel('12/30 · 12/30 新时段', '12/30'), '新时段');
  assert.equal(stripLeadingDateLabel('12-30 - 工作流', '12/30'), '工作流');
  assert.equal(stripLeadingDateLabel('今日工作流', '12/29'), '今日工作流');

  // 2. Reproduce the exact reported 4-vs-1 / date-order / duplicate-date / twin-title scenario
  const leader = {
    id: 'pm-repro',
    name: 'DSHPixelManagerPanel',
    short: 'DSH',
    accent: '#4e8ef7',
    quickQa: null,
    pmSessionId: 'session-cur',
    pmSessionHistory: [
      { sessionId: 'session-cur', title: '当前主线', updatedAt: '2026-12-31T08:00:00.000Z', current: true },
      {
        sessionId: 'session-old-1',
        title: '改代码却报查文档及会话调整异常',
        updatedAt: '2026-12-30T11:00:00.000Z',
        current: false
      }
    ],
    timeline: [
      {
        id: 'seg-legacy-e8f211b8',
        dateLabel: '12/30',
        title: '历史 PM 分段 (e8f211b8)',
        summary: '存量旧 PM 隐藏会话已软归档留痕，可随时只读回看或恢复。',
        rolloverReason: '存量迁移归档',
        pmSessionId: 'session-e8f211b8',
        createdAt: '2026-12-30T08:00:00.000Z',
        messages: []
      },
      {
        id: 'seg-day-1229',
        dateLabel: '12/29',
        title: '今日工作流',
        summary: '12/29 主线讨论摘要',
        createdAt: '2026-12-29T10:00:00.000Z',
        messages: []
      },
      {
        id: 'seg-day-1230-a',
        dateLabel: '12/30',
        title: '12/30 新时段',
        summary: '结论: 分支 pm/mcp-nnwpgb 已完成收口',
        rolloverReason: '跨天自动轻装衔接',
        pmSessionId: 'session-old-1',
        createdAt: '2026-12-30T09:10:00.000Z',
        messages: [{ id: 'm1', role: 'sys', text: '已将 pm/pm-kvfdb8 合并至 main' }]
      },
      {
        id: 'seg-day-1230-b',
        dateLabel: '12/30',
        title: '12/30 新时段',
        summary: '12/30 收工前交付摘要',
        rolloverReason: '收工 5 小时后台轻装衔接',
        pmSessionId: 'session-cur',
        createdAt: '2026-12-30T17:30:00.000Z',
        messages: [{ id: 'm2', role: 'sys', text: '已将 pm/task-g9ykqq 合并至 main' }]
      },
      {
        id: 'seg-active',
        dateLabel: '12/31',
        title: '跨天新时段',
        pmSessionId: 'session-cur',
        createdAt: '2026-12-31T08:00:00.000Z',
        messages: []
      }
    ]
  };

  const drawerItems = buildUnifiedHistorySegments(leader);
  const tableItems = normalizeHistorySegmentRows(leader);

  // Exact count parity & reversed ordering parity
  assert.equal(drawerItems.length, 4, `Expected 4 unified history segments, got ${drawerItems.length}`);
  assert.equal(tableItems.length, drawerItems.length, 'Table and drawer must have identical item count');
  assert.deepEqual(
    tableItems.map((r) => r.key),
    [...drawerItems].reverse().map((r) => r.key),
    'Table rows must be exact reverse (newest-first) of drawer tabs'
  );
  assert.deepEqual(
    tableItems.map((r) => r.periodTitle),
    [...drawerItems].reverse().map((r) => r.periodTitle),
    'Titles must match 100% between drawer and table'
  );
  assert.deepEqual(
    tableItems.map((r) => r.summary),
    [...drawerItems].reverse().map((r) => r.summary),
    'Summaries must match 100% between drawer and table'
  );

  // Chronological order: legacy (clamped to 存量) -> 12/29 -> 12/30 old -> 12/30 offwork
  assert.equal(drawerItems[0].dateLabel, '存量', 'Legacy migration segment stamped after 12/29 must not show 12/30 before 12/29');
  assert.equal(drawerItems[1].dateLabel, '12/29');
  assert.equal(drawerItems[2].periodTitle, '12/30 · 改代码却报查文档及会话调整异常');
  assert.equal(drawerItems[2].sessionId, 'session-old-1');
  assert.equal(drawerItems[3].periodTitle, '12/30 · 新时段');
  assert.equal(drawerItems[3].sessionId, null, 'Logical segment sharing current pmSessionId must not be switchable');
  assert.equal(drawerItems[3].sourceSessionId, 'session-cur', 'sourceSessionId still retained for windowed read-only detail');

  // Zero duplicated date labels & unique titles
  for (const item of drawerItems) {
    assert.ok(!/(\d{2}\/\d{2}).*\1/.test(item.periodTitle), `Duplicated date in title: ${item.periodTitle}`);
  }
  assert.equal(new Set(drawerItems.map((r) => r.periodTitle)).size, drawerItems.length, 'All segment titles must be unique');

  // 3. Same-day twin disambiguation when neither has a custom DSH session title
  const twinLeader = {
    ...leader,
    pmSessionHistory: [],
    timeline: [
      {
        id: 'twin-1',
        dateLabel: '12/30',
        title: '12/30 新时段',
        rolloverReason: '跨天自动轻装衔接',
        createdAt: '2026-12-30T09:00:00.000Z',
        messages: []
      },
      {
        id: 'twin-2',
        dateLabel: '12/30',
        title: '12/30 新时段',
        rolloverReason: '收工 5 小时后台轻装衔接',
        createdAt: '2026-12-30T17:00:00.000Z',
        messages: []
      },
      {
        id: 'cur',
        dateLabel: '12/31',
        title: '当前段',
        createdAt: '2026-12-31T08:00:00.000Z',
        messages: []
      }
    ]
  };
  const twinItems = buildUnifiedHistorySegments(twinLeader);
  assert.equal(twinItems.length, 2);
  assert.notEqual(twinItems[0].periodTitle, twinItems[1].periodTitle, 'Same-day twins must be disambiguated');
  assert.ok(twinItems[0].periodTitle.includes('跨天') && twinItems[1].periodTitle.includes('收工'));

  // 4. Deduplicate empty seg-legacy-* stub when a non-legacy segment already carries the exact same pmSessionId
  const dupLegacyLeader = {
    ...leader,
    pmSessionHistory: [
      { sessionId: 'session-cur', current: true },
      { sessionId: 'session-old-1', title: '真实会话名', updatedAt: '2026-12-29T12:00:00.000Z', current: false }
    ],
    timeline: [
      {
        id: 'seg-legacy-dup',
        dateLabel: '12/30',
        title: '历史 PM 分段 (old-1)',
        rolloverReason: '存量迁移归档',
        pmSessionId: 'session-old-1',
        createdAt: '2026-12-30T08:00:00.000Z',
        messages: []
      },
      {
        id: 'seg-real-1',
        dateLabel: '12/29',
        title: '今日工作流',
        summary: '真实分段摘要',
        pmSessionId: 'session-old-1',
        createdAt: '2026-12-29T10:00:00.000Z',
        messages: [{ id: 'm1', role: 'user', text: '真实消息' }]
      },
      {
        id: 'seg-cur',
        dateLabel: '12/30',
        title: '当前段',
        pmSessionId: 'session-cur',
        createdAt: '2026-12-30T12:00:00.000Z',
        messages: []
      }
    ]
  };
  const deduped = buildUnifiedHistorySegments(dupLegacyLeader);
  assert.equal(deduped.length, 1, 'Empty legacy stub duplicating a richer segment sessionId must be deduplicated');
  assert.equal(deduped[0].segmentId, 'seg-real-1');
  assert.equal(deduped[0].periodTitle, '12/29 · 真实会话名');

  console.log('[PASS] Part 1: Unified history segment model (parity, ordering, date dedup, twin disambiguation, legacy dedup).');
}

async function runStoreAndHostDetailTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-hist-unify-'));
  try {
    const store = new PmStore(tmpDir);
    const ws = { workspaceId: 'ws-1', name: 'TestRepo', path: tmpDir };
    const bundle = store.ensureProjectArchive(ws);
    const archiveId = bundle.meta.archiveId;
    store.setPmSessionId(archiveId, 'pm-sess-1');

    // Seed an earlier 12/28 segment with messages, then trigger cross-day appendPmMessage rollover
    const seg1Created = '2026-12-28T09:00:00.000Z';
    store.writeTimeline(archiveId, [
      {
        id: 'seg-1228',
        dateLabel: '12/28',
        title: '今日工作流',
        pmSessionId: 'pm-sess-1',
        createdAt: seg1Created,
        messages: [
          { id: 'u1', role: 'user', text: '梳理核心模块', timestamp: '2026-12-28T09:01:00.000Z' },
          { id: 'a1', role: 'ai', text: '已完成核心模块梳理', timestamp: '2026-12-28T09:02:00.000Z' },
          { id: 'u2', role: 'user', text: '补充契约测试', timestamp: '2026-12-28T09:03:00.000Z' },
          { id: 'a2', role: 'ai', text: '契约测试全部通过', timestamp: '2026-12-28T09:04:00.000Z' }
        ]
      }
    ]);

    store.appendPmMessage(
      archiveId,
      ws.name,
      { role: 'sys', text: '已将 `pm/branch-a` 合并至 `main` 并清理对应 Worktree。' },
      'day_and_ctx'
    );

    const afterDayRollover = store.readTimeline(archiveId, ws.name);
    assert.equal(afterDayRollover.length, 2);
    assert.ok(
      afterDayRollover[0].summary?.includes('契约测试全部通过'),
      `Old segment must receive its own sealed summary, got: ${afterDayRollover[0].summary}`
    );
    assert.equal(afterDayRollover[0].rolloverReason, '跨天自动轻装衔接');
    assert.equal(afterDayRollover[1].title, '跨天新时段', 'New segment title must NOT bake date prefix');
    assert.equal(afterDayRollover[1].summary, undefined, 'New active segment must NOT steal prior segment summary');
    assert.equal(afterDayRollover[1].pmSessionId, 'pm-sess-1', 'Logical rollover keeps bound pmSessionId');

    // Now simulate real PM rotation (commitPmRotation)
    store.commitPmRotation(archiveId, {
      workspaceName: ws.name,
      oldSessionId: 'pm-sess-1',
      newSessionId: 'pm-sess-2',
      reason: 'offwork',
      handoffBrief: '交接简报',
      segmentSummary: '第 2 段完成合并与收口',
      rolloverReasonText: '收工 5 小时后台轻装衔接',
      nowIso: '2026-12-30T18:00:00.000Z'
    });

    const afterRotation = store.readTimeline(archiveId, ws.name);
    assert.equal(afterRotation.length, 3);
    const seg2Id = afterRotation[1].id;
    const seg1EndMs = Date.parse(afterRotation[1].createdAt);
    assert.equal(afterRotation[1].summary, '第 2 段完成合并与收口', 'Closing segment must store its own rotation summary');
    assert.equal(afterRotation[1].rolloverReason, '收工 5 小时后台轻装衔接');
    assert.equal(afterRotation[2].title, '收工轻装新段', 'Offwork segment title must not repeat date');
    assert.equal(afterRotation[2].summary, undefined, 'Newly opened segment must not carry old segment summary');

    // Now archive a legacy old PM session WITHOUT timestamp -> must be clamped BEFORE 12/28!
    store.archiveOldPmSessions(archiveId, ws.name, ['session-legacy-abc12345'], '2026-12-31T10:00:00.000Z');
    const afterLegacy = store.readTimeline(archiveId, ws.name);
    assert.equal(afterLegacy.length, 4);
    assert.equal(afterLegacy[0].id.startsWith('seg-legacy-'), true);
    assert.ok(
      Date.parse(afterLegacy[0].createdAt) < Date.parse(afterLegacy[1].createdAt),
      `Legacy segment (${afterLegacy[0].createdAt}) must precede 12/28 segment (${afterLegacy[1].createdAt})`
    );

    // Verify RuntimeHub.readPmHistorySegmentDetail loads cold native session messages & time-windows shared sessions!
    const mockCtx = {
      get(name) {
        if (name === 'sessions') return { get: () => undefined, list: () => [] };
        if (name === 'sessionQuery') {
          return {
            async readSession(sid) {
              if (sid === 'pm-sess-1') {
                return {
                  events: [
                    {
                      type: 'user/message',
                      seq: 1,
                      time: Date.parse('2026-12-28T09:05:00.000Z'),
                      data: { source: { kind: 'user' }, message: { content: '第一段原生提问' } }
                    },
                    {
                      type: 'assistant/message',
                      seq: 2,
                      time: Date.parse('2026-12-28T09:06:00.000Z'),
                      data: { message: { content: [{ type: 'text', text: '第一段原生回复' }] } }
                    },
                    {
                      type: 'user/message',
                      seq: 3,
                      time: seg1EndMs + 5_000,
                      data: { source: { kind: 'user' }, message: { content: '第二段原生提问' } }
                    },
                    {
                      type: 'assistant/message',
                      seq: 4,
                      time: seg1EndMs + 10_000,
                      data: { message: { content: [{ type: 'text', text: '第二段原生回复' }] } }
                    }
                  ]
                };
              }
              return undefined;
            }
          };
        }
        return undefined;
      }
    };
    const hub = new RuntimeHub(mockCtx, store);
    const seg1Detail = await hub.readPmHistorySegmentDetail({
      pmId: `pm-${archiveId}`,
      archiveId,
      workspaceName: ws.name,
      segmentId: 'seg-1228',
      sessionId: 'pm-sess-1'
    });
    assert.equal(seg1Detail.source, 'merged');
    assert.ok(seg1Detail.messages.some((m) => m.text === '第一段原生提问'));
    assert.ok(
      !seg1Detail.messages.some((m) => m.text === '第二段原生提问'),
      'Shared pmSessionId time-window must not leak second segment messages into first segment'
    );

    const seg2Detail = await hub.readPmHistorySegmentDetail({
      pmId: `pm-${archiveId}`,
      archiveId,
      workspaceName: ws.name,
      segmentId: seg2Id,
      sessionId: 'pm-sess-1'
    });
    assert.equal(seg2Detail.source, 'merged');
    assert.ok(seg2Detail.messages.some((m) => m.text === '第二段原生提问'));
    assert.ok(seg2Detail.messages.some((m) => m.text.includes('pm/branch-a')));
    assert.ok(
      !seg2Detail.messages.some((m) => m.text === '第一段原生提问'),
      'Shared pmSessionId time-window must not leak first segment messages into second segment'
    );

    console.log('[PASS] Part 2: PmStore rollover/migration truth + RuntimeHub native history detail & time-window isolation.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runModelUnificationTests();
await runStoreAndHostDetailTests();
console.log('[DONE] PM history segment unification regression suite passed.');
