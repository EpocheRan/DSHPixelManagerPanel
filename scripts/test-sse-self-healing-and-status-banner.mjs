import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SSE_RETRY_STATUS_MESSAGE,
  reconnectStudioSnapshot,
  subscribeStudioSnapshot
} from '../dist/client/api.js';
import { STUDIO_CSS } from '../dist/client/styles.js';
import { SseBroker } from '../dist/host/sse-broker.js';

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

function makeSnapshot(revision, hostInstanceId = 'host-sse-test-1', extraLeaderName = 'SSE Studio') {
  return {
    version: 1,
    hostInstanceId,
    revision,
    serverTimeMs: Date.now(),
    leaders: [
      {
        id: 'pm-sse',
        archiveId: 'arc-sse',
        workspaceId: 'ws-sse',
        workspacePath: '/tmp/ws-sse',
        name: extraLeaderName,
        short: 'SS',
        accent: '#4e8ef7',
        pmSessionId: 'pm-sess-1',
        quickQaSessionId: 'qa-sess-1',
        quickQa: {
          sessionId: 'qa-sess-1',
          title: '快速问答测试',
          status: 'idle'
        },
        quickQas: [
          {
            sessionId: 'qa-sess-1',
            title: '快速问答测试',
            status: 'idle'
          }
        ],
        timeline: [],
        pendingNotes: [],
        repoSources: [],
        readCompletedSessionIds: []
      }
    ],
    tasks: [
      {
        id: 'task-sse-1',
        pmId: 'pm-sse',
        sessionId: 'desk-sess-1',
        title: 'SSE 自愈测试工位',
        status: 'running',
        subagents: 0,
        updatedAt: new Date().toISOString()
      }
    ],
    unboundArchives: []
  };
}

// ============================================================================
// PART A: Host SseBroker heartbeat, headers, delta fanout & leak-free cleanup
// ============================================================================
async function runHostSseBrokerTests() {
  const broker = new SseBroker({ heartbeatIntervalMs: 50 });
  let latestSnap = makeSnapshot(1);

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/events') {
      broker.connect(req, res, latestSnap, { delta: u.searchParams.get('delta') === '1' });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. Connect client, verify headers, initial snapshot, heartbeat pings, and delta frame
    const received = [];
    let headersSeen = null;
    const req1 = http.get(`http://127.0.0.1:${port}/events?delta=1`, (res) => {
      headersSeen = res.headers;
      res.setEncoding('utf8');
      res.on('data', (chunk) => received.push(chunk));
    });

    const waitUntil = async (fn, label, timeoutMs = 3000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Host SSE wait timeout: ${label}`);
    };

    await waitUntil(() => received.join('').includes('event: snapshot'), 'initial snapshot frame');
    assert(
      String(headersSeen?.['content-type'] || '').includes('text/event-stream'),
      `Expected text/event-stream header, got ${headersSeen?.['content-type']}`
    );
    assert(
      String(headersSeen?.['x-accel-buffering'] || '') === 'no',
      `Expected X-Accel-Buffering: no, got ${headersSeen?.['x-accel-buffering']}`
    );
    assert(broker.clientCount === 1, `Expected clientCount=1, got ${broker.clientCount}`);

    // Wait for at least 2 heartbeat pings
    await waitUntil(
      () => (received.join('').match(/: ping\n\n/g) || []).length >= 2,
      'at least 2 : ping heartbeats'
    );

    // Broadcast revision 2 and confirm delta frame is delivered
    latestSnap = makeSnapshot(2);
    broker.broadcast(latestSnap);
    await waitUntil(
      () => received.join('').includes('event: snapshot_delta'),
      'incremental snapshot_delta frame'
    );

    // Destroy client 1 -> broker must remove client & clear heartbeat timer
    req1.destroy();
    await waitUntil(() => broker.clientCount === 0, 'clientCount=0 after client disconnect');

    // 2. Connect client 2 -> dispose() must cleanly end response & clear timers
    let client2Ended = false;
    let client2Chunks = '';
    const req2 = http.get(`http://127.0.0.1:${port}/events?delta=1`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        client2Chunks += chunk;
      });
      res.on('end', () => {
        client2Ended = true;
      });
    });

    await waitUntil(() => client2Chunks.includes('event: snapshot'), 'client 2 initial snapshot');
    assert(broker.clientCount === 1, 'Expected clientCount=1 for client 2');
    broker.dispose();
    assert(broker.clientCount === 0, 'Expected clientCount=0 immediately after dispose()');
    await waitUntil(() => client2Ended, 'client 2 response ended on dispose()');
    req2.destroy();

    // Wait 120ms to ensure no late timers throw or resurrect clients
    await new Promise((r) => setTimeout(r, 120));
    assert(broker.clientCount === 0, 'clientCount must remain 0 after dispose');

    console.log('[PASS] PART A: Host SseBroker heartbeats, headers, delta broadcast & disconnect/dispose cleanup.');
  } finally {
    broker.dispose();
    await new Promise((resolve) => server.close(resolve));
  }
}

