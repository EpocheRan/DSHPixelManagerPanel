import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const rootDir = process.cwd();
const tableMod = await import(pathToFileURL(path.resolve(rootDir, 'dist/client/status-record-table.js')).href);
const storeMod = await import(pathToFileURL(path.resolve(rootDir, 'dist/storage/pm-store.js')).href);

const { buildUnifiedHistorySegments, normalizeHistorySegmentRows, stripLeadingDateLabel } = tableMod;
const { PmStore } = storeMod;

function runModelUnificationTests() {
  // 1. stripLeadingDateLabel removes single and repeated date prefixes cleanly
  assert.equal(stripLeadingDateLabel('12/30 新时段', '12/30'), '新时段');
  assert.equal(stripLeadingDateLabel('12/30 · 12/30 新时段', '12/30'), '新时段');
  assert.equal(stripLeadingDateLabel('12-30 - 工作流', '12/30'), '工作流');
  assert.equal(stripLeadingDateLabel('今日工作流', '12/29'), '今日工作流');

  // 2. The authoritative model lists exactly the sealed timeline segments (active segment and
  //    pmSessionHistory options without a segment are excluded) and table rows are its reverse.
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
      },
      { sessionId: 'session-orphan', title: '无分段的旧会话', updatedAt: '2026-12-28T11:00:00.000Z', current: false }
    ],
    timeline: [
      {
        id: 'seg-1229',
        dateLabel: '12/29',
        title: '后台衔接新段',
        summary: '12/29 主线讨论摘要',
        pmSessionId: 'session-old-0',
        createdAt: '2026-12-29T10:00:00.000Z',
        messages: []
      },
      {
        id: 'seg-1230',
        dateLabel: '12/30',
        title: '收工轻装新段',
        summary: '12/30 收工前交付摘要',
        rolloverReason: '收工 5 小时后台轻装衔接',
        pmSessionId: 'session-old-1',
        createdAt: '2026-12-30T17:30:00.000Z',
        messages: []
      },
      {
        id: 'seg-active',
        dateLabel: '12/31',
        title: '后台衔接新段',
        pmSessionId: 'session-cur',
        createdAt: '2026-12-31T08:00:00.000Z',
        messages: []
      }
    ]
  };

  const chronological = buildUnifiedHistorySegments(leader);
  const tableItems = normalizeHistorySegmentRows(leader);

  assert.equal(chronological.length, 2, `Expected 2 sealed segments, got ${chronological.length}`);
  assert.equal(tableItems.length, chronological.length, 'Table and banner must have identical item count');
  assert.deepEqual(
    tableItems.map((r) => r.key),
    [...chronological].reverse().map((r) => r.key),
    'Table rows must be exact reverse (newest-first) of chronological order'
  );
  assert.deepEqual(
    tableItems.map((r) => r.periodTitle),
    [...chronological].reverse().map((r) => r.periodTitle),
    'Titles must match 100% between banner and table'
  );
  assert.deepEqual(
    tableItems.map((r) => r.summary),
    [...chronological].reverse().map((r) => r.summary),
    'Summaries must match 100% between banner and table'
  );

  // Chronological ascending order and native session title for the segment's own session
  assert.equal(chronological[0].segmentId, 'seg-1229');
  assert.equal(chronological[1].periodTitle, '12/30 · 改代码却报查文档及会话调整异常');
  assert.equal(chronological[1].periodEndIso, '2026-12-31T08:00:00.000Z', 'Period end falls back to the next segment start');
  assert.ok(!chronological.some((item) => item.key === 'session-orphan'), 'Option-only sessions are not segments');

  // Zero duplicated date labels & unique titles
  for (const item of chronological) {
    assert.ok(!/(\d{2}\/\d{2}).*\1/.test(item.periodTitle), `Duplicated date in title: ${item.periodTitle}`);
  }
  assert.equal(new Set(chronological.map((r) => r.periodTitle)).size, chronological.length, 'All segment titles must be unique');

  // 3. Same-day twin disambiguation when neither has a custom DSH session title
  const twinLeader = {
    ...leader,
    pmSessionHistory: [],
    timeline: [
      {
        id: 'twin-1',
        dateLabel: '12/30',
        title: '后台衔接新段',
        rolloverReason: '压过仍高空闲自动换段',
        createdAt: '2026-12-30T09:00:00.000Z',
        messages: []
      },
      {
        id: 'twin-2',
        dateLabel: '12/30',
        title: '后台衔接新段',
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
  assert.ok(twinItems[0].periodTitle.includes('后台衔接') && twinItems[1].periodTitle.includes('收工'));

  console.log('[PASS] Part 1: Unified history segment model (sealed-only, ordering, date dedup, twin disambiguation).');
}

function runStoreTruthTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-hist-unify-'));
  try {
    const store = new PmStore(tmpDir);
    const ws = { workspaceId: 'ws-1', name: 'TestRepo', path: tmpDir };
    const bundle = store.ensureProjectArchive(ws);
    const archiveId = bundle.meta.archiveId;
    store.setPmSessionId(archiveId, 'pm-sess-1');

    // Seed an earlier 12/28 segment with messages, then append action logs across days
    store.writeTimeline(archiveId, [
      {
        id: 'seg-1228',
        dateLabel: '12/28',
        title: '今日工作流',
        pmSessionId: 'pm-sess-1',
        createdAt: '2026-12-28T09:00:00.000Z',
        messages: [
          { id: 'u1', role: 'user', text: '梳理核心模块', timestamp: '2026-12-28T09:01:00.000Z' },
          { id: 'a1', role: 'ai', text: '已完成核心模块梳理', timestamp: '2026-12-28T09:02:00.000Z' }
        ]
      }
    ]);

    for (let i = 0; i < 6; i += 1) {
      store.appendPmMessage(archiveId, ws.name, { role: 'sys', text: `动作日志 ${i}` });
    }
    const afterAppends = store.readTimeline(archiveId, ws.name);
    assert.equal(afterAppends.length, 1, 'Action logs must never open a pseudo-cut segment');
    assert.equal(afterAppends[0].summary, undefined, 'Action logs must not seal the active segment');
    assert.equal(afterAppends[0].rolloverReason, undefined);

    // Real PM rotation seals the closing segment with its own summary / reason and opens a fresh one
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
    assert.equal(afterRotation.length, 2);
    assert.equal(afterRotation[0].summary, '第 2 段完成合并与收口', 'Closing segment must store its own rotation summary');
    assert.equal(afterRotation[0].rolloverReason, '收工 5 小时后台轻装衔接');
    assert.equal(afterRotation[1].title, '收工轻装新段', 'Offwork segment title must not repeat date');
    assert.equal(afterRotation[1].summary, undefined, 'Newly opened segment must not carry old segment summary');

    // Legacy migration archives sessions in meta.json only: no seg-legacy-* shell is written
    store.archiveOldPmSessions(archiveId, ['session-legacy-abc12345'], '2026-12-31T10:00:00.000Z');
    const afterLegacy = store.readTimeline(archiveId, ws.name);
    assert.equal(afterLegacy.length, 2, 'Legacy migration must not create timeline segments');
    assert.ok(!afterLegacy.some((seg) => seg.id.startsWith('seg-legacy-')));

    console.log('[PASS] Part 2: PmStore rotation / action-log / migration truth verified.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runModelUnificationTests();
runStoreTruthTests();
console.log('[DONE] PM history segment unification regression suite passed.');
