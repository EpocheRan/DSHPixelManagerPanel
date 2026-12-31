import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const rootDir = process.cwd();
const load = (rel) => import(pathToFileURL(path.resolve(rootDir, rel)).href);
const { PmStore } = await load('dist/storage/pm-store.js');
const { buildBoundedSegmentSnapshot } = await load('dist/storage/pm-segment-snapshot.js');
const { extractPmConversationMessages } = await load('dist/host/pm-history-snapshot.js');
const { PmSegmentSnapshotSchema, PmSegmentCleanupReportSchema, assertValidContract } = await load('dist/index.js');
const {
  normalizeHistorySegmentRows,
  describeHistorySnapshotTag,
  formatSegmentPeriodRange,
  formatSnapshotBytesCompact,
  formatSnapshotClock,
  formatSnapshotDateTime
} = await load('dist/client/status-record-table.js');
const { createPmHistorySnapshotDrawer } = await load('dist/client/components/PmHistorySnapshotDrawer.js');
const { createPmWorkbench } = await load('dist/client/components/PmWorkbench.js');

/** Minimal hook-capable React stand-in: renders function components into a plain element tree. */
function createMiniReact() {
  const Fragment = Symbol('Fragment');
  const states = new Map();
  const dirtyRoots = new Set();
  let current = null;
  let hookIdx = 0;
  let rootSeq = 0;

  function createElement(type, props, ...children) {
    const flat = [];
    const push = (child) => {
      if (Array.isArray(child)) {
        child.forEach(push);
        return;
      }
      if (child === null || child === undefined || typeof child === 'boolean') return;
      flat.push(child);
    };
    children.forEach(push);
    const nextProps = { ...(props ?? {}) };
    if (flat.length === 1) nextProps.children = flat[0];
    else if (flat.length > 1) nextProps.children = flat;
    return { type, props: nextProps };
  }

  function useState(initial) {
    const ctx = current;
    const idx = hookIdx++;
    if (!(idx in ctx.hooks)) ctx.hooks[idx] = typeof initial === 'function' ? initial() : initial;
    return [
      ctx.hooks[idx],
      (value) => {
        const next = typeof value === 'function' ? value(ctx.hooks[idx]) : value;
        if (!Object.is(next, ctx.hooks[idx])) {
          ctx.hooks[idx] = next;
          dirtyRoots.add(ctx.root);
        }
      }
    ];
  }

  function useRef(initial) {
    const ctx = current;
    const idx = hookIdx++;
    if (!(idx in ctx.hooks)) ctx.hooks[idx] = { current: initial };
    return ctx.hooks[idx];
  }

  function renderNode(node, root, path) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map((child, i) => renderNode(child, root, `${path}.${i}`));
    if (typeof node.type === 'function') {
      const name = node.type.name || 'anonymous';
      const key = `${root.id}:${path}:${name}`;
      let hooks = states.get(key);
      if (!hooks) {
        hooks = [];
        states.set(key, hooks);
      }
      const prev = current;
      const prevIdx = hookIdx;
      current = { key, hooks, root };
      hookIdx = 0;
      let rendered;
      try {
        rendered = node.type(node.props);
      } finally {
        current = prev;
        hookIdx = prevIdx;
      }
      return renderNode(rendered, root, `${path}/${name}`);
    }
    if (node.type === Fragment) return renderNode(node.props.children, root, `${path}/frag`);
    const children = node.props.children;
    return {
      type: node.type,
      props: children === undefined ? { ...node.props } : { ...node.props, children: renderNode(children, root, `${path}/`) }
    };
  }

  function render(root) {
    root.tree = renderNode(root.element, root, 'r');
    return root.tree;
  }

  return {
    createElement,
    Fragment,
    useState,
    useRef,
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    useEffect: () => undefined,
    mount(Component, props) {
      rootSeq += 1;
      return { id: `root-${rootSeq}`, element: createElement(Component, props), tree: null };
    },
    render,
    flush() {
      for (const root of [...dirtyRoots]) render(root);
      dirtyRoots.clear();
    },
    renderComponent(Component, props) {
      return renderNode(createElement(Component, props), { id: 'static' }, 's');
    }
  };
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((child) => findAll(child, predicate, out));
    return out;
  }
  if (predicate(node)) out.push(node);
  return findAll(node.props?.children, predicate, out);
}

