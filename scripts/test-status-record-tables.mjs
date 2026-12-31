import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STATUS_TABLE_PAGE_SIZE,
  buildPaginationTokens,
  clampPage,
  classifyArchiveReasonTone,
  filterAutoArchiveItems,
  normalizeHistorySegmentRows,
  paginateItems
} from '../dist/client/status-record-table.js';
import { STUDIO_CSS } from '../dist/client/styles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
];

function findBrowser() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function runUnitTests() {
  assert(STATUS_TABLE_PAGE_SIZE === 5, 'Default page size must be 5');

  // clampPage bounds
  assert(clampPage(1, 0) === 1, 'Empty dataset clamps to page 1');
  assert(clampPage(-3, 21) === 1, 'Negative page clamps to page 1');
  assert(clampPage(99, 21) === 5, 'Out-of-range page clamps to totalPages=5 for 21 items');
  assert(clampPage(5, 20) === 4, 'Last page clamps from 5 to 4 after item removal');

  // paginateItems exact slices
  const items21 = Array.from({ length: 21 }, (_, i) => i + 1);
  const p1 = paginateItems(items21, 1);
  assert(p1.page === 1 && p1.totalPages === 5 && p1.startIndex === 0 && p1.items.length === 5, 'Page 1 slice');
  const p5 = paginateItems(items21, 5);
  assert(p5.page === 5 && p5.totalPages === 5 && p5.startIndex === 20 && p5.items.length === 1 && p5.items[0] === 21, 'Page 5 slice');
  const pClamped = paginateItems(items21.slice(0, 20), 5);
  assert(pClamped.page === 4 && pClamped.totalPages === 4 && pClamped.items.length === 5 && pClamped.items[0] === 16, 'Safe clamp on page 5->4');

  // buildPaginationTokens ellipsis rules
  assert(JSON.stringify(buildPaginationTokens(1, 1)) === '[1]', '1 page');
  assert(JSON.stringify(buildPaginationTokens(2, 5)) === '[1,2,3,4,5]', '5 pages no ellipsis');
  assert(JSON.stringify(buildPaginationTokens(1, 8)) === '[1,2,3,4,"ellipsis",8]', '8 pages near start');
  assert(JSON.stringify(buildPaginationTokens(4, 8)) === '[1,"ellipsis",3,4,5,"ellipsis",8]', '8 pages middle');
  assert(JSON.stringify(buildPaginationTokens(8, 8)) === '[1,"ellipsis",5,6,7,8]', '8 pages near end');

  // filterAutoArchiveItems
  const sampleArchive = [
    { sessionId: 's1', title: '修复多轮对话附件转发', reason: '完结超期', kind: 'desk' },
    { sessionId: 's2', title: '[调研] 记忆系统方案', reason: '调研已完结', kind: 'qa' },
    { sessionId: 's3', title: '工作区合并收尾', reason: '使命结束', kind: 'desk' }
  ];
  assert(filterAutoArchiveItems(sampleArchive, '').length === 3, 'Empty query keeps all');
  assert(filterAutoArchiveItems(sampleArchive, '  调研 ').length === 1, 'Filter matches title/reason');
  assert(filterAutoArchiveItems(sampleArchive, '使命结束').length === 1, 'Filter matches reason');
  assert(filterAutoArchiveItems(sampleArchive, 'NOT_FOUND').length === 0, 'Unmatched query returns empty');

  // classifyArchiveReasonTone
  assert(classifyArchiveReasonTone('使命结束') === 'success', '使命结束 -> success');
  assert(classifyArchiveReasonTone('调研已完结') === 'info', '调研已完结 -> info');
  assert(classifyArchiveReasonTone('完结超期') === 'warn', '完结超期 -> warn');
  assert(classifyArchiveReasonTone('空壳') === 'neutral', '空壳 -> neutral');

  // normalizeHistorySegmentRows keeps ALL prior segments (no arbitrary slice(-3))
  const mockLeader = {
    id: 'pm-1',
    name: 'Test',
    short: 'T',
    accent: '#4e8ef7',
    quickQa: null,
    timeline: Array.from({ length: 7 }, (_, i) => ({
      id: `seg-${i + 1}`,
      dateLabel: `12/${20 + i}`,
      title: `分段 ${i + 1}`,
      summary: `摘要 ${i + 1}`,
      createdAt: `2026-12-${20 + i}T09:00:00.000Z`,
      messages: []
    }))
  };
  const fallbackRows = normalizeHistorySegmentRows(mockLeader);
  assert(fallbackRows.length === 6, `Fallback priorSegments must keep all 6 prior segments, got ${fallbackRows.length}`);
  assert(fallbackRows[0].segmentId === 'seg-6', 'Newest sealed segment must come first');
  assert(fallbackRows[0].snapshot === null, 'Segments without a snapshot expose null snapshot facts');

  // CSS semantic tokens & container queries check
  for (const selector of [
    '.pm-studio-tbl-card',
    '.pm-studio-tbl thead th',
    '.pm-studio-tbl-pill.tone-success',
    '.pm-studio-pg-btn.num.active',
    '@container (max-width: 520px)',
    '@container (max-width: 440px)'
  ]) {
    assert(STUDIO_CSS.includes(selector), `STUDIO_CSS missing selector: ${selector}`);
  }

  console.log('[PASS] PART A: Unit tests for pagination, clamping, ellipsis, filtering, tones & normalization.');
}

