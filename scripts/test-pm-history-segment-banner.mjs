import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StudioUiStateSchema, assertValidContract } from '../dist/index.js';
import {
  DEFAULT_STUDIO_UI_STATE,
  LEGACY_DRAWER_HEIGHT_STORAGE_KEY,
  STUDIO_UI_STATE_STORAGE_KEY,
  loadStudioUiState,
  saveStudioUiState,
  setPmHistorySegmentBannerDismissed
} from '../dist/client/studio-ui-state.js';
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

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  const writes = [];
  return {
    map,
    writes,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      writes.push([key, value]);
      map.set(key, String(value));
    }
  };
}

function runUnitTests() {
  // 1. Backward-compatible TypeBox schema validation
  assertValidContract(
    StudioUiStateSchema,
    { version: 1, pixelScale: 1.75, drawerExpanded: false, drawerExpandedHeight: 250 },
    'legacy-studio-ui-state'
  );
  assertValidContract(StudioUiStateSchema, DEFAULT_STUDIO_UI_STATE, 'default-studio-ui-state');
  assertValidContract(
    StudioUiStateSchema,
    {
      version: 1,
      pixelScale: 2.15,
      drawerExpanded: true,
      drawerExpandedHeight: 320,
      pmHistorySegmentBannerDismissed: true
    },
    'dismissed-studio-ui-state'
  );
  assert(
    DEFAULT_STUDIO_UI_STATE.pmHistorySegmentBannerDismissed === false,
    'Default pmHistorySegmentBannerDismissed must be false'
  );

  // 2. Empty storage defaults to false with zero writes
  const empty = createMemoryStorage();
  const initial = loadStudioUiState(empty);
  assert(initial.pmHistorySegmentBannerDismissed === false, 'Empty storage must default banner dismissed to false');
  assert(empty.writes.length === 0, 'Reading empty storage must perform zero writes');

  // 3. Dismissing persists only to unified key and preserves other fields + legacy key
  const existing = createMemoryStorage({
    [STUDIO_UI_STATE_STORAGE_KEY]: JSON.stringify({
      version: 1,
      pixelScale: 2.15,
      drawerExpanded: true,
      drawerExpandedHeight: 340
    }),
    [LEGACY_DRAWER_HEIGHT_STORAGE_KEY]: '340'
  });
  const dismissed = setPmHistorySegmentBannerDismissed(true, { storage: existing });
  assert(dismissed.pmHistorySegmentBannerDismissed === true, 'Dismiss must return true');
  assert(
    dismissed.pixelScale === 2.15 && dismissed.drawerExpanded === true && dismissed.drawerExpandedHeight === 340,
    'Dismiss must preserve existing scale and drawer preferences'
  );
  assert(
    existing.writes.length === 1 && existing.writes[0][0] === STUDIO_UI_STATE_STORAGE_KEY,
    'Dismiss must only write unified key without touching legacy drawer height key'
  );
  assert(loadStudioUiState(existing).pmHistorySegmentBannerDismissed === true, 'Reloaded state must stay dismissed');

  // 4. Re-enabling persists false cleanly
  const restored = setPmHistorySegmentBannerDismissed(false, { storage: existing });
  assert(restored.pmHistorySegmentBannerDismissed === false, 'Re-enable must return false');
  assert(loadStudioUiState(existing).pmHistorySegmentBannerDismissed === false, 'Reloaded state must stay visible');

  // 5. Corrupt non-boolean field safely falls back to false while keeping valid fields
  const corrupt = createMemoryStorage({
    [STUDIO_UI_STATE_STORAGE_KEY]: JSON.stringify({
      version: 1,
      pixelScale: 1.45,
      drawerExpanded: true,
      drawerExpandedHeight: 280,
      pmHistorySegmentBannerDismissed: 'yes'
    })
  });
  const parsedCorrupt = loadStudioUiState(corrupt);
  assert(
    parsedCorrupt.pmHistorySegmentBannerDismissed === false && parsedCorrupt.pixelScale === 1.45,
    `Non-boolean dismissed field must safely fall back to false, got ${JSON.stringify(parsedCorrupt)}`
  );

  // 6. saveStudioUiState round-trips pmHistorySegmentBannerDismissed
  const rt = createMemoryStorage();
  saveStudioUiState(
    {
      version: 1,
      pixelScale: 1.75,
      drawerExpanded: false,
      drawerExpandedHeight: 250,
      pmHistorySegmentBannerDismissed: true
    },
    { storage: rt, syncLegacyDrawerHeight: false }
  );
  assert(loadStudioUiState(rt).pmHistorySegmentBannerDismissed === true, 'saveStudioUiState must preserve dismissed');

  // 7. CSS checks: theme tokens, hover/active/focus-visible, no hardcoded hex-only light/dark failure
  for (const selector of [
    '.pm-studio-seg-divider-bar',
    '.pm-studio-seg-divider-btn',
    '.pm-studio-seg-divider-btn:focus-visible',
    '.pm-studio-seg-divider-close',
    '.pm-studio-seg-divider-close:hover',
    '.pm-studio-seg-divider-close:active',
    '.pm-studio-seg-divider-close:focus-visible',
    '.pm-studio-seg-drawer'
  ]) {
    assert(STUDIO_CSS.includes(selector), `STUDIO_CSS missing required selector: ${selector}`);
  }
  const barRule = STUDIO_CSS.match(/\.pm-studio-seg-divider-bar\s*\{[^}]*\}/)?.[0] ?? '';
  assert(barRule.includes('var(--dsw-alias-state-business-primary'), 'Divider bar must use DSH theme token');

  console.log('[PASS] Unit & contract tests: schema compatibility, persistence, corruption fallback & CSS tokens.');
}

