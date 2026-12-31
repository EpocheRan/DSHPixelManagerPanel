import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DeliverablePreviewResponseSchema,
  PmAutoFeedbackEventSchema,
  assertValidContract
} from '../dist/index.js';
import { readDeliverablePreview } from '../dist/host/deliverable-engine.js';
import { RuntimeHub } from '../dist/host/runtime-hub.js';
import { PmStore } from '../dist/storage/pm-store.js';
import { WorktreeOrchestrator } from '../dist/host/worktree-orchestrator.js';
import { ContextGovernor } from '../dist/host/context-governor.js';
import { STUDIO_CSS } from '../dist/client/styles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_CANDIDATES = [
  path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
];

function findBrowser() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// ============================================================================
// PART 1: Host Security & Structured Auto-Feedback Channel Unit Tests
// ============================================================================
async function runHostUnitTests() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-optb-host-'));
  const wsDir = path.join(base, 'ws');
  const outsideDir = path.join(base, 'outside');
  const dshHome = path.join(base, 'dsh');
  fs.mkdirSync(path.join(wsDir, 'docs'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const htmlFile = path.join(wsDir, 'docs', 'report.html');
  const pngFile = path.join(wsDir, 'docs', 'shot.png');
  const mdFile = path.join(wsDir, 'docs', 'notes.md');
  const xlsxFile = path.join(wsDir, 'docs', 'sheet.xlsx');
  const secretFile = path.join(outsideDir, 'secret.html');

  fs.writeFileSync(htmlFile, '<!doctype html><html><body><h1>Option B Report</h1></body></html>', 'utf8');
  fs.writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
  fs.writeFileSync(mdFile, '# Design Notes\n- Compact strip <= 112px\n', 'utf8');
  fs.writeFileSync(xlsxFile, Buffer.from('PK\x03\x04fake-xlsx'));
  fs.writeFileSync(secretFile, '<html>secret</html>', 'utf8');

  try {
    const mkItem = (id, filePath, fileName, ext, category) => ({
      id,
      filePath,
      displayPath: `docs/${fileName}`,
      fileName,
      extension: ext,
      category,
      sizeBytes: fs.existsSync(filePath) ? fs.statSync(filePath).size : 0,
      sourceKind: 'present',
      sourceSessionId: 'sess-w1',
      sourceTitle: '工位 1',
      sourceRole: 'desk',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    // 1. HTML preview
    const htmlRes = readDeliverablePreview({
      item: mkItem('d1', htmlFile, 'report.html', '.html', 'html'),
      workspacePath: wsDir
    });
    assertValidContract(DeliverablePreviewResponseSchema, htmlRes, 'preview-html');
    assert.equal(htmlRes.ok, true);
    assert.equal(htmlRes.contentKind, 'html');
    assert.ok(htmlRes.content?.includes('Option B Report'));

    // 2. Image preview (base64 data URI)
    const imgRes = readDeliverablePreview({
      item: mkItem('d2', pngFile, 'shot.png', '.png', 'image'),
      workspacePath: wsDir
    });
    assertValidContract(DeliverablePreviewResponseSchema, imgRes, 'preview-image');
    assert.equal(imgRes.ok, true);
    assert.equal(imgRes.contentKind, 'image');
    assert.ok(imgRes.content?.startsWith('data:image/png;base64,'));

    // 3. Text/MD preview
    const mdRes = readDeliverablePreview({
      item: mkItem('d3', mdFile, 'notes.md', '.md', 'document'),
      workspacePath: wsDir
    });
    assertValidContract(DeliverablePreviewResponseSchema, mdRes, 'preview-text');
    assert.equal(mdRes.ok, true);
    assert.equal(mdRes.contentKind, 'text');
    assert.ok(mdRes.content?.includes('Compact strip'));

    // 4. Unsupported binary returns safe fallback metadata
    const xlsxRes = readDeliverablePreview({
      item: mkItem('d4', xlsxFile, 'sheet.xlsx', '.xlsx', 'office'),
      workspacePath: wsDir
    });
    assert.equal(xlsxRes.ok, true);
    assert.equal(xlsxRes.contentKind, 'unsupported');

    // 5. Security: outside workspace & missing file rejected
    const outsideRes = readDeliverablePreview({
      item: mkItem('d5', secretFile, 'secret.html', '.html', 'html'),
      workspacePath: wsDir
    });
    assert.equal(outsideRes.ok, false);
    assert.equal(outsideRes.code, 'OUTSIDE_WORKSPACE');

    const missingRes = readDeliverablePreview({
      item: mkItem('d6', path.join(wsDir, 'docs', 'missing.html'), 'missing.html', '.html', 'html'),
      workspacePath: wsDir
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, 'FILE_MISSING');

    // 6. RuntimeHub structured feedback event ring (bounded max 10) + clear
    const store = new PmStore(dshHome);
    const bundle = store.ensureProjectArchive({ workspaceId: 'ws-optb', name: 'OptB', path: wsDir });
    const wsEntity = {
      id: 'ws-optb',
      defaultEnvironmentId: 'env-1',
      title: 'OptB',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: ['sess-10', 'sess-11', 'qa-optb-1']
    };
    const ctx = {
      get: (k) =>
        k === 'workspaceRegistry'
          ? {
              environments: { mainDirectory: () => wsDir },
              list: () => [wsEntity],
              get: (id) => (id === 'ws-optb' ? wsEntity : undefined),
              resolveBySession: (sid) => (wsEntity.sessionIds.includes(sid) ? wsEntity : undefined),
              archiveSession: async () => undefined,
              unarchiveSession: async () => undefined
            }
          : undefined,
      on: () => () => undefined
    };
    const hub = new RuntimeHub(ctx, store, new WorktreeOrchestrator(ctx, store), new ContextGovernor());
    for (let i = 0; i < 12; i += 1) {
      const ev = {
        id: `ev-${i}`,
        kind: i % 2 === 0 ? 'desk_done' : 'qa_done',
        sessionId: `sess-${i}`,
        title: `任务 ${i}`,
        summary: `任务 ${i} 已完成`,
        deliverableCount: 1,
        createdAt: new Date().toISOString()
      };
      assertValidContract(PmAutoFeedbackEventSchema, ev, `ev-${i}`);
      hub.recordPmFeedbackEvent(bundle.meta.archiveId, ev);
    }
    const snap1 = hub.buildSnapshot();
    const leader1 = snap1.leaders.find((l) => l.workspaceId === 'ws-optb');
    assert.equal(leader1?.recentFeedbackEvents?.length, 10, 'Feedback ring must cap at 10 newest events');
    assert.equal(leader1?.recentFeedbackEvents?.[0]?.id, 'ev-11', 'Newest event must be first');

    // 6b. Marking a desk task read automatically removes its feedback event & never resurrects on re-snapshot
    const markDeskRes = await hub.markTaskRead('pm-ws-optb', 'sess-10');
    assert.equal(markDeskRes.ok, true, 'markTaskRead should succeed for sess-10');
    const leaderAfterDeskRead = markDeskRes.snapshot.leaders.find((l) => l.workspaceId === 'ws-optb');
    assert.equal(
      leaderAfterDeskRead?.recentFeedbackEvents?.some((e) => e.sessionId === 'sess-10'),
      false,
      'Marking desk task read must clear its feedback event in returned snapshot'
    );
    assert.equal(
      leaderAfterDeskRead?.recentFeedbackEvents?.some((e) => e.sessionId === 'sess-11'),
      true,
      'Unrelated feedback events must remain after marking sess-10 read'
    );
    const snapRebuiltAfterDeskRead = hub.buildSnapshot();
    const leaderRebuilt = snapRebuiltAfterDeskRead.leaders.find((l) => l.workspaceId === 'ws-optb');
    assert.equal(
      leaderRebuilt?.recentFeedbackEvents?.some((e) => e.sessionId === 'sess-10'),
      false,
      'Cleared feedback event must NOT resurrect on subsequent snapshot rebuild'
    );

    // 6c. Marking a Quick Q&A read automatically removes its feedback event
    store.upsertQuickQa(bundle.meta.archiveId, 'qa-optb-1', {
      sessionId: 'qa-optb-1',
      title: '只读调研验证',
      status: 'done',
      updatedAt: new Date().toISOString(),
      logs: []
    });
    hub.recordPmFeedbackEvent(bundle.meta.archiveId, {
      id: 'ev-qa-optb-1',
      kind: 'qa_done',
      sessionId: 'qa-optb-1',
      title: '只读调研验证',
      summary: '只读调研「只读调研验证」已完成',
      createdAt: new Date().toISOString()
    });
    assert.equal(
      hub.buildSnapshot().leaders.find((l) => l.workspaceId === 'ws-optb')?.recentFeedbackEvents?.some((e) => e.sessionId === 'qa-optb-1'),
      true,
      'QA feedback event should be present before markQuickQaRead'
    );
    const markQaRes = await hub.markQuickQaRead('pm-ws-optb', 'qa-optb-1');
    assert.equal(markQaRes.ok, true, 'markQuickQaRead should succeed for qa-optb-1');
    assert.equal(
      markQaRes.snapshot.leaders.find((l) => l.workspaceId === 'ws-optb')?.recentFeedbackEvents?.some((e) => e.sessionId === 'qa-optb-1'),
      false,
      'Marking Quick Q&A read must remove its feedback event immediately'
    );
    assert.equal(
      hub.buildSnapshot().leaders.find((l) => l.workspaceId === 'ws-optb')?.recentFeedbackEvents?.some((e) => e.sessionId === 'qa-optb-1'),
      false,
      'Cleared QA feedback event must NOT resurrect on re-snapshot'
    );

    // 6d. Regression: QA done -> markQuickQaRead -> promoteQuickQaToDesk + markPromotedSessionRunning (clears read flag)
    //     MUST NOT resurrect old qa_done event, AND late async qa_done with stale epoch MUST be dropped!
    const preReadEpoch = hub.getSessionFeedbackEpoch('qa-optb-1');
    store.promoteQuickQaToDesk(bundle.meta.archiveId, 'qa-optb-1', {
      title: '转正后的编码工位',
      silentStandby: false
    });
    hub.markPromotedSessionRunning('qa-optb-1');
    const lateAsyncInserted = hub.recordPmFeedbackEvent(
      bundle.meta.archiveId,
      {
        id: 'ev-qa-optb-1-late-async',
        kind: 'qa_done',
        sessionId: 'qa-optb-1',
        title: '只读调研验证',
        summary: '只读调研「只读调研验证」已完成',
        createdAt: new Date().toISOString()
      },
      { expectedEpoch: preReadEpoch }
    );
    assert.equal(lateAsyncInserted, false, 'Stale async qa_done with outdated epoch must be dropped');
    const lateNoEpochQaDone = hub.recordPmFeedbackEvent(bundle.meta.archiveId, {
      id: 'ev-qa-optb-1-late-no-epoch',
      kind: 'qa_done',
      sessionId: 'qa-optb-1',
      title: '只读调研验证',
      summary: '只读调研「只读调研验证」已完成',
      createdAt: new Date().toISOString()
    });
    assert.equal(lateNoEpochQaDone, false, 'qa_done for already-promoted desk session must be dropped');
    assert.equal(
      hub.buildSnapshot().leaders.find((l) => l.workspaceId === 'ws-optb')?.recentFeedbackEvents?.some((e) => e.sessionId === 'qa-optb-1'),
      false,
      'Promoted QA must NOT resurrect old qa_done after read flag reset'
    );

    // 6e. Regression: QA done -> direct promote_quick_qa (even without prior markRead) clears old qa_done,
    //     and subsequent new coding desk completion (desk_done) displays cleanly.
    wsEntity.sessionIds.push('qa-optb-2');
    store.upsertQuickQa(bundle.meta.archiveId, 'qa-optb-2', {
      sessionId: 'qa-optb-2',
      title: '排查闪现去合并按钮',
      status: 'done',
      updatedAt: new Date().toISOString(),
      logs: []
    });
    hub.recordPmFeedbackEvent(bundle.meta.archiveId, {
      id: 'ev-qa-optb-2-done',
      kind: 'qa_done',
      sessionId: 'qa-optb-2',
      title: '排查闪现去合并按钮',
      summary: '只读调研「排查闪现去合并按钮」已完成',
      createdAt: new Date().toISOString()
    });
    assert.equal(
      hub.buildSnapshot().leaders.find((l) => l.workspaceId === 'ws-optb')?.recentFeedbackEvents?.some((e) => e.id === 'ev-qa-optb-2-done'),
      true,
      'Pre-promotion qa_done should exist before promote_quick_qa'
    );
    store.promoteQuickQaToDesk(bundle.meta.archiveId, 'qa-optb-2', {
      title: '修复闪现去合并按钮',
      silentStandby: false
    });
    hub.markPromotedSessionRunning('qa-optb-2');
    assert.equal(
      hub.buildSnapshot().leaders.find((l) => l.workspaceId === 'ws-optb')?.recentFeedbackEvents?.some((e) => e.sessionId === 'qa-optb-2'),
      false,
      'Promoting Quick Q&A to running desk must immediately clear its prior qa_done feedback event'
    );
    const deskDoneInserted = hub.recordPmFeedbackEvent(bundle.meta.archiveId, {
      id: 'ev-desk-optb-2-done',
      kind: 'desk_done',
      sessionId: 'qa-optb-2',
      title: '修复闪现去合并按钮',
      summary: '工位「修复闪现去合并按钮」已完成',
      createdAt: new Date().toISOString()
    });
    assert.equal(deskDoneInserted, true, 'New desk_done after promoted coding turn must be recorded');
    assert.equal(
      hub.buildSnapshot().leaders.find((l) => l.workspaceId === 'ws-optb')?.recentFeedbackEvents?.some((e) => e.id === 'ev-desk-optb-2-done'),
      true,
      'New desk_done must appear in snapshot'
    );

    hub.clearPmFeedbackEvents(bundle.meta.archiveId);
    const snap2 = hub.buildSnapshot();
    const leader2 = snap2.leaders.find((l) => l.workspaceId === 'ws-optb');
    assert.equal(leader2?.recentFeedbackEvents, undefined, 'Cleared events must be omitted from snapshot');

    // 7. Static guard: host/index.ts deliverPmAutoFeedbackNotice must NOT fall back to controller.prompt(mode: 'queue')
    //    and PmWorkbench/styles must NOT contain the removed notice-popover hint bar.
    const hostSrc = fs.readFileSync(path.join(ROOT, 'src', 'host', 'index.ts'), 'utf8');
    const deliverIdx = hostSrc.indexOf('const deliverPmAutoFeedbackNotice = async');
    const deliverBlock = hostSrc.slice(deliverIdx, hostSrc.indexOf('const runPmRotationCheckForArchive', deliverIdx));
    const deliverBlockNoComments = deliverBlock.replace(/\/\/[^\n]*/g, '');
    assert.ok(deliverBlockNoComments.includes('liveAgent.followup('), 'deliverPmAutoFeedbackNotice must use liveAgent.followup');
    assert.ok(
      !deliverBlockNoComments.includes('controller.prompt('),
      'deliverPmAutoFeedbackNotice must NOT fall back to controller.prompt({ mode: "queue" })'
    );
    const wbSrc = fs.readFileSync(path.join(ROOT, 'src', 'client', 'components', 'PmWorkbench.ts'), 'utf8');
    assert.ok(!wbSrc.includes('浮层展示 · 不挤压下方对话区'), 'Removed popover hint text must not exist in PmWorkbench.ts');
    assert.ok(!wbSrc.includes('pm-studio-target-switcher'), 'Removed target switcher bar must not exist in PmWorkbench.ts');
    assert.ok(!wbSrc.includes('data-pm-desk-switcher'), 'Removed desk switcher attribute must not exist in PmWorkbench.ts');
    assert.ok(!wbSrc.includes('data-pm-qa-switcher'), 'Removed QA switcher attribute must not exist in PmWorkbench.ts');
    assert.ok(!STUDIO_CSS.includes('.pm-studio-notice-popover-bar'), 'Removed popover bar CSS must not exist in styles.ts');
    assert.ok(!STUDIO_CSS.includes('.pm-studio-target-switcher'), 'Removed target switcher CSS must not exist in styles.ts');
    assert.ok(!STUDIO_CSS.includes('.pm-studio-switcher-dot'), 'Removed switcher dot CSS must not exist in styles.ts');
    assert.ok(!STUDIO_CSS.includes('.pm-studio-switcher-label'), 'Removed switcher label CSS must not exist in styles.ts');

    console.log('[PASS] Part 1: Host light-preview security, read-linked feedback clear & zero queue-pollution guard passed.');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

// ============================================================================
// PART 2: Real Headless Chrome E2E (Top Height <= 112px, Floating Popovers,
// Single MutationObserver, Minimap -> History Drawer, In-Studio Light Preview,
// Sibling Desk & Single-Line QA Switcher)
// ============================================================================
async function runBrowserE2E() {
  const browserPath = findBrowser();
  if (!browserPath) {
    console.log('[SKIP] Part 2: No Chrome/Edge found.');
    return;
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-optb-chrome-'));
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Option B Redesign E2E</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; font-family: "Segoe UI", sans-serif; }
  body {
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #f4f6fa;
    --dsw-alias-bg-layer-2: #e9edf5;
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.08);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.16);
    --dsw-alias-label-primary: #111827;
    --dsw-alias-label-secondary: #4b5563;
    --dsw-alias-state-business-primary: #2563eb;
    --dsw-shadow-lv3: 0 10px 28px rgba(15, 23, 42, 0.12);
    background: var(--dsw-alias-bg-base);
    color: var(--dsw-alias-label-primary);
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: #15171c;
    --dsw-alias-bg-layer-1: #1e2128;
    --dsw-alias-bg-layer-2: #2a2e38;
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.08);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.16);
    --dsw-alias-label-primary: #f1f5f9;
    --dsw-alias-label-secondary: #9ca3af;
    --dsw-alias-state-business-primary: #60a5fa;
    --dsw-shadow-lv3: 0 12px 32px rgba(0, 0, 0, 0.42);
  }
  #wb-host { width: 760px; height: 800px; display: flex; flex-direction: column; border: 1px solid var(--dsw-alias-border-l2); overflow: hidden; }
  .pm-studio-right { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  .pm-studio-stream-wrap { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  .pm-studio-native-host { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  [data-conversation-scroll] { flex: 1; overflow-y: auto; padding: 14px 36px 18px 16px; }
  [data-chat-flow] { display: flex; flex-direction: column; gap: 10px; }
  [data-chat-flow-kind] { padding: 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
  ${STUDIO_CSS}
</style>
</head>
<body data-ds-dark-theme="true">
<div id="wb-host"></div>
<script>
  window.__ERRORS = [];
  window.addEventListener('error', (e) => window.__ERRORS.push(String(e.message || e.error)));
  window.addEventListener('unhandledrejection', (e) => window.__ERRORS.push(String(e.reason)));
  window.__MO_COUNT = 0;
  const OrigMO = window.MutationObserver;
  window.MutationObserver = class TrackedMO extends OrigMO {
    constructor(cb) { super(cb); this._on = false; }
    observe(t, o) { if (!this._on) { this._on = true; window.__MO_COUNT += 1; } return super.observe(t, o); }
    disconnect() { if (this._on) { this._on = false; window.__MO_COUNT -= 1; } return super.disconnect(); }
  };

  const MiniReact = (() => {
    const Fragment = Symbol('Fragment');
    let cur = null;
    let hookIdx = 0;
    const instances = new Map();
    let rootSpec = null;
    let scheduled = false;
    function depsChanged(a, b) { return !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i])); }
    function getInst(key) {
      if (!instances.has(key)) instances.set(key, { hooks: [], pending: [] });
      return instances.get(key);
    }
    function schedule() {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => { scheduled = false; renderRoot(); });
    }
    const React = {
      Fragment,
      memo: (fn) => fn,
      createElement(type, props, ...children) {
        const flat = [];
        const push = (x) => {
          if (x === null || x === undefined || typeof x === 'boolean') return;
          if (Array.isArray(x)) x.forEach(push);
          else flat.push(x);
        };
        push(children);
        return { type, props: props || {}, children: flat };
      },
      useState(init) {
        const inst = cur;
        const idx = hookIdx++;
        if (!(idx in inst.hooks)) inst.hooks[idx] = typeof init === 'function' ? init() : init;
        return [inst.hooks[idx], (v) => {
          const next = typeof v === 'function' ? v(inst.hooks[idx]) : v;
          if (!Object.is(next, inst.hooks[idx])) { inst.hooks[idx] = next; schedule(); }
        }];
      },
      useRef(init) {
        const inst = cur;
        const idx = hookIdx++;
        if (!(idx in inst.hooks)) inst.hooks[idx] = { current: init };
        return inst.hooks[idx];
      },
      useMemo(fn, deps) {
        const inst = cur;
        const idx = hookIdx++;
        const prev = inst.hooks[idx];
        if (prev && !depsChanged(prev.deps, deps)) return prev.val;
        const val = fn();
        inst.hooks[idx] = { val, deps };
        return val;
      },
      useCallback(fn, deps) { return React.useMemo(() => fn, deps); },
      useEffect(fn, deps) {
        const inst = cur;
        const idx = hookIdx++;
        const prev = inst.hooks[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          inst.pending.push({ idx, fn, deps, prevCleanup: prev?.cleanup });
        }
      }
    };

    const mountedKeys = new Set();
    const refMap = new WeakMap();
    function build(vnode, pathKey, activeKeys) {
      if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null;
      if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
      if (vnode.type === Fragment) {
        const frag = document.createDocumentFragment();
        vnode.children.forEach((c, i) => {
          const n = build(c, pathKey + '.f' + i, activeKeys);
          if (n) frag.appendChild(n);
        });
        return frag;
      }
      if (typeof vnode.type === 'function') {
        const key = pathKey + ':' + (vnode.type.name || 'fn');
        activeKeys.add(key);
        const inst = getInst(key);
        const prevCur = cur; const prevIdx = hookIdx;
        cur = inst; hookIdx = 0;
        const out = vnode.type({ ...(vnode.props || {}), children: vnode.children });
        cur = prevCur; hookIdx = prevIdx;
        return build(out, key, activeKeys);
      }
      const isSvg = vnode.type === 'svg' || vnode.type === 'path' || vnode.type === 'circle' || vnode.type === 'rect' || vnode.type === 'line' || vnode.type === 'polyline';
      const el = isSvg ? document.createElementNS('http://www.w3.org/2000/svg', vnode.type) : document.createElement(vnode.type);
      for (const [k, v] of Object.entries(vnode.props || {})) {
        if (k === 'children' || k === 'key' || v === undefined || v === null || v === false) continue;
        if (k === 'ref') { refMap.set(el, v); }
        else if (k === 'className') el.setAttribute('class', String(v));
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k === 'srcDoc') el.srcdoc = String(v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'disabled') el.disabled = Boolean(v);
        else el.setAttribute(k, v === true ? '' : String(v));
      }
      vnode.children.forEach((c, i) => {
        const n = build(c, pathKey + '.' + i, activeKeys);
        if (n) el.appendChild(n);
      });
      if (refMap.has(el)) {
        const r = refMap.get(el);
        if (typeof r === 'function') r(el);
        else if (r && typeof r === 'object') r.current = el;
      }
      return el;
    }

    function renderRoot() {
      if (!rootSpec) return;
      const activeKeys = new Set();
      const dom = build(rootSpec.render(), 'r', activeKeys);
      rootSpec.container.replaceChildren(dom || '');
      for (const oldKey of Array.from(mountedKeys)) {
        if (!activeKeys.has(oldKey)) {
          const inst = instances.get(oldKey);
          inst?.hooks.forEach((h) => { if (h && typeof h.cleanup === 'function') h.cleanup(); });
          instances.delete(oldKey);
          mountedKeys.delete(oldKey);
        }
      }
      for (const k of activeKeys) {
        mountedKeys.add(k);
        const inst = instances.get(k);
        const pending = inst.pending.splice(0);
        for (const eff of pending) {
          if (typeof eff.prevCleanup === 'function') eff.prevCleanup();
          const cleanup = eff.fn();
          inst.hooks[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
        }
      }
    }

    return {
      React,
      mount(container, render) { rootSpec = { container, render }; renderRoot(); },
      rerender() { renderRoot(); },
      unmount() {
        for (const inst of instances.values()) {
          inst.hooks.forEach((h) => { if (h && typeof h.cleanup === 'function') h.cleanup(); });
        }
        instances.clear();
        mountedKeys.clear();
        if (rootSpec) rootSpec.container.replaceChildren();
        rootSpec = null;
      }
    };
  })();
  window.MiniReact = MiniReact;
</script>
<script type="module">
  import { createPmWorkbench } from '/dist/client/components/PmWorkbench.js';
  import { createEmbeddedConversationComponent } from '/dist/client/components/NativeConversationHost.js';

  const { React } = window.MiniReact;
  const h = React.createElement;
  const EmbeddedConv = createEmbeddedConversationComponent(React);
  const mockSessions = {
    list: { getSnapshot: () => ({ ids: ['pm-s1', 'desk-1', 'desk-2', 'qa-1', 'qa-2'], byId: { 'pm-s1': { id: 'pm-s1' }, 'desk-1': { id: 'desk-1' }, 'desk-2': { id: 'desk-2' }, 'qa-1': { id: 'qa-1' }, 'qa-2': { id: 'qa-2' } }, phase: 'ready' }) },
    refresh: async () => undefined,
    retain: (sid) => ({ sessionId: sid, ready: Promise.resolve(), release: () => undefined })
  };
  const PmWorkbench = createPmWorkbench(React, { get: (k) => (k === 'sessions' ? mockSessions : undefined) });

  const SessionProvider = (p) => h(React.Fragment, null, p.children);
  const renderSlot = (_name, ownerProps) => h(EmbeddedConv, {
    sessionId: 'pm-s1',
    role: ownerProps.role,
    timeline: ownerProps.timeline,
    useSession: (sel) => sel({ blank: false, awaitingFirstTurn: false, running: false, promptAttempted: true, openState: 'open' }),
    useConversation: (sel) => sel({ activeTargets: new Set() }),
    useSessions: (sel) => sel(mockSessions.list.getSnapshot()),
    renderFactorySlot: () => h('div', { 'data-conversation-scroll': 'true' },
      h('div', { 'data-chat-flow': 'true' },
        h('div', { 'data-chat-flow-kind': 'user' }, h('div', { 'data-message-bubble': 'true' }, '老板：按方案B改造 PM 聊天栏')),
        h('div', { 'data-chat-flow-kind': 'assistant-step' }, 'PM：已按方案B完成顶部胶囊收口与内置轻预览。')
      )
    )
  });

  window.__SIDEBAR_RIGHT_OPENED = 0;
  let activeTarget = { type: 'leader', pmId: 'pm-1' };
  const leader = {
    id: 'pm-1',
    workspaceId: 'ws-1',
    workspacePath: 'D:/Demo',
    name: 'DSHPixelManagerPanel',
    short: 'DSHPixel',
    accent: '#4e8ef7',
    pmSessionId: 'pm-s1',
    pmModelLabel: 'google / gemini-flash',
    quickQa: { sessionId: 'qa-1', title: '调研架构 1', updatedAt: new Date().toISOString(), logs: [] },
    quickQas: [
      { sessionId: 'qa-1', title: '调研架构 1', updatedAt: new Date().toISOString(), logs: [] },
      { sessionId: 'qa-2', title: '调研性能 2', updatedAt: new Date().toISOString(), logs: [] }
    ],
    readyWorktrees: [{
      branch: 'pm/feat-option-b',
      worktreePath: 'D:/Demo/.agents/worktrees/pm/feat-option-b',
      baseBranch: 'main',
      titles: ['方案B改造'],
      changedFiles: 7,
      conflicts: 0,
      testsPassed: true,
      status: 'pending',
      updatedAt: new Date().toISOString()
    }],
    archiveDigest: {
      roundId: 'r-1',
      archivedSessionIds: ['old-1'],
      suggestedSessionIds: ['old-2'],
      debtSessionIds: [],
      archivedItems: [{ sessionId: 'old-1', title: '旧调研', reason: '已完成', kind: 'qa' }],
      suggestedItems: [{ sessionId: 'old-2', title: '旧工位', reason: '闲置建议归档', kind: 'desk' }],
      debtItems: [],
      createdAt: new Date().toISOString()
    },
    pmTruncation: {
      truncated: true,
      stopReason: 'max-tokens',
      source: 'turn_end_max_tokens',
      phase: 'exhausted',
      continuationCount: 2,
      maxContinuations: 2,
      updatedAt: new Date().toISOString()
    },
    deliverables: [{
      id: 'dlv-html-1',
      filePath: 'D:/Demo/docs/report.html',
      displayPath: 'docs/report.html',
      fileName: 'report.html',
      extension: '.html',
      category: 'html',
      sizeBytes: 12040,
      description: 'PM 聊天栏设计报告',
      sourceKind: 'present',
      sourceSessionId: 'desk-1',
      sourceTitle: '调研报告',
      sourceRole: 'qa',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }],
    recentFeedbackEvents: [
      {
        id: 'fb-1',
        kind: 'desk_done',
        sessionId: 'desk-2',
        title: '工位 B：内置预览',
        summary: '工位「工位 B：内置预览」已完成',
        worktreeBranch: 'pm/feat-option-b',
        deliverableCount: 1,
        createdAt: new Date().toISOString()
      },
      {
        id: 'fb-2',
        kind: 'qa_done',
        sessionId: 'qa-1',
        title: '只读调研一',
        summary: '只读调研「只读调研一」已完成',
        createdAt: new Date().toISOString()
      }
    ],
    timeline: [
      {
        id: 'seg-prior-1',
        dateLabel: '12/29',
        title: '上一段架构梳理',
        summary: '完成现状 5 层套娃调研与痛点盘点。',
        rolloverReason: '跨日自动分段',
        pmSessionId: 'pm-s0',
        createdAt: '2026-12-29T10:00:00.000Z',
        messages: [
          { id: 'hm-1', role: 'user', text: '先帮我梳理 PM 聊天栏架构' },
          { id: 'hm-2', role: 'ai', text: '已梳理完毕，共发现 5 大痛点。' }
        ]
      },
      {
        id: 'seg-cur',
        dateLabel: '12/30',
        title: '当前段',
        createdAt: '2026-12-30T10:00:00.000Z',
        messages: []
      }
    ],
    pendingNotes: [],
    repoSources: [],
    prefOverrides: {}
  };

  const tasks = [
    { id: 'desk-1', pmId: 'pm-1', sessionId: 'desk-1', status: 'running', subagents: 0, title: '工位 A：顶部收口', progress: '进行中', logs: [] },
    { id: 'desk-2', pmId: 'pm-1', sessionId: 'desk-2', status: 'done', subagents: 0, title: '工位 B：内置预览', progress: '已完成', logs: [] }
  ];

  window.__MARKED_READ = [];
  window.__CLEAR_FEEDBACK_CALLS = [];
  const renderWb = () => h(PmWorkbench, {
    leader,
    tasks,
    activeTarget,
    busy: false,
    statusMessage: 'SSE 连接重试中',
    statusKind: 'sse',
    verifiedPmSessionId: 'pm-s1',
    verifiedQaSessionId: 'qa-1',
    SessionProvider,
    renderSlot,
    onSelectTarget: (t) => { activeTarget = t; window.MiniReact.rerender(); },
    onOpenNativeSession: () => undefined,
    onRecoverPmSession: () => undefined,
    onRecoverQaSession: () => undefined,
    onCloseQuickQa: () => undefined,
    onPromoteQuickQa: () => undefined,
    onSaveManagedFile: () => undefined,
    onClearMemory: () => undefined,
    onAddPendingNote: () => undefined,
    onChangePendingTarget: () => undefined,
    onCommitPendingNote: () => undefined,
    onDismissPendingNote: () => undefined,
    onAddRepoSource: () => undefined,
    onRemoveRepoSource: () => undefined,
    onRebindArchive: () => undefined,
    onMergeBranch: () => undefined,
    onKeepBranch: () => undefined,
    onResolveConflictBranch: () => undefined,
    onMarkTaskRead: (pmId, taskId) => {
      window.__MARKED_READ.push({ pmId, taskId });
      leader.readCompletedSessionIds = Array.from(new Set([...(leader.readCompletedSessionIds || []), taskId]));
      leader.recentFeedbackEvents = (leader.recentFeedbackEvents || []).filter((e) => e.sessionId !== taskId);
      for (const t of tasks) {
        if (t.id === taskId || t.sessionId === taskId) t.read = true;
      }
      window.MiniReact.rerender();
    },
    onClearFeedbackEvents: (pmId, sessionId) => {
      window.__CLEAR_FEEDBACK_CALLS.push({ pmId, sessionId: sessionId || null });
      leader.recentFeedbackEvents = sessionId
        ? (leader.recentFeedbackEvents || []).filter((e) => e.sessionId !== sessionId)
        : [];
      window.MiniReact.rerender();
    },
    onRetryTask: () => undefined,
    onOpenDeliverable: async () => ({ ok: true }),
    onPreviewDeliverableContent: async () => ({
      ok: true,
      fileName: 'report.html',
      displayPath: 'docs/report.html',
      category: 'html',
      mimeType: 'text/html',
      sizeBytes: 12040,
      contentKind: 'html',
      content: '<!doctype html><html><body><h1>In-Studio Sandboxed Preview</h1></body></html>',
      truncated: false
    }),
    onPreviewDeliverable: () => { window.__SIDEBAR_RIGHT_OPENED += 1; }
  });

  window.MiniReact.mount(document.getElementById('wb-host'), renderWb);
  window.__setTarget = (t) => { activeTarget = t; window.MiniReact.rerender(); };
  window.__getTarget = () => activeTarget;
  window.__markSessionReadExternal = (sid) => {
    leader.readCompletedSessionIds = Array.from(new Set([...(leader.readCompletedSessionIds || []), sid]));
    window.MiniReact.rerender();
  };
  window.__pushFeedbackEvent = (ev) => {
    leader.recentFeedbackEvents = [ev, ...(leader.recentFeedbackEvents || [])];
    window.MiniReact.rerender();
  };
  window.__simulatePromoteQaAndResetRead = (sid) => {
    leader.readCompletedSessionIds = (leader.readCompletedSessionIds || []).filter((id) => id !== sid);
    tasks.push({
      id: sid,
      pmId: 'pm-1',
      sessionId: sid,
      kind: 'desk',
      status: 'running',
      read: false,
      subagents: 0,
      title: '转正后的编码工位',
      progress: '进行中',
      logs: []
    });
    window.MiniReact.rerender();
  };
  window.__setViewport = (width, dark) => {
    document.getElementById('wb-host').style.width = width + 'px';
    if (dark) document.body.setAttribute('data-ds-dark-theme', 'true');
    else document.body.removeAttribute('data-ds-dark-theme');
  };
  window.__unmountAll = () => window.MiniReact.unmount();
  window.__READY = true;
</script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/' || reqUrl.pathname === '/harness.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (reqUrl.pathname.startsWith('/dist/')) {
      const abs = path.resolve(ROOT, reqUrl.pathname.slice(1));
      if (abs.startsWith(path.resolve(ROOT, 'dist')) && fs.existsSync(abs)) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(abs));
        return;
      }
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const cdpPort = 19700 + Math.floor(Math.random() * 400);
  const chrome = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1000,900',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let ws = null;
  try {
    let wsUrl = null;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 80));
      try {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
        const page = list.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch {
        // wait
      }
    }
    assert.ok(wsUrl, 'Failed to connect to Chrome CDP');
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    let seq = 1;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = seq++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) throw new Error(`Page eval error: ${JSON.stringify(res.exceptionDetails)}`);
      return res.result?.value;
    };

    await send('Page.enable');
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/harness.html` });
    for (let i = 0; i < 60; i += 1) {
      if (await evalJs('Boolean(window.__READY)')) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    await new Promise((r) => setTimeout(r, 250));

    // 1. Verify top chrome <= 112px across wide/narrow & dark/light even with ALL 6 notices + SSE banner active!
    for (const cfg of [
      { w: 760, dark: true },
      { w: 760, dark: false },
      { w: 360, dark: true },
      { w: 360, dark: false }
    ]) {
      await evalJs(`window.__setViewport(${cfg.w}, ${cfg.dark})`);
      await new Promise((r) => setTimeout(r, 80));
      const metrics = await evalJs(`(() => {
        const host = document.getElementById('wb-host');
        const head = document.querySelector('.pm-studio-wb-head');
        const wbTop = head.querySelector('.pm-studio-wb-top');
        const wbTabs = head.querySelector('.pm-studio-wb-tabs');
        const tabBtns = [...wbTabs.querySelectorAll('.pm-studio-tab')];
        const headRect = head.getBoundingClientRect();
        const topRect = wbTop.getBoundingClientRect();
        const tabsRect = wbTabs.getBoundingClientRect();
        const firstTabRect = tabBtns[0].getBoundingClientRect();
        const lastTabRect = tabBtns[tabBtns.length - 1].getBoundingClientRect();
        const strip = document.querySelector('[data-pm-notice-strip="true"]');
        const chatHost = document.querySelector('.pm-studio-native-host');
        const hr = host.getBoundingClientRect();
        const cr = chatHost.getBoundingClientRect();
        return {
          headH: Math.round(headRect.height),
          hasModelPill: Boolean(head.querySelector('.pm-studio-wb-model-pill')),
          tabsGapFromTitle: Math.round(tabsRect.left - topRect.right),
          tabsRightMargin: Math.round(headRect.right - tabsRect.right),
          tabsCenterDeltaY: Math.abs((tabsRect.top + tabsRect.height / 2) - (topRect.top + topRect.height / 2)),
          tabsH: Math.round(tabsRect.height),
          tabsInsets: {
            top: Number((firstTabRect.top - tabsRect.top).toFixed(2)),
            bottom: Number((tabsRect.bottom - firstTabRect.bottom).toFixed(2)),
            left: Number((firstTabRect.left - tabsRect.left).toFixed(2)),
            right: Number((tabsRect.right - lastTabRect.right).toFixed(2))
          },
          tabsSingleRow: tabBtns.length === 2 && Math.abs(firstTabRect.top - lastTabRect.top) <= 1,
          tabsNotClipped: tabBtns.every((b) => b.scrollWidth <= b.clientWidth + 1),
          stripH: Math.round(strip.getBoundingClientRect().height),
          topChromeH: Math.round(cr.top - hr.top),
          chatH: Math.round(cr.height),
          overflowX: host.scrollWidth > host.clientWidth + 1,
          moCount: window.__MO_COUNT,
          errors: window.__ERRORS
        };
      })()`);
      assert.equal(metrics.errors.length, 0, `JS errors: ${JSON.stringify(metrics.errors)}`);
      assert.equal(metrics.hasModelPill, false, 'PM header must NOT render .pm-studio-wb-model-pill');
      assert.equal(metrics.overflowX, false, `Horizontal overflow at ${JSON.stringify(cfg)}`);
      assert.ok(metrics.headH <= 44, `Compact header must be <= 44px, got ${metrics.headH}px`);
      assert.ok(
        metrics.tabsGapFromTitle >= 6 && metrics.tabsGapFromTitle <= 20,
        `PM tabs switcher must sit directly to the right of title (gap 6..20px), got ${metrics.tabsGapFromTitle}px at ${JSON.stringify(cfg)}`
      );
      if (cfg.w >= 700) {
        assert.ok(
          metrics.tabsRightMargin > 120,
          `PM tabs switcher must NOT be pinned to far right on wide viewport, right margin was ${metrics.tabsRightMargin}px`
        );
      }
      assert.ok(metrics.tabsCenterDeltaY <= 1.5, `PM tabs must vertically align with title, deltaY=${metrics.tabsCenterDeltaY}`);
      assert.ok(metrics.tabsH <= 28 && metrics.tabsSingleRow && metrics.tabsNotClipped, `PM tabs must stay compact single-row & unclipped: ${JSON.stringify(metrics)}`);
      assert.ok(
        Math.abs(metrics.tabsInsets.top - metrics.tabsInsets.left) <= 0.5 &&
          Math.abs(metrics.tabsInsets.bottom - metrics.tabsInsets.left) <= 0.5 &&
          Math.abs(metrics.tabsInsets.right - metrics.tabsInsets.left) <= 0.5,
        `PM tabs outer card insets must be equal on all 4 sides: ${JSON.stringify(metrics.tabsInsets)}`
      );
      assert.ok(metrics.stripH <= 36, `Notice strip must be <= 36px, got ${metrics.stripH}px`);
      assert.ok(metrics.topChromeH <= 112, `Total top chrome (incl. SSE banner!) must be <= 112px, got ${metrics.topChromeH}px`);
      assert.ok(metrics.chatH >= 680, `Chat reading area must remain spacious (>= 680px in 800px viewport), got ${metrics.chatH}px`);
      assert.equal(metrics.moCount, 1, `Single shared MutationObserver expected in PM view, got ${metrics.moCount}`);
    }

    // 2. Clicking Deliverables capsule opens floating popover WITHOUT pushing chat down; clicking light preview opens sandboxed iframe inside studio!
    const chatTopBefore = await evalJs(`Math.round(document.querySelector('.pm-studio-native-host').getBoundingClientRect().top)`);
    await evalJs(`document.querySelector('[data-pm-capsule="deliverables"]').click()`);
    await new Promise((r) => setTimeout(r, 100));
    const popCheck = await evalJs(`(() => {
      const pop = document.querySelector('[data-pm-notice-popover="deliverables"]');
      const chatTopAfter = Math.round(document.querySelector('.pm-studio-native-host').getBoundingClientRect().top);
      return {
        hasPop: Boolean(pop),
        chatTopAfter,
        hasHintBar: Boolean(pop?.querySelector('.pm-studio-notice-popover-bar')),
        hasHintText: Boolean(pop && (pop.textContent || '').includes('浮层展示'))
      };
    })()`);
    assert.equal(popCheck.hasPop, true, 'Deliverables floating popover must open');
    assert.equal(popCheck.chatTopAfter, chatTopBefore, 'Floating popover MUST NOT push chat layout down');
    assert.equal(popCheck.hasHintBar, false, 'Removed notice-popover-bar must NOT be rendered');
    assert.equal(popCheck.hasHintText, false, 'Removed hint text must NOT be rendered in popover');

    // 2b. Clicking outside the notice popover closes it cleanly
    await evalJs(`document.querySelector('.pm-studio-native-host').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    await new Promise((r) => setTimeout(r, 80));
    const popAfterOutside = await evalJs(`Boolean(document.querySelector('[data-pm-notice-popover]'))`);
    assert.equal(popAfterOutside, false, 'Clicking outside floating popover must close it');

    // Re-open deliverables popover for light preview verification
    await evalJs(`document.querySelector('[data-pm-capsule="deliverables"]').click()`);
    await new Promise((r) => setTimeout(r, 80));

    await evalJs(`document.querySelector('[data-pm-deliverable-preview="true"]').click()`);
    await new Promise((r) => setTimeout(r, 150));
    const previewCheck = await evalJs(`(() => {
      const drawer = document.querySelector('[data-pm-light-preview="true"]');
      const iframe = drawer?.querySelector('iframe[data-pm-preview-kind="html"]');
      return {
        hasDrawer: Boolean(drawer),
        sandbox: iframe?.getAttribute('sandbox'),
        hasSrcDoc: Boolean(iframe && iframe.srcdoc && iframe.srcdoc.includes('In-Studio Sandboxed Preview')),
        sidebarRightCalls: window.__SIDEBAR_RIGHT_OPENED
      };
    })()`);
    assert.equal(previewCheck.hasDrawer, true, 'In-studio light preview drawer must open');
    assert.equal(previewCheck.sandbox, 'allow-scripts', 'HTML preview iframe must be sandboxed');
    assert.equal(previewCheck.hasSrcDoc, true, 'HTML preview must render via srcDoc');
    assert.equal(previewCheck.sidebarRightCalls, 0, 'Light preview must NOT jump out to native sidebarRight');

    await evalJs(`document.querySelector('[data-pm-light-preview-close="true"]').click()`);
    await new Promise((r) => setTimeout(r, 80));

    // 3. Prior segment orange dash on PmTimelineMinimap stays visible with hover preview,
    //    and clicking it does NOT open the removed readonly history drawer (and history capsule has no dead trigger).
    const historyMinimapCheck = await evalJs(`(() => {
      const dash = document.querySelector('[data-pm-minimap-dash="seg-seg-prior-1"]');
      if (!dash) return { hasDash: false };
      dash.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      return {
        hasDash: true,
        tone: dash.getAttribute('data-pm-minimap-tone'),
        isSegmentClass: dash.classList.contains('segment')
      };
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    const historyHoverAndClick = await evalJs(`(() => {
      const popItem = document.querySelector('[data-pm-minimap-item="seg-seg-prior-1"]');
      const dash = document.querySelector('[data-pm-minimap-dash="seg-seg-prior-1"]');
      dash?.click();
      return {
        hasPopItem: Boolean(popItem),
        popText: popItem?.textContent || '',
        drawerOpen: Boolean(document.querySelector('[data-pm-history-drawer="true"]'))
      };
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    const historyDrawerStillClosed = await evalJs(`Boolean(document.querySelector('[data-pm-history-drawer="true"]'))`);
    assert.equal(historyMinimapCheck.hasDash, true, 'Orange prior segment dash must remain visible on minimap');
    assert.equal(historyMinimapCheck.tone, 'segment', 'Prior segment dash must preserve segment tone');
    assert.equal(historyMinimapCheck.isSegmentClass, true, 'Prior segment dash must preserve segment class');
    assert.equal(historyHoverAndClick.hasPopItem, true, 'Hovering orange prior segment dash must show preview item');
    assert.equal(historyHoverAndClick.drawerOpen, false, 'Clicking orange prior segment dash must NOT open removed history drawer');
    assert.equal(historyDrawerStillClosed, false, 'Removed readonly history drawer must remain absent after click');

    // Verify history capsule popover renders summary without dead "查看全文" drawer trigger button
    await evalJs(`document.querySelector('[data-pm-capsule="history"]').click()`);
    await new Promise((r) => setTimeout(r, 80));
    const historyPopoverCheck = await evalJs(`({
      hasDrawer: Boolean(document.querySelector('[data-pm-segment-drawer="true"]')),
      hasDeadTrigger: Boolean(document.querySelector('[data-pm-segment-open-drawer]')),
      hasHistoryModal: Boolean(document.querySelector('[data-pm-history-drawer="true"]'))
    })`);
    assert.equal(historyPopoverCheck.hasDrawer, true, 'History capsule popover summary must still render');
    assert.equal(historyPopoverCheck.hasDeadTrigger, false, 'History capsule popover must NOT render dead trigger button for removed drawer');
    assert.equal(historyPopoverCheck.hasHistoryModal, false, 'Removed readonly history drawer must not exist');
    await evalJs(`document.querySelector('[data-pm-capsule="history"]').click()`);
    await new Promise((r) => setTimeout(r, 80));

    // 4. Structured feedback events: click row -> open session + mark read -> auto-clear;
    //    empty after read -> auto-hide drawer & capsule; clear button -> immediate hide
    await evalJs(`document.querySelector('[data-pm-capsule="feedback"]').click()`);
    await new Promise((r) => setTimeout(r, 80));
    const fbOpen = await evalJs(`(() => {
      const panel = document.querySelector('[data-pm-feedback-panel="true"]');
      const rows = panel ? panel.querySelectorAll('[data-pm-feedback-session]').length : 0;
      return { open: Boolean(panel), rows };
    })()`);
    assert.equal(fbOpen.open, true, 'Structured feedback panel must open from capsule');
    assert.equal(fbOpen.rows, 2, 'Two structured feedback rows expected initially');

    // 4a. Clicking desk-2 feedback row switches to desk-2, closes popover, marks desk-2 read & removes its row
    await evalJs(`document.querySelector('[data-pm-feedback-session="desk-2"]').click()`);
    await new Promise((r) => setTimeout(r, 80));
    const afterRowClick = await evalJs(`({
      target: window.__getTarget(),
      markedRead: window.__MARKED_READ
    })`);
    assert.equal(afterRowClick.target.type, 'task', 'Clicking desk feedback row must switch to task target');
    assert.equal(afterRowClick.target.taskId, 'desk-2', 'Must select desk-2');
    assert.ok(
      afterRowClick.markedRead.some((m) => m.taskId === 'desk-2'),
      'Clicking completed desk feedback row must trigger onMarkTaskRead for desk-2'
    );

    // 4b. Return to PM leader: only qa-1 feedback remains; open drawer, then mark qa-1 read externally -> drawer & capsule auto-hide!
    await evalJs(`window.__setTarget({ type: 'leader', pmId: 'pm-1' })`);
    await new Promise((r) => setTimeout(r, 80));
    await evalJs(`document.querySelector('[data-pm-capsule="feedback"]').click()`);
    await new Promise((r) => setTimeout(r, 80));
    const remainingBeforeRead = await evalJs(`document.querySelectorAll('[data-pm-feedback-session]').length`);
    assert.equal(remainingBeforeRead, 1, 'Only unread qa-1 feedback row should remain');
    await evalJs(`window.__markSessionReadExternal('qa-1')`);
    await new Promise((r) => setTimeout(r, 80));
    const afterAutoEmpty = await evalJs(`({
      hasPopover: Boolean(document.querySelector('[data-pm-notice-popover="feedback"]')),
      hasPanel: Boolean(document.querySelector('[data-pm-feedback-panel="true"]')),
      hasCapsule: Boolean(document.querySelector('[data-pm-capsule="feedback"]'))
    })`);
    assert.equal(afterAutoEmpty.hasPopover, false, 'Feedback popover must auto-close when list empties via read-mark');
    assert.equal(afterAutoEmpty.hasPanel, false, 'Empty feedback panel must not render');
    assert.equal(afterAutoEmpty.hasCapsule, false, 'Empty feedback capsule must auto-hide');

    // 4b-promote. Regression: qa-1 is promoted to a running coding desk (read flag reset to false & removed from readCompletedSessionIds)
    //             even if stale snapshot still carried fb-2, latched event ID + desk role MUST keep fb-2 hidden!
    await evalJs(`window.__simulatePromoteQaAndResetRead('qa-1')`);
    await new Promise((r) => setTimeout(r, 80));
    const afterPromoteReset = await evalJs(`({
      hasPopover: Boolean(document.querySelector('[data-pm-notice-popover="feedback"]')),
      hasCapsule: Boolean(document.querySelector('[data-pm-capsule="feedback"]'))
    })`);
    assert.equal(afterPromoteReset.hasPopover, false, 'Promoted QA with reset read flag must NOT resurrect feedback popover');
    assert.equal(afterPromoteReset.hasCapsule, false, 'Promoted QA with reset read flag must NOT resurrect old qa_done capsule');

    // 4c. Push a fresh feedback event: capsule reappears collapsed (no uninvited auto-open),
    //     then open & click 「清空动态」 -> immediate hide of popover + capsule!
    await evalJs(`window.__pushFeedbackEvent({
      id: 'fb-fresh-3',
      kind: 'desk_done',
      sessionId: 'desk-3',
      title: '新工位',
      summary: '工位「新工位」已完成',
      createdAt: new Date().toISOString()
    })`);
    await new Promise((r) => setTimeout(r, 80));
    const afterFreshPush = await evalJs(`({
      hasCapsule: Boolean(document.querySelector('[data-pm-capsule="feedback"]')),
      hasPopover: Boolean(document.querySelector('[data-pm-notice-popover="feedback"]'))
    })`);
    assert.equal(afterFreshPush.hasCapsule, true, 'Fresh feedback event should show capsule again');
    assert.equal(afterFreshPush.hasPopover, false, 'Feedback popover must stay collapsed after prior auto-close');

    await evalJs(`document.querySelector('[data-pm-capsule="feedback"]').click()`);
    await new Promise((r) => setTimeout(r, 80));
    await evalJs(`document.querySelector('[data-pm-feedback-clear="true"]').click()`);
    await new Promise((r) => setTimeout(r, 80));
    const afterClearBtn = await evalJs(`({
      hasPopover: Boolean(document.querySelector('[data-pm-notice-popover="feedback"]')),
      hasCapsule: Boolean(document.querySelector('[data-pm-capsule="feedback"]')),
      clearCalls: window.__CLEAR_FEEDBACK_CALLS.length
    })`);
    assert.equal(afterClearBtn.hasPopover, false, 'Clicking 「清空动态」 must immediately close feedback popover');
    assert.equal(afterClearBtn.hasCapsule, false, 'Clicking 「清空动态」 must immediately hide feedback capsule');
    assert.ok(afterClearBtn.clearCalls >= 1, 'Clicking 「清空动态」 must invoke onClearFeedbackEvents');

    // 5. Desk & QA views must NOT render horizontal quick-switcher capsule bars, while keeping header & controls intact
    await evalJs(`window.__setTarget({ type: 'task', pmId: 'pm-1', taskId: 'desk-1' })`);
    await new Promise((r) => setTimeout(r, 80));
    const deskState = await evalJs(`({
      hasDeskSwitcher: Boolean(document.querySelector('[data-pm-desk-switcher="true"]')),
      hasTargetSwitcher: Boolean(document.querySelector('.pm-studio-target-switcher')),
      hasHeader: Boolean(document.querySelector('.pm-studio-wb-head')),
      hasBackBtn: Boolean(document.querySelector('button[aria-label="返回 PM"]'))
    })`);
    assert.equal(deskState.hasDeskSwitcher, false, 'Desk view must not render data-pm-desk-switcher bar');
    assert.equal(deskState.hasTargetSwitcher, false, 'Desk view must not render .pm-studio-target-switcher bar');
    assert.equal(deskState.hasHeader, true, 'Desk view must retain workbench header');
    assert.equal(deskState.hasBackBtn, true, 'Desk view must retain back-to-PM button');

    await evalJs(`window.__setTarget({ type: 'qa', pmId: 'pm-1', sessionId: 'qa-1' })`);
    await new Promise((r) => setTimeout(r, 80));
    const qaState = await evalJs(`({
      hasQaSwitcher: Boolean(document.querySelector('[data-pm-qa-switcher="true"]')),
      hasTargetSwitcher: Boolean(document.querySelector('.pm-studio-target-switcher')),
      hasHeader: Boolean(document.querySelector('.pm-studio-wb-head')),
      hasBackBtn: Boolean(document.querySelector('button[aria-label="返回 PM"]'))
    })`);
    assert.equal(qaState.hasQaSwitcher, false, 'QA view must not render data-pm-qa-switcher bar');
    assert.equal(qaState.hasTargetSwitcher, false, 'QA view must not render .pm-studio-target-switcher bar');
    assert.equal(qaState.hasHeader, true, 'QA view must retain workbench header');
    assert.equal(qaState.hasBackBtn, true, 'QA view must retain back-to-PM button');

    // 6. Clean unmount -> zero leaked MutationObservers
    await evalJs(`window.__unmountAll()`);
    await new Promise((r) => setTimeout(r, 80));
    const moAfter = await evalJs(`window.__MO_COUNT`);
    assert.equal(moAfter, 0, `Expected 0 active MutationObservers after unmount, got ${moAfter}`);

    console.log('[PASS] Part 2: Real Chrome E2E verified (top <= 112px, single MO, floating popovers, minimap orange segment no-op, in-studio light preview, no desk/QA quick-switcher bar).');
  } finally {
    try { ws?.close(); } catch {}
    chrome.kill();
    server.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

await runHostUnitTests();
await runBrowserE2E();
console.log('[PASS] All Option B PM Chat Pane redesign tests passed.');