const MINI_REACT_SOURCE = `
window.React = (() => {
  const Fragment = Symbol('Fragment');
  let roots = [];
  let compStates = new Map();
  let currentComp = null;
  let hookIdx = 0;
  let scheduled = false;

  function scheduleRender() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      for (const root of [...roots]) {
        if (root.mounted) renderRoot(root);
      }
    });
  }

  function depsChanged(prev, next) {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  function useState(initial) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    if (!(idx in state.hooks)) {
      state.hooks[idx] = typeof initial === 'function' ? initial() : initial;
    }
    const setState = (val) => {
      const prev = state.hooks[idx];
      const next = typeof val === 'function' ? val(prev) : val;
      if (Object.is(prev, next)) return;
      state.hooks[idx] = next;
      scheduleRender();
    };
    return [state.hooks[idx], setState];
  }

  function useRef(initial) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    if (!(idx in state.hooks)) state.hooks[idx] = { current: initial };
    return state.hooks[idx];
  }

  function useMemo(fn, deps) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    const prev = state.hooks[idx];
    if (prev && !depsChanged(prev.deps, deps)) return prev.value;
    const value = fn();
    state.hooks[idx] = { value, deps };
    return value;
  }

  function useCallback(fn, deps) {
    return useMemo(() => fn, deps);
  }

  function useEffect(fn, deps) {
    const key = currentComp;
    const idx = hookIdx++;
    const state = compStates.get(key);
    const prev = state.hooks[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      state.pendingEffects.push({ idx, fn, deps, prevCleanup: prev ? prev.cleanup : null });
    }
  }

  function createElement(type, props, ...children) {
    const flat = [];
    const push = (item) => {
      if (item === null || item === undefined || item === false || item === true) return;
      if (Array.isArray(item)) {
        for (const sub of item) push(sub);
      } else {
        flat.push(item);
      }
    };
    push(children);
    return { type, props: props || {}, children: flat };
  }

  function memo(fn) {
    return fn;
  }

  function runEffects(root) {
    for (const key of root.usedKeys) {
      const state = compStates.get(key);
      if (!state || state.pendingEffects.length === 0) continue;
      const list = state.pendingEffects.splice(0);
      for (const eff of list) {
        if (typeof eff.prevCleanup === 'function') {
          try { eff.prevCleanup(); } catch {}
        }
        const cleanup = eff.fn();
        state.hooks[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
      }
    }
  }

  function cleanupUnused(root, nextKeys) {
    for (const key of root.usedKeys) {
      if (nextKeys.has(key)) continue;
      const state = compStates.get(key);
      if (state) {
        for (const h of state.hooks) {
          if (h && typeof h.cleanup === 'function') {
            try { h.cleanup(); } catch {}
          }
        }
        compStates.delete(key);
      }
    }
    root.usedKeys = nextKeys;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function buildDom(vnode, pathKey, nextKeys, inSvg = false) {
    if (vnode === null || vnode === undefined || vnode === false || vnode === true) {
      return document.createTextNode('');
    }
    if (typeof vnode === 'string' || typeof vnode === 'number') {
      return document.createTextNode(String(vnode));
    }
    if (vnode.type === Fragment) {
      const frag = document.createDocumentFragment();
      vnode.children.forEach((child, i) => {
        frag.appendChild(buildDom(child, pathKey + '/f' + i, nextKeys, inSvg));
      });
      return frag;
    }
    if (typeof vnode.type === 'function') {
      const compKey = pathKey + ':' + (vnode.type.name || 'fn') + ':' + (vnode.props.key ?? '');
      nextKeys.add(compKey);
      if (!compStates.has(compKey)) {
        compStates.set(compKey, { hooks: [], pendingEffects: [] });
      }
      const prevComp = currentComp;
      const prevIdx = hookIdx;
      currentComp = compKey;
      hookIdx = 0;
      const rendered = vnode.type({ ...vnode.props, children: vnode.children });
      currentComp = prevComp;
      hookIdx = prevIdx;
      return buildDom(rendered, compKey, nextKeys, inSvg);
    }

    const isSvg = inSvg || vnode.type === 'svg';
    const el = isSvg
      ? document.createElementNS(SVG_NS, vnode.type)
      : document.createElement(vnode.type);

    const props = vnode.props || {};
    for (const [k, v] of Object.entries(props)) {
      if (k === 'key' || k === 'children' || v === undefined || v === null) continue;
      if (k === 'ref') {
        if (typeof v === 'function') v(el);
        else if (typeof v === 'object') v.current = el;
      } else if (k === 'className') {
        el.setAttribute('class', String(v));
      } else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sv !== undefined && sv !== null) el.style[sk] = String(sv);
        }
      } else if (k === 'onChange' && typeof v === 'function' && vnode.type === 'input') {
        el.addEventListener('input', v);
        el.addEventListener('change', v);
      } else if (k.startsWith('on') && typeof v === 'function') {
        const evName = k.slice(2).toLowerCase();
        el.addEventListener(evName, v);
      } else if (k === 'disabled' || k === 'checked' || k === 'readOnly') {
        if (v) el.setAttribute(k, '');
        el[k] = Boolean(v);
      } else if (k === 'value') {
        el.value = String(v);
      } else {
        el.setAttribute(k, String(v));
      }
    }
    vnode.children.forEach((child, i) => {
      el.appendChild(buildDom(child, pathKey + '/' + vnode.type + i, nextKeys, isSvg));
    });
    return el;
  }

  function renderRoot(root) {
    const nextKeys = new Set();
    const dom = buildDom(root.renderFn(), root.id, nextKeys, false);
    root.container.textContent = '';
    root.container.appendChild(dom);
    cleanupUnused(root, nextKeys);
    runEffects(root);
  }

  function mount(container, renderFn, id = 'root') {
    const root = { id, container, renderFn, mounted: true, usedKeys: new Set() };
    roots.push(root);
    renderRoot(root);
    return {
      rerender(nextFn) {
        if (nextFn) root.renderFn = nextFn;
        if (root.mounted) renderRoot(root);
      },
      unmount() {
        root.mounted = false;
        cleanupUnused(root, new Set());
        root.container.textContent = '';
        roots = roots.filter((r) => r !== root);
      }
    };
  }

  return { Fragment, createElement, useState, useRef, useMemo, useCallback, useEffect, memo, mount };
})();
`;

function createCdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          ws.close();
        }
      });
    });
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      }
    });
    ws.addEventListener('error', (err) => reject(err));
  });
}

async function waitForCdpEndpoint(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('Timed out waiting for headless Chromium CDP target');
}