// ============================================================================
// PART B: Client api.ts self-healing engine (debounce, CLOSED backoff, manual reconnect, cleanup)
// ============================================================================
async function runClientApiUnitTests() {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origEventSource = globalThis.EventSource;
  const origFetch = globalThis.fetch;

  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const scheduledDelays = [];

  globalThis.setTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    const safeDelay = Math.max(0, Number(delay) || 0);
    scheduledDelays.push(safeDelay);
    timers.set(id, { id, fn, due: now + safeDelay, delay: safeDelay });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };

  function advanceTime(ms) {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const entry of timers.values()) {
        if (entry.due <= target && (!earliest || entry.due < earliest.due || (entry.due === earliest.due && entry.id < earliest.id))) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      now = earliest.due;
      earliest.fn();
    }
    now = target;
  }

  const createdSources = [];
  class FakeEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor(url, init) {
      this.url = url;
      this.init = init;
      this.readyState = FakeEventSource.CONNECTING;
      this.onopen = null;
      this.onerror = null;
      this.closed = false;
      this._listeners = new Map();
      createdSources.push(this);
    }
    addEventListener(type, fn) {
      const set = this._listeners.get(type) || new Set();
      set.add(fn);
      this._listeners.set(type, set);
    }
    emit(type, data) {
      const set = this._listeners.get(type);
      if (!set) return;
      for (const fn of set) fn({ data });
    }
    triggerOpen() {
      this.readyState = FakeEventSource.OPEN;
      this.onopen?.();
    }
    triggerError(nextReadyState = FakeEventSource.CONNECTING) {
      this.readyState = nextReadyState;
      this.onerror?.();
    }
    close() {
      this.closed = true;
      this.readyState = FakeEventSource.CLOSED;
    }
  }

  let fetchCalls = 0;
  let fetchRevision = 10;
  let fetchShouldFail = false;

  globalThis.EventSource = FakeEventSource;
  globalThis.fetch = async (url) => {
    fetchCalls += 1;
    if (fetchShouldFail) {
      return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
    }
    if (String(url).includes('/snapshot')) {
      return {
        ok: true,
        status: 200,
        json: async () => makeSnapshot(fetchRevision++)
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  try {
    const snapshots = [];
    const errors = [];
    let recoverCount = 0;

    // 1. Transient error inside debounce window (<1800ms) must NOT flash error, and recovery triggers resync fetch
    const unsub1 = subscribeStudioSnapshot(
      (snap) => snapshots.push(snap.revision),
      (err) => errors.push(err),
      () => {
        recoverCount += 1;
      }
    );
    assert(createdSources.length === 1, 'Must create 1 EventSource on first subscribe');
    const es1 = createdSources[0];
    es1.triggerOpen();
    assert(fetchCalls === 0, 'Initial healthy onopen must not trigger redundant resync fetch');

    es1.triggerError(FakeEventSource.CONNECTING);
    advanceTime(900);
    assert(errors.length === 0, 'Transient error at 900ms must not fire before debounce');
    es1.triggerOpen();
    advanceTime(2000);
    assert(errors.length === 0, 'Recovered transient error must never fire onError');
    await Promise.resolve();
    await Promise.resolve();
    assert(fetchCalls === 1, `Recovery onopen after error must trigger 1 resync fetch, got ${fetchCalls}`);

    // 2. CLOSED state triggers exponential backoff: 1s -> 2s -> 4s -> 8s -> 15s -> 15s
    scheduledDelays.length = 0;
    const baseSourcesCount = createdSources.length;
    es1.triggerError(FakeEventSource.CLOSED);
    assert(es1.closed === true, 'Dead CLOSED EventSource must be closed and discarded');

    const expectedBackoffs = [1000, 2000, 4000, 8000, 15000, 15000];
    let elapsedTotal = 0;
    for (let i = 0; i < expectedBackoffs.length; i += 1) {
      const waitMs = expectedBackoffs[i];
      advanceTime(waitMs - 1);
      assert(
        createdSources.length === baseSourcesCount + i,
        `Attempt ${i + 1} must not fire before ${waitMs}ms`
      );
      advanceTime(1);
      elapsedTotal += waitMs;
      assert(
        createdSources.length === baseSourcesCount + i + 1,
        `Attempt ${i + 1} must create new EventSource at exactly ${waitMs}ms`
      );
      if (elapsedTotal >= 1800) {
        assert(
          errors.length === 1 && errors[0] === SSE_RETRY_STATUS_MESSAGE,
          `Error must fire exactly once after 1800ms debounce, got ${JSON.stringify(errors)}`
        );
      }
      // Fail again with CLOSED unless last step
      const latest = createdSources[createdSources.length - 1];
      if (i < expectedBackoffs.length - 1) {
        latest.triggerError(FakeEventSource.CLOSED);
      }
    }

    // Now let the latest EventSource succeed -> must fire onRecover & reset backoff to 1000ms
    const healedEs = createdSources[createdSources.length - 1];
    healedEs.triggerOpen();
    assert(recoverCount === 1, `Expected recoverCount=1 after healing from error, got ${recoverCount}`);

    // Trigger another CLOSED failure and confirm backoff reset back to 1000ms!
    const countBeforeResetCheck = createdSources.length;
    healedEs.triggerError(FakeEventSource.CLOSED);
    advanceTime(999);
    assert(createdSources.length === countBeforeResetCheck, 'Reset backoff must wait 1000ms');
    advanceTime(1);
    assert(createdSources.length === countBeforeResetCheck + 1, 'Reset backoff must reconnect at 1000ms');

    // 3. ensureSharedEventSource detects CLOSED on new subscriber immediately
    const esStuck = createdSources[createdSources.length - 1];
    esStuck.readyState = FakeEventSource.CLOSED; // silently marked CLOSED without firing onerror
    const countBeforeSub2 = createdSources.length;
    const unsub2 = subscribeStudioSnapshot(() => undefined);
    assert(
      createdSources.length === countBeforeSub2 + 1,
      'ensureSharedEventSource must immediately rebuild when existing ES is CLOSED'
    );
    unsub2();

    // 4. Explicit reconnectStudioSnapshot cancels pending backoff, creates fresh ES & fetches snapshot
    const esForManual = createdSources[createdSources.length - 1];
    esForManual.triggerError(FakeEventSource.CLOSED);
    assert(timers.size >= 1, 'Backoff timer must be pending before manual reconnect');
    const countBeforeManual = createdSources.length;
    const fetchBeforeManual = fetchCalls;
    await reconnectStudioSnapshot();
    assert(
      createdSources.length === countBeforeManual + 1,
      'reconnectStudioSnapshot must immediately create a new EventSource'
    );
    assert(
      fetchCalls === fetchBeforeManual + 1,
      'reconnectStudioSnapshot must fetch latest snapshot immediately'
    );
    const manualEs = createdSources[createdSources.length - 1];
    manualEs.triggerOpen();

    // 5. Unsubscribing last subscriber clears ALL pending timers & closes EventSource
    manualEs.triggerError(FakeEventSource.CLOSED);
    assert(timers.size > 0, 'Timers should be active before unsubscribe');
    unsub1();
    assert(timers.size === 0, `All timers must be cleared when last subscriber leaves, remaining=${timers.size}`);

    // Confirm CSS contains required status banner selectors & semantic tokens
    for (const selector of [
      '.pm-studio-status-banner',
      '.pm-studio-status-banner-reconnect',
      '.pm-studio-status-banner-close',
      '--dsw-alias-state-warn-primary',
      ':focus-visible'
    ]) {
      assert(STUDIO_CSS.includes(selector), `STUDIO_CSS missing required rule/token: ${selector}`);
    }

    console.log('[PASS] PART B: Client api.ts debounce, CLOSED exponential backoff, recovery resync, manual reconnect & timer cleanup.');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.EventSource = origEventSource;
    globalThis.fetch = origFetch;
  }
}

// ============================================================================
// PART C: Real Headless Chromium E2E (Real EventSource + Real SseBroker + Real PmWorkbench)
// ============================================================================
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

  const isolatedDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-sse-dsh-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-sse-chrome-'));
  process.env.DSH_HOME = isolatedDshHome;

  const broker = new SseBroker({ heartbeatIntervalMs: 500 });
  let sseMode = 'ok'; // 'ok' | '503'
  let revision = 1;
  let eventsRequestCount = 0;
  let snapshotFetchCount = 0;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (reqUrl.pathname === '/api/pixel-office-pm/events') {
      eventsRequestCount += 1;
      if (sseMode === '503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Reloading plugin host' }));
        return;
      }
      broker.connect(req, res, makeSnapshot(revision), { delta: reqUrl.searchParams.get('delta') === '1' });
      return;
    }

    if (reqUrl.pathname === '/api/pixel-office-pm/snapshot') {
      snapshotFetchCount += 1;
      if (sseMode === '503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Reloading plugin host' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(makeSnapshot(revision)));
      return;
    }

    if (reqUrl.pathname === '/harness.html') {
      const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>SSE Self-Healing & Status Banner E2E</title>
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
  #wb-host {
    width: 780px;
    height: 680px;
    margin: 12px;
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
<div id="wb-host"></div>
<script>
${MINI_REACT_SOURCE}
window.__errors = [];
window.addEventListener('error', (e) => window.__errors.push(String(e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => window.__errors.push(String(e.reason)));
</script>
<script type="module">
import * as api from '/dist/client/api.js';
import { createPmWorkbench } from '/dist/client/components/PmWorkbench.js';

const PmWorkbench = createPmWorkbench(window.React, {
  get: () => undefined,
  services: {},
  request: async () => ({ ok: true })
});

const hostEl = document.getElementById('wb-host');
let currentSnapshot = null;
let activeTarget = { type: 'leader', pmId: 'pm-sse' };
let statusNotice = null;
let sseReconnecting = false;
window.__sseErrorEvents = 0;
window.__sseRecoverEvents = 0;
window.__snapshotRevisions = [];

let rootHandle = null;
function renderApp() {
  const leader = currentSnapshot?.leaders?.[0] ?? null;
  const tasks = currentSnapshot?.tasks ?? [];
  const fn = () => window.React.createElement(PmWorkbench, {
    leader,
    tasks,
    activeTarget,
    unboundArchives: [],
    busy: false,
    statusMessage: statusNotice?.message ?? null,
    statusKind: statusNotice?.kind,
    sseReconnecting,
    onDismissStatusMessage: () => {
      statusNotice = null;
      renderApp();
    },
    onReconnectSse: () => {
      sseReconnecting = true;
      renderApp();
      void api.reconnectStudioSnapshot().finally(() => {
        sseReconnecting = false;
        renderApp();
      });
    },
    onSelectTarget: (next) => {
      activeTarget = next;
      renderApp();
    },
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
    onMarkTaskRead: () => undefined,
    onRetryTask: () => undefined
  });
  if (!rootHandle) rootHandle = window.React.mount(hostEl, fn, 'sse-e2e-root');
  else rootHandle.rerender(fn);
}

api.subscribeStudioSnapshot(
  (snap) => {
    currentSnapshot = snap;
    window.__snapshotRevisions.push(snap.revision);
    renderApp();
  },
  (msg) => {
    window.__sseErrorEvents += 1;
    statusNotice = statusNotice && statusNotice.kind === 'error' ? statusNotice : { message: msg, kind: 'sse' };
    renderApp();
  },
  () => {
    window.__sseRecoverEvents += 1;
    sseReconnecting = false;
    if (statusNotice && statusNotice.kind === 'sse') {
      statusNotice = null;
    }
    renderApp();
  }
);

window.__setTarget = (t) => {
  activeTarget = t;
  renderApp();
};
window.__setBusinessError = (msg) => {
  statusNotice = msg ? { message: msg, kind: 'error' } : null;
  renderApp();
};
window.__setViewportAndTheme = ({ theme, width }) => {
  if (theme === 'dark') document.body.setAttribute('data-ds-dark-theme', 'true');
  else document.body.removeAttribute('data-ds-dark-theme');
  hostEl.style.width = width + 'px';
};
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
  const cdpPort = 19300 + Math.floor(Math.random() * 4000);

  const chrome = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1280,900',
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
    const waitFor = async (expr, label, timeoutMs = 9000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await evalJs(expr)) return;
        await tick(50);
      }
      const errs = await evalJs('window.__errors || []').catch(() => []);
      throw new Error(`Timed out waiting for: ${label} (errors=${JSON.stringify(errs)})`);
    };

    await waitFor('Boolean(window.__ready) && window.__snapshotRevisions.includes(1)', 'initial SSE snapshot rev=1');
    assert((await evalJs('document.querySelector(".pm-studio-status-banner")')) === null, 'No banner on healthy start');

    // Scenario 1: Transient disconnect (<1800ms) recovers cleanly with ZERO banner flash!
    const eventsBeforeBlip = eventsRequestCount;
    broker.dispose(); // drops SSE connection cleanly; retry: 800 reconnects inside 1800ms debounce
    revision = 2;
    await waitFor('window.__snapshotRevisions.includes(2)', 'reconnected rev=2 after transient blip', 6000);
    // Wait past debounce window to confirm pending error timer was cancelled on open/snapshot
    await tick(400);
    const blipBanner = await evalJs('Boolean(document.querySelector(".pm-studio-status-banner"))');
    const blipErrCount = await evalJs('window.__sseErrorEvents');
    assert(eventsRequestCount > eventsBeforeBlip, 'Browser must have reconnected to /events');
    assert(blipErrCount === 0, `Transient reconnect inside debounce window must emit 0 errors, got ${blipErrCount}`);
    assert(!blipBanner, 'Banner must not flash or linger on transient recovery');

    // Scenario 2: Real 503 forces Chromium EventSource into CLOSED (2) -> banner appears -> server recovers -> auto backoff rebuilds & clears banner!
    sseMode = '503';
    broker.dispose(); // close current stream so client reconnects into 503 and enters EventSource.CLOSED!
    await waitFor(
      'Boolean(document.querySelector("[data-pm-status-banner=\\"sse\\"]"))',
      'SSE status banner after 503 CLOSED + 1800ms debounce',
      8000
    );

    const sseBannerInfo = await evalJs(`(() => {
      const el = document.querySelector('[data-pm-status-banner="sse"]');
      const reconnectBtn = el?.querySelector('[data-pm-status-reconnect="true"]');
      const closeBtn = el?.querySelector('[data-pm-status-dismiss="true"]');
      const svgs = el?.querySelectorAll('svg')?.length || 0;
      const text = el?.textContent || '';
      const hasEmoji = /\\p{Extended_Pictographic}/u.test(text);
      return {
        text,
        hasReconnect: Boolean(reconnectBtn),
        reconnectLabel: reconnectBtn?.textContent?.trim(),
        hasClose: Boolean(closeBtn),
        closeAria: closeBtn?.getAttribute('aria-label'),
        svgs,
        hasEmoji
      };
    })()`);
    assert(sseBannerInfo.text.includes(SSE_RETRY_STATUS_MESSAGE), `Expected SSE retry text, got ${sseBannerInfo.text}`);
    assert(sseBannerInfo.hasReconnect && sseBannerInfo.reconnectLabel === '立即重连', 'Must render 立即重连 button');
    assert(sseBannerInfo.hasClose && sseBannerInfo.closeAria === '关闭提示', 'Must render Crisp SVG close button with aria-label');
    assert(sseBannerInfo.svgs >= 3, `Expected Crisp SVG icons (status + reconnect + close), got ${sseBannerInfo.svgs}`);
    assert(!sseBannerInfo.hasEmoji, 'Banner must contain zero Emoji');

    // Dual-theme & wide/narrow visual layout checks while SSE banner is visible
    for (const cfg of [
      { theme: 'dark', width: 780 },
      { theme: 'light', width: 780 },
      { theme: 'dark', width: 340 },
      { theme: 'light', width: 340 }
    ]) {
      await evalJs(`window.__setViewportAndTheme(${JSON.stringify(cfg)})`);
      await tick(60);
      const layout = await evalJs(`(() => {
        const host = document.getElementById('wb-host');
        const banner = document.querySelector('[data-pm-status-banner="sse"]');
        const reconnect = banner.querySelector('[data-pm-status-reconnect="true"]');
        const closeBtn = banner.querySelector('[data-pm-status-dismiss="true"]');
        const br = banner.getBoundingClientRect();
        const rr = reconnect.getBoundingClientRect();
        const cr = closeBtn.getBoundingClientRect();
        const cs = getComputedStyle(banner);
        return {
          hostOverflow: host.scrollWidth > host.clientWidth + 1,
          bannerOverflow: banner.scrollWidth > banner.clientWidth + 1,
          reconnectInside: rr.left >= br.left - 1 && rr.right <= br.right + 1,
          closeInside: cr.left >= br.left - 1 && cr.right <= br.right + 1,
          noOverlap: rr.right <= cr.left + 1,
          bg: cs.backgroundColor,
          color: cs.color
        };
      })()`);
      assert(!layout.hostOverflow && !layout.bannerOverflow, `Overflow in ${cfg.theme} ${cfg.width}px: ${JSON.stringify(layout)}`);
      assert(layout.reconnectInside && layout.closeInside && layout.noOverlap, `Button geometry broken in ${cfg.theme} ${cfg.width}px: ${JSON.stringify(layout)}`);
    }

    // Restore server to 200 -> automatic exponential backoff MUST rebuild EventSource and auto-clear banner!
    sseMode = 'ok';
    revision = 3;
    await waitFor(
      '!document.querySelector("[data-pm-status-banner=\\"sse\\"]") && window.__snapshotRevisions.includes(3)',
      'automatic backoff rebuild from CLOSED + auto-clear SSE banner',
      16000
    );

    // Scenario 3: Manual 「立即重连」 button recovery
    sseMode = '503';
    broker.dispose();
    await waitFor(
      'Boolean(document.querySelector("[data-pm-status-banner=\\"sse\\"]"))',
      'SSE banner before manual reconnect',
      8000
    );
    sseMode = 'ok';
    revision = 4;
    const snapFetchBeforeClick = snapshotFetchCount;
    await evalJs('document.querySelector("[data-pm-status-reconnect=\\"true\\"]").click()');
    await waitFor(
      '!document.querySelector("[data-pm-status-banner=\\"sse\\"]") && window.__snapshotRevisions.includes(4)',
      'manual reconnect clears SSE banner and pulls rev=4',
      6000
    );
    assert(snapshotFetchCount > snapFetchBeforeClick, 'Manual reconnect must fetch /snapshot immediately');

    // Scenario 4: Business error visible in PM / Desk / Quick QA views, NOT cleared by SSE recovery, immediately cleared by close button
    await evalJs('window.__setBusinessError("合并失败：工作区存在未解决冲突")');
    for (const target of [
      { type: 'leader', pmId: 'pm-sse' },
      { type: 'desk', pmId: 'pm-sse', taskId: 'task-sse-1' },
      { type: 'qa', pmId: 'pm-sse', sessionId: 'qa-sess-1' }
    ]) {
      await evalJs(`window.__setTarget(${JSON.stringify(target)})`);
      await tick(60);
      const info = await evalJs(`(() => {
        const el = document.querySelector('[data-pm-status-banner="notice"]');
        return {
          exists: Boolean(el),
          text: el?.textContent || '',
          hasReconnect: Boolean(el?.querySelector('[data-pm-status-reconnect="true"]')),
          hasClose: Boolean(el?.querySelector('[data-pm-status-dismiss="true"]'))
        };
      })()`);
      assert(info.exists && info.text.includes('合并失败：工作区存在未解决冲突'), `Business error missing in ${target.type} view`);
      assert(!info.hasReconnect, `Business error must NOT show 立即重连 button in ${target.type} view`);
      assert(info.hasClose, `Business error must show close button in ${target.type} view`);
    }

    // Trigger SSE drop + recovery while business error is displayed -> MUST NOT clear business error!
    revision = 5;
    broker.dispose();
    await waitFor('window.__snapshotRevisions.includes(5)', 'SSE recovery rev=5 while business error visible', 8000);
    const stillVisibleAfterSseRecover = await evalJs(
      'Boolean(document.querySelector("[data-pm-status-banner=\\"notice\\"]"))'
    );
    assert(stillVisibleAfterSseRecover, 'SSE recovery MUST NOT clear unread business operation error');

    // Keyboard focus & click close button -> banner immediately removed from DOM
    const focused = await evalJs(`(() => {
      const btn = document.querySelector('[data-pm-status-dismiss="true"]');
      btn.focus();
      const isFocused = document.activeElement === btn;
      btn.click();
      return isFocused;
    })()`);
    assert(focused, 'Close button must be keyboard focusable');
    await waitFor('!document.querySelector(".pm-studio-status-banner")', 'banner removed after clicking close');

    const pageErrors = await evalJs('window.__errors');
    assert(Array.isArray(pageErrors) && pageErrors.length === 0, `Uncaught page errors: ${JSON.stringify(pageErrors)}`);

    console.log('[PASS] PART C: Headless Chromium E2E passed (CLOSED auto-heal, manual reconnect, PM/Desk/QA dismiss, business error isolation, dark/light & narrow/wide).');
  } finally {
    if (cdp) {
      try {
        cdp.close();
      } catch {
        // ignore
      }
    }
    try {
      chrome.kill();
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 250));
    broker.dispose();
    await new Promise((resolve) => server.close(resolve));
    for (const dir of [isolatedDshHome, userDataDir]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
      } catch {
        // Windows Chrome may hold profile handle briefly after exit
      }
    }
  }
}

await runHostSseBrokerTests();
await runClientApiUnitTests();
await runBrowserE2E();
console.log('\n[PASS] All SSE self-healing & dismissible status banner tests succeeded.');