function textOf(node) {
  const parts = [];
  const walk = (n) => {
    if (n === null || n === undefined || typeof n === 'boolean') return;
    if (typeof n === 'string' || typeof n === 'number') {
      parts.push(String(n));
      return;
    }
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (typeof n === 'object') walk(n.props?.children);
  };
  walk(node);
  return parts.join('');
}

function click(node) {
  assert.equal(typeof node.props.onClick, 'function', 'clickable node must expose onClick');
  node.props.onClick({
    currentTarget: { focus() {} },
    target: {},
    stopPropagation() {},
    preventDefault() {}
  });
}

const pad2 = (value) => String(value).padStart(2, '0');
const localMd = (iso) => {
  const d = new Date(iso);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const localHm = (iso) => {
  const d = new Date(iso);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

const SNAPSHOT_META = {
  capturedAt: '2026-12-30T10:42:10.000Z',
  startedAt: '2026-12-30T06:15:00.000Z',
  endedAt: '2026-12-30T10:42:00.000Z',
  sourceSessionId: 'session-s1',
  messageCount: 14,
  originalMessageCount: 26,
  truncatedCount: 12,
  byteSize: 274432,
  byteCap: 524288
};

const SNAPSHOT_BODY = {
  schemaVersion: 1,
  segId: 'seg-1',
  sourceSessionId: 'session-s1',
  rolloverReason: '收工 5 小时后台轻装衔接',
  snapshotCreatedAt: '2026-12-30T10:42:10.000Z',
  originalMessageCount: 3,
  messageCount: 3,
  truncatedCount: 0,
  byteSize: 2048,
  byteCap: 524288,
  messages: [
    { id: 'm1', role: 'user', text: '先摸一下门禁覆盖到哪了', ts: '2026-12-30T06:16:18.000Z' },
    { id: 'm2', role: 'pm', text: '缺口有三处，正在拆任务', ts: '2026-12-30T06:17:04.000Z' },
    { id: 'm3', role: 'pm', text: '已收口', ts: '2026-12-30T10:41:35.000Z', clipped: true }
  ]
};

function makeLeader() {
  return {
    id: 'pm-1',
    name: 'Demo',
    short: 'D',
    accent: '#4e8ef7',
    quickQa: null,
    pmSessionId: 'session-cur',
    pmSessionHistory: [
      { sessionId: 'session-cur', title: '当前主线', updatedAt: '2026-12-31T08:00:00.000Z', current: true },
      { sessionId: 'session-s1', title: '工作区隔离与自动合并门禁联调', updatedAt: '2026-12-30T11:00:00.000Z', current: false },
      { sessionId: 'session-orphan', title: '无分段的旧会话', updatedAt: '2026-12-28T11:00:00.000Z', current: false }
    ],
    timeline: [
      {
        id: 'seg-2',
        dateLabel: '12/29',
        title: '后台衔接新段',
        summary: '项目初始化与核心目录梳理',
        pmSessionId: 'session-s2',
        createdAt: '2026-12-29T02:05:00.000Z',
        messages: []
      },
      {
        id: 'seg-1',
        dateLabel: '12/30',
        title: '收工轻装新段',
        summary: '完成多子任务 worktree 分支隔离回归',
        rolloverReason: '收工 5 小时后台轻装衔接',
        pmSessionId: 'session-s1',
        createdAt: '2026-12-30T06:00:00.000Z',
        messages: [],
        snapshot: { ...SNAPSHOT_META }
      },
      {
        id: 'seg-active',
        dateLabel: '12/31',
        title: '后台衔接新段',
        pmSessionId: 'session-cur',
        createdAt: '2026-12-31T01:00:00.000Z',
        messages: []
      }
    ]
  };
}

function runRowModelTests() {
  const rows = normalizeHistorySegmentRows(makeLeader());
  assert.deepEqual(rows.map((row) => row.segmentId), ['seg-1', 'seg-2'], 'table lists sealed segments newest-first');
  assert.equal(rows[0].title, '工作区隔离与自动合并门禁联调');
  assert.equal(rows[0].periodStartIso, SNAPSHOT_META.startedAt);
  assert.equal(rows[0].periodEndIso, SNAPSHOT_META.endedAt);
  assert.equal(rows[1].periodStartIso, '2026-12-29T02:05:00.000Z');
  assert.equal(rows[1].periodEndIso, '2026-12-30T06:00:00.000Z', 'no-snapshot period ends at the next segment start');
  assert.equal(rows[1].snapshot, null);

  assert.deepEqual(describeHistorySnapshotTag(rows[0].snapshot), { text: '14 条 · 已截断 12 条', tone: 'warn' });
  assert.deepEqual(describeHistorySnapshotTag(null), { text: '无快照 · 仅摘要', tone: 'empty' });
  assert.deepEqual(
    describeHistorySnapshotTag({ ...SNAPSHOT_META, messageCount: 6, originalMessageCount: 6, truncatedCount: 0, byteSize: 5120 }),
    { text: '6 条 · 5.0 KB', tone: 'default' }
  );

  assert.equal(
    formatSegmentPeriodRange(SNAPSHOT_META.startedAt, SNAPSHOT_META.endedAt),
    `${localMd(SNAPSHOT_META.startedAt)} ${localHm(SNAPSHOT_META.startedAt)} - ${localHm(SNAPSHOT_META.endedAt)}`
  );
  assert.equal(formatSegmentPeriodRange('2026-12-30T23:10:00.000Z', '2026-12-31T01:05:00.000Z').includes(' - '), true);
  assert.equal(formatSegmentPeriodRange('2026-12-30T06:15:00.000Z', null), `${localMd('2026-12-30T06:15:00.000Z')} ${localHm('2026-12-30T06:15:00.000Z')}`);
  assert.equal(formatSegmentPeriodRange('not-a-date', null), '');
  assert.equal(describeHistorySnapshotTag({ ...SNAPSHOT_META, truncatedCount: 0, byteSize: 0 }).text, '14 条 · 0 B');
  assert.equal(formatSnapshotBytesCompact(524288), '512 KB');
  assert.equal(formatSnapshotClock('2026-12-30T06:16:18.000Z'), `${localHm('2026-12-30T06:16:18.000Z')}:18`);
  assert.equal(formatSnapshotDateTime('2026-12-30T10:42:10.000Z'), `2026-12-30 ${localHm('2026-12-30T10:42:10.000Z')}`);
}

function runDrawerRenderTests() {
  const React = createMiniReact();
  const Drawer = createPmHistorySnapshotDrawer(React);
  const row = normalizeHistorySegmentRows(makeLeader())[0];
  const noop = () => undefined;

  assert.equal(React.renderComponent(Drawer, { row: null, snapshot: null, loading: false, error: null, onClose: noop, onRetry: noop }), null);

  // Snapshot present: static message cards with role + timestamp, details collapsed by default
  const tree = React.renderComponent(Drawer, { row, snapshot: SNAPSHOT_BODY, loading: false, error: null, onClose: noop, onRetry: noop });
  const cards = findAll(tree, (node) => node.props?.['data-pm-snapshot-msg']);
  assert.deepEqual(cards.map((card) => card.props['data-pm-snapshot-msg']), ['user', 'pm', 'pm']);
  const text = textOf(tree);
  assert.ok(text.includes('先摸一下门禁覆盖到哪了') && text.includes('缺口有三处，正在拆任务'));
  assert.ok(text.includes('用户') && text.includes('PM'));
  assert.ok(text.includes(`${localHm('2026-12-30T06:16:18.000Z')}:18`), 'message cards must render timestamps');
  assert.ok(text.includes('超长已截断'), 'clipped bodies must be marked');
  assert.ok(text.includes(row.title) && text.includes('收工 5 小时后台轻装衔接'));
  const toggle = findAll(tree, (node) => node.props?.['data-pm-snapshot-details-toggle'] === 'true')[0];
  assert.equal(toggle.props['aria-expanded'], 'false');
  assert.equal(textOf(toggle), '详情');
  assert.equal(findAll(tree, (node) => node.props?.['data-pm-snapshot-details'] === 'true').length, 0);
  assert.equal(findAll(tree, (node) => node.props?.['data-pm-snapshot-empty'] === 'true').length, 0);
  assert.equal(findAll(tree, (node) => node.props?.['data-pm-snapshot-close'] === 'true').length, 1);

  // No snapshot: explicit empty state with the handover summary, zero message cards
  const empty = React.renderComponent(Drawer, {
    row: normalizeHistorySegmentRows(makeLeader())[1],
    snapshot: null,
    loading: false,
    error: null,
    onClose: noop,
    onRetry: noop
  });
  assert.equal(findAll(empty, (node) => node.props?.['data-pm-snapshot-empty'] === 'true').length, 1);
  assert.equal(findAll(empty, (node) => node.props?.['data-pm-snapshot-msg']).length, 0);
  const emptyText = textOf(empty);
  assert.ok(emptyText.includes('该历史分段暂无对话静态快照'));
  assert.ok(emptyText.includes('项目初始化与核心目录梳理') && emptyText.includes('seg-2'));
}

async function runWorkbenchTableTests() {
  const React = createMiniReact();
  const ctx = {
    get: () => undefined,
    slots: { inject: () => () => undefined, register: () => () => undefined },
    effect: () => () => undefined
  };
  const PmWorkbench = createPmWorkbench(React, ctx);
  const handlers = new Proxy({}, { get: () => () => undefined });
  const root = React.mount(PmWorkbench, {
    leader: makeLeader(),
    tasks: [],
    activeTarget: { type: 'leader', pmId: 'pm-1' },
    unboundArchives: [],
    busy: false,
    statusMessage: null,
    ...handlers
  });
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
      React.flush();
    }
    return root.tree;
  };

  const fetchCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ ok: true, snapshot: SNAPSHOT_BODY }) };
  };

  try {
    React.render(root);
    click(findAll(root.tree, (node) => node.type === 'button' && textOf(node) === '项目状态')[0]);
    let tree = await settle();

    // Expand 历史 PM 分段
    const fold = findAll(tree, (node) => node.props?.['data-pm-history-fold'] === 'true')[0];
    assert.ok(fold, 'history section must exist');
    click(findAll(fold, (node) => typeof node.props?.onClick === 'function' && String(node.props.className ?? '').includes('pm-studio-sec-head'))[0]);
    tree = await settle();

    const table = findAll(tree, (node) => node.props?.['data-pm-history-table'] === 'true')[0];
    const rows = findAll(table, (node) => node.type === 'tr' && node.props?.['data-pm-history-row']);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      const buttons = findAll(row, (node) => node.type === 'button');
      assert.equal(buttons.length, 1, 'action column must hold exactly one button');
      assert.equal(textOf(buttons[0]), '回看此段');
    }
    assert.ok(!textOf(table).includes('只读留存'), 'the read-only retention label must be gone');
    assert.ok(!findAll(tree, (node) => node.props?.['data-pm-history-switch']).length, 'no session switch entry may remain');
    assert.deepEqual(
      findAll(table, (node) => node.props?.['data-pm-history-tag']).map((node) => [node.props['data-pm-history-tag'], textOf(node)]),
      [
        ['warn', '14 条 · 已截断 12 条'],
        ['empty', '无快照 · 仅摘要']
      ]
    );
    assert.ok(textOf(tree).includes('点击「回看此段」打开离线静态快照抽屉，不恢复旧会话'));
    assert.equal(findAll(tree, (node) => node.props?.['data-pm-snapshot-drawer'] === 'true').length, 0);

    // Click 回看此段 on the snapshot row: bottom sheet opens, one static read, cards render
    click(findAll(rows[0], (node) => node.props?.['data-pm-history-review'] === 'seg-1')[0]);
    tree = await settle();
    const drawer = findAll(tree, (node) => node.props?.['data-pm-snapshot-drawer'] === 'true')[0];
    assert.ok(drawer, 'clicking 回看此段 must open the bottom sheet');
    assert.deepEqual(
      findAll(drawer, (node) => node.props?.['data-pm-snapshot-msg']).map((node) => node.props['data-pm-snapshot-msg']),
      ['user', 'pm', 'pm']
    );
    assert.equal(fetchCalls.length, 1, 'snapshot must be read exactly once');
    assert.ok(fetchCalls[0].includes('/history/segment-snapshot?pmId=pm-1&segId=seg-1'));

    // Close and reopen: served from the static cache, no second read
    click(findAll(drawer, (node) => node.props?.['data-pm-snapshot-close'] === 'true')[0]);
    tree = await settle();
    assert.equal(findAll(tree, (node) => node.props?.['data-pm-snapshot-drawer'] === 'true').length, 0);
    const reopenedRows = findAll(tree, (node) => node.type === 'tr' && node.props?.['data-pm-history-row']);
    click(findAll(reopenedRows[0], (node) => node.props?.['data-pm-history-review'] === 'seg-1')[0]);
    tree = await settle();
    assert.equal(findAll(tree, (node) => node.props?.['data-pm-snapshot-messages'] === 'true').length, 1);
    assert.equal(fetchCalls.length, 1, 'reopening must not re-read the snapshot');

    // No-snapshot row: empty state, zero reads
    click(findAll(tree, (node) => node.props?.['data-pm-history-review'] === 'seg-2')[0]);
    tree = await settle();
    assert.equal(findAll(tree, (node) => node.props?.['data-pm-snapshot-empty'] === 'true').length, 1);
    assert.equal(fetchCalls.length, 1, 'segments without snapshot must not trigger any read');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function makeStore() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-history-snapshot-'));
  const repo = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Rules\n', 'utf8');
  const store = new PmStore(path.join(tmpRoot, 'dsh-home'));
  const ws = { workspaceId: 'ws-1', name: 'DemoProj', path: repo };
  const bundle = store.ensureProjectArchive(ws);
  return { tmpRoot, store, ws, archiveId: bundle.meta.archiveId };
}