async function runBrowserE2E() {
  const browserBin = findBrowser();
  assert(browserBin, 'No Chrome/Edge executable found for browser E2E');

  const isolatedDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-status-tables-dsh-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-status-tables-chrome-'));
  const screenshotDir = path.join(os.tmpdir(), 'pixel-pm-status-tables-shots');
  fs.mkdirSync(screenshotDir, { recursive: true });
  process.env.DSH_HOME = isolatedDshHome;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/harness.html') {
      const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Project Status Record Tables E2E</title>
<style>
  :root {
    --dsw-font-sans: "Segoe UI", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
    --dsw-focus-ring-width: 2px;
    --dsw-focus-ring-color: #2563eb;
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #f5f7fb;
    --dsw-alias-bg-layer-2: #edf1f7;
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.12);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.18);
    --dsw-alias-label-primary: #111827;
    --dsw-alias-label-secondary: #4b5563;
    --dsw-alias-state-business-primary: #2563eb;
    --dsw-alias-state-success-primary: #059669;
    --dsw-alias-state-warn-primary: #d97706;
    --dsw-alias-state-error-primary: #dc2626;
    --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.06);
    --dsw-alias-interactive-bg-active: rgba(15, 23, 42, 0.12);
  }
  body[data-ds-dark-theme="true"] {
    --dsw-focus-ring-color: #60a5fa;
    --dsw-alias-bg-base: #171717;
    --dsw-alias-bg-layer-1: #1e2028;
    --dsw-alias-bg-layer-2: #242731;
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.1);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.18);
    --dsw-alias-label-primary: #ececec;
    --dsw-alias-label-secondary: #9ca3af;
    --dsw-alias-state-business-primary: #60a5fa;
    --dsw-alias-state-success-primary: #34d399;
    --dsw-alias-state-warn-primary: #fbbf24;
    --dsw-alias-state-error-primary: #f87171;
    --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.07);
    --dsw-alias-interactive-bg-active: rgba(255, 255, 255, 0.14);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--dsw-alias-bg-base);
    color: var(--dsw-alias-label-primary);
    font-family: var(--dsw-font-sans);
  }
  #stage {
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  #controls {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  #wb-host {
    width: 780px;
    height: 900px;
    border: 1px solid var(--dsw-alias-border-l1);
    border-radius: 10px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background: var(--dsw-alias-bg-base);
  }
</style>
<style id="studio-css">${STUDIO_CSS}</style>
</head>
<body data-ds-dark-theme="true">
<div id="stage">
  <div id="controls">
    <button type="button" data-e2e-ws="pm-a">WS A</button>
    <button type="button" data-e2e-ws="pm-b">WS B</button>
  </div>
  <div id="wb-host"></div>
