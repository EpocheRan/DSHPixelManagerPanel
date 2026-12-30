import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCREENSHOT_DIR = process.env['SCREENSHOT_DIR'] || '';

const CHROME_CANDIDATES = [
  path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
];

function findBrowser() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No Chrome/Edge executable found for browser verification');
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.email', 'test@example.com']);
  runGit(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n', 'utf8');
  runGit(dir, ['add', 'README.md']);
  runGit(dir, ['commit', '-m', 'init']);
}

async function fetchJson(baseUrl, subPath, body) {
  const res = await fetch(`${baseUrl}/api/pixel-office-pm${subPath}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  return { status: res.status, data };
}

// =============================================================================
// PART 1: Pure helpers + PmStore + RuntimeHub lifecycle & durability tests
// =============================================================================

async function runHostAndLifecycleUnitTests() {
  console.log('\n=== Part 1: Host, PmStore & desk-lifecycle unit tests ===');

  const lifecycle = await import(pathToFileURL(path.resolve(ROOT, 'dist/client/desk-lifecycle.js')).href);
  const { PmStore } = await import(pathToFileURL(path.resolve(ROOT, 'dist/storage/pm-store.js')).href);
  const { RuntimeHub } = await import(pathToFileURL(path.resolve(ROOT, 'dist/host/runtime-hub.js')).href);
  const { WorktreeOrchestrator } = await import(pathToFileURL(path.resolve(ROOT, 'dist/host/worktree-orchestrator.js')).href);
  const { ContextGovernor } = await import(pathToFileURL(path.resolve(ROOT, 'dist/host/context-governor.js')).href);

  // 1a. Cadence constants & visual progression
  assert(
    lifecycle.READ_EXIT_CADENCE.totalMs >= 1500 && lifecycle.READ_EXIT_CADENCE.totalMs <= 3000,
    `READ_EXIT_CADENCE.totalMs must be in 1500..3000ms, got ${lifecycle.READ_EXIT_CADENCE.totalMs}`
  );
  const mockEntry = {
    task: { id: 't1', pmId: 'pm-1', status: 'done', subagents: 0, title: 'T1', progress: 'done', logs: [], seatOrder: 2 },
    startedAt: 1000,
    expiresAt: 1000 + lifecycle.READ_EXIT_CADENCE.totalMs
  };
  const vHold = lifecycle.computeDismissingVisualState(mockEntry, 1200);
  assert(vHold.phase === 'hold' && vHold.opacity === 1, `Expected hold phase at +200ms, got ${JSON.stringify(vHold)}`);
  const vFade = lifecycle.computeDismissingVisualState(mockEntry, 1000 + lifecycle.READ_EXIT_CADENCE.holdMs + 400);
  assert(vFade.phase === 'fade' && vFade.opacity > 0 && vFade.opacity < 1, `Expected fade phase, got ${JSON.stringify(vFade)}`);
  const vGone = lifecycle.computeDismissingVisualState(mockEntry, 1000 + lifecycle.READ_EXIT_CADENCE.totalMs + 10);
  assert(vGone.phase === 'gone' && vGone.opacity === 0, `Expected gone phase, got ${JSON.stringify(vGone)}`);

  // 1b. Revision monotonic guard across same instance vs restart/hot-reload
  assert(
    !lifecycle.shouldAcceptSnapshotRevision({ hostInstanceId: 'boot-1', revision: 5 }, { hostInstanceId: 'boot-1', revision: 4 }),
    'Same-instance stale revision must be rejected'
  );
  assert(
    lifecycle.shouldAcceptSnapshotRevision({ hostInstanceId: 'boot-1', revision: 5 }, { hostInstanceId: 'boot-2', revision: 0 }),
    'New hostInstanceId (hot-reload / restart) must reset and accept revision 0'
  );

  // 1c. Stable comparator must ignore status completely
  const unordered = [
    { id: 's-c', pmId: 'pm-1', status: 'error', seatOrder: 3 },
    { id: 's-a', pmId: 'pm-1', status: 'running', seatOrder: 1 },
    { id: 's-b', pmId: 'pm-1', status: 'done', seatOrder: 2 }
  ];
  unordered.sort((a, b) => lifecycle.compareTasksByStableSeatOrder(a, b));
  assert(
    unordered.map((t) => t.id).join(',') === 's-a,s-b,s-c',
    `Expected stable seat order s-a,s-b,s-c regardless of status, got ${unordered.map((t) => t.id).join(',')}`
  );

  // 1d. PmStore + RuntimeHub: persistence, restart, archive rebind, strict guards, post-read new turn tail append
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-3issues-unit-'));
  const dshHome = path.join(tmpRoot, 'dsh-home');
  const repoDir = path.join(tmpRoot, 'repo');
  initGitRepo(repoDir);

  try {
    const workspaces = [
      {
        id: 'ws-1',
        defaultEnvironmentId: 'env-1',
        title: 'DSHPixelManagerPanel',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        sessionIds: ['s-a', 's-b', 's-c', 's-err', 's-confirm']
      }
    ];
    const runningMap = new Map([
      ['s-a', false],
      ['s-b', true],
      ['s-c', false],
      ['s-err', false],
      ['s-confirm', false]
    ]);

    const makeHub = () => {
      const store = new PmStore(dshHome);
      const listeners = new Map();
      const ctx = {
        get: (name) =>
          ({
            profileContext: { runtimeVersion: '0.4.0-rc.1' },
            workspaceRegistry: {
              environments: { mainDirectory: () => repoDir },
              list: () => workspaces,
              get: (id) => workspaces.find((w) => w.id === id),
              resolveBySession: (sid) => workspaces.find((w) => w.sessionIds.includes(sid))
            },
            sessions: {
              get: (id) => ({ id, header: { id, cwd: repoDir } }),
              list: () => []
            },
            agents: {
              get: (id) => ({ id, status: runningMap.get(id) ? 'running' : 'idle' }),
              list: () => []
            }
          })[name],
        on: (ev, fn) => {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev).add(fn);
          return () => listeners.get(ev)?.delete(fn);
        }
      };
      const hub = new RuntimeHub(ctx, store, new WorktreeOrchestrator(ctx, store), new ContextGovernor(ctx, store));
      const detach = hub.attachHostEvents();
      const emit = (ev, payload) => {
        for (const fn of listeners.get(ev) ?? []) fn(payload);
      };
      return { store, hub, emit, detach };
    };

    const boot1 = makeHub();
    // Drive s-a, s-c to done; s-b running; s-err error; s-confirm paused
    boot1.emit('agent/status', { agent: { id: 's-a' }, status: 'running' });
    boot1.emit('agent/status', { agent: { id: 's-a' }, status: 'idle' });
    boot1.emit('agent/status', { agent: { id: 's-b' }, status: 'running' });
    boot1.emit('agent/status', { agent: { id: 's-c' }, status: 'running' });
    boot1.emit('agent/status', { agent: { id: 's-c' }, status: 'idle' });
    boot1.emit('agent/error', { agent: { id: 's-err' }, error: new Error('boom') });
    boot1.emit('agent/paused', { agent: { id: 's-confirm' } });

    const snap1 = boot1.hub.notifyChanged();
    const leader1 = snap1.leaders[0];
    assert(Boolean(snap1.hostInstanceId), 'StudioSnapshot must expose hostInstanceId');
    assert(Array.isArray(leader1.readCompletedSessionIds), 'PmLeader must expose readCompletedSessionIds');
    assert(leader1.deskSeatOrder && leader1.deskSeatOrder['s-a'] === 1 && leader1.deskSeatOrder['s-b'] === 2 && leader1.deskSeatOrder['s-c'] === 3, `Unexpected deskSeatOrder: ${JSON.stringify(leader1.deskSeatOrder)}`);
    assert(
      snap1.tasks.map((t) => t.id).join(',') === 's-a,s-b,s-c,s-err,s-confirm',
      `Host tasks must be in stable seatOrder, got ${snap1.tasks.map((t) => t.id).join(',')}`
    );

    // Non-done guards must return 409/400/404
    const rRun = await boot1.hub.markTaskRead('pm-ws-1', 's-b');
    assert(!rRun.ok && rRun.statusCode === 409, `Running task must be rejected with 409, got ${JSON.stringify(rRun)}`);
    const rErr = await boot1.hub.markTaskRead('pm-ws-1', 's-err');
    assert(!rErr.ok && rErr.statusCode === 409, `Error task must be rejected with 409`);
    const rConfirm = await boot1.hub.markTaskRead('pm-ws-1', 's-confirm');
    assert(!rConfirm.ok && rConfirm.statusCode === 409, `Confirm task must be rejected with 409`);
    const rEmpty = await boot1.hub.markTaskRead('', '');
    assert(!rEmpty.ok && rEmpty.statusCode === 400, `Empty params must be rejected with 400`);

    // Mark s-a and s-c read (and simulate 20m standby elapsed before restart)
    const rA = await boot1.hub.markTaskRead('pm-ws-1', 's-a');
    assert(rA.ok && rA.statusCode === 200 && rA.snapshot.leaders[0].readCompletedSessionIds.includes('s-a'), 's-a must be persisted and emitted in snapshot');
    const rA2 = await boot1.hub.markTaskRead('pm-ws-1', 's-a');
    assert(rA2.ok && rA2.alreadyRead === true, 'Repeat markTaskRead must be idempotent with alreadyRead=true');
    const rC = await boot1.hub.markTaskRead('pm-ws-1', 's-c');
    assert(rC.ok && rC.snapshot.leaders[0].readCompletedSessionIds.includes('s-c'), 's-c must be emitted in snapshot');
    const archive1 = boot1.store.findMetaByWorkspaceId('ws-1');
    const expiredStandbyIso = new Date(Date.now() - 25 * 60_000).toISOString();
    boot1.store.upsertSessionLifecycle(archive1.archiveId, 's-a', { acknowledgedAt: expiredStandbyIso, lastTouchedAt: expiredStandbyIso });
    boot1.store.upsertSessionLifecycle(archive1.archiveId, 's-c', { acknowledgedAt: expiredStandbyIso, lastTouchedAt: expiredStandbyIso });

    // Simulate Host restart + shuffled ws.sessionIds order!
    boot1.detach();
    workspaces[0].sessionIds = ['s-confirm', 's-c', 's-err', 's-b', 's-a', 's-new'];
    const boot2 = makeHub();
    boot2.emit('agent/status', { agent: { id: 's-b' }, status: 'running' });
    boot2.emit('agent/status', { agent: { id: 's-new' }, status: 'running' });
    const snap2 = boot2.hub.notifyChanged();
    assert(snap2.hostInstanceId !== snap1.hostInstanceId, 'Restarted host must emit a new hostInstanceId');
    assert(
      snap2.leaders[0].readCompletedSessionIds.includes('s-a') &&
        snap2.leaders[0].readCompletedSessionIds.includes('s-c'),
      'Persisted readCompletedSessionIds must survive host restart'
    );
    assert(
      snap2.leaders[0].deskSeatOrder['s-b'] < snap2.leaders[0].deskSeatOrder['s-new'],
      `New session s-new must append after s-b even when sessionIds shuffled: ${JSON.stringify(snap2.leaders[0].deskSeatOrder)}`
    );
    assert(
      snap2.tasks.map((t) => t.id).join(',') === 's-b,s-new',
      `Tasks after restart must preserve stable order s-b,s-new, got ${snap2.tasks.map((t) => t.id).join(',')}`
    );

    // Genuine new turn on previously read s-a: clears read flag, re-surfaces on completion, AND appends at tail!
    runningMap.set('s-a', true);
    boot2.emit('agent/status', { agent: { id: 's-a' }, status: 'running' });
    runningMap.set('s-a', false);
    boot2.emit('agent/status', { agent: { id: 's-a' }, status: 'idle' });
    const snap3 = boot2.hub.notifyChanged();
    assert(
      !snap3.leaders[0].readCompletedSessionIds.includes('s-a'),
      'Re-running s-a must clear its read flag so new completion notifies unread'
    );
    assert(
      snap3.tasks.some((t) => t.id === 's-a' && t.status === 'done'),
      's-a new completion must surface as done unread'
    );
    assert(
      snap3.tasks.map((t) => t.id).join(',') === 's-b,s-new,s-a',
      `Re-activated s-a must append at tail after s-b,s-new, got ${snap3.tasks.map((t) => t.id).join(',')}`
    );

    // Archive rebind must preserve readCompletedSessionIds & deskSeatOrder!
    const activeMeta = boot2.store.findMetaByWorkspaceId('ws-1');
    const altArchive = boot2.store.ensureProjectArchive({ workspaceId: 'ws-other', name: 'OldArchive', path: repoDir });
    boot2.store.softUnbindWorkspace('ws-other');
    const rebound = boot2.store.rebindArchive({ workspaceId: 'ws-1', name: 'DSHPixelManagerPanel', path: repoDir }, altArchive.meta.archiveId);
    assert(
      rebound.meta.readCompletedSessionIds.includes('s-c'),
      `rebindArchive must preserve s-c in readCompletedSessionIds, got ${JSON.stringify(rebound.meta.readCompletedSessionIds)}`
    );
    assert(
      rebound.meta.deskSeatOrder && rebound.meta.deskSeatOrder['s-b'] < rebound.meta.deskSeatOrder['s-new'],
      `rebindArchive must preserve deskSeatOrder relative order, got ${JSON.stringify(rebound.meta.deskSeatOrder)}`
    );
    assert(activeMeta.archiveId !== rebound.meta.archiveId, 'Expected rebind to switch archive');
    boot2.detach();

    console.log('[PASS] Part 1 unit & durability tests passed.');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// =============================================================================
// PART 2: Real Browser (Chrome/Edge CDP) E2E + Canvas Pixel + Screenshot Proof
// =============================================================================

function buildBrowserHarnessHtml() {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Pixel Studio 3-Issues E2E</title>
<style>
  html, body, #app { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #171717; color: #ececec; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
</style>
</head>
<body>
<div id="app"></div>
<script>
const MiniReact = (() => {
  const Fragment = Symbol('Fragment');
  const compStates = new Map();
  let currentComp = null;
  let hookIdx = 0;
  let renderScheduled = false;
  const roots = [];

  function scheduleRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    queueMicrotask(() => {
      renderScheduled = false;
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
    if (idx >= st.hooks.length) {
      st.hooks.push(typeof init === 'function' ? init() : init);
    }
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
    for (let i = 0; i < prev.length; i++) {
      if (!Object.is(prev[i], next[i])) return true;
    }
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
    const isSvg = vnode.type === 'svg' || vnode.type === 'path' || vnode.type === 'rect' || vnode.type === 'circle' || vnode.type === 'line' || vnode.type === 'polyline';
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
        Object.assign(el.style, v);
      } else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'value' && ('value' in el)) {
        el.value = String(v);
      } else if (k === 'disabled' && ('disabled' in el)) {
        el.disabled = Boolean(v);
      } else if (isSvg && (k === 'strokeWidth' || k === 'strokeLinecap' || k === 'strokeLinejoin')) {
        el.setAttribute(k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()), String(v));
      } else {
        el.setAttribute(k, String(v));
      }
    }
    for (let i = 0; i < (props.children || []).length; i++) {
      el.appendChild(renderNode(props.children[i], pathKey + '/' + i, activeKeys));
    }
    return el;
  }

  function mount(container, renderFn) {
    const entry = {
      render() {
        const activeKeys = new Set();
        const dom = renderNode(renderFn(), 'root:' + container.id, activeKeys);
        container.innerHTML = '';
        container.appendChild(dom);
        for (const [k, st] of [...compStates.entries()]) {
          if (k.startsWith('root:' + container.id) && !activeKeys.has(k)) {
            for (const h of st.hooks) { if (h && typeof h.cleanup === 'function') h.cleanup(); }
            compStates.delete(k);
          }
        }
        for (const k of activeKeys) {
          const st = compStates.get(k);
          if (!st || st.effects.length === 0) continue;
          const pending = st.effects.splice(0);
          for (const idx of pending) {
            const h = st.hooks[idx];
            if (typeof h.cleanup === 'function') h.cleanup();
            h.cleanup = h.pending() || null;
            h.pending = null;
          }
        }
      }
    };
    roots.push(entry);
    entry.render();
    return entry;
  }

  return { createElement, Fragment, useState, useEffect, useRef, useMemo, useCallback, mount, scheduleRender };
})();

window.E2E_ERRORS = [];
window.addEventListener('error', (e) => window.E2E_ERRORS.push(e.message));
window.addEventListener('unhandledrejection', (e) => window.E2E_ERRORS.push(String(e.reason)));

async function boot() {
  let stateData = await (await fetch('/api/mock/state')).json();

  window.REFRESH_MOCK_STATE = async () => {
    stateData = await (await fetch('/api/mock/state')).json();
    MiniReact.scheduleRender();
  };

  const toById = () => {
    const byId = {};
    for (const s of stateData.sessions) {
      byId[s.id] = {
        id: s.id,
        title: s.title,
        displayTitle: s.title || s.id,
        cwd: s.cwd,
        origin: s.origin,
        running: Boolean(s.running),
        blank: Boolean(s.blank),
        updatedAt: s.updatedAt || Date.now()
      };
    }
    return byId;
  };

  const toStatusMap = () => {
    const m = new Map();
    for (const s of stateData.sessions) {
      m.set(s.id, {
        running: Boolean(s.running),
        pendingInteraction: Boolean(s.pendingInteraction),
        completionUnread: Boolean(s.completionUnread),
        completionFailed: Boolean(s.completionFailed)
      });
    }
    return m;
  };

  const slotsMap = new Map();
  const ctx = {
    slots: {
      inject: (_key, fn) => fn(),
      register: (opts, comp) => {
        slotsMap.set(opts.name + (opts.key ? ':' + opts.key : ''), { opts, comp });
        return () => slotsMap.delete(opts.name + (opts.key ? ':' + opts.key : ''));
      }
    },
    effect: (fn) => { const c = fn(); return () => { if (typeof c === 'function') c(); }; },
    get: (name) => {
      if (name === 'layout') return { selectPanel: () => {} };
      if (name === 'uiWorkspace') return { openSession: () => {} };
      if (name === 'sessions') {
        return {
          list: { getSnapshot: () => ({ ids: stateData.sessions.map((s) => s.id), byId: toById(), phase: 'ready' }) },
          refresh: async () => { await window.REFRESH_MOCK_STATE(); },
          retain: (id) => ({ sessionId: id, ready: Promise.resolve(), release: () => undefined })
        };
      }
      return undefined;
    }
  };

  let loadedPlugin = null;
  window.__ModuleLoader__ = {
    load(desc) {
      loadedPlugin = desc.factory((id) => {
        if (id === 'react') return MiniReact;
        throw new Error('Unexpected hostRequire: ' + id);
      });
    }
  };
  const code = await (await fetch('/client.js')).text();
  new Function(code)();
  loadedPlugin.apply(ctx);

  const mainEntry = slotsMap.get('main:pixel-studio').comp;
  function SessionProvider(p) { return MiniReact.createElement(MiniReact.Fragment, null, p.children); }
  function renderSlot() {
    return MiniReact.createElement('div', { style: { padding: '16px', color: '#9b9ba8', fontSize: '12px' } }, 'Native DSH Conversation');
  }

  MiniReact.mount(document.getElementById('app'), () =>
    MiniReact.createElement(mainEntry, {
      useWorkspaces: (sel) => sel({ items: stateData.workspaces, archivedSessionIds: [], phase: 'ready' }),
      useSessions: (sel) => sel({ ids: stateData.sessions.map((s) => s.id), byId: toById(), phase: 'ready' }),
      useSessionStatus: (sel) => sel(toStatusMap()),
      SessionProvider,
      renderSlot
    })
  );

  window.E2E_BOOTED = true;
}
boot();
</script>
</body>
</html>`;
}

async function runBrowserE2E() {
  console.log('\n=== Part 2: Real Browser (CDP) E2E + Canvas Pixel + Screenshot Proof ===');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-3issues-e2e-'));
  const dshHome = path.join(tmpRoot, 'dsh-home');
  const repoDir = path.join(tmpRoot, 'repo-main');
  initGitRepo(repoDir);

  if (SCREENSHOT_DIR) {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  }

  // 5 initial tasks in deliberate mixed order: [A(done), B(running), C(done), D(running), E(done)]
  // Notice C is in the middle and E is at the end — with stable seatOrder, C and E MUST stay at slots 3 and 5!
  const baseTs = Date.now() - 60_000;
  const workspaces = [
    {
      id: 'ws-main',
      workspaceId: 'ws-main',
      defaultEnvironmentId: 'env-main',
      title: 'DSHPixelManagerPanel',
      path: repoDir,
      createdAt: new Date(baseTs).toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: ['sess-a', 'sess-b', 'sess-c', 'sess-d', 'sess-e']
    }
  ];

  const sessions = new Map([
    ['sess-a', { id: 'sess-a', title: '1-已完成A', running: false, blank: false, cwd: repoDir, createdAt: baseTs + 1000, updatedAt: baseTs + 1000, completionUnread: true, completionFailed: false, pendingInteraction: false }],
    ['sess-b', { id: 'sess-b', title: '2-运行中B', running: true, blank: false, cwd: repoDir, createdAt: baseTs + 2000, updatedAt: baseTs + 2000, completionUnread: false, completionFailed: false, pendingInteraction: false }],
    ['sess-c', { id: 'sess-c', title: '3-已完成C', running: false, blank: false, cwd: repoDir, createdAt: baseTs + 3000, updatedAt: baseTs + 3000, completionUnread: true, completionFailed: false, pendingInteraction: false }],
    ['sess-d', { id: 'sess-d', title: '4-运行中D', running: true, blank: false, cwd: repoDir, createdAt: baseTs + 4000, updatedAt: baseTs + 4000, completionUnread: false, completionFailed: false, pendingInteraction: false }],
    ['sess-e', { id: 'sess-e', title: '5-已完成E', running: false, blank: false, cwd: repoDir, createdAt: baseTs + 5000, updatedAt: baseTs + 5000, completionUnread: true, completionFailed: false, pendingInteraction: false }]
  ]);

  let prefixHandler = null;
  let listeners = new Map();
  let nextPmSeq = 1;
  let hostDisposers = [];
  let markReadHits = [];
  let forceFailTaskId = null;

  const bootHost = async () => {
    for (const d of hostDisposers) {
      try { d(); } catch {}
    }
    hostDisposers = [];
    listeners = new Map();
    prefixHandler = null;

    const services = {
      profileContext: { runtimeVersion: '0.4.0-rc.1' },
      workspaceRegistry: {
        environments: { mainDirectory: () => repoDir },
        list: () => workspaces,
        get: (id) => workspaces.find((w) => w.id === id),
        resolveBySession: (sid) => workspaces.find((w) => w.sessionIds.includes(sid))
      },
      sessions: {
        get: (id) => {
          const s = sessions.get(id);
          return s ? { id: s.id, header: { id: s.id, cwd: s.cwd, origin: s.origin }, readEvents: async () => [] } : undefined;
        },
        list: () => [...sessions.values()].map((s) => ({ id: s.id, header: { id: s.id, cwd: s.cwd, origin: s.origin } }))
      },
      sessionController: {
        list: async () => ({
          items: [...sessions.values()].map((s) => ({
            sessionId: s.id,
            id: s.id,
            title: s.title,
            running: s.running,
            blank: s.blank,
            cwd: s.cwd,
            origin: s.origin,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt
          }))
        }),
        create: async () => ({ sessionId: `pm-created-${nextPmSeq++}` }),
        prompt: async () => ({ accepted: true }),
        rename: async () => ({ ok: true })
      },
      sessionQuery: {
        readTitleSnapshots: async (ids) =>
          ids.filter((id) => sessions.has(id)).map((id) => ({
            sessionId: id,
            title: { title: sessions.get(id).title },
            header: { id, origin: sessions.get(id).origin }
          }))
      },
      agents: {
        get: (id) => {
          const s = sessions.get(id);
          return s ? { id: s.id, status: s.running ? 'running' : 'idle' } : undefined;
        },
        list: () => [...sessions.values()].map((s) => ({ id: s.id, status: s.running ? 'running' : 'idle' })),
        create: async (opts = {}) => {
          const id = `pm-session-${nextPmSeq++}`;
          sessions.set(id, { id, title: 'PM', running: false, blank: true, cwd: opts.meta?.cwd ?? repoDir, origin: opts.meta?.origin ?? 'side', createdAt: Date.now(), updatedAt: Date.now(), completionUnread: false, completionFailed: false, pendingInteraction: false });
          return { agent: { id, status: 'idle' }, dispose: async () => undefined };
        }
      },
      webServer: {
        register: (def) => {
          if (def.path === '/api/pixel-office-pm') prefixHandler = def.handler;
          return () => undefined;
        }
      }
    };

    const hostCtx = {
      get: (name) => services[name],
      on: (event, listener) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(listener);
        return () => listeners.get(event)?.delete(listener);
      },
      effect: (fn) => {
        const d = fn();
        if (typeof d === 'function') hostDisposers.push(d);
        return () => { if (typeof d === 'function') d(); };
      }
    };

    process.env['DSH_HOME'] = dshHome;
    const hostMod = await import(`${pathToFileURL(path.resolve(ROOT, 'dist/host/index.js')).href}?boot=${Date.now()}_${Math.random()}`);
    hostMod.apply(hostCtx);

    const emit = (ev, payload) => {
      for (const fn of listeners.get(ev) ?? []) fn(payload);
    };
    return { emit };
  };

  let host = await bootHost();
  const settleDone = (sid) => {
    host.emit('agent/status', { agent: { id: sid }, status: 'running' });
    host.emit('agent/status', { agent: { id: sid }, status: 'idle' });
  };
  settleDone('sess-a');
  host.emit('agent/status', { agent: { id: 'sess-b' }, status: 'running' });
  settleDone('sess-c');
  host.emit('agent/status', { agent: { id: 'sess-d' }, status: 'running' });
  settleDone('sess-e');
  await sleep(180);

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/api/mock/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ workspaces, sessions: [...sessions.values()] }));
      return;
    }
    if (url.startsWith('/api/pixel-office-pm')) {
      if (req.method === 'POST' && url === '/api/pixel-office-pm/task/mark-read') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const parsed = JSON.parse(raw || '{}');
          markReadHits.push({ taskId: parsed.taskId, at: Date.now() });
          if (forceFailTaskId && parsed.taskId === forceFailTaskId) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '模拟持久化写入失败' }));
            return;
          }
          const replayReq = Object.assign(
            (async function* () { yield Buffer.from(raw, 'utf8'); })(),
            { method: req.method, url: req.url, headers: req.headers }
          );
          void prefixHandler(replayReq, res, '/task/mark-read');
        });
        return;
      }
      void prefixHandler(req, res, url.slice('/api/pixel-office-pm'.length) || '/');
      return;
    }
    if (url === '/client.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(fs.readFileSync(path.resolve(ROOT, 'dist/client/client.js'), 'utf8'));
      return;
    }
    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildBrowserHarnessHtml());
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const browserBin = findBrowser();
  const userDataDir = path.join(tmpRoot, 'chrome-profile');
  const chrome = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let wsUrl = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for DevTools URL')), 15_000);
    const onData = (chunk) => {
      const m = chunk.toString('utf8').match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        wsUrl = m[1];
        resolve();
      }
    };
    chrome.stderr.on('data', onData);
    chrome.stdout.on('data', onData);
    chrome.on('exit', (code) => reject(new Error(`Browser exited prematurely (${code})`)));
  });

  const devPort = new URL(wsUrl).port;
  const targets = await (await fetch(`http://127.0.0.1:${devPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let seq = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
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
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  };
  const saveShot = async (name) => {
    if (!SCREENSHOT_DIR) return;
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const outPath = path.join(SCREENSHOT_DIR, `${name}.png`);
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
    console.log(`[SHOT] Saved ${outPath}`);
  };

  // Helper to inspect green-check pixels at each desk slot (0..7) on row 1 of the single 2x1 pod!
  // In PixelStudioCanvas: scale=1.75, dpr=1, pod colSpan=2 (5 tasks >= 4), w=272, gridCols>=2.
  // We compute exact slot bounding boxes from canvas geometry so we measure ACTUAL rendered pixels!
  const inspectCanvasDesks = () =>
    evalJs(`(() => {
      const canvas = document.querySelector('canvas.pm-studio-canvas');
      if (!canvas) return null;
      const ctx = canvas.getContext('2d');
      const scale = 1.75;
      const logicalW = canvas.width / scale;
      const gridCols = Math.max(1, Math.floor((logicalW - 20 + 8) / 140));
      const gridW = gridCols * 132 + (gridCols - 1) * 8;
      const bx = Math.max(10, Math.floor((logicalW - gridW) / 2));
      const by = 38;
      const slots = [];
      for (let c = 0; c < 6; c++) {
        const dx = bx + 52 + c * 27;
        const dy = by + 20;
        // Green check bubble region: x in [dx+12, dx+19], y in [dy-4, dy+3]
        const gx = Math.round((dx + 12) * scale);
        const gy = Math.round((dy - 4) * scale);
        const gw = Math.max(1, Math.round(7 * scale));
        const gh = Math.max(1, Math.round(7 * scale));
        const gData = ctx.getImageData(gx, gy, gw, gh).data;
        let greenBubblePixels = 0;
        for (let i = 0; i < gData.length; i += 4) {
          // #16a34a=(22,163,74), #4ade80=(74,222,128)
          if (gData[i + 1] > 140 && gData[i] < 100 && gData[i + 2] < 140) greenBubblePixels++;
        }
        // Worker face/skin region: x in [dx+6, dx+11], y in [dy+3, dy+8]
        const fx = Math.round((dx + 6) * scale);
        const fy = Math.round((dy + 3) * scale);
        const fw = Math.max(1, Math.round(5 * scale));
        const fh = Math.max(1, Math.round(5 * scale));
        const fData = ctx.getImageData(fx, fy, fw, fh).data;
        let skinPixels = 0;
        for (let i = 0; i < fData.length; i += 4) {
          // #eec3a4=(238,195,164)
          if (fData[i] > 180 && fData[i + 1] > 140 && fData[i + 2] > 110) skinPixels++;
        }
        slots.push({ slot: c, greenBubblePixels, skinPixels });
      }
      return { canvasW: canvas.width, canvasH: canvas.height, bx, slots };
    })()`);

  const readDrawerRows = () =>
    evalJs(`[...document.querySelectorAll('.pm-studio-task-row')].map(el => ({
      id: el.getAttribute('data-task-id'),
      seatOrder: el.getAttribute('data-seat-order'),
      dismissing: el.getAttribute('data-dismissing'),
      text: el.innerText.replace(/\\s+/g, ' ').trim()
    }))`);

  try {
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false });

    const waitReady = async () => {
      await send('Page.navigate', { url: baseUrl });
      for (let i = 0; i < 60; i++) {
        await sleep(100);
        const ok = await evalJs(`Boolean(window.E2E_BOOTED && document.querySelector('canvas.pm-studio-canvas') && document.querySelector('.pm-studio-drawer-head'))`);
        if (ok) break;
      }
      await sleep(250);
    };

    await waitReady();

    // Expand TaskDrawer so both Canvas AND TaskDrawer are visible in every screenshot!
    await evalJs(`document.querySelector('.pm-studio-drawer-head')?.click()`);
    await sleep(250);

    // CHECK 1 (Problem 3): Initial mixed status order MUST be [A(done), B(running), C(done), D(running), E(done)]!
    const rowsInitial = await readDrawerRows();
    console.log('[E2E] Initial drawer rows:', JSON.stringify(rowsInitial));
    assert(
      rowsInitial.map((r) => r.id).join(',') === 'sess-a,sess-b,sess-c,sess-d,sess-e',
      `Initial order must match seat arrival [A,B,C,D,E], NOT status-sorted! Got: ${rowsInitial.map((r) => r.id).join(',')}`
    );
    const canvasInitial = await inspectCanvasDesks();
    console.log('[E2E] Initial canvas slots:', JSON.stringify(canvasInitial.slots));
    assert(canvasInitial.slots[0].greenBubblePixels > 50, 'Slot 0 (A done) must have green checkmark');
    assert(canvasInitial.slots[1].greenBubblePixels < 20 && canvasInitial.slots[1].skinPixels > 10, 'Slot 1 (B running) must stay in middle with NO green checkmark');
    assert(canvasInitial.slots[2].greenBubblePixels > 50, 'Slot 2 (C done) must stay at slot 2 with green checkmark');
    assert(canvasInitial.slots[3].greenBubblePixels < 20 && canvasInitial.slots[3].skinPixels > 10, 'Slot 3 (D running) must stay at slot 3');
    assert(canvasInitial.slots[4].greenBubblePixels > 50, 'Slot 4 (E done) must stay at slot 4 with green checkmark');
    await saveShot('01-initial-stable-mixed-order');

    // CHECK 2 (Problem 3): Middle task B changes running -> done -> error -> confirm -> running: MUST NOT REORDER!
    for (const transition of [
      { running: false, completionUnread: true, completionFailed: false, pendingInteraction: false, label: 'done' },
      { running: false, completionUnread: false, completionFailed: true, pendingInteraction: false, label: 'error' },
      { running: false, completionUnread: false, completionFailed: false, pendingInteraction: true, label: 'confirm' },
      { running: true, completionUnread: false, completionFailed: false, pendingInteraction: false, label: 'running' }
    ]) {
      Object.assign(sessions.get('sess-b'), transition);
      await evalJs(`window.REFRESH_MOCK_STATE()`);
      await sleep(120);
      const rowsAfterShift = await readDrawerRows();
      assert(
        rowsAfterShift.map((r) => r.id).join(',') === 'sess-a,sess-b,sess-c,sess-d,sess-e',
        `Order scrambled when middle task B became ${transition.label}: ${rowsAfterShift.map((r) => r.id).join(',')}`
      );
    }
    console.log('[E2E] Middle task status transitions (done/error/confirm/running) preserved exact order [A,B,C,D,E]!');

    // CHECK 3 (Problem 1B + Problem 2): Select desk C (persisted to sessionStorage!), then click "已读" on C!
    await evalJs(`document.querySelector('[data-task-id="sess-c"]')?.click()`);
    await sleep(150);
    const savedTargetBefore = await evalJs(`sessionStorage.getItem('dsh.pixel-studio.active-target')`);
    assert(savedTargetBefore && savedTargetBefore.includes('sess-c'), `Expected sess-c selected in sessionStorage, got ${savedTargetBefore}`);

    const markReadCountBefore = markReadHits.length;
    await evalJs(`document.querySelector('[data-task-id="sess-c"] button.read-btn')?.click()`);
    await sleep(260); // Hold phase: green check MUST be gone, worker MUST STILL BE SEATED!

    const rowsHold = await readDrawerRows();
    const rowCHold = rowsHold.find((r) => r.id === 'sess-c');
    assert(rowCHold && rowCHold.dismissing === 'true', `During hold phase (~260ms), sess-c must still be present with dismissing=true, got ${JSON.stringify(rowsHold)}`);
    assert(rowsHold.map((r) => r.id).join(',') === 'sess-a,sess-b,sess-c,sess-d,sess-e', 'During hold phase, order must stay intact');

    // Duplicate click during hold phase MUST be ignored (no duplicate API request)!
    await evalJs(`(() => { const btn = document.querySelector('[data-task-id="sess-c"] button'); if (btn) btn.click(); })()`);
    await sleep(80);
    assert(markReadHits.length === markReadCountBefore + 1, `Duplicate click during exit must NOT send extra request (hits=${markReadHits.length})`);

    // Canvas pixel verification during hold phase: slot 2 (C) green check is GONE, skin pixels STILL PRESENT!
    const canvasHold = await inspectCanvasDesks();
    console.log('[E2E] Hold phase (+340ms) canvas slots:', JSON.stringify(canvasHold.slots));
    assert(canvasHold.slots[2].greenBubblePixels === 0, `Slot 2 (C) green checkmark MUST disappear immediately after mark-read! Got ${canvasHold.slots[2].greenBubblePixels}`);
    assert(canvasHold.slots[2].skinPixels > 10, `Slot 2 (C) worker MUST still be seated during hold phase! Got ${canvasHold.slots[2].skinPixels}`);
    assert(canvasHold.slots[0].greenBubblePixels > 20 && canvasHold.slots[4].greenBubblePixels > 20, 'Other done desks A and E must remain untouched!');
    await saveShot('02-after-read-hold-green-check-gone-worker-stays');

    // Wait into fade phase (~1550ms total elapsed)
    await sleep(1200);
    await saveShot('03-mid-fade-worker-exiting');

    // Wait past total exit (~2300ms total elapsed): C must now be completely GONE with zero flash-back!
    await sleep(850);
    const rowsAfterExit = await readDrawerRows();
    console.log('[E2E] After exit (+2400ms) drawer rows:', JSON.stringify(rowsAfterExit));
    assert(
      rowsAfterExit.map((r) => r.id).join(',') === 'sess-a,sess-b,sess-d,sess-e',
      `After exit, C must be gone and remaining must compact in exact order [A,B,D,E], got ${rowsAfterExit.map((r) => r.id).join(',')}`
    );
    const canvasAfterExit = await inspectCanvasDesks();
    console.log('[E2E] After exit canvas slots:', JSON.stringify(canvasAfterExit.slots));
    assert(canvasAfterExit.slots[4].skinPixels === 0, 'Trailing slot 4 must now be empty after C exited and desks compacted');
    const savedTargetAfter = await evalJs(`sessionStorage.getItem('dsh.pixel-studio.active-target')`);
    assert(savedTargetAfter && !savedTargetAfter.includes('sess-c'), `Selected target must switch away from read sess-c, got ${savedTargetAfter}`);
    await saveShot('04-after-exit-compacted-stable-order');

    // CHECK 4 (Problem 3): New desk F arrives -> MUST append strictly at the tail [A,B,D,E,F]!
    sessions.set('sess-f', { id: 'sess-f', title: '6-新工位F', running: true, blank: false, cwd: repoDir, createdAt: Date.now(), updatedAt: Date.now(), completionUnread: false, completionFailed: false, pendingInteraction: false });
    workspaces[0].sessionIds.push('sess-f');
    host.emit('agent/status', { agent: { id: 'sess-f' }, status: 'running' });
    await sleep(180);
    await evalJs(`window.REFRESH_MOCK_STATE()`);
    await sleep(150);
    const rowsWithF = await readDrawerRows();
    assert(
      rowsWithF.map((r) => r.id).join(',') === 'sess-a,sess-b,sess-d,sess-e,sess-f',
      `New desk F must append at tail [A,B,D,E,F], got ${rowsWithF.map((r) => r.id).join(',')}`
    );

    // CHECK 5 (Problem 1A + Problem 2): Mark A and E read (staggered 250ms apart), then FULL PAGE RELOAD + HOST RESTART
    // while DSH native completionUnread is STILL true for A, C, E AND ws.sessionIds is SHUFFLED!
    await evalJs(`document.querySelector('[data-task-id="sess-a"] button.read-btn')?.click()`);
    await sleep(250);
    await evalJs(`document.querySelector('[data-task-id="sess-e"] button.read-btn')?.click()`);
    await sleep(2300);
    const rowsAllRead = await readDrawerRows();
    assert(
      rowsAllRead.map((r) => r.id).join(',') === 'sess-b,sess-d,sess-f',
      `After A and E exit, only [B,D,F] must remain, got ${rowsAllRead.map((r) => r.id).join(',')}`
    );

    // Restart Host (new RuntimeHub instance, fresh memory, shuffled ws.sessionIds) + Full Page Reload!
    workspaces[0].sessionIds = ['sess-f', 'sess-e', 'sess-d', 'sess-c', 'sess-b', 'sess-a'];
    host = await bootHost();
    host.emit('agent/status', { agent: { id: 'sess-b' }, status: 'running' });
    host.emit('agent/status', { agent: { id: 'sess-d' }, status: 'running' });
    host.emit('agent/status', { agent: { id: 'sess-f' }, status: 'running' });
    await sleep(180);

    await waitReady();
    await evalJs(`document.querySelector('.pm-studio-drawer-head')?.click()`);
    await sleep(250);
    const rowsAfterRestart = await readDrawerRows();
    console.log('[E2E] After host restart + page reload + shuffled sessionIds:', JSON.stringify(rowsAfterRestart));
    assert(
      rowsAfterRestart.map((r) => r.id).join(',') === 'sess-b,sess-d,sess-f',
      `ZERO read tasks (A,C,E) may resurrect even with DSH completionUnread=true, and order MUST remain [B,D,F]! Got ${rowsAfterRestart.map((r) => r.id).join(',')}`
    );
    await saveShot('05-after-restart-reload-no-resurrection-stable-order');

    // CHECK 6 (Problem 2 mid-exit reload): New done task G -> click read -> reload at +300ms -> G MUST stay read!
    sessions.set('sess-g', { id: 'sess-g', title: '7-中途刷新G', running: false, blank: false, cwd: repoDir, createdAt: Date.now(), updatedAt: Date.now(), completionUnread: true, completionFailed: false, pendingInteraction: false });
    workspaces[0].sessionIds.push('sess-g');
    settleDone('sess-g');
    await sleep(180);
    await evalJs(`window.REFRESH_MOCK_STATE()`);
    await sleep(150);
    await evalJs(`document.querySelector('[data-task-id="sess-g"] button.read-btn')?.click()`);
    await sleep(300); // mid-hold!
    await waitReady();
    await evalJs(`document.querySelector('.pm-studio-drawer-head')?.click()`);
    await sleep(200);
    const rowsAfterMidExitReload = await readDrawerRows();
    assert(
      !rowsAfterMidExitReload.some((r) => r.id === 'sess-g'),
      `Refreshing mid-exit must NOT revert sess-g back to unread! Got ${JSON.stringify(rowsAfterMidExitReload)}`
    );

    // CHECK 7 (Problem 1 real new completion + Problem 3 tail append):
    // Previously read sess-a runs a new turn and finishes -> MUST appear unread at TAIL [B,D,F,A]!
    Object.assign(sessions.get('sess-a'), { running: true, completionUnread: false });
    host.emit('agent/status', { agent: { id: 'sess-a' }, status: 'running' });
    await sleep(160);
    await evalJs(`window.REFRESH_MOCK_STATE()`);
    await sleep(120);
    Object.assign(sessions.get('sess-a'), { running: false, completionUnread: true });
    host.emit('agent/status', { agent: { id: 'sess-a' }, status: 'idle' });
    await sleep(180);
    await evalJs(`window.REFRESH_MOCK_STATE()`);
    await sleep(200);
    const rowsAfterNewCompletion = await readDrawerRows();
    console.log('[E2E] After previously-read sess-a completes a new turn:', JSON.stringify(rowsAfterNewCompletion));
    assert(
      rowsAfterNewCompletion.map((r) => r.id).join(',') === 'sess-b,sess-d,sess-f,sess-a',
      `Re-completed sess-a must surface unread at tail [B,D,F,A], got ${rowsAfterNewCompletion.map((r) => r.id).join(',')}`
    );

    // CHECK 8 (Error feedback): Simulated API failure must NOT hide sess-a and must show alert banner!
    forceFailTaskId = 'sess-a';
    await evalJs(`document.querySelector('[data-task-id="sess-a"] button.read-btn')?.click()`);
    await sleep(250);
    const errAlert = await evalJs(`document.querySelector('.pm-studio-drawer-error')?.innerText?.trim() || ''`);
    const rowsAfterFail = await readDrawerRows();
    assert(errAlert.includes('标记已读失败'), `Expected explicit error alert on API failure, got: ${errAlert}`);
    assert(
      rowsAfterFail.some((r) => r.id === 'sess-a' && r.dismissing === 'false'),
      'Failed mark-read must NOT hide or dismiss sess-a'
    );
    forceFailTaskId = null;

    const pageErrors = await evalJs(`window.E2E_ERRORS`);
    assert(pageErrors.length === 0, `Uncaught browser errors: ${pageErrors.join('; ')}`);

    console.log('[PASS] Part 2 browser E2E, canvas pixel inspection & screenshot verification passed!');
  } finally {
    try { ws.close(); } catch {}
    try { chrome.kill(); } catch {}
    try { server.close(); } catch {}
    for (const d of hostDisposers) {
      try { d(); } catch {}
    }
    await sleep(300);
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      // Ignore transient Windows file lock on headless browser profile dir
    }
  }
}

await runHostAndLifecycleUnitTests();
await runBrowserE2E();
console.log('\n[ALL PASS] Read persistence, 2-phase exit cadence, and stable seat ordering verified end-to-end.');