function runTruncationTests() {
  // 1. Under budget: every message kept, zero truncation, exact byte size
  const small = buildBoundedSegmentSnapshot({
    messages: [
      { id: 'm1', role: 'user', text: '开场目标', ts: '2026-12-30T06:00:00.000Z' },
      { id: 'm2', role: 'pm', text: '收到，开始处理', ts: '2026-12-30T06:01:00.000Z' }
    ]
  });
  assert.equal(small.messages.length, 2);
  assert.equal(small.truncatedCount, 0);
  assert.equal(small.originalMessageCount, 2);
  assert.equal(small.byteCap, 512 * 1024, 'default byte cap must be 512 KB');
  assert.equal(small.byteSize, Buffer.byteLength(JSON.stringify(small.messages), 'utf8'));

  // 2. Over budget: keep head ~20% + tail ~80%, record dropped middle, never exceed the cap
  const byteCap = 8 * 1024;
  const many = Array.from({ length: 60 }, (_, i) => ({
    id: `m-${i}`,
    role: i % 2 === 0 ? 'user' : 'pm',
    text: `第 ${i} 条 ${'内容'.repeat(120)}`,
    ts: new Date(Date.UTC(2026, 11, 30, 6, i)).toISOString()
  }));
  const bounded = buildBoundedSegmentSnapshot({ messages: many, byteCap });
  assert.equal(bounded.originalMessageCount, 60);
  assert.ok(bounded.messages.length < 60, 'over-budget snapshot must drop middle messages');
  assert.equal(bounded.truncatedCount, 60 - bounded.messages.length);
  assert.equal(bounded.messages[0].id, 'm-0', 'head must keep the opening message');
  assert.equal(bounded.messages[bounded.messages.length - 1].id, 'm-59', 'tail must keep the latest message');
  assert.ok(bounded.byteSize <= byteCap, `byteSize ${bounded.byteSize} must not exceed cap ${byteCap}`);
  let headCount = 0;
  while (headCount < bounded.messages.length && bounded.messages[headCount].id === `m-${headCount}`) headCount += 1;
  assert.ok(headCount >= 1 && headCount < bounded.messages.length - 1, 'head and tail must both be non-empty');
  const headBytes = Buffer.byteLength(JSON.stringify(bounded.messages.slice(0, headCount)), 'utf8');
  assert.ok(headBytes <= byteCap * 0.2 + 512, `head budget must stay near 20% (got ${headBytes} bytes)`);

  // 3. Per-message cap: clip long bodies and flag them
  const long = buildBoundedSegmentSnapshot({
    messages: [{ id: 'x', role: 'pm', text: '长'.repeat(8 * 1024 + 500), ts: '2026-12-30T06:00:00.000Z' }]
  });
  assert.equal(long.messages[0].text.length, 8 * 1024, 'default per-message cap must be 8 KB characters');
  assert.equal(long.messages[0].clipped, true);
  assert.equal(long.truncatedCount, 0);
}