</div>
<script>
${MINI_REACT_SOURCE}
window.__errors = [];
window.addEventListener('error', (e) => window.__errors.push(String(e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => window.__errors.push(String(e.reason)));
</script>
<script type="module">
import { createPmWorkbench } from '/dist/client/components/PmWorkbench.js';

const PmWorkbench = createPmWorkbench(window.React, {
  get: () => undefined,
  services: {},
  request: async () => ({ ok: true })
});

const archiveTitles = [
  '转入工位仅转换不发提示词',
  '[调研] 用户要求：为刚才这次「PM 调度小兄弟实施记忆方案（调研已完结）与超长标题省略验证测试字符串」',
  '用户附 DSHPixelManagerPanel 工作区（已合并）',
  '设计记忆与约定系统方案',
  '修复已读马仔回弹为未读',
  '子 Agent 运行中保持未完成',
  '修复多轮对话附件转发',
  '缩放切换改用非衬线字体',
  '检测输出截断并分批续写',
  '优化虚拟工作室激活样式',
  '修复滚轮到底时跳转条未跟随到底',
  '记忆虚拟工作室界面状态',
  '[调研] 排查打包产物丢失图标映射',
  '工位落座顺序稳定性治理',
  '修复窄屏抽屉工具栏按钮换行',
  '任务标题兜底逻辑补齐',
  '无文本转正静默待命护栏',
  '合并卡片 Git 事实源对账',
  '自动收纳回执持久关闭改造',
  '历史分段提示条可关闭开关',
  '第 21 条末页验证记录（点击恢复后自动回落第 4 页）'
];

const archiveReasons = [
  '完结超期',
  '调研已完结',
  '使命结束',
  '空壳',
  '完结超期',
  '完结超期',
  '使命结束',
  '完结超期',
  '完结超期',
  '完结超期',
  '完结超期',
  '完结超期',
  '调研已完结',
  '使命结束',
  '完结超期',
  '完结超期',
  '使命结束',
  '使命结束',
  '完结超期',
  '完结超期',
  '完结超期'
];

const state = {
  activeWs: 'pm-a',
  restoredSessions: [],
  historyBannerDismissed: true,
  autoArchiveNotice: 'hide',
  leaders: {
    'pm-a': {
      id: 'pm-a',
      workspaceId: 'ws-a',
      archiveId: 'arch-a',
      name: 'DSHPixelManagerPanel',
      short: 'DSH',
      accent: '#4e8ef7',
      quickQa: null,
      pmSessionId: 'session-pm-current',
      pmModelLabel: 'Gemini Pro',
      projectFile: '# Project\\n## 当前主线\\n- 重构项目状态页签中的记录表格与分页器\\n',
      memoryFile: '# Memory\\n',
      autoArchiveDigestDismissedAt: '2026-12-30T10:00:00.000Z',
      pmSessionHistory: [
        { sessionId: 'session-pm-current', title: '当前主线工作流', updatedAt: '2026-12-30T12:00:00.000Z', current: true },
        ...Array.from({ length: 8 }, (_, i) => ({
          sessionId: 'session-pm-old-' + (i + 1),
          title: i === 0
            ? '历史 PM 分段 (e8f211b8) — 存量旧 PM 隐藏会话软归档留痕超长标题测试'
            : '历史工作流阶段 ' + (i + 1),
          updatedAt: '2026-12-' + String(29 - i).padStart(2, '0') + 'T10:00:00.000Z',
          current: false
        }))
      ],
      timeline: [
        ...Array.from({ length: 8 }, (_, i) => ({
          id: 'seg-' + (i + 1),
          pmSessionId: 'session-pm-old-' + (i + 1),
          dateLabel: '12/' + String(29 - i).padStart(2, '0'),
          title: i === 0 ? '历史 PM 分段 (e8f211b8)' : '工作流阶段 ' + (i + 1),
          summary: i === 0
            ? '存量旧 PM 隐藏会话已软归档留痕，可随时只读回看或恢复。'
            : '第 ' + (i + 1) + ' 阶段前文已自动衔接并只读留存，包含完整任务上下文摘要。',
          createdAt: '2026-12-' + String(29 - i).padStart(2, '0') + 'T10:00:00.000Z',
          messages: [],
          ...(i === 5
            ? {
                snapshot: {
                  capturedAt: '2026-12-24T18:42:10.000Z',
                  startedAt: '2026-12-24T14:15:00.000Z',
                  endedAt: '2026-12-24T18:42:00.000Z',
                  sourceSessionId: 'session-pm-old-6',
                  messageCount: 4,
                  originalMessageCount: 16,
                  truncatedCount: 12,
                  byteSize: 274432,
                  byteCap: 524288
                }
              }
            : {})
        })),
        {
          id: 'seg-cur',
          pmSessionId: 'session-pm-current',
          dateLabel: '12/30',
          title: '当前段',
          summary: '当前活跃段',
          createdAt: '2026-12-30T12:00:00.000Z',
          messages: []
        }
      ],
      recentAutoArchivedItems: archiveTitles.map((title, idx) => ({
        sessionId: 'session-arc-' + String(idx + 1).padStart(2, '0'),
        title,
        reason: archiveReasons[idx],
        kind: archiveReasons[idx] === '调研已完结' ? 'qa' : 'desk'
      }))
    },
    'pm-b': {
      id: 'pm-b',
      workspaceId: 'ws-b',
      archiveId: 'arch-b',
      name: 'CompactWorkspace',
      short: 'CW',
      accent: '#34d399',
      quickQa: null,
      pmSessionId: 'session-b-cur',
      pmModelLabel: 'Claude',
      projectFile: '# Project B\\n',
      memoryFile: '# Memory B\\n',
      timeline: [
        {
          id: 'b-seg-1',
          dateLabel: '12/28',
          title: '初始化架构调研',
          summary: '仅只读留存，无独立旧会话 ID。',
          createdAt: '2026-12-28T09:00:00.000Z',
          messages: []
        },
        {
          id: 'b-seg-2',
          dateLabel: '12/29',
          title: '模块拆分方案',
          summary: '前文已自动衔接并只读留存。',
          createdAt: '2026-12-29T09:00:00.000Z',
          messages: []
        },
        {
          id: 'b-seg-cur',
          dateLabel: '12/30',
          title: '当前工作流',
          summary: '当前段',
          createdAt: '2026-12-30T09:00:00.000Z',
          messages: []
        }
      ],
      recentAutoArchivedItems: [
        { sessionId: 'b-arc-1', title: 'B 项目已完成任务 1', reason: '使命结束', kind: 'desk' },
        { sessionId: 'b-arc-2', title: 'B 项目调研问题 2', reason: '调研已完结', kind: 'qa' },
        { sessionId: 'b-arc-3', title: 'B 项目超期任务 3', reason: '完结超期', kind: 'desk' }
      ]
    }
  }
};

window.__e2eState = state;
window.__restoreDelayMs = 80;
window.fetch = (url) => {
  if (String(url).includes('/history/segment-snapshot')) {
    const segId = new URL(String(url), 'http://localhost').searchParams.get('segId');
    const snapshot = segId === 'seg-6'
      ? {
          schemaVersion: 1,
          segId,
          sourceSessionId: 'session-pm-old-6',
          rolloverReason: '收工 5 小时后台轻装衔接',
          snapshotCreatedAt: '2026-12-24T18:42:10.000Z',
          originalMessageCount: 16,
          messageCount: 4,
          truncatedCount: 12,
          byteSize: 274432,
          byteCap: 524288,
          messages: [
            { id: 'm1', role: 'user', text: '今天重点把 worktree 自动合并前的校验卡死，别再出现脏工作区误合并的情况。', ts: '2026-12-24T14:16:18.000Z' },
            { id: 'm2', role: 'pm', text: '摸清了当前缺口：\\n1. test-merge-policy-and-isolation 已覆盖分支命名隔离，但未校验未跟踪临时文件；\\n2. 合并卡片按钮在主工作区存在未暂存修改时仍允许点击；\\n3. 归档回执写入未在冲突回滚后清理残留标记。', ts: '2026-12-24T14:17:04.000Z' },
            { id: 'm3', role: 'user', text: '注意 UI 文案里别放 Emoji，统一走咱们现有的 Crisp SVG 图标。', ts: '2026-12-24T14:28:40.000Z' },
            { id: 'm4', role: 'pm', text: '收到，已同步给 UI 子任务：禁用态 tooltip 精简为「主工作区有未提交变更，请先提交或暂存后再合并」。', ts: '2026-12-24T14:29:12.000Z' }
          ]
        }
      : null;
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, snapshot }) });
  }
  return Promise.reject(new Error('offline test harness'));
};

const wbHost = document.getElementById('wb-host');
let mounted = null;

