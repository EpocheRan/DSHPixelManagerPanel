import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  StudioScalePresetSchema,
  StudioUiStateSchema,
  assertValidContract
} from '../dist/index.js';
import {
  DEFAULT_STUDIO_UI_STATE,
  DRAWER_DEFAULT_EXPANDED_HEIGHT,
  DRAWER_FALLBACK_MAX_HEIGHT,
  DRAWER_MAX_SAVED_HEIGHT,
  DRAWER_MIN_EXPANDED_HEIGHT,
  DRAWER_MIN_HEIGHT,
  LEGACY_DRAWER_HEIGHT_STORAGE_KEY,
  STUDIO_DEFAULT_SCALE,
  STUDIO_SCALE_PRESETS,
  STUDIO_UI_STATE_STORAGE_KEY,
  clampDrawerExpandedHeight,
  computeDrawerMaxExpandedHeight,
  loadLegacyDrawerHeight,
  loadStudioUiState,
  normalizeStudioScale,
  sanitizePersistedDrawerHeight,
  saveLegacyDrawerHeight,
  saveStudioUiState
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
  assert(STUDIO_SCALE_PRESETS.length === 3, 'Expected 3 studio scale presets');
  for (const preset of STUDIO_SCALE_PRESETS) {
    assertValidContract(StudioScalePresetSchema, preset, `scale-${preset}`);
  }
  assertValidContract(StudioUiStateSchema, DEFAULT_STUDIO_UI_STATE, 'default-ui-state');
  assert(STUDIO_DEFAULT_SCALE === 1.75, 'Default studio scale must be 1.75');
  assert(DRAWER_MIN_HEIGHT === 44, 'Drawer collapsed height must be 44');
  assert(DRAWER_MIN_EXPANDED_HEIGHT === 120, 'Drawer min expanded height must be 120');
  assert(DRAWER_DEFAULT_EXPANDED_HEIGHT === 250, 'Drawer default expanded height must be 250');
  assert(DRAWER_MAX_SAVED_HEIGHT === 900, 'Drawer max saved height must be 900');
  assert(DRAWER_FALLBACK_MAX_HEIGHT === 480, 'Drawer fallback max height must be 480');

  // 1. Empty storage returns default and performs zero writes
  const emptyStorage = createMemoryStorage();
  const initial = loadStudioUiState(emptyStorage);
  assert(
    initial.pixelScale === 1.75 &&
      initial.drawerExpanded === false &&
      initial.drawerExpandedHeight === 250,
    `Empty storage must return defaults, got ${JSON.stringify(initial)}`
  );
  assert(emptyStorage.writes.length === 0, 'Reading empty storage must never write defaults');

  // 2. Legacy height migration without overwriting storage
  const legacyOnly = createMemoryStorage({ [LEGACY_DRAWER_HEIGHT_STORAGE_KEY]: '360' });
  const migrated = loadStudioUiState(legacyOnly);
  assert(
    migrated.pixelScale === 1.75 &&
      migrated.drawerExpanded === false &&
      migrated.drawerExpandedHeight === 360,
    `Legacy key must migrate height=360, got ${JSON.stringify(migrated)}`
  );
  assert(legacyOnly.writes.length === 0, 'Reading legacy storage must never mutate storage');
  assert(loadLegacyDrawerHeight(legacyOnly) === 360, 'loadLegacyDrawerHeight must read 360');

  // 3. Scale-only save preserves legacy key intact
  saveStudioUiState(
    { version: 1, pixelScale: 2.15, drawerExpanded: false, drawerExpandedHeight: 360 },
    { storage: legacyOnly, syncLegacyDrawerHeight: false }
  );
  assert(
    legacyOnly.getItem(LEGACY_DRAWER_HEIGHT_STORAGE_KEY) === '360',
    'Scale-only save must keep legacy height key intact'
  );
  const afterScaleSave = loadStudioUiState(legacyOnly);
  assert(
    afterScaleSave.pixelScale === 2.15 &&
      afterScaleSave.drawerExpanded === false &&
      afterScaleSave.drawerExpandedHeight === 360,
    `Expected scale=2.15 + migrated height=360, got ${JSON.stringify(afterScaleSave)}`
  );

  // 4. Drawer collapse save preserves pre-collapse expanded height in both keys
  saveStudioUiState(
    { version: 1, pixelScale: 1.45, drawerExpanded: false, drawerExpandedHeight: 340 },
    { storage: legacyOnly, syncLegacyDrawerHeight: true }
  );
  assert(
    legacyOnly.getItem(LEGACY_DRAWER_HEIGHT_STORAGE_KEY) === '340',
    'Collapsing must keep legacy key as valid expanded height 340, never 44'
  );

  // 5. Legacy helper sanitizes invalid heights
  const standaloneStorage = createMemoryStorage();
  assert(saveLegacyDrawerHeight(9999, standaloneStorage) === 900, 'saveLegacyDrawerHeight must clamp high');
  assert(saveLegacyDrawerHeight(-20, standaloneStorage) === 250, 'saveLegacyDrawerHeight must fallback negative');

  // 6. Corrupt / partial / out-of-range recovery
  const badJson = createMemoryStorage({
    [STUDIO_UI_STATE_STORAGE_KEY]: '{corrupt',
    [LEGACY_DRAWER_HEIGHT_STORAGE_KEY]: '310'
  });
  const badJsonRes = loadStudioUiState(badJson);
  assert(
    badJsonRes.pixelScale === 1.75 &&
      badJsonRes.drawerExpanded === false &&
      badJsonRes.drawerExpandedHeight === 310,
    `Corrupt JSON must safely fall back to legacy height 310, got ${JSON.stringify(badJsonRes)}`
  );

  const partialCorrupt = createMemoryStorage({
    [STUDIO_UI_STATE_STORAGE_KEY]: JSON.stringify({
      version: 1,
      pixelScale: 2.15,
      drawerExpanded: 'yes',
      drawerExpandedHeight: -100
    }),
    [LEGACY_DRAWER_HEIGHT_STORAGE_KEY]: 'bad'
  });
  const partialRes = loadStudioUiState(partialCorrupt);
  assert(
    partialRes.pixelScale === 2.15 &&
      partialRes.drawerExpanded === false &&
      partialRes.drawerExpandedHeight === 250,
    `Partial corrupt payload must preserve valid scale and fallback invalid fields, got ${JSON.stringify(partialRes)}`
  );

  assert(normalizeStudioScale(1.44) === 1.45, 'Scale tolerance must snap 1.44 -> 1.45');
  assert(normalizeStudioScale(99) === null, 'Out-of-range scale must return null');
  assert(sanitizePersistedDrawerHeight(9999) === 900, 'Height > 900 must clamp to 900');
  assert(sanitizePersistedDrawerHeight(50) === 120, 'Small positive height must clamp to 120');
  assert(sanitizePersistedDrawerHeight(0) === null, 'Zero height must return null');
  assert(sanitizePersistedDrawerHeight('NaN') === null, 'NaN height string must return null');

  // 7. Viewport clamping invariants (never cover header or crush canvas)
  assert(computeDrawerMaxExpandedHeight(null) === 480, 'Null container falls back to 480');
  assert(computeDrawerMaxExpandedHeight(900) === 728, '900px container max should be 728');
  assert(computeDrawerMaxExpandedHeight(360) === 240, '360px container max should leave 40px header + 80px canvas');
  assert(clampDrawerExpandedHeight(420, 360) === 240, '420px on 360px container must clamp to 240');
  assert(clampDrawerExpandedHeight(420, 900) === 420, '420px on 900px container must stay 420');
  assert(clampDrawerExpandedHeight(420, 160) === 90, 'Ultra short 160px container must clamp to 90');

  // 8. Throwing storage degrades to in-memory fallback without throwing
  const throwingStorage = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('QuotaExceededError');
    }
  };
  saveStudioUiState(
    { version: 1, pixelScale: 1.45, drawerExpanded: true, drawerExpandedHeight: 330 },
    { storage: throwingStorage }
  );
  const memFallback = loadStudioUiState(throwingStorage);
  assert(
    memFallback.pixelScale === 1.45 &&
      memFallback.drawerExpanded === true &&
      memFallback.drawerExpandedHeight === 330,
    `Throwing storage must fall back to in-memory state, got ${JSON.stringify(memFallback)}`
  );

  // 9. Zoom segmented control CSS uses sans-serif UI stack & theme tokens (no monospace/SimSun fallback)
  const segMatch = STUDIO_CSS.match(/\.pm-studio-seg\s*\{[^}]*\}/);
  const segBtnMatch = STUDIO_CSS.match(/\.pm-studio-seg-btn\s*\{[^}]*\}/);
  const segActiveMatch = STUDIO_CSS.match(/\.pm-studio-seg-btn\.active\s*\{[^}]*\}/);
  assert(segMatch && segBtnMatch && segActiveMatch, 'STUDIO_CSS must define .pm-studio-seg / .pm-studio-seg-btn / .active rules');
  assert(
    segBtnMatch[0].includes('var(--dsw-font-sans,') &&
      segBtnMatch[0].includes('sans-serif') &&
      !/monospace|consolas|menlo|sfmono|simsun|nsimsun|songti/i.test(segBtnMatch[0]) &&
      !/(^|[^-])serif\b/i.test(segBtnMatch[0]),
    `Zoom toggle button CSS must use sans-serif font stack without monospace/serif: ${segBtnMatch[0]}`
  );
  assert(
    segMatch[0].includes('var(--dsw-') && segActiveMatch[0].includes('var(--dsw-'),
    `Zoom toggle container & active state must use DSH theme tokens: ${segMatch[0]} / ${segActiveMatch[0]}`
  );

  console.log('[PASS] Unit & contract tests: defaults, legacy migration, corruption fallback, viewport clamp, throwing storage & zoom font CSS.');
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
      for (const r of roots) r.render();
    });
  }

  function createElement(type, props, ...children) {
    const flat = [];
    const push = (c) => {
      if (Array.isArray(c)) { for (const x of c) push(x); }
      else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
    };
    push(children);
    return { type, props: { ...(props || {}), children: flat } };
  }

  function ensureState(key) {
    if (!compStates.has(key)) compStates.set(key, { hooks: [], effects: [] });
    return compStates.get(key);
  }

  function useState(init) {
    const st = currentComp;
    const idx = hookIdx++;
    if (idx >= st.hooks.length) st.hooks.push(typeof init === 'function' ? init() : init);
    const set = (next) => {
      const prev = st.hooks[idx];
      const val = typeof next === 'function' ? next(prev) : next;
      if (!Object.is(prev, val)) {
        st.hooks[idx] = val;
        scheduleRender();
      }
    };
    return [st.hooks[idx], set];
  }

  function useRef(init) {
    const st = currentComp;
    const idx = hookIdx++;
    if (idx >= st.hooks.length) st.hooks.push({ current: init });
    return st.hooks[idx];
  }

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true;
    return false;
  }

  function useMemo(factory, deps) {
    const st = currentComp;
    const idx = hookIdx++;
    if (idx >= st.hooks.length || depsChanged(st.hooks[idx].deps, deps)) {
      st.hooks[idx] = { value: factory(), deps };
    }
    return st.hooks[idx].value;
  }

  function useCallback(fn, deps) { return useMemo(() => fn, deps); }

  function useEffect(fn, deps) {
    const st = currentComp;
    const idx = hookIdx++;
    const prev = st.hooks[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      st.hooks[idx] = { deps, cleanup: prev ? prev.cleanup : null, pending: fn };
      st.effects.push(idx);
    }
  }

  function renderNode(vnode, pathKey, activeKeys) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return document.createTextNode('');
    if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
    if (Array.isArray(vnode)) {
      const frag = document.createDocumentFragment();
      vnode.forEach((c, i) => frag.appendChild(renderNode(c, pathKey + '/' + i, activeKeys)));
      return frag;
    }
    if (vnode.type === Fragment) {
      const frag = document.createDocumentFragment();
      (vnode.props.children || []).forEach((c, i) => frag.appendChild(renderNode(c, pathKey + '/f' + i, activeKeys)));
      return frag;
    }
    if (typeof vnode.type === 'function') {
      const key = pathKey + ':' + (vnode.type.name || 'fn') + ':' + (vnode.props.key ?? '');
      activeKeys.add(key);
      const st = ensureState(key);
      const prevComp = currentComp;
      const prevIdx = hookIdx;
      currentComp = st;
      hookIdx = 0;
      const out = vnode.type(vnode.props);
      currentComp = prevComp;
      hookIdx = prevIdx;
      return renderNode(out, key, activeKeys);
    }
    const isSvg = ['svg', 'path', 'rect', 'circle', 'line', 'polyline', 'polygon'].includes(vnode.type);
    const el = isSvg ? document.createElementNS('http://www.w3.org/2000/svg', vnode.type) : document.createElement(vnode.type);
    const props = vnode.props || {};
    for (const [k, v] of Object.entries(props)) {
      if (k === 'children' || k === 'key' || v === undefined || v === null) continue;
      if (k === 'ref') {
        if (typeof v === 'function') v(el);
        else v.current = el;
      } else if (k === 'className') {
        el.setAttribute('class', String(v));
      } else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sv !== undefined && sv !== null) el.style[sk] = String(sv);
        }
      } else if (k === 'onChange' && (vnode.type === 'input' || vnode.type === 'textarea')) {
        el.addEventListener('input', v);
      } else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'value') {
        el.value = String(v);
      } else if (typeof v === 'boolean') {
        if (k.startsWith('aria-') || k.startsWith('data-')) el.setAttribute(k, String(v));
        else if (v) el.setAttribute(k, '');
      } else {
        el.setAttribute(k, String(v));
      }
    }
    for (const child of props.children || []) el.appendChild(renderNode(child, pathKey + '/' + vnode.type, activeKeys));
    return el;
  }

  function unmountAll(container) {
    for (const st of compStates.values()) {
      for (const h of st.hooks) {
        if (h && typeof h.cleanup === 'function') {
          try { h.cleanup(); } catch {}
        }
      }
    }
    compStates = new Map();
    roots = [];
    container.innerHTML = '';
  }

  function mount(container, renderFn) {
    const root = {
      container,
      renderFn,
      render() {
        const activeKeys = new Set();
        const dom = renderNode(renderFn(), 'root', activeKeys);
        for (const [k, st] of [...compStates.entries()]) {
          if (!activeKeys.has(k)) {
            for (const h of st.hooks) {
              if (h && typeof h.cleanup === 'function') {
                try { h.cleanup(); } catch {}
              }
            }
            compStates.delete(k);
          }
        }
        container.replaceChildren(dom);
        for (const key of activeKeys) {
          const st = compStates.get(key);
          if (!st || st.effects.length === 0) continue;
          const pending = st.effects.splice(0, st.effects.length);
          for (const idx of pending) {
            const eff = st.hooks[idx];
            if (!eff || !eff.pending) continue;
            if (typeof eff.cleanup === 'function') {
              try { eff.cleanup(); } catch {}
            }
            const fn = eff.pending;
            eff.pending = null;
            eff.cleanup = fn() || null;
          }
        }
      }
    };
    roots = [root];
    root.render();
    return root;
  }

  return { Fragment, createElement, useState, useRef, useMemo, useCallback, useEffect, mount, unmountAll };
})();
`;

const mockSnapshot = {
  revision: 1,
  hostInstanceId: 'host-persist-e2e',
  dshVersion: '0.4.0-rc.1',
  globalPreferences: {
    archivePolicy: {
      inactivityHours: 24,
      workStartHour: 9,
      workEndHour: 18,
      workDays: [1, 2, 3, 4, 5],
      autoArchiveEnabled: false
    },
    pmToolPolicy: 'full_access',
    newTaskModel: null
  },
  availableModels: [],
  leaders: [
    {
      id: 'pm-studio',
      name: 'DSHPixelManagerPanel',
      short: 'DSHPixelManag',
      accent: '#34d399',
      workspaceId: 'ws-1',
      workspacePath: 'D:\\DSHPixelManagerPanel',
      pmSessionId: 'sess-pm-1',
      quickQa: null,
      quickQas: [],
      chat: [],
      pendingNotes: [],
      repoSources: [],
      readyWorktrees: [],
      readCompletedSessionIds: []
    },
    {
      id: 'pm-product',
      name: 'DSHProductManager',
      short: 'DSHProductMan',
      accent: '#5b8def',
      workspaceId: 'ws-2',
      workspacePath: 'D:\\DSHProductManager',
      pmSessionId: 'sess-pm-2',
      quickQa: null,
      quickQas: [],
      chat: [],
      pendingNotes: [],
      repoSources: [],
      readyWorktrees: [],
      readCompletedSessionIds: []
    }
  ],
  tasks: [
    {
      id: 'sess-task-1',
      pmId: 'pm-studio',
      sessionId: 'sess-task-1',
      status: 'running',
      subagents: 1,
      title: '虚拟工作室 UI 状态持久化',
      progress: '正在执行任务...',
      seatOrder: 1,
      updatedAt: '2026-12-30T13:45:00.000Z',
      logs: []
    },
    {
      id: 'sess-task-2',
      pmId: 'pm-studio',
      sessionId: 'sess-task-2',
      status: 'done',
      subagents: 0,
      title: '筛选栏单行自适应',
      progress: '已完成',
      seatOrder: 2,
      updatedAt: '2026-12-30T13:30:00.000Z',
      logs: []
    },
    {
      id: 'sess-task-3',
      pmId: 'pm-product',
      sessionId: 'sess-task-3',
      status: 'confirm',
      subagents: 0,
      title: '确认发布说明变更',
      progress: '等待确认',
      seatOrder: 1,
      updatedAt: '2026-12-30T13:20:00.000Z',
      logs: []
    }
  ],
  unboundArchives: []
};

const appHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Studio UI Persistence E2E</title>
<style>
  * { box-sizing: border-box; }
  html, body, #app {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #141418;
    color: #e5e7eb;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
</style>
<style id="studio-style"></style>
</head>
<body>
<div id="app"></div>
<script type="module">
${MINI_REACT_SOURCE}
import { createStudioMainPanel } from '/dist/client/components/StudioMainPanel.js';
import { STUDIO_CSS } from '/dist/client/styles.js';

document.getElementById('studio-style').textContent = STUDIO_CSS;

window.__ERRORS__ = [];
window.addEventListener('error', (ev) => window.__ERRORS__.push(String(ev.message || ev.error)));
window.addEventListener('unhandledrejection', (ev) => window.__ERRORS__.push(String(ev.reason)));

const h = MiniReact.createElement;
const openNativeCalls = [];
const mockCtx = {
  get(name) {
    if (name === 'uiWorkspace') {
      return {
        openSession(sessionId) {
          openNativeCalls.push(sessionId);
        }
      };
    }
    if (name === 'sessions') {
      return {
        list: {
          getSnapshot() {
            return { ids: [], byId: {}, phase: 'ready' };
          }
        },
        async refresh() {},
        retain(sessionId) {
          return { sessionId, ready: Promise.resolve(), release() {} };
        }
      };
    }
    return undefined;
  },
  slots: {
    inject: () => () => {},
    register: () => () => {}
  },
  effect: () => () => {}
};

const StudioMainPanel = createStudioMainPanel(MiniReact, mockCtx);
const rootEl = document.getElementById('app');

function readDomSnapshot() {
  const activeScaleBtn = document.querySelector('.pm-studio-seg-btn.active');
  const drawer = document.querySelector('.pm-studio-drawer');
  const header = document.querySelector('.pm-studio-header');
  const canvasScroll = document.querySelector('.pm-studio-canvas-scroll');
  const left = document.querySelector('.pm-studio-left');
  const actionBtn = document.querySelector('.pm-studio-drawer-action-btn');
  const drawerRect = drawer ? drawer.getBoundingClientRect() : null;
  const headerRect = header ? header.getBoundingClientRect() : null;
  const leftRect = left ? left.getBoundingClientRect() : null;
  return {
    mounted: Boolean(document.querySelector('.pm-studio-root')),
    activeScaleLabel: activeScaleBtn ? activeScaleBtn.textContent.trim() : null,
    drawerExpanded: drawer ? !drawer.classList.contains('collapsed') : null,
    drawerStyleHeight: drawer ? drawer.style.height : null,
    drawerRectHeight: drawerRect ? Math.round(drawerRect.height) : null,
    drawerTop: drawerRect ? Math.round(drawerRect.top) : null,
    headerBottom: headerRect ? Math.round(headerRect.bottom) : null,
    leftHeight: leftRect ? Math.round(leftRect.height) : null,
    visibleCanvasAboveDrawer:
      drawerRect && headerRect ? Math.round(drawerRect.top - headerRect.bottom) : null,
    hasToolbar: Boolean(document.querySelector('.pm-studio-drawer-toolbar')),
    drawerRowCount: document.querySelectorAll('.pm-studio-task-row').length,
    canvasExists: Boolean(document.querySelector('canvas.pm-studio-canvas')),
    actionLabel: actionBtn ? actionBtn.textContent.trim() : null,
    canvasScrollExists: Boolean(canvasScroll),
    unifiedRaw: localStorage.getItem('dsh.pixel-studio.ui-state'),
    legacyRaw: localStorage.getItem('dsh-pixel-pm-drawer-height')
  };
}

let firstMountSnapshot = null;

function mountStudio() {
  MiniReact.mount(rootEl, () => h(StudioMainPanel, {}));
  const snap = readDomSnapshot();
  if (firstMountSnapshot === null) {
    firstMountSnapshot = snap;
  }
  return snap;
}

function unmountStudio() {
  MiniReact.unmountAll(rootEl);
  return { mounted: Boolean(document.querySelector('.pm-studio-root')) };
}

window.__E2E__ = {
  mountStudio,
  unmountStudio,
  readDomSnapshot,
  getFirstMountSnapshot: () => firstMountSnapshot,
  getErrors: () => [...window.__ERRORS__],
  getOpenNativeCalls: () => [...openNativeCalls],
  clickScale(label) {
    const btns = [...document.querySelectorAll('.pm-studio-seg-btn')];
    const target = btns.find((b) => b.textContent.trim() === label);
    if (!target) throw new Error('Scale button not found: ' + label);
    target.click();
    return label;
  },
  clickDrawerToggle() {
    const btn = document.querySelector('.pm-studio-drawer-action-btn');
    if (!btn) throw new Error('Drawer toggle button not found');
    btn.click();
    return true;
  },
  clickDrawerHead() {
    const head = document.querySelector('.pm-studio-drawer-head');
    if (!head) throw new Error('Drawer head not found');
    head.click();
    return true;
  },
  clickScope(kind) {
    const btns = [...document.querySelectorAll('.pm-studio-scope-btn')];
    const target = kind === 'all' ? btns[0] : btns[1];
    if (!target) throw new Error('Scope button not found: ' + kind);
    target.click();
    return true;
  },
  dragDrawerBy(deltaY) {
    const drag = document.querySelector('.pm-studio-drawer-drag');
    if (!drag) throw new Error('Drawer drag handle not found');
    const r = drag.getBoundingClientRect();
    const startY = r.top + 3;
    const clientX = r.left + 24;
    drag.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX, clientY: startY }));
    window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX, clientY: startY + deltaY }));
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX, clientY: startY + deltaY }));
    return true;
  }
};

mountStudio();
window.__BOOTED__ = true;
</script>
</body>
</html>`;

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function openCdp(port) {
  let wsUrl = null;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) {
        wsUrl = page.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // wait for browser startup
    }
    await sleep(100);
  }
  assert(wsUrl, 'Failed to connect to headless browser CDP target');

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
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
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evalJs = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Browser JS exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`
      );
    }
    return res.result?.value;
  };

  return { ws, send, evalJs };
}

async function runBrowserTests(screenshotDir) {
  const browserBin = findBrowser();
  assert(browserBin, 'No Chrome/Edge executable found for real-browser persistence test');

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/' || urlPath === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(appHtml);
      return;
    }
    if (urlPath === '/api/pixel-office-pm/snapshot') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(mockSnapshot));
      return;
    }
    if (urlPath === '/api/pixel-office-pm/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache'
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(mockSnapshot)}\n\n`);
      return;
    }
    if (urlPath.startsWith('/api/pixel-office-pm/')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, sessionId: 'sess-pm-1', snapshot: mockSnapshot }));
      return;
    }
    if (urlPath.startsWith('/dist/')) {
      const target = path.join(ROOT, urlPath.slice(1));
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(target));
        return;
      }
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: httpPort } = server.address();
  const cdpPort = 19222 + Math.floor(Math.random() * 1000);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-studio-persist-'));

  const browser = spawn(
    browserBin,
    [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1280,820',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  try {
    const { ws, send, evalJs } = await openCdp(cdpPort);
    await send('Page.enable');
    await send('Runtime.enable');
    await send('DOM.enable');
    await send('CSS.enable');

    const setViewport = async (width, height, deviceScaleFactor = 1) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor,
        mobile: false
      });
      await sleep(120);
    };

    const waitBoot = async () => {
      for (let i = 0; i < 60; i++) {
        const ready = await evalJs(
          'Boolean(window.__BOOTED__ && document.querySelector("canvas.pm-studio-canvas"))'
        );
        if (ready) break;
        await sleep(50);
      }
      await sleep(160);
    };

    const reloadAndWait = async () => {
      await send('Page.reload', { ignoreCache: true });
      await sleep(120);
      await waitBoot();
    };

    const snapShot = async (name, clip = undefined) => {
      if (!screenshotDir) return;
      fs.mkdirSync(screenshotDir, { recursive: true });
      const params = clip ? { format: 'png', clip } : { format: 'png' };
      const res = await send('Page.captureScreenshot', params);
      fs.writeFileSync(path.join(screenshotDir, name), Buffer.from(res.data, 'base64'));
    };

    await setViewport(1280, 820);
    await send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/` });
    await waitBoot();

    // 1. Fresh boot defaults — no storage overwrite on initial render
    let s = await evalJs('window.__E2E__.getFirstMountSnapshot()');
    assert(
      s.activeScaleLabel === '中' &&
        s.drawerExpanded === false &&
        s.drawerRectHeight === 44 &&
        s.unifiedRaw === null &&
        s.legacyRaw === null,
      `Fresh boot must use defaults without writing storage: ${JSON.stringify(s)}`
    );
    console.log('[PASS] Browser 1: Fresh boot renders default (中 / collapsed 44px) with zero storage write.');

    // 2. Select scale 大 -> unmount/remount (panel toggle / native session round-trip) -> synchronous zero-flash restore
    await evalJs(`window.__E2E__.clickScale('大')`);
    await sleep(60);
    await evalJs(`window.__E2E__.unmountStudio()`);
    await sleep(40);
    const remountLarge = await evalJs(`window.__E2E__.mountStudio()`);
    assert(
      remountLarge.activeScaleLabel === '大' && remountLarge.drawerExpanded === false,
      `Remount after selecting 大 must synchronously restore 大 on frame 1: ${JSON.stringify(remountLarge)}`
    );

    // Switch to 小, expand drawer, drag up 90px (250 -> 340)
    await evalJs(`window.__E2E__.clickScale('小')`);
    await sleep(40);
    await evalJs(`window.__E2E__.clickDrawerHead()`);
    await sleep(60);
    s = await evalJs(`window.__E2E__.readDomSnapshot()`);
    assert(
      s.drawerExpanded === true && s.drawerRectHeight === 250,
      `Expanding drawer must open to 250px: ${JSON.stringify(s)}`
    );
    await evalJs(`window.__E2E__.dragDrawerBy(-90)`);
    await sleep(60);
    s = await evalJs(`window.__E2E__.readDomSnapshot()`);
    assert(
      s.activeScaleLabel === '小' &&
        s.drawerExpanded === true &&
        s.drawerRectHeight === 340 &&
        s.legacyRaw === '340',
      `Dragging drawer up 90px must set & persist 340px: ${JSON.stringify(s)}`
    );
    // Switch scope tabs, click a task row, then click 返回 PM — ensure scale + drawer height remain untouched
    await evalJs(`window.__E2E__.clickScope('current')`);
    await sleep(40);
    await evalJs(`window.__E2E__.clickScope('all')`);
    await sleep(40);
    await evalJs(`document.querySelector('.pm-studio-task-row')?.click()`);
    await sleep(60);
    await evalJs(`document.querySelector('button[aria-label="返回 PM"]')?.click()`);
    await sleep(60);
    s = await evalJs(`window.__E2E__.readDomSnapshot()`);
    assert(
      s.canvasExists && s.drawerRowCount === 3 && s.activeScaleLabel === '小' && s.drawerRectHeight === 340,
      `Live pixel canvas & 3 drawer rows must render while keeping 小 + 340px after task/PM switch: ${JSON.stringify(s)}`
    );
    await snapShot('01-expanded-small-340.png');
    console.log('[PASS] Browser 2: Scale (大/小) + drawer expand/drag (340px) + unmount/remount sync restore verified.');

    // 3. Real browser Page.reload() -> frame-1 sync restore (zero flash)
    await reloadAndWait();
    const firstAfterReload = await evalJs('window.__E2E__.getFirstMountSnapshot()');
    assert(
      firstAfterReload.activeScaleLabel === '小' &&
        firstAfterReload.drawerExpanded === true &&
        firstAfterReload.drawerStyleHeight === '340px' &&
        firstAfterReload.drawerRectHeight === 340 &&
        firstAfterReload.hasToolbar === true,
      `Reload must synchronously restore 小 + expanded 340px on frame 1 (zero flash): ${JSON.stringify(firstAfterReload)}`
    );
    await snapShot('02-after-reload-expanded-340.png');
    console.log('[PASS] Browser 3: Full page reload synchronously restores 小 + expanded 340px on first frame.');

    // 4. Collapse drawer -> reload -> stays collapsed AND preserves remembered 340px on re-expand
    await evalJs(`window.__E2E__.clickDrawerToggle()`);
    await sleep(60);
    s = await evalJs(`window.__E2E__.readDomSnapshot()`);
    assert(
      s.drawerExpanded === false && s.drawerRectHeight === 44 && s.legacyRaw === '340',
      `Collapse must snap to 44px while preserving legacy expanded height 340: ${JSON.stringify(s)}`
    );
    await reloadAndWait();
    const collapsedReload = await evalJs('window.__E2E__.getFirstMountSnapshot()');
    assert(
      collapsedReload.activeScaleLabel === '小' &&
        collapsedReload.drawerExpanded === false &&
        collapsedReload.drawerRectHeight === 44 &&
        collapsedReload.legacyRaw === '340',
      `Reload after collapse must keep 小 + collapsed 44px + remembered 340: ${JSON.stringify(collapsedReload)}`
    );
    await snapShot('03-after-reload-collapsed.png');

    await evalJs(`window.__E2E__.clickDrawerToggle()`);
    await sleep(60);
    s = await evalJs(`window.__E2E__.readDomSnapshot()`);
    assert(
      s.drawerExpanded === true && s.drawerRectHeight === 340,
      `Re-expanding after collapsed reload must restore remembered 340px: ${JSON.stringify(s)}`
    );

    // Drag down past collapse threshold -> collapses to 44px and keeps 340px remembered
    await evalJs(`window.__E2E__.dragDrawerBy(290)`);
    await sleep(60);
    s = await evalJs(`window.__E2E__.readDomSnapshot()`);
    assert(
      s.drawerExpanded === false && s.drawerRectHeight === 44 && s.legacyRaw === '340',
      `Dragging below threshold must collapse cleanly and preserve 340px: ${JSON.stringify(s)}`
    );

    // Drag up from collapsed to 85px (between 72 and 120) -> snaps visual & saved height consistently to 120px
    await evalJs(`window.__E2E__.dragDrawerBy(-41)`);
    await sleep(60);
    s = await evalJs(`window.__E2E__.readDomSnapshot()`);
    assert(
      s.drawerExpanded === true && s.drawerRectHeight === 120 && s.legacyRaw === '120',
      `Dragging to 85px must snap visual and persisted height consistently to 120px: ${JSON.stringify(s)}`
    );
    console.log('[PASS] Browser 4: Collapse/re-expand, drag-to-collapse, and drag-snap consistency verified.');

    // 5. Legacy-only migration in real browser
    await evalJs(`localStorage.removeItem('dsh.pixel-studio.ui-state'); localStorage.setItem('dsh-pixel-pm-drawer-height', '360');`);
    await reloadAndWait();
    s = await evalJs('window.__E2E__.getFirstMountSnapshot()');
    assert(
      s.activeScaleLabel === '中' && s.drawerExpanded === false && s.drawerRectHeight === 44 && s.legacyRaw === '360',
      `Legacy-only boot must start collapsed without touching legacy key: ${JSON.stringify(s)}`
    );
    await evalJs(`window.__E2E__.clickDrawerToggle()`);
    await sleep(60);
    s = await evalJs('window.__E2E__.readDomSnapshot()');
    assert(
      s.drawerExpanded === true && s.drawerRectHeight === 360,
      `Expanding after legacy-only boot must open to migrated 360px: ${JSON.stringify(s)}`
    );
    console.log('[PASS] Browser 5: Legacy dsh-pixel-pm-drawer-height migration verified.');

    // 6. Corrupt storage fallback in real browser
    await evalJs(`localStorage.setItem('dsh.pixel-studio.ui-state', '{corrupt-json'); localStorage.setItem('dsh-pixel-pm-drawer-height', 'oops');`);
    await reloadAndWait();
    s = await evalJs('window.__E2E__.getFirstMountSnapshot()');
    const errsAfterCorrupt = await evalJs('window.__E2E__.getErrors()');
    assert(errsAfterCorrupt.length === 0, `Corrupt storage must produce zero runtime errors: ${JSON.stringify(errsAfterCorrupt)}`);
    assert(
      s.activeScaleLabel === '中' && s.drawerExpanded === false && s.drawerRectHeight === 44,
      `Corrupt storage must fall back cleanly to defaults: ${JSON.stringify(s)}`
    );
    console.log('[PASS] Browser 6: Corrupt localStorage fallback produces zero errors and safe defaults.');

    // 7. Short viewport clamp + non-destructive preference preservation + tall recovery
    await evalJs(
      `localStorage.setItem('dsh.pixel-studio.ui-state', JSON.stringify({ version: 1, pixelScale: 2.15, drawerExpanded: true, drawerExpandedHeight: 420 })); localStorage.setItem('dsh-pixel-pm-drawer-height', '420');`
    );
    await setViewport(960, 340);
    await reloadAndWait();
    const shortSnap = await evalJs('window.__E2E__.getFirstMountSnapshot()');
    assert(
      shortSnap.activeScaleLabel === '大' &&
        shortSnap.drawerExpanded === true &&
        shortSnap.drawerRectHeight <= 225 &&
        shortSnap.visibleCanvasAboveDrawer >= 60 &&
        shortSnap.drawerTop > shortSnap.headerBottom,
      `Short 340px viewport must synchronously clamp drawer and preserve visible canvas above it: ${JSON.stringify(shortSnap)}`
    );
    const persistedDuringShort = JSON.parse(shortSnap.unifiedRaw);
    assert(
      persistedDuringShort.drawerExpandedHeight === 420 && shortSnap.legacyRaw === '420',
      `Temporary short viewport clamp must NOT overwrite saved 420px preference: ${JSON.stringify(shortSnap)}`
    );
    await snapShot('04-short-viewport-clamped.png');

    // Widen/heighten back to 1280x820 -> drawer automatically recovers 420px
    await setViewport(1280, 820);
    await sleep(160);
    const tallSnap = await evalJs('window.__E2E__.readDomSnapshot()');
    assert(
      tallSnap.activeScaleLabel === '大' &&
        tallSnap.drawerExpanded === true &&
        tallSnap.drawerRectHeight === 420,
      `Restoring viewport to 820px height must recover saved 420px drawer height: ${JSON.stringify(tallSnap)}`
    );
    await snapShot('05-restored-tall-viewport-420.png');
    console.log('[PASS] Browser 7: Short viewport clamp keeps canvas visible without clobbering 420px preference, and restores 420px when viewport grows.');

    // 8. Zoom segmented control (小/中/大): sans-serif font (no SimSun/serif/monospace fallback),
    // vertical alignment, single-line non-overflow, and Dark + Light theme × Wide + Narrow verification.
    await evalJs(`(() => {
      let themeStyle = document.getElementById('dsh-theme-tokens');
      if (!themeStyle) {
        themeStyle = document.createElement('style');
        themeStyle.id = 'dsh-theme-tokens';
        document.head.appendChild(themeStyle);
      }
      themeStyle.textContent = \`
        body[data-dsh-theme="light"] {
          --dsw-alias-bg-base: rgb(255, 255, 255);
          --dsw-alias-bg-layer-1: rgb(255, 255, 255);
          --dsw-alias-bg-layer-2: rgb(255, 255, 255);
          --dsw-specific-sidebar-fill: rgb(249, 250, 251);
          --dsw-specific-sidebar-nav-item-active: rgb(235, 238, 242);
          --dsw-alias-interactive-bg-active: rgba(38, 49, 72, 0.1);
          --dsw-alias-border-l1: rgba(0, 0, 0, 0.04);
          --dsw-alias-border-l2: rgba(0, 0, 0, 0.1);
          --dsw-alias-label-primary: rgb(15, 17, 21);
          --dsw-alias-label-secondary: rgb(97, 102, 107);
          --dsw-alias-state-business-primary: rgb(65, 118, 230);
          background: var(--dsw-alias-bg-base);
          color: var(--dsw-alias-label-primary);
        }
        body[data-dsh-theme="dark"] {
          --dsw-alias-bg-base: rgb(21, 21, 23);
          --dsw-alias-bg-layer-1: rgb(35, 35, 36);
          --dsw-alias-bg-layer-2: rgb(44, 44, 46);
          --dsw-specific-sidebar-fill: rgb(27, 27, 28);
          --dsw-specific-sidebar-nav-item-active: rgb(67, 69, 74);
          --dsw-alias-interactive-bg-active: rgba(255, 255, 255, 0.14);
          --dsw-alias-border-l1: rgba(255, 255, 255, 0.06);
          --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
          --dsw-alias-label-primary: rgb(249, 250, 251);
          --dsw-alias-label-secondary: rgb(207, 211, 214);
          --dsw-alias-state-business-primary: rgb(122, 170, 255);
          background: var(--dsw-alias-bg-base);
          color: var(--dsw-alias-label-primary);
        }
      \`;
    })()`);

    const parseRgba = (css) => {
      const m = String(css || '').match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const composite = (fg, bg) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a),
      a: 1
    });
    const relLum = ({ r, g, b }) => {
      const ch = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
    };
    const contrastRatio = (c1, c2) => {
      const l1 = relLum(c1);
      const l2 = relLum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const fontMatrix = [
      { theme: 'dark', width: 1280, height: 720, showWorkbench: true, scale: '小', file: '06-zoom-seg-dark-wide.png' },
      { theme: 'dark', width: 380, height: 680, showWorkbench: false, scale: '中', file: '07-zoom-seg-dark-narrow.png' },
      { theme: 'light', width: 1280, height: 720, showWorkbench: true, scale: '小', file: '08-zoom-seg-light-wide.png' },
      { theme: 'light', width: 380, height: 680, showWorkbench: false, scale: '大', file: '09-zoom-seg-light-narrow.png' }
    ];
    const observedPlatformFonts = new Set();

    for (const tc of fontMatrix) {
      await setViewport(tc.width, tc.height, 2);
      await evalJs(`(() => {
        document.body.setAttribute('data-dsh-theme', ${JSON.stringify(tc.theme)});
        if (${JSON.stringify(tc.theme)} === 'dark') {
          document.body.setAttribute('data-ds-dark-theme', '');
        } else {
          document.body.removeAttribute('data-ds-dark-theme');
        }
        const hasWorkbench = Boolean(document.querySelector('.pm-studio-right'));
        if (hasWorkbench !== ${JSON.stringify(tc.showWorkbench)}) {
          const toggleBtn = [...document.querySelectorAll('.pm-studio-header-right > button')].find((b) =>
            (b.getAttribute('title') || '').includes('工作台')
          );
          if (toggleBtn) toggleBtn.click();
        }
        window.__E2E__.clickScale(${JSON.stringify(tc.scale)});
      })()`);
      await sleep(140);

      const metrics = await evalJs(`(() => {
        const header = document.querySelector('.pm-studio-header');
        const seg = document.querySelector('.pm-studio-seg');
        const btns = [...document.querySelectorAll('.pm-studio-seg-btn')];
        const headerRect = header.getBoundingClientRect();
        const segRect = seg.getBoundingClientRect();
        const headerBg = getComputedStyle(header).backgroundColor;
        const segBg = getComputedStyle(seg).backgroundColor;
        return {
          headerBg,
          segBg,
          headerRect: { left: headerRect.left, top: headerRect.top, width: headerRect.width, height: headerRect.height, right: headerRect.right },
          segRect: { left: segRect.left, top: segRect.top, width: segRect.width, height: segRect.height, right: segRect.right },
          buttons: btns.map((btn) => {
            const cs = getComputedStyle(btn);
            const r = btn.getBoundingClientRect();
            return {
              label: btn.textContent.trim(),
              active: btn.classList.contains('active'),
              fontFamily: cs.fontFamily,
              fontSize: cs.fontSize,
              fontWeight: Number(cs.fontWeight) || 400,
              color: cs.color,
              backgroundColor: cs.backgroundColor,
              whiteSpace: cs.whiteSpace,
              scrollWidth: btn.scrollWidth,
              clientWidth: btn.clientWidth,
              rect: { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right }
            };
          })
        };
      })()`);

      assert(metrics.buttons.length === 3, `${tc.theme}/${tc.width}: expected 3 zoom buttons`);
      assert(
        metrics.buttons.map((b) => b.label).join(',') === '小,中,大',
        `${tc.theme}/${tc.width}: unexpected zoom labels ${JSON.stringify(metrics.buttons.map((b) => b.label))}`
      );
      assert(
        metrics.segRect.height <= 26 && metrics.segRect.right <= metrics.headerRect.right + 1,
        `${tc.theme}/${tc.width}: zoom control overflowed or grew too tall: ${JSON.stringify(metrics.segRect)} vs ${JSON.stringify(metrics.headerRect)}`
      );

      const headerRgb = parseRgba(metrics.headerBg);
      const segRgb = composite(parseRgba(metrics.segBg), headerRgb);
      const segCenterY = metrics.segRect.top + metrics.segRect.height / 2;

      for (const b of metrics.buttons) {
        assert(
          b.fontFamily.toLowerCase().includes('sans-serif') &&
            !/monospace|consolas|menlo|sfmono|simsun|nsimsun|songti|mingliu|times/i.test(b.fontFamily) &&
            !/(^|[^-])serif\b/i.test(b.fontFamily),
          `${tc.theme}/${tc.width} [${b.label}]: computed fontFamily fell back to serif/monospace: ${b.fontFamily}`
        );
        assert(
          b.whiteSpace === 'nowrap' && b.scrollWidth <= b.clientWidth + 1 && b.rect.height <= 22,
          `${tc.theme}/${tc.width} [${b.label}]: wrapped or overflowed: ${JSON.stringify(b)}`
        );
        const btnCenterY = b.rect.top + b.rect.height / 2;
        assert(
          Math.abs(btnCenterY - segCenterY) <= 1.5,
          `${tc.theme}/${tc.width} [${b.label}]: vertical alignment off (${btnCenterY} vs ${segCenterY})`
        );
        const bgRgb = b.active ? composite(parseRgba(b.backgroundColor), segRgb) : segRgb;
        const fgRgb = composite(parseRgba(b.color), bgRgb);
        const ratio = contrastRatio(fgRgb, bgRgb);
        assert(
          ratio >= 4.5,
          `${tc.theme}/${tc.width} [${b.label}] (${b.active ? 'active' : 'inactive'}): contrast ${ratio.toFixed(2)} < 4.5`
        );
        if (b.active) {
          assert(b.label === tc.scale, `${tc.theme}/${tc.width}: active label mismatch (${b.label} !== ${tc.scale})`);
          assert(b.fontWeight >= 600, `${tc.theme}/${tc.width}: active fontWeight too light (${b.fontWeight})`);
        }
      }

      // Inspect actual OS platform fonts rendered by Chromium for 小/中/大
      const { root } = await send('DOM.getDocument', { depth: 1 });
      const { nodeIds } = await send('DOM.querySelectorAll', {
        nodeId: root.nodeId,
        selector: '.pm-studio-seg-btn'
      });
      assert(nodeIds.length === 3, `${tc.theme}/${tc.width}: CDP querySelectorAll expected 3 zoom buttons`);
      for (let i = 0; i < nodeIds.length; i++) {
        const { fonts } = await send('CSS.getPlatformFontsForNode', { nodeId: nodeIds[i] });
        assert(fonts && fonts.length > 0, `${tc.theme}/${tc.width}: no platform fonts reported for button #${i}`);
        for (const f of fonts) {
          observedPlatformFonts.add(f.familyName);
          assert(
            !/simsun|nsimsun|songti|mingliu|pmingliu|fangsong|kaiti|times|georgia|consolas|courier|menlo|serif/i.test(
              f.familyName
            ),
            `${tc.theme}/${tc.width} button #${i}: rendered serif/monospace platform font "${f.familyName}"`
          );
        }
      }

      // Capture high-DPI header + zoom segmented control strip for visual inspection
      const clipX = Math.max(0, Math.floor(metrics.headerRect.left));
      const clipY = Math.max(0, Math.floor(metrics.headerRect.top));
      const clipW = Math.min(tc.width, Math.ceil(metrics.headerRect.width));
      const clipH = Math.ceil(metrics.headerRect.height + 24);
      await snapShot(tc.file, { x: clipX, y: clipY, width: clipW, height: clipH, scale: 1 });
    }

    await setViewport(1280, 820, 1);
    console.log(
      `[PASS] Browser 8: Zoom segmented control (小/中/大) verified sans-serif across Dark/Light × Wide/Narrow (platform fonts: ${[...observedPlatformFonts].join(', ')}).`
    );

    const allErrors = await evalJs('window.__E2E__.getErrors()');
    assert(allErrors.length === 0, `Unexpected browser runtime errors: ${JSON.stringify(allErrors)}`);

    ws.close();
  } finally {
    try {
      browser.kill();
    } catch {
      // ignore
    }
    server.close();
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup lock on Windows
    }
  }
}

const screenshotArgIndex = process.argv.indexOf('--screenshot-dir');
const screenshotDir = screenshotArgIndex >= 0 ? process.argv[screenshotArgIndex + 1] : null;

runUnitTests();
await runBrowserTests(screenshotDir);
console.log('[DONE] Studio UI persistence unit + real-browser regression suite passed.');