function runExtractionTests() {
  const events = [
    { type: 'user/message', seq: 1, time: Date.UTC(2026, 11, 30, 6, 0), data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '先看门禁覆盖到哪了' }] } } },
    { type: 'assistant/message', seq: 2, time: Date.UTC(2026, 11, 30, 6, 1), data: { message: { content: [{ type: 'text', text: '我先摸一下工具调用' }] } } },
    { type: 'tool/end', seq: 3, time: Date.UTC(2026, 11, 30, 6, 2), data: { ok: true } },
    { type: 'assistant/message', seq: 4, time: Date.UTC(2026, 11, 30, 6, 3), data: { message: { content: [{ type: 'text', text: '缺口有三处，正在拆任务' }] } } },
    { type: 'user/message', seq: 5, time: Date.UTC(2026, 11, 30, 6, 10), data: { source: { kind: 'pixel-pm-worker-settled' }, message: { content: [{ type: 'text', text: '[系统自动回传] 工位完成' }] } } },
    { type: 'assistant/message', seq: 6, time: Date.UTC(2026, 11, 30, 6, 11), data: { message: { content: '分支已收口' } } },
    { type: 'user/message', seq: 7, time: Date.UTC(2026, 11, 30, 6, 20), data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '<system-reminder>隐藏</system-reminder>收尾' }] } } },
    { type: 'turn/end', seq: 8, time: Date.UTC(2026, 11, 30, 6, 21), data: {} }
  ];
  const messages = extractPmConversationMessages(events, '2026-12-30T07:00:00.000Z');
  assert.deepEqual(
    messages.map((m) => [m.role, m.text]),
    [
      ['user', '先看门禁覆盖到哪了'],
      ['pm', '缺口有三处，正在拆任务'],
      ['pm', '分支已收口'],
      ['user', '收尾']
    ],
    'only human prompts and the final PM reply of each turn may be captured'
  );
  assert.equal(messages[0].ts, '2026-12-30T06:00:00.000Z');
  assert.ok(!messages.some((m) => m.text.includes('系统自动回传') || m.text.includes('工具调用')));
  assert.deepEqual(extractPmConversationMessages([], '2026-12-30T07:00:00.000Z'), []);
}