function render() {
  const leader = state.leaders[state.activeWs];
  const el = () => window.React.createElement(PmWorkbench, {
    leader,
    tasks: [],
    activeTarget: { type: 'leader', pmId: leader.id },
    globalPreferences: {
      isolation: 'worktree',
      mergePolicy: 'confirm',
      contextPolicy: 'auto',
      archivePolicy: 'rounds',
      deskIdleOffMinutes: 20,
      workRoundGapHours: 5,
      roundSweepGraceMinutes: 30,
      autoArchiveDigestNotice: state.autoArchiveNotice
    },
    unboundArchives: [],
    busy: false,
    statusMessage: null,
    historySegmentBannerDismissed: state.historyBannerDismissed,
    onSetHistorySegmentBannerDismissed: (d) => {
      state.historyBannerDismissed = d;
      render();
    },
    onSelectTarget: () => {},
    onOpenNativeSession: () => {},
    onRecoverPmSession: () => {},
    onRecoverQaSession: () => {},
    onCloseQuickQa: () => {},
    onPromoteQuickQa: () => {},
    onSaveManagedFile: () => {},
    onClearMemory: () => {},
    onAddPendingNote: () => {},
    onChangePendingTarget: () => {},
    onCommitPendingNote: () => {},
    onDismissPendingNote: () => {},
    onAddRepoSource: () => {},
    onRemoveRepoSource: () => {},
    onRebindArchive: () => {},
    onMergeBranch: () => {},
    onKeepBranch: () => {},
    onResolveConflictBranch: () => {},
    onMarkTaskRead: () => {},
    onRetryTask: () => {},
    onRestoreArchivedSession: async (pmId, sessionId) => {
      await new Promise((r) => setTimeout(r, window.__restoreDelayMs));
      state.restoredSessions.push({ pmId, sessionId });
      const targetLeader = state.leaders[pmId];
      targetLeader.recentAutoArchivedItems = targetLeader.recentAutoArchivedItems.filter(
        (it) => it.sessionId !== sessionId
      );
      render();
      return { ok: true };
    },
    onSetAutoArchiveDigestNotice: async (notice) => {
      state.autoArchiveNotice = notice;
      if (notice === 'show') {
        state.leaders['pm-a'].autoArchiveDigestDismissedAt = null;
      }
      render();
      return { ok: true };
    }
  });
  if (!mounted) {
    mounted = window.React.mount(wbHost, el, 'wb');
  } else {
    mounted.rerender(el);
  }
}

document.querySelectorAll('[data-e2e-ws]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.activeWs = btn.getAttribute('data-e2e-ws');
    render();
  });
});

window.__setViewportAndTheme = ({ theme, width, height }) => {
  if (theme === 'dark') {
    document.body.setAttribute('data-ds-dark-theme', 'true');
  } else {
    document.body.removeAttribute('data-ds-dark-theme');
  }
  wbHost.style.width = width + 'px';
  wbHost.style.height = height + 'px';
};

window.__resetDismissedBanners = () => {
  state.historyBannerDismissed = true;
  state.autoArchiveNotice = 'hide';
  state.leaders['pm-a'].autoArchiveDigestDismissedAt = '2026-12-30T10:00:00.000Z';
  render();
};