const MINI_REACT_SOURCE = `
const MiniReact = (() => {
  const Fragment = Symbol('Fragment');
  let roots = [];
  let currentComp = null;
  let hookIdx = 0;
  let compStates = new Map();
  let renderQueued = false;

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      for (const root of roots) {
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
    const listeners = new Map();

    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        on(event, fn) {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event).add(fn);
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
        return;
      }
      if (msg.method && listeners.has(msg.method)) {
        for (const fn of listeners.get(msg.method)) fn(msg.params);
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
  throw new Error('Timed out waiting for headless browser CDP target');
}

async function runBrowserTests() {
  const browserBin = findBrowser();
  assert(browserBin, 'No Chrome/Edge executable found for real-browser regression test');

  // Build an inline ESM harness that directly imports compiled dist/client modules over HTTP!
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/harness.html') {
      const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>PM History Segment Banner Regression</title>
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
    --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.08);
    --dsw-alias-interactive-bg-active: rgba(15, 23, 42, 0.14);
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
    --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.1);
    --dsw-alias-interactive-bg-active: rgba(255, 255, 255, 0.16);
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
    display: flex;
    gap: 16px;
    padding: 14px;
    align-items: flex-start;
  }
  #wb-host {
    width: 720px;
    height: 400px;
    border: 1px solid var(--dsw-alias-border-l1);
    border-radius: 10px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background: var(--dsw-alias-bg-base);
  }
  #settings-host {
    width: 540px;
    max-height: 400px;
    border: 1px solid var(--dsw-alias-border-l1);
    border-radius: 10px;
    overflow: auto;
    padding: 14px;
    background: var(--dsw-alias-bg-base);
  }
  .mock-chat-view {
    flex: 1;
    min-height: 0;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 12px;
    color: var(--dsw-alias-label-primary);
  }
  .mock-msg {
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--dsw-alias-bg-layer-1);
    border: 1px solid var(--dsw-alias-border-l1);
  }
</style>
<style id="studio-css">${STUDIO_CSS}</style>
</head>
<body data-ds-dark-theme="true">
<div id="stage">
  <div id="wb-host"></div>
  <div id="settings-host"></div>
</div>
<script>
${MINI_REACT_SOURCE}
window.__errors = [];
window.addEventListener('error', (e) => window.__errors.push(String(e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => window.__errors.push(String(e.reason)));
window.fetch = async (url) => {
  const snapshot = {
    version: 1,
    revision: 1,
    hostInstanceId: 'test-host',
    serverTimeMs: Date.now(),
    globalPreferences: {
      isolation: 'worktree',
      mergePolicy: 'confirm',
      contextPolicy: 'auto',
      archivePolicy: 'rounds',
      deskIdleOffMinutes: 20,
      workRoundGapHours: 5,
      roundSweepGraceMinutes: 30,
      workDays: [1, 2, 3, 4, 5],
      workStartHour: 9,
      workEndHour: 18,
      reportStyle: 'urgent',
      pmRollover: 'day_and_ctx',
      maxAutoContinuations: 2,
      pmToolPolicy: 'full_access',
      taskModel: { mode: 'follow_pm' }
    },
    availableModels: [],
    unboundArchives: [],
    leaders: [],
    tasks: []
  };
  if (String(url).includes('/models')) {
    return { ok: true, json: async () => ({ models: [], snapshot }) };
  }
  return { ok: true, json: async () => snapshot };
};
window.EventSource = class MockEventSource {
  addEventListener() {}
  close() {}
};
</script>
<script type="module">
import { createPmWorkbench } from '/dist/client/components/PmWorkbench.js';
import { createPixelSettingsSection } from '/dist/client/components/PixelSettingsSection.js';

const React = MiniReact;
const h = React.createElement;
const mockSessionsService = {
  list: {
    getSnapshot() {
      return {
        byId: {
          'pm-sess-pm-a': { id: 'pm-sess-pm-a' },
          'pm-sess-pm-b': { id: 'pm-sess-pm-b' },
          'qa-sess-1': { id: 'qa-sess-1' },
          'desk-sess-1': { id: 'desk-sess-1' }
        }
      };
    }
  },
  retain(sessionId) {
    return { sessionId, ready: Promise.resolve(), release() {} };
  }
};
const PmWorkbench = createPmWorkbench(React, {
  get: (key) => (key === 'sessions' ? mockSessionsService : undefined)
});
const PixelSettingsSection = createPixelSettingsSection(React);

function MockSessionProvider(props) {
  return h(
    'div',
    {
      className: 'mock-session-provider',
      'data-session-id': props.sessionId,
      style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }
    },
    props.children
  );
}
function mockRenderSlot() {
  return h(
    'div',
    { className: 'mock-chat-view', 'data-mock-chat-view': 'true', 'data-conversation-scroll': 'true' },
    h('div', { className: 'mock-msg', 'data-chat-flow': 'true' }, '用户：请帮我检查一下最近的发布工作流。'),
    h('div', { className: 'mock-msg', 'data-chat-flow': 'true' }, 'PM：已衔接前文历史并核对全部工位状态，当前上下文完整保留。')
  );
}

function makeLeader(id, name, segments) {
  return {
    id,
    workspaceId: 'ws-' + id,
    workspacePath: 'D:/' + name,
    archiveId: 'arch-' + id,
    name,
    short: name.slice(0, 10),
    accent: '#5b8def',
    shirt: '#3a66c4',
    hair: '#2a2232',
    skin: '#f3c6a5',
    quickQa: { title: '只读调研', sessionId: 'qa-sess-1', status: 'done' },
    quickQas: [{ title: '只读调研', sessionId: 'qa-sess-1', status: 'done' }],
    timeline: segments,
    pmSessionHistory: segments.slice(0, -1).map((seg, i) => ({
      sessionId: 'session-prior-' + i,
      title: seg.dateLabel + ' ' + seg.title,
      current: false
    })),
    projectFile: '# Project\\n## 当前主线\\n- 优化虚拟工作室交互体验',
    memoryFile: '# Memory',
    pendingNotes: [],
    repoSources: [],
    prefOverrides: {},
    readyWorktrees: [],
    suggestedRecovery: null,
    pmSessionId: 'pm-sess-' + id,
    pmModelLabel: 'Gemini Neon',
    quickQaSessionId: 'qa-sess-1'
  };
}

const initialSegments = [
  {
    id: 'seg-1',
    dateLabel: '12/28',
    title: '初始化架构梳理',
    summary: '完成了第一阶段目录整理与契约定义。',
    rolloverReason: '跨日自动分段',
    createdAt: '2026-12-28T10:00:00.000Z',
    messages: [{ id: 'm1', role: 'user', text: '开始梳理' }]
  },
  {
    id: 'seg-2',
    dateLabel: '12/29',
    title: '今日工作流',
    summary: '完成多工位隔离策略统一与双主题样式校准。',
    rolloverReason: '上下文水位达阈值',
    createdAt: '2026-12-29T16:30:00.000Z',
    messages: [{ id: 'm2', role: 'user', text: '继续工作流' }]
  },
  {
    id: 'seg-3',
    dateLabel: '12/30',
    title: '当前段',
    summary: '',
    createdAt: '2026-12-30T09:00:00.000Z',
    messages: [{ id: 'm3', role: 'user', text: '继续今天的任务' }]
  }
];

const leaderA = makeLeader('pm-a', 'DSHPixelManagerPanel', initialSegments);
const leaderB = makeLeader('pm-b', 'AnotherWorkspace', [
  ...initialSegments.slice(0, 2),
  {
    id: 'seg-b3',
    dateLabel: '12/30',
    title: '其他项目当前段',
    createdAt: '2026-12-30T10:00:00.000Z',
    messages: []
  }
]);

const taskItem = {
  id: 'task-1',
  pmId: 'pm-a',
  sessionId: 'desk-sess-1',
  status: 'running',
  subagents: 0,
  title: '示例工位任务',
  progress: '执行中',
  logs: []
};

let currentLeader = leaderA;
let currentTarget = { type: 'leader', pmId: 'pm-a' };

function makeWbProps() {
  return {
    leader: currentLeader,
    tasks: [taskItem],
    activeTarget: currentTarget,
    globalPreferences: {
      isolation: 'worktree',
      mergePolicy: 'confirm',
      contextPolicy: 'auto',
      archivePolicy: 'rounds',
      reportStyle: 'urgent',
      pmRollover: 'day_and_ctx',
      pmToolPolicy: 'full_access',
      taskModel: { mode: 'follow_pm' }
    },
    availableModels: [],
    unboundArchives: [],
    busy: false,
    statusMessage: null,
    pendingBranchAction: null,
    verifiedPmSessionId: currentLeader.pmSessionId,
    verifiedQaSessionId: 'qa-sess-1',
    SessionProvider: MockSessionProvider,
    renderSlot: mockRenderSlot,
    onSelectTarget: (t) => { currentTarget = t; wbRoot.rerender(); },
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
    onRetryTask: () => {}
  };
}

let wbRoot = React.mount(document.getElementById('wb-host'), () => h(PmWorkbench, makeWbProps()), 'wb');
let settingsRoot = React.mount(document.getElementById('settings-host'), () => h(PixelSettingsSection, {}), 'settings');

window.__ctrl = {
  switchLeader(which) {
    currentLeader = which === 'b' ? leaderB : leaderA;
    currentTarget = { type: 'leader', pmId: currentLeader.id };
    wbRoot.rerender();
  },
  switchTarget(type) {
    if (type === 'qa') currentTarget = { type: 'qa', pmId: currentLeader.id, sessionId: 'qa-sess-1' };
    else if (type === 'task') currentTarget = { type: 'task', pmId: currentLeader.id, taskId: 'task-1' };
    else currentTarget = { type: 'leader', pmId: currentLeader.id };
    wbRoot.rerender();
  },
  appendNewSegment() {
    const nextSegs = [
      ...currentLeader.timeline.slice(0, -1),
      {
        id: 'seg-new-' + Date.now(),
        dateLabel: '12/30',
        title: '午后新自动切段',
        summary: '新增的历史切段摘要。',
        rolloverReason: '上下文水位达阈值',
        createdAt: new Date().toISOString(),
        messages: []
      },
      {
        id: 'seg-active-' + Date.now(),
        dateLabel: '12/30',
        title: '最新当前段',
        createdAt: new Date().toISOString(),
        messages: []
      }
    ];
    currentLeader = makeLeader(currentLeader.id, currentLeader.name, nextSegs);
    wbRoot.rerender();
  },
  remountWorkbench() {
    wbRoot.unmount();
    wbRoot = React.mount(document.getElementById('wb-host'), () => h(PmWorkbench, makeWbProps()), 'wb-' + Date.now());
  },
  setTheme(dark) {
    if (dark) document.body.setAttribute('data-ds-dark-theme', 'true');
    else document.body.removeAttribute('data-ds-dark-theme');
  },
  setWorkbenchWidth(px) {
    document.getElementById('wb-host').style.width = px + 'px';
  }
};
window.__ready = true;
</script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    const rel = reqUrl.pathname.replace(/^\/+/, '');
    const abs = path.resolve(ROOT, rel);
    if (!abs.startsWith(ROOT) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ct = abs.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'text/plain; charset=utf-8';
    res.writeHead(200, { 'Content-Type': ct });
    res.end(fs.readFileSync(abs));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const cdpPort = 19222 + Math.floor(Math.random() * 500);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-seg-banner-chrome-'));
  const screenshotDir = process.env.PM_BANNER_SCREENSHOT_DIR || '';

  const chrome = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1360,520',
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
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 520,
      deviceScaleFactor: 2,
      mobile: false
    });

    async function evalExpr(expression) {
      const res = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      });
      if (res.exceptionDetails) {
        throw new Error(`Browser eval failed: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value;
    }

    async function waitReady() {
      for (let i = 0; i < 100; i += 1) {
        const ok = await evalExpr('Boolean(window.__ready)');
        if (ok) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('Harness did not become ready');
    }

    async function tick() {
      await new Promise((r) => setTimeout(r, 80));
    }

    async function snap(name, clipSelector) {
      if (!screenshotDir) return;
      fs.mkdirSync(screenshotDir, { recursive: true });
      let clip = undefined;
      if (clipSelector) {
        const r = await evalExpr(`(() => {
          const el = document.querySelector(${JSON.stringify(clipSelector)});
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return { x: b.left, y: b.top, width: b.width, height: b.height, scale: 1 };
        })()`);
        if (r && r.width > 0 && r.height > 0) clip = r;
      }
      const { data } = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        ...(clip ? { clip } : {})
      });
      fs.writeFileSync(path.join(screenshotDir, `${name}.png`), Buffer.from(data, 'base64'));
    }

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/harness.html` });
    await waitReady();
    await tick();

    // 1. Default visibility, copy, ARIA, Crisp SVG, no nested button, expand/collapse summary
    const initCheck = await evalExpr(`(() => {
      const divider = document.querySelector('[data-pm-segment-divider="true"]');
      const toggle = document.querySelector('[data-pm-segment-toggle="true"]');
      const closeBtn = document.querySelector('[data-pm-segment-dismiss="true"]');
      const chat = document.querySelector('.pm-studio-native-host');
      return {
        hasDivider: Boolean(divider),
        dividerHeight: divider ? Math.round(divider.getBoundingClientRect().height) : 0,
        chatTopBefore: chat ? Math.round(chat.getBoundingClientRect().top) : 0,
        text: divider ? divider.textContent : '',
        toggleAriaExpanded: toggle ? toggle.getAttribute('aria-expanded') : null,
        toggleTitle: toggle ? toggle.getAttribute('title') : null,
        closeAriaLabel: closeBtn ? closeBtn.getAttribute('aria-label') : null,
        closeTitle: closeBtn ? closeBtn.getAttribute('title') : null,
        closeHasSvg: Boolean(closeBtn && closeBtn.querySelector('svg')),
        nestedButton: Boolean(toggle && closeBtn && toggle.contains(closeBtn)),
        rawStorage: localStorage.getItem('${STUDIO_UI_STATE_STORAGE_KEY}')
      };
    })()`);
    assert(initCheck.hasDivider, 'Banner must be visible by default when never dismissed');
    assert(initCheck.dividerHeight >= 24 && initCheck.dividerHeight <= 44, `Banner height must stay compact, got ${initCheck.dividerHeight}px`);
    assert(initCheck.text.includes('上一段对话摘要') && initCheck.text.includes('自动分段'), `Banner copy must clearly explain segmentation: ${initCheck.text}`);
    assert(initCheck.text.includes('展开摘要'), 'Banner must keep 展开摘要 action');
    assert(initCheck.toggleAriaExpanded === 'false', 'Toggle aria-expanded must start false');
    assert(initCheck.closeHasSvg && Boolean(initCheck.closeAriaLabel) && Boolean(initCheck.closeTitle), 'Close button must have Crisp SVG, aria-label and title');
    assert(!initCheck.nestedButton, 'Close button must NOT be nested inside toggle button');
    assert(initCheck.rawStorage === null, 'Default render must not write to localStorage');

    await snap('01-dark-wide-default', '#wb-host');

    // Expand summary drawer & verify content
    await evalExpr(`document.querySelector('[data-pm-segment-toggle="true"]').click()`);
    await tick();
    const expanded = await evalExpr(`(() => {
      const toggle = document.querySelector('[data-pm-segment-toggle="true"]');
      const drawer = document.querySelector('[data-pm-segment-drawer="true"]');
      return {
        ariaExpanded: toggle ? toggle.getAttribute('aria-expanded') : null,
        toggleText: toggle ? toggle.textContent : '',
        drawerText: drawer ? drawer.textContent : ''
      };
    })()`);
    assert(expanded.ariaExpanded === 'true', 'Expanded toggle must set aria-expanded=true');
    assert(expanded.toggleText.includes('收起摘要'), 'Expanded toggle must show 收起摘要');
    assert(expanded.drawerText.includes('今日工作流') && expanded.drawerText.includes('初始化架构梳理'), `Drawer must show prior segment summaries, got ${expanded.drawerText}`);
    await snap('02-dark-wide-expanded', '#wb-host');

    // Collapse back
    await evalExpr(`document.querySelector('[data-pm-segment-toggle="true"]').click()`);
    await tick();
    assert(await evalExpr(`!document.querySelector('[data-pm-segment-drawer="true"]')`), 'Drawer must collapse on second click');

    // Verify Dark Narrow + Light Wide + Light Narrow geometry & colors BEFORE dismissing
    const layoutChecks = [];
    for (const tc of [
      { name: '03-dark-narrow', dark: true, width: 360 },
      { name: '04-light-wide', dark: false, width: 720 },
      { name: '05-light-narrow', dark: false, width: 360 }
    ]) {
      await evalExpr(`window.__ctrl.setTheme(${tc.dark}); window.__ctrl.setWorkbenchWidth(${tc.width});`);
      await tick();
      const geo = await evalExpr(`(() => {
        const divider = document.querySelector('[data-pm-segment-divider="true"]');
        const bar = document.querySelector('.pm-studio-seg-divider-bar');
        const toggle = document.querySelector('[data-pm-segment-toggle="true"]');
        const action = document.querySelector('.pm-studio-seg-divider-action');
        const closeBtn = document.querySelector('[data-pm-segment-dismiss="true"]');
        const barR = bar.getBoundingClientRect();
        const actR = action.getBoundingClientRect();
        const clsR = closeBtn.getBoundingClientRect();
        const csBar = getComputedStyle(bar);
        const csBtn = getComputedStyle(toggle);
        return {
          barOverflow: Math.max(0, bar.scrollWidth - bar.clientWidth),
          dividerOverflow: Math.max(0, divider.scrollWidth - divider.clientWidth),
          closeInsideBar: clsR.right <= barR.right + 1 && clsR.left >= actR.right - 1,
          actionNotWrapped: actR.height <= 22,
          closeSizeOk: clsR.width >= 20 && clsR.height >= 20,
          barHeight: Math.round(barR.height),
          barBg: csBar.backgroundColor,
          btnColor: csBtn.color
        };
      })()`);
      assert(geo.barOverflow === 0 && geo.dividerOverflow === 0, `${tc.name}: unexpected horizontal overflow ${JSON.stringify(geo)}`);
      assert(geo.closeInsideBar, `${tc.name}: close button overlapped or outside bar ${JSON.stringify(geo)}`);
      assert(geo.actionNotWrapped, `${tc.name}: action text wrapped ${JSON.stringify(geo)}`);
      assert(geo.closeSizeOk, `${tc.name}: close button hit area too small ${JSON.stringify(geo)}`);
      layoutChecks.push({ name: tc.name, ...geo });
      await snap(tc.name, '#wb-host');
    }
    const darkStyle = layoutChecks.find((c) => c.name === '03-dark-narrow');
    const lightStyle = layoutChecks.find((c) => c.name === '04-light-wide');
    assert(darkStyle.btnColor !== lightStyle.btnColor, `Dark and light theme text colors must adapt via theme tokens: dark=${darkStyle.btnColor}, light=${lightStyle.btnColor}`);

    // Restore dark wide for interaction tests
    await evalExpr(`window.__ctrl.setTheme(true); window.__ctrl.setWorkbenchWidth(720);`);
    await tick();

    // Non-PM views (QA & Desk) never show the banner even while enabled
    await evalExpr(`window.__ctrl.switchTarget('qa')`);
    await tick();
    assert(await evalExpr(`!document.querySelector('[data-pm-segment-divider="true"]')`), 'QA view must never render history segment banner');
    await evalExpr(`window.__ctrl.switchTarget('task')`);
    await tick();
    assert(await evalExpr(`!document.querySelector('[data-pm-segment-divider="true"]')`), 'Desk task view must never render history segment banner');
    await evalExpr(`window.__ctrl.switchTarget('leader')`);
    await tick();
    assert(await evalExpr(`Boolean(document.querySelector('[data-pm-segment-divider="true"]'))`), 'Returning to PM view must still show banner before dismissal');

    // Keyboard focus check on close button
    const focusOk = await evalExpr(`(() => {
      const btn = document.querySelector('[data-pm-segment-dismiss="true"]');
      btn.focus();
      return document.activeElement === btn;
    })()`);
    assert(focusOk, 'Close button must be keyboard focusable');

    // 2. Dismiss banner -> disappears immediately with zero height, chat shifts up, persists in localStorage
    await evalExpr(`document.querySelector('[data-pm-segment-dismiss="true"]').click()`);
    await tick();
    const afterDismiss = await evalExpr(`(() => {
      const divider = document.querySelector('[data-pm-segment-divider="true"]');
      const restoreInChat = document.querySelector('[data-pm-segment-restore="true"]');
      const chat = document.querySelector('.pm-studio-native-host');
      const stored = JSON.parse(localStorage.getItem('${STUDIO_UI_STATE_STORAGE_KEY}') || '{}');
      const settingsHidePressed = document.querySelector('[data-pm-segment-pref="hide"]')?.getAttribute('aria-pressed');
      return {
        hasDivider: Boolean(divider),
        hasRestoreInChat: Boolean(restoreInChat),
        chatTopAfter: chat ? Math.round(chat.getBoundingClientRect().top) : 0,
        storedDismissed: stored.pmHistorySegmentBannerDismissed,
        settingsHidePressed
      };
    })()`);
    assert(!afterDismiss.hasDivider, 'Banner must be completely removed from DOM after dismiss');
    assert(!afterDismiss.hasRestoreInChat, 'Chat tab must not show any persistent restore button');
    assert(
      afterDismiss.chatTopAfter < initCheck.chatTopBefore - 20,
      `Chat view must reclaim banner vertical space (before=${initCheck.chatTopBefore}, after=${afterDismiss.chatTopAfter})`
    );
    assert(afterDismiss.storedDismissed === true, 'Dismissed state must be persisted to localStorage');
    assert(afterDismiss.settingsHidePressed === 'true', 'Settings toggle must immediately reflect hidden state via live subscription');
    await evalExpr(`document.querySelector('[data-pref-key="pmHistorySegmentBanner"]')?.scrollIntoView({ block: 'center' })`);
    await tick();
    await snap('06-dark-wide-dismissed-and-settings', '#stage');

    // 3. Switch workspace/leader, remount, append brand-new history segment -> MUST stay hidden
    await evalExpr(`window.__ctrl.switchLeader('b')`);
    await tick();
    assert(await evalExpr(`!document.querySelector('[data-pm-segment-divider="true"]')`), 'Switching workspace must keep banner hidden');
    await evalExpr(`window.__ctrl.appendNewSegment()`);
    await tick();
    assert(await evalExpr(`!document.querySelector('[data-pm-segment-divider="true"]')`), 'New history segment must NOT resurrect dismissed banner');
    await evalExpr(`window.__ctrl.remountWorkbench()`);
    await tick();
    assert(await evalExpr(`!document.querySelector('[data-pm-segment-divider="true"]')`), 'Remounting workbench must keep banner hidden');

    // 4. Full page reload (simulates refresh / hot reload / Host restart) -> MUST stay hidden
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitReady();
    await tick();
    const afterReload = await evalExpr(`(() => ({
      hasDivider: Boolean(document.querySelector('[data-pm-segment-divider="true"]')),
      hasChat: Boolean(document.querySelector('[data-mock-chat-view="true"]')),
      settingsHidePressed: document.querySelector('[data-pm-segment-pref="hide"]')?.getAttribute('aria-pressed')
    }))()`);
    assert(!afterReload.hasDivider, 'Full page reload must keep dismissed banner hidden on first frame');
    assert(afterReload.hasChat, 'Chat stream and historical messages must stay intact after reload');
    assert(afterReload.settingsHidePressed === 'true', 'Settings page must load hidden preference after reload');

    // 5. Restore from Settings -> banner immediately reappears live
    await evalExpr(`document.querySelector('[data-pm-segment-pref="show"]').click()`);
    await tick();
    assert(
      await evalExpr(`Boolean(document.querySelector('[data-pm-segment-divider="true"]'))`),
      'Toggling show in Settings must immediately restore banner in PmWorkbench'
    );

    // 6. Dismiss again, then restore from 「项目状态 → 历史 PM 分段」
    await evalExpr(`document.querySelector('[data-pm-segment-dismiss="true"]').click()`);
    await tick();
    assert(await evalExpr(`!document.querySelector('[data-pm-segment-divider="true"]')`), 'Second dismiss must hide banner');
    await evalExpr(`(() => {
      const tabs = [...document.querySelectorAll('.pm-studio-tab')];
      const statusTab = tabs.find((b) => b.textContent.includes('项目状态'));
      statusTab.click();
    })()`);
    await tick();
    await evalExpr(`document.querySelector('[data-pm-history-fold="true"] .pm-studio-sec-hd').click()`);
    await tick();
    const statusRestoreExists = await evalExpr(`Boolean(document.querySelector('[data-pm-segment-restore="true"]'))`);
    assert(statusRestoreExists, 'Status tab -> 历史 PM 分段 must provide secondary restore button when dismissed');
    await evalExpr(`document.querySelector('[data-pm-segment-restore="true"]').click()`);
    await tick();
    await evalExpr(`(() => {
      const tabs = [...document.querySelectorAll('.pm-studio-tab')];
      const chatTab = tabs.find((b) => b.textContent.includes('对话'));
      chatTab.click();
    })()`);
    await tick();
    assert(
      await evalExpr(`Boolean(document.querySelector('[data-pm-segment-divider="true"]'))`),
      'Restoring from Status tab must re-show banner in Chat tab'
    );

    const allErrors = await evalExpr(`window.__errors`);
    assert(allErrors.length === 0, `Unexpected browser runtime errors: ${JSON.stringify(allErrors)}`);

    console.log('[PASS] Real-browser E2E: default copy/expand, dismiss zero-height, reload/switch/new-segment durability, Settings & Status restore, Dark/Light x Wide/Narrow geometry, keyboard/ARIA.');
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    try { chrome.kill(); } catch {}
    await new Promise((r) => server.close(r));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

runUnitTests();
await runBrowserTests();
console.log('[DONE] PM history segment banner regression suite passed.');