function runRotationSnapshotTests() {
  const { tmpRoot, store, ws, archiveId } = makeStore();
  try {
    const histDir = path.join(store.findArchiveDir(archiveId), 'history');
    for (let i = 0; i < 5; i += 1) {
      store.appendPmMessage(archiveId, ws.name, { role: i % 2 === 0 ? 'user' : 'ai', text: `动作日志 ${i}` });
    }
    const before = store.readTimeline(archiveId, ws.name);
    assert.equal(before.length, 1);
    const sealedId = before[0].id;

    const snapshotMessages = Array.from({ length: 40 }, (_, i) => ({
      id: `snap-${i}`,
      role: i % 2 === 0 ? 'user' : 'pm',
      text: `对话正文 ${i} ${'细节'.repeat(4000)}`,
      ts: new Date(Date.UTC(2026, 11, 30, 6, i)).toISOString()
    }));
    const nowIso = '2026-12-30T08:42:10.000Z';
    store.commitPmRotation(archiveId, {
      workspaceName: ws.name,
      oldSessionId: 'session-old',
      newSessionId: 'session-new',
      reason: 'offwork',
      handoffBrief: '交接简报',
      segmentSummary: '本段完成门禁联调',
      rolloverReasonText: '收工 5 小时后台轻装衔接',
      snapshotMessages,
      nowIso
    });

    // Sealed segment keeps summary / rolloverReason / snapshot meta and a bounded inline preview
    const after = store.readTimeline(archiveId, ws.name);
    assert.equal(after.length, 2);
    const sealed = after[0];
    const active = after[1];
    assert.equal(sealed.id, sealedId);
    assert.equal(sealed.summary, '本段完成门禁联调');
    assert.equal(sealed.rolloverReason, '收工 5 小时后台轻装衔接');
    assert.equal(sealed.pmSessionId, 'session-old');
    assert.ok(sealed.messages.length <= 2, 'sealed segment inline log must stay bounded');
    assert.deepEqual(active.messages, []);
    assert.equal(active.pmSessionId, 'session-new');
    assert.ok(sealed.snapshot, 'sealed segment must carry snapshot meta');
    assert.equal(sealed.snapshot.capturedAt, nowIso);
    assert.equal(sealed.snapshot.sourceSessionId, 'session-old');
    assert.equal(sealed.snapshot.originalMessageCount, 40);
    assert.equal(sealed.snapshot.messageCount, sealed.snapshot.originalMessageCount - sealed.snapshot.truncatedCount);
    assert.ok(sealed.snapshot.truncatedCount > 0, 'oversized snapshot must record truncated count');
    assert.ok(sealed.snapshot.byteSize <= sealed.snapshot.byteCap);
    assert.equal(sealed.snapshot.startedAt, snapshotMessages[0].ts);
    assert.equal(sealed.snapshot.endedAt, snapshotMessages[snapshotMessages.length - 1].ts);

    // Independent snapshot file passes the contract and round-trips through the on-demand reader
    const snapshotPath = path.join(histDir, `${sealedId}.messages.json`);
    assert.ok(fs.existsSync(snapshotPath), 'snapshot must be persisted as an independent file');
    const onDisk = assertValidContract(
      PmSegmentSnapshotSchema,
      JSON.parse(fs.readFileSync(snapshotPath, 'utf8')),
      'on-disk snapshot'
    );
    assert.equal(onDisk.segId, sealedId);
    assert.equal(onDisk.rolloverReason, '收工 5 小时后台轻装衔接');
    assert.equal(onDisk.messageCount, onDisk.messages.length);
    assert.equal(onDisk.truncatedCount, 40 - onDisk.messages.length);
    assert.equal(onDisk.messages[0].text, snapshotMessages[0].text, 'head message must survive truncation');
    assert.equal(onDisk.messages[onDisk.messages.length - 1].id, 'snap-39', 'tail message must survive truncation');
    const read = store.readSegmentSnapshot(archiveId, sealedId);
    assert.deepEqual(read, onDisk);

    // Unsafe / unknown ids never touch the filesystem
    assert.equal(store.readSegmentSnapshot(archiveId, '../meta'), null);
    assert.equal(store.readSegmentSnapshot(archiveId, 'seg-unknown'), null);
    fs.writeFileSync(path.join(histDir, 'seg-broken.messages.json'), '{not json', 'utf8');
    assert.equal(store.readSegmentSnapshot(archiveId, 'seg-broken'), null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function runCleanupTests() {
  const { tmpRoot, store, ws, archiveId } = makeStore();
  try {
    const histDir = path.join(store.findArchiveDir(archiveId), 'history');
    const msg = (id, text) => [{ id, role: 'user', text, timestamp: '2026-12-29T10:00:00.000Z' }];
    store.writeTimeline(archiveId, [
      {
        id: 'seg-real-1',
        dateLabel: '12/29',
        title: '后台衔接新段',
        pmSessionId: 'session-s1',
        createdAt: '2026-12-29T09:00:00.000Z',
        messages: msg('a1', '真实段消息')
      },
      {
        id: 'seg-pseudo-1',
        dateLabel: '12/30',
        title: '跨天新时段',
        summary: '收工真实换段摘要',
        rolloverReason: '收工 5 小时后台轻装衔接',
        pmSessionId: 'session-s1',
        createdAt: '2026-12-30T09:00:00.000Z',
        messages: msg('a2', '动作 record')
      },
      {
        id: 'seg-legacy-deadbeef',
        dateLabel: '12/30',
        title: '历史 PM 分段 (deadbeef)',
        summary: '存量旧 PM 隐藏会话已软归档留痕，可随时只读回看或恢复。',
        rolloverReason: '存量迁移归档',
        pmSessionId: 'session-legacy',
        createdAt: '2026-12-30T08:00:00.000Z',
        messages: []
      },
      {
        id: 'seg-empty-shell',
        dateLabel: '12/30',
        title: '空壳',
        createdAt: '2026-12-30T08:30:00.000Z',
        messages: []
      },
      {
        id: 'seg-real-2',
        dateLabel: '12/30',
        title: '收工轻装新段',
        summary: '第二段真实摘要',
        rolloverReason: '收工 5 小时后台轻装衔接',
        pmSessionId: 'session-s2',
        createdAt: '2026-12-30T18:00:00.000Z',
        messages: msg('a3', '第二段消息')
      },
      {
        id: 'seg-active',
        dateLabel: '12/31',
        title: '后台衔接新段',
        pmSessionId: 'session-s3',
        createdAt: '2026-12-31T09:00:00.000Z',
        messages: []
      }
    ]);
    const report = store.purgeEmptyShellSegments(archiveId, '2026-12-31T10:00:00.000Z');
    assert.ok(report, 'cleanup must return a manifest when deletions are pending');
    assertValidContract(PmSegmentCleanupReportSchema, report, 'cleanup report');
    assert.equal(report.deletedCount, 3);
    assert.deepEqual(
      report.items.map((item) => [item.segId, item.reason]),
      [
        ['seg-pseudo-1', 'action-pseudo-cut'],
        ['seg-legacy-deadbeef', 'legacy-shell'],
        ['seg-empty-shell', 'no-session-empty']
      ]
    );
    for (const item of report.items) {
      assert.ok(item.detail.length > 0, 'every item must record its judgement basis');
      assert.ok(item.files.some((file) => file.endsWith(`${item.segId}.json`)), 'every item must record its file path');
    }
    assert.equal(
      report.items[0].summaryBackfilledTo,
      'seg-real-1',
      'handover summary of a deleted pseudo-cut segment must return to its real predecessor'
    );

    // Manifest is on disk BEFORE deletion and stays readable afterwards
    const reportDir = path.join(histDir, 'cleanup-reports');
    const reportFiles = fs.readdirSync(reportDir);
    assert.equal(reportFiles.length, 1);
    const persisted = JSON.parse(fs.readFileSync(path.join(reportDir, reportFiles[0]), 'utf8'));
    assert.equal(persisted.deletedCount, 3);

    // Index + files physically gone, kept segments intact, backfill applied
    const index = JSON.parse(fs.readFileSync(path.join(histDir, 'segments.json'), 'utf8'));
    assert.deepEqual(index, ['seg-real-1', 'seg-real-2', 'seg-active']);
    for (const segId of ['seg-pseudo-1', 'seg-legacy-deadbeef', 'seg-empty-shell']) {
      assert.ok(!fs.existsSync(path.join(histDir, `${segId}.json`)), `${segId}.json must be physically deleted`);
    }
    const kept = store.readTimeline(archiveId, ws.name);
    assert.equal(kept[0].summary, '收工真实换段摘要');
    assert.equal(kept[1].summary, '第二段真实摘要');
    assert.equal(kept[2].id, 'seg-active');

    // Idempotent: a second sweep writes no new manifest
    assert.equal(store.purgeEmptyShellSegments(archiveId, '2026-12-31T11:00:00.000Z'), null);
    assert.equal(fs.readdirSync(reportDir).length, 1);

    // Segments that carry a static snapshot are never cleanup candidates
    store.commitPmRotation(archiveId, {
      workspaceName: ws.name,
      oldSessionId: 'session-s3',
      newSessionId: 'session-s4',
      reason: 'offwork',
      handoffBrief: '交接',
      segmentSummary: '第三段摘要',
      rolloverReasonText: '收工 5 小时后台轻装衔接',
      snapshotMessages: [{ id: 's1', role: 'user', text: '快照正文', ts: '2026-12-31T09:30:00.000Z' }],
      nowIso: '2026-12-31T12:00:00.000Z'
    });
    assert.equal(store.purgeEmptyShellSegments(archiveId, '2026-12-31T13:00:00.000Z'), null);
    assert.ok(fs.existsSync(path.join(histDir, 'seg-active.messages.json')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function runWriteSourceTests() {
  const { tmpRoot, store, ws, archiveId } = makeStore();
  try {
    // Legacy migration must not create seg-legacy-* shells
    const before = store.readTimeline(archiveId, ws.name).length;
    const meta = store.archiveOldPmSessions(archiveId, ['session-legacy-1'], '2026-12-31T10:00:00.000Z');
    assert.ok(meta.archivedPmSessions?.includes('session-legacy-1'));
    const histDir = path.join(store.findArchiveDir(archiveId), 'history');
    assert.equal(store.readTimeline(archiveId, ws.name).length, before);
    assert.ok(!fs.readdirSync(histDir).some((file) => file.startsWith('seg-legacy-')));

    // Action log appends never open a new segment, even across days or long logs
    store.writeTimeline(archiveId, [
      {
        id: 'seg-yesterday',
        dateLabel: '01/01',
        title: '今日工作流',
        pmSessionId: 'session-cur',
        createdAt: '2026-01-01T09:00:00.000Z',
        messages: []
      }
    ]);
    for (let i = 0; i < 260; i += 1) {
      store.appendPmMessage(archiveId, ws.name, { role: i % 2 === 0 ? 'user' : 'ai', text: `日志 ${i}` });
    }
    const segments = store.readTimeline(archiveId, ws.name);
    assert.equal(segments.length, 1, 'appendPmMessage must never create a segment');
    assert.ok(segments[0].messages.length <= 200, 'active segment inline log must stay bounded');
    assert.equal(segments[0].messages[segments[0].messages.length - 1].text, '日志 259');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runTruncationTests();
runExtractionTests();
runRotationSnapshotTests();
runCleanupTests();
runWriteSourceTests();
runRowModelTests();
runDrawerRenderTests();
await runWorkbenchTableTests();
console.log('[OK] pm history snapshot: truncation, extraction, rotation persistence, cleanup, write-source guards, table entry and static drawer passed.');