render();
window.__ready = true;
</script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (reqUrl.pathname.startsWith('/dist/')) {
      const filePath = path.resolve(ROOT, reqUrl.pathname.slice(1));
      if (filePath.startsWith(path.resolve(ROOT, 'dist')) && fs.existsSync(filePath)) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(filePath));
        return;
      }
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: httpPort } = server.address();
  const cdpPort = 19222 + Math.floor(Math.random() * 5000);

  const chrome = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1280,1040',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let cdp = null;
  try {
    const wsUrl = await waitForCdpEndpoint(cdpPort);
    cdp = await createCdpClient(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/harness.html` });

    const evalJs = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      });
      if (res.exceptionDetails) {
        throw new Error(`Browser eval failed: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value;
    };

    const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (expr, label, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await evalJs(expr)) return;
        await tick(40);
      }
      const errs = await evalJs('window.__errors || []').catch(() => []);
      throw new Error(`Timed out waiting for: ${label} (errors=${JSON.stringify(errs)})`);
    };

    await waitFor('Boolean(window.__ready)', 'harness ready');

    // 1. Switch to 「项目状态」 & expand both record tables
    await evalJs(`Array.from(document.querySelectorAll('.pm-studio-tab')).find((b) => b.textContent === '项目状态')?.click()`);
    await waitFor(`Boolean(document.querySelector('[data-pm-history-fold="true"]'))`, 'history section');
    await evalJs(`document.querySelector('[data-pm-history-fold="true"] .pm-studio-sec-hd')?.click()`);
    await evalJs(`document.querySelector('[data-pm-auto-archive-history="true"] .pm-studio-sec-hd')?.click()`);
    await waitFor(`Boolean(document.querySelector('[data-pm-history-table="true"]'))`, 'history table');
    await waitFor(`Boolean(document.querySelector('[data-pm-archive-table="true"]'))`, 'archive table');

    // Verify default 5 items per page + columns + ellipsis + zero Emoji
    const initialCheck = await evalJs(`(() => {
      const hRows = document.querySelectorAll('[data-pm-history-table="true"] tbody tr');
      const aRows = document.querySelectorAll('[data-pm-archive-table="true"] tbody tr');
      const hHeaders = [...document.querySelectorAll('[data-pm-history-table="true"] thead th')].map((th) => th.textContent.trim());
      const aHeaders = [...document.querySelectorAll('[data-pm-archive-table="true"] thead th')].map((th) => th.textContent.trim());
      const hInfo = document.querySelector('[data-pm-history-page-info="true"]')?.textContent?.trim();
      const aInfo = document.querySelector('[data-pm-archive-page-info="true"]')?.textContent?.trim();
      const longTitleCell = document.querySelector('[data-pm-history-archived-item="session-arc-02"] .pm-studio-tbl-cell-primary');
      const tones = [...document.querySelectorAll('[data-pm-archive-reason-pill]')].map((el) => el.getAttribute('data-pm-archive-reason-pill'));
      const combinedText = (document.querySelector('[data-pm-history-fold="true"]')?.textContent || '') +
        (document.querySelector('[data-pm-auto-archive-history="true"]')?.textContent || '');
      const hasEmoji = /\\p{Extended_Pictographic}/u.test(combinedText);
      return {
        hCount: hRows.length,
        aCount: aRows.length,
        hHeaders,
        aHeaders,
        hInfo,
        aInfo,
        longTitleFull: longTitleCell?.getAttribute('title') || '',
        longTitleEllipsized: Boolean(longTitleCell && longTitleCell.scrollWidth > longTitleCell.clientWidth),
        tones,
        hasEmoji
      };
    })()`);

    assert(initialCheck.hCount === 5, `History table must render 5 rows on page 1, got ${initialCheck.hCount}`);
    assert(initialCheck.aCount === 5, `Archive table must render 5 rows on page 1, got ${initialCheck.aCount}`);
    assert(JSON.stringify(initialCheck.hHeaders) === JSON.stringify(['序号', '时段 · 标题', '摘要说明', '操作']), `Unexpected history headers: ${JSON.stringify(initialCheck.hHeaders)}`);
    assert(JSON.stringify(initialCheck.aHeaders) === JSON.stringify(['序号', '会话标题', '归档原因', '操作']), `Unexpected archive headers: ${JSON.stringify(initialCheck.aHeaders)}`);
    assert(initialCheck.hInfo === '共 8 条 · 第 1 / 2 页', `Unexpected history page info: ${initialCheck.hInfo}`);
    assert(initialCheck.aInfo === '共 21 条 · 第 1 / 5 页', `Unexpected archive page info: ${initialCheck.aInfo}`);
    assert(initialCheck.longTitleFull.includes('超长标题省略验证'), 'Long title must preserve full title attribute');
    assert(initialCheck.longTitleEllipsized, 'Long title must truncate with ellipsis');
    assert(
      initialCheck.tones.includes('warn') && initialCheck.tones.includes('info') && initialCheck.tones.includes('success') && initialCheck.tones.includes('neutral'),
      `Archive reason pills must include all 4 semantic tones on page 1, got ${JSON.stringify(initialCheck.tones)}`
    );
    assert(!initialCheck.hasEmoji, 'Record tables must contain zero Emoji');

    // 2. Capture 4 visual verification screenshots BEFORE mutating items (Dark/Light x Wide/Narrow) + check geometry & contrast!
    const matrix = [
      { name: 'dark-wide', theme: 'dark', width: 780, height: 920 },
      { name: 'light-wide', theme: 'light', width: 780, height: 920 },
      { name: 'dark-narrow-420', theme: 'dark', width: 420, height: 960 },
      { name: 'light-narrow-420', theme: 'light', width: 420, height: 960 },
      { name: 'dark-narrow-560', theme: 'dark', width: 560, height: 940 }
    ];

    const savedScreenshots = [];

    for (const cfg of matrix) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: Math.max(900, cfg.width + 80),
        height: cfg.height + 80,
        deviceScaleFactor: 1,
        mobile: false
      });
      await evalJs(`window.__setViewportAndTheme(${JSON.stringify(cfg)})`);
      // Scroll to show both tables cleanly in viewport
      await evalJs(`(() => {
        const board = document.querySelector('.pm-studio-board');
        const hist = document.querySelector('[data-pm-history-fold="true"]');
        if (board && hist) {
          board.scrollTop = Math.max(0, hist.offsetTop - 14);
        }
      })()`);
      await tick(180);

      const metrics = await evalJs(`(() => {
        const probeCanvas = document.createElement('canvas');
        probeCanvas.width = 1;
        probeCanvas.height = 1;
        const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
        function parseRgb(str) {
          if (!str || str === 'transparent' || str === 'rgba(0, 0, 0, 0)') return { r: 0, g: 0, b: 0, a: 0 };
          probeCtx.clearRect(0, 0, 1, 1);
          probeCtx.fillStyle = 'rgba(0, 0, 0, 0)';
          probeCtx.fillStyle = str;
          probeCtx.fillRect(0, 0, 1, 1);
          const d = probeCtx.getImageData(0, 0, 1, 1).data;
          return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
        }
        function blend(fg, bg) {
          const a = fg.a;
          return {
            r: Math.round(fg.r * a + bg.r * (1 - a)),
            g: Math.round(fg.g * a + bg.g * (1 - a)),
            b: Math.round(fg.b * a + bg.b * (1 - a)),
            a: 1
          };
        }
        function effectiveBg(el) {
          const stack = [];
          let cur = el;
          while (cur && cur.nodeType === 1) {
            const bg = parseRgb(getComputedStyle(cur).backgroundColor);
            if (bg && bg.a > 0) stack.push(bg);
            cur = cur.parentElement;
          }
          let out = { r: 255, g: 255, b: 255, a: 1 };
          for (let i = stack.length - 1; i >= 0; i -= 1) {
            out = blend(stack[i], out);
          }
          return out;
        }
        function relLum(c) {
          const s = [c.r, c.g, c.b].map((v) => {
            const n = v / 255;
            return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
        }
        function contrast(el) {
          const fg = parseRgb(getComputedStyle(el).color);
          const bg = effectiveBg(el);
          const fgBlended = blend(fg, bg);
          const l1 = relLum(fgBlended);
          const l2 = relLum(bg);
          return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
        }

        const boardInner = document.querySelector('.pm-studio-board-inner');
        const cards = [...document.querySelectorAll('.pm-studio-tbl-card')];
        const overflows = [];
        const wrappedButtons = [];
        for (const card of cards) {
          const cardRect = card.getBoundingClientRect();
          const tbl = card.querySelector('table');
          if (tbl && tbl.scrollWidth > card.clientWidth + 1) {
            overflows.push({ kind: 'table', scrollWidth: tbl.scrollWidth, clientWidth: card.clientWidth });
          }
          if (card.scrollWidth > boardInner.clientWidth + 2) {
            overflows.push({ kind: 'card', scrollWidth: card.scrollWidth, boardWidth: boardInner.clientWidth });
          }
          for (const th of card.querySelectorAll('thead th')) {
            if (th.scrollWidth > th.clientWidth + 1) {
              overflows.push({ kind: 'th-clipped', text: th.textContent.trim(), scrollWidth: th.scrollWidth, clientWidth: th.clientWidth });
            }
          }
          for (const btn of card.querySelectorAll('.pm-studio-tbl-act-btn, .pm-studio-pg-btn')) {
            const r = btn.getBoundingClientRect();
            if (r.height > 31) wrappedButtons.push({ text: btn.textContent.trim(), height: r.height });
            if (r.right > cardRect.right + 1.5) overflows.push({ kind: 'btn-right', text: btn.textContent.trim(), right: r.right, cardRight: cardRect.right });
          }
        }

        const primaryCell = document.querySelector('[data-pm-archive-table="true"] .pm-studio-tbl-cell-primary');
        const thCell = document.querySelector('[data-pm-archive-table="true"] thead th');
        const activePg = document.querySelector('[data-pm-archive-pagination="true"] .pm-studio-pg-btn.num.active');
        const actBtn = document.querySelector('[data-pm-archive-table="true"] .pm-studio-tbl-act-btn');
        const pills = [...document.querySelectorAll('[data-pm-archive-reason-pill]')];
        const pillContrasts = pills.map((p) => ({
          tone: p.getAttribute('data-pm-archive-reason-pill'),
          ratio: contrast(p)
        }));

        return {
          overflows,
          wrappedButtons,
          activePgDebug: {
            bg: getComputedStyle(activePg).backgroundColor,
            fg: getComputedStyle(activePg).color
          },
          contrasts: {
            primaryCell: contrast(primaryCell),
            thCell: contrast(thCell),
            activePg: contrast(activePg),
            actBtn: contrast(actBtn),
            pillContrasts
          }
        };
      })()`);

      assert(metrics.overflows.length === 0, `[${cfg.name}] Horizontal overflow detected: ${JSON.stringify(metrics.overflows)}`);
      assert(metrics.wrappedButtons.length === 0, `[${cfg.name}] Action/pager button wrapped: ${JSON.stringify(metrics.wrappedButtons)}`);
      assert(metrics.contrasts.primaryCell >= 4.5, `[${cfg.name}] Primary cell contrast < 4.5: ${metrics.contrasts.primaryCell}`);
      assert(metrics.contrasts.thCell >= 4.5, `[${cfg.name}] Header cell contrast < 4.5: ${metrics.contrasts.thCell}`);
      assert(metrics.contrasts.activePg >= 4.5, `[${cfg.name}] Active page button contrast < 4.5: ${metrics.contrasts.activePg} debug=${JSON.stringify(metrics.activePgDebug)}`);
      assert(metrics.contrasts.actBtn >= 4.5, `[${cfg.name}] Action button contrast < 4.5: ${metrics.contrasts.actBtn}`);
      for (const pc of metrics.contrasts.pillContrasts) {
        assert(pc.ratio >= 4.5, `[${cfg.name}] Pill (${pc.tone}) contrast < 4.5: ${pc.ratio}`);
      }

      if (cfg.name !== 'dark-narrow-560') {
        const clip = await evalJs(`(() => {
          const r = document.getElementById('wb-host').getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 };
        })()`);
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip });
        const outPath = path.join(screenshotDir, `status-tables-${cfg.name}.png`);
        fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
        savedScreenshots.push(outPath);
      }
      console.log(`[PASS] Visual geometry & WCAG AA contrast verified for ${cfg.name}:`, JSON.stringify(metrics.contrasts));
    }

    // Reset to wide dark for interaction E2E tests
    await evalJs(`window.__setViewportAndTheme({ theme: 'dark', width: 780, height: 920 })`);
    await tick(60);

    // 3. History table page 2 + unified 回看此段 entry opens the static snapshot drawer
    await evalJs(`document.querySelector('[data-pm-history-page="2"]')?.click()`);
    await waitFor(`document.querySelector('[data-pm-history-page-info="true"]')?.textContent === '共 8 条 · 第 2 / 2 页'`, 'history page 2');
    const hPage2Count = await evalJs(`document.querySelectorAll('[data-pm-history-table="true"] tbody tr').length`);
    assert(hPage2Count === 3, `History page 2 must render 3 rows, got ${hPage2Count}`);
    const actionCells = await evalJs(`(() => {
      const rows = [...document.querySelectorAll('[data-pm-history-table="true"] tbody tr')];
      return {
        buttons: rows.map((row) => row.querySelectorAll('td.col-action button').length),
        labels: rows.map((row) => row.querySelector('td.col-action')?.textContent?.trim()),
        hasReadonlyPill: Boolean(document.querySelector('[data-pm-history-table="true"] .pm-studio-tbl-pill'))
      };
    })()`);
    assert(
      actionCells.buttons.every((n) => n === 1) && actionCells.labels.every((l) => l === '回看此段'),
      `Every history row must expose exactly one 回看此段 button: ${JSON.stringify(actionCells)}`
    );
    assert(!actionCells.hasReadonlyPill, 'The 只读留存 pill must be gone');
    const captureDrawer = async (name) => {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const outPath = path.join(screenshotDir, `status-tables-${name}.png`);
      fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      savedScreenshots.push(outPath);
    };
    await evalJs(`document.querySelector('[data-pm-history-review="seg-6"]')?.click()`);
    await waitFor(`Boolean(document.querySelector('[data-pm-snapshot-drawer="true"]'))`, 'snapshot drawer');
    await waitFor(`document.querySelectorAll('[data-pm-snapshot-msg]').length === 4`, 'snapshot drawer messages');
    assert(
      (await evalJs(`document.querySelector('[data-pm-snapshot-details-toggle="true"]')?.getAttribute('aria-expanded')`)) === 'false',
      'Snapshot details must stay collapsed by default'
    );
    await tick(320);
    await captureDrawer('drawer-snapshot');
    await evalJs(`document.querySelector('[data-pm-snapshot-details-toggle="true"]')?.click()`);
    await waitFor(`Boolean(document.querySelector('[data-pm-snapshot-details="true"]'))`, 'snapshot details expanded');
    const detailsText = await evalJs(`document.querySelector('[data-pm-snapshot-details="true"]')?.textContent`);
    assert(detailsText.includes('截断 12 条 / 原 16 条'), `Details must report truncated count, got ${detailsText}`);
    await evalJs(`document.querySelector('[data-pm-snapshot-close="true"]')?.click()`);
    await waitFor(`!document.querySelector('[data-pm-snapshot-drawer="true"]')`, 'snapshot drawer closed');
    await evalJs(`document.querySelector('[data-pm-history-review="seg-7"]')?.click()`);
    await waitFor(`Boolean(document.querySelector('[data-pm-snapshot-empty="true"]'))`, 'snapshot drawer empty state');
    await tick(320);
    await captureDrawer('drawer-empty');
    await evalJs(`document.querySelector('[data-pm-snapshot-close="true"]')?.click()`);
    await waitFor(`!document.querySelector('[data-pm-snapshot-drawer="true"]')`, 'snapshot drawer closed');

    // 4. Archive table pagination to last page (page 5) -> restore sole item -> automatic clamp to page 4/4!
    await evalJs(`document.querySelector('[data-pm-archive-page="5"]')?.click()`);
    await waitFor(`document.querySelector('[data-pm-archive-page-info="true"]')?.textContent === '共 21 条 · 第 5 / 5 页'`, 'archive page 5');
    const p5Rows = await evalJs(`document.querySelectorAll('[data-pm-archive-table="true"] tbody tr').length`);
    assert(p5Rows === 1, `Archive page 5 must render 1 row (#21), got ${p5Rows}`);

    // Click restore on #21 and verify loading state then safe clamp to page 4/4 with 5 rows
    await evalJs(`document.querySelector('[data-pm-history-restore-archived="session-arc-21"]')?.click()`);
    await waitFor(
      `document.querySelector('[data-pm-history-restore-archived="session-arc-21"]')?.textContent?.includes('恢复中')`,
      'restoring loading state on button'
    );
    await waitFor(
      `document.querySelector('[data-pm-archive-page-info="true"]')?.textContent === '共 20 条 · 第 4 / 4 页'`,
      'archive page safely clamped to 4/4 after last-page restore'
    );
    const clampedRows = await evalJs(`document.querySelectorAll('[data-pm-archive-table="true"] tbody tr').length`);
    assert(clampedRows === 5, `After clamp to page 4/4, must render 5 rows without blank page, got ${clampedRows}`);

    // 5. Keyword search + empty state + reset
    await evalJs(`(() => {
      const input = document.querySelector('[data-pm-archive-search="true"]');
      input.value = '调研';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(
      `document.querySelector('[data-pm-archive-page-info="true"]')?.textContent === '筛选 2 / 20 条 · 第 1 / 1 页'`,
      'filtered search result'
    );
    await evalJs(`(() => {
      const input = document.querySelector('[data-pm-archive-search="true"]');
      input.value = '不存在的关键词XYZ';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(`Boolean(document.querySelector('.pm-studio-tbl-empty-row'))`, 'empty search row');
    await evalJs(`document.querySelector('[data-pm-archive-search-reset="true"]')?.click()`);
    await waitFor(
      `document.querySelector('[data-pm-archive-page-info="true"]')?.textContent === '共 20 条 · 第 1 / 4 页'`,
      'reset search restores full list on page 1'
    );

    // 6. Navigate to Page 3, switch workspace to pm-b (only 3 archive items & 2 readonly timeline rows) -> safe page reset to 1/1!
    await evalJs(`document.querySelector('[data-pm-archive-page="3"]')?.click()`);
    await waitFor(`document.querySelector('[data-pm-archive-page-info="true"]')?.textContent === '共 20 条 · 第 3 / 4 页'`, 'archive page 3');
    await evalJs(`document.querySelector('[data-e2e-ws="pm-b"]')?.click()`);
    await waitFor(
      `document.querySelector('[data-pm-archive-page-info="true"]')?.textContent === '共 3 条 · 第 1 / 1 页'`,
      'workspace switch resets archive page to 1/1'
    );
    const wsBCheck = await evalJs(`(() => ({
      hInfo: document.querySelector('[data-pm-history-page-info="true"]')?.textContent,
      reviewButtons: document.querySelectorAll('[data-pm-history-table="true"] td.col-action button').length,
      tags: [...document.querySelectorAll('[data-pm-history-table="true"] [data-pm-history-tag]')].map((el) => el.textContent.trim()),
      aRows: document.querySelectorAll('[data-pm-archive-table="true"] tbody tr').length
    }))()`);
    assert(wsBCheck.hInfo === '共 2 条 · 第 1 / 1 页', `WS B history info mismatch: ${wsBCheck.hInfo}`);
    assert(wsBCheck.reviewButtons === 2, `WS B rows must each expose 回看此段, got ${wsBCheck.reviewButtons}`);
    assert(
      JSON.stringify(wsBCheck.tags) === JSON.stringify(['无快照 · 仅摘要', '无快照 · 仅摘要']),
      `WS B rows without snapshot must show 无快照 · 仅摘要, got ${JSON.stringify(wsBCheck.tags)}`
    );
    assert(wsBCheck.aRows === 3, `WS B should render 3 archive rows, got ${wsBCheck.aRows}`);

    // 7. Switch back to pm-a and test footer restore bars
    await evalJs(`document.querySelector('[data-e2e-ws="pm-a"]')?.click()`);
    await waitFor(`Boolean(document.querySelector('[data-pm-segment-restore="true"]'))`, 'history footer restore bar');
    await waitFor(`Boolean(document.querySelector('[data-pm-auto-archive-enable-notice="true"]'))`, 'archive footer restore bar');
    const enableLabel = await evalJs(`document.querySelector('[data-pm-auto-archive-enable-notice="true"]')?.textContent?.trim()`);
    assert(enableLabel === '重新显示回执', `Expected 重新显示回执 button, got ${enableLabel}`);
    await evalJs(`document.querySelector('[data-pm-segment-restore="true"]')?.click()`);
    await waitFor(`!document.querySelector('[data-pm-segment-restore-row="true"]')`, 'history footer restore bar dismissed');
    await evalJs(`document.querySelector('[data-pm-auto-archive-enable-notice="true"]')?.click()`);
    await waitFor(`!document.querySelector('[data-pm-auto-archive-restore-row="true"]')`, 'archive footer restore bar dismissed');

    const errors = await evalJs(`window.__errors`);
    assert(errors.length === 0, `Unexpected browser runtime errors: ${JSON.stringify(errors)}`);

    console.log('[PASS] PART B: Real headless Chromium E2E verified (pagination, last-page restore clamp, search/reset, workspace switch, dark/light x wide/narrow, WCAG AA contrast >= 4.5:1).');
    console.log('[SCREENSHOTS]', JSON.stringify(savedScreenshots));
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    try { chrome.kill(); } catch {}
    await new Promise((r) => server.close(r));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(isolatedDshHome, { recursive: true, force: true }); } catch {}
  }
}

runUnitTests();
await runBrowserE2E();
console.log('[DONE] Status record tables regression suite passed.');
