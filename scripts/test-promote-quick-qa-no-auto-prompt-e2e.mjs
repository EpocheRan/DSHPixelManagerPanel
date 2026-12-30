import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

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
  if (!condition) throw new Error(`Promote E2E Failed: ${message}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'e2e@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'E2E User'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# DemoRepo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

async function createRealHostBridge() {
  const { apply } = await import('../dist/host/index.js');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-promote-e2e-'));
  const dshHome = path.join(tmpRoot, 'dsh-home');
  const dataDir = path.join(tmpRoot, 'data');
  const repoDir = path.join(tmpRoot, 'repos', 'demo-repo');
  fs.mkdirSync(dshHome, { recursive: true });
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = dshHome;
  const restoreDshHome = () => {
    if (prevDshHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevDshHome;
  };
  initGitRepo(repoDir);

  const emitter = new EventEmitter();
  const sessions = new Map();
  const liveAgents = new Map();
  const wsSessionIds = [];
  const promptCalls = [];
  const renameCalls = [];
  const promoteHttpBodies = [];
  let nextSeq = 1;
  let routeHandler = null;
  let studioTool = null;

  const ensureAgent = (sessionId) => {
    let rec = liveAgents.get(sessionId);
    if (!rec) {
      const restrictions = new Set();
      const promptSections = new Map();
      const session = sessions.get(sessionId);
      const agentCtx = {
        effect: (fn) => {
          const cleanup = fn();
          return typeof cleanup === 'function' ? cleanup : () => {};
        },
        get: (name) => {
          if (name === 'tools') {
            return {
              restrict: (fn) => {
                restrictions.add(fn);
                return () => restrictions.delete(fn);
              }
            };
          }
          if (name === 'prompt') {
            return {
              registerSection: (sec) => {
                const key = sec?.id ?? sec?.name ?? 'qa';
                promptSections.set(key, sec);
                return () => promptSections.delete(key);
              }
            };
          }
          return undefined;
        }
      };
      const agent = {
        id: sessionId,
        status: 'idle',
        session,
        ctx: agentCtx
      };
      rec = { agent, restrictions, promptSections };
      liveAgents.set(sessionId, rec);
    }
    return rec;
  };

  const makeLiveSession = (id, title) => {
    const state = {
      id,
      title,
      cwd: repoDir,
      running: false,
      blank: false,
      archived: false,
      updatedAt: Date.now(),
      events: [],
      header: { id, origin: 'workspace' }
    };
    state.snapshotEvents = () => [...state.events];
    state.readEvents = async () => [...state.events];
    Object.defineProperty(state, 'seq', { get: () => state.events.length });
    sessions.set(id, state);
    return state;
  };

  const appendEvent = (sid, type, text) => {
    const s = sessions.get(sid);
    assert(s, `Missing session ${sid}`);
    const seq = s.events.length + 1;
    const ev = {
      type,
      seq,
      time: Date.now(),
      data:
        type === 'user/message'
          ? { source: { kind: 'user' }, content: [{ type: 'text', text }] }
          : { content: [{ type: 'text', text }] }
    };
    s.events.push(ev);
    s.updatedAt = Date.now();
    return ev;
  };

  const worktreesMap = new Map();

  const services = {
    profile: { root: tmpRoot, runtimeVersion: '0.4.0-rc.1' },
    webServer: {
      register: (route) => {
        if (typeof route?.handler === 'function') routeHandler = route.handler;
        return () => {};
      }
    },
    workspaceRegistry: {
      environments: { mainDirectory: (id) => (id === 'env-demo' ? repoDir : undefined) },
      list: () => [{ id: 'ws-demo', title: 'DemoRepo', defaultEnvironmentId: 'env-demo', sessionIds: [...wsSessionIds] }],
      get: (id) =>
        id === 'ws-demo'
          ? { id: 'ws-demo', title: 'DemoRepo', defaultEnvironmentId: 'env-demo', sessionIds: [...wsSessionIds] }
          : undefined,
      resolveBySession: (sid) =>
        wsSessionIds.includes(sid)
          ? { id: 'ws-demo', title: 'DemoRepo', defaultEnvironmentId: 'env-demo', sessionIds: [...wsSessionIds] }
          : undefined
    },
    sessions: {
      list: () => [...sessions.values()],
      get: (id) => sessions.get(id),
      flush: async () => true
    },
    sessionSummaries: {
      list: () =>
        [...sessions.values()].map((s) => ({
          id: s.id,
          title: s.title,
          displayTitle: s.title,
          running: s.running,
          blank: s.blank,
          archived: s.archived,
          updatedAt: s.updatedAt
        }))
    },
    sessionQuery: {
      readTitleSnapshots: async () => []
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
          updatedAt: s.updatedAt,
          archived: s.archived,
          origin: 'workspace'
        }))
      }),
      create: async () => {
        const sid = `session-e2e-${nextSeq++}`;
        const sess = makeLiveSession(sid, '新会话');
        wsSessionIds.push(sid);
        ensureAgent(sid);
        emitter.emit('api-session/created', { sessionId: sid, summary: { id: sid, title: sess.title, running: false, blank: true, archived: false, updatedAt: Date.now() } });
        return { sessionId: sid };
      },
      rename: async ({ sessionId, title }) => {
        renameCalls.push({ sessionId, title });
        const s = sessions.get(sessionId);
        if (s) s.title = title;
        return { ok: true };
      },
      resolveAgent: async (sessionId) => ({ agent: ensureAgent(sessionId).agent }),
      prompt: async ({ sessionId, text, parts }) => {
        const rec = ensureAgent(sessionId);
        const qaGuardActive = rec.restrictions.size > 0;
        const resolvedText =
          typeof text === 'string' && text
            ? text
            : Array.isArray(parts)
              ? parts
                  .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
                  .map((p) => p.text)
                  .join('\n')
              : '';
        promptCalls.push({ sessionId, text: resolvedText, qaGuardActive });
        appendEvent(sessionId, 'user/message', resolvedText);
        const s = sessions.get(sessionId);
        if (s) s.running = true;
        rec.agent.status = 'running';
        return { accepted: true };
      }
    },
    agents: {
      list: () => [...liveAgents.values()].map((r) => r.agent),
      get: (id) => liveAgents.get(id)?.agent,
      create: async (opts = {}) => {
        const sid = opts.sessionId ?? `pm-hidden-${nextSeq++}`;
        if (!sessions.has(sid)) makeLiveSession(sid, 'PM 会话');
        return ensureAgent(sid).agent;
      },
      resume: async ({ resumeSessionId }) => ensureAgent(resumeSessionId).agent
    },
    workingDirectory: {
      get: (session) => session?.cwd ?? repoDir,
      set: async (agent, nextPath) => {
        const s = sessions.get(agent.id);
        if (s) s.cwd = nextPath;
        return nextPath;
      }
    },
    worktrees: {
      sessionState: (session) => worktreesMap.get(session.id),
      create: async (agent, options = {}) => {
        const name = (options?.name || `task-${agent.id.slice(-6)}`).replace(/[^a-zA-Z0-9._-]+/g, '-');
        const branch = `pm/${name}`;
        const wtPath = path.join(repoDir, '.agents', 'worktrees', 'pm', name);
        fs.mkdirSync(path.dirname(wtPath), { recursive: true });
        execFileSync('git', ['worktree', 'add', '-b', branch, wtPath, 'main'], { cwd: repoDir, stdio: 'ignore' });
        const info = { path: wtPath, branch, baseBranch: 'main', name };
        worktreesMap.set(agent.id, { active: info });
        const s = sessions.get(agent.id);
        if (s) s.cwd = wtPath;
        return info;
      }
    },
    tools: {
      register: (tool) => {
        if (tool.name === 'pixel_pm_studio') studioTool = tool;
        return () => {};
      }
    }
  };

  const ctx = {
    get: (name) => services[name],
    on: (ev, fn) => {
      emitter.on(ev, fn);
      return () => emitter.off(ev, fn);
    },
    effect: (fn) => {
      const cleanup = fn();
      return typeof cleanup === 'function' ? cleanup : () => {};
    },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
  };

  let disposePlugin;
  try {
    disposePlugin = apply(ctx, {});
  } catch (err) {
    restoreDshHome();
    throw err;
  }

  // Verify pixel_pm_studio(snapshot, scope="all") returns strictly lossless JSON (no undefined/NaN/-0)
  const assertLosslessJson = (value, pathLabel = '$') => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') {
      assert(Number.isFinite(value) && !Object.is(value, -0), `Non-lossless number at ${pathLabel}: ${String(value)}`);
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        assert(value[i] !== undefined, `Undefined array element at ${pathLabel}[${i}]`);
        assertLosslessJson(value[i], `${pathLabel}[${i}]`);
      }
      return;
    }
    if (typeof value === 'object') {
      const proto = Object.getPrototypeOf(value);
      assert(proto === Object.prototype || proto === null, `Non-plain object at ${pathLabel}`);
      for (const [k, v] of Object.entries(value)) {
        assert(v !== undefined, `Undefined property at ${pathLabel}.${k}`);
        assertLosslessJson(v, `${pathLabel}.${k}`);
      }
      return;
    }
    throw new Error(`Non-lossless JSON value at ${pathLabel}: ${typeof value}`);
  };
  const allSnapRes = await studioTool.execute({ action: 'snapshot', scope: 'all' });
  assertLosslessJson(allSnapRes, 'snapshot_all');

  // Seed a real Quick Q&A session via pixel_pm_studio(start_quick_qa) and finish its QA answer.
  const qaRes = await studioTool.execute({
    action: 'start_quick_qa',
    pmId: 'pm-ws-demo',
    title: '排查登录接口超时',
    text: '查一下登录接口为什么偶发超时，只读调研不要改代码'
  });
  assertLosslessJson(qaRes, 'start_quick_qa');
  assert(qaRes.ok && qaRes.sessionId, `Failed to start_quick_qa: ${JSON.stringify(qaRes)}`);
  const qaSid = qaRes.sessionId;
  appendEvent(qaSid, 'assistant/message', '调研结论：超时发生在 token 刷新锁竞争，未修改任何文件。');
  sessions.get(qaSid).running = false;
  ensureAgent(qaSid).agent.status = 'idle';
  emitter.emit('api-session/status', qaSid, false);
  await sleep(80);

  return {
    pmId: 'pm-ws-demo',
    qaSid,
    repoDir,
    promptCalls,
    renameCalls,
    promoteHttpBodies,
    getSession: (sid) => sessions.get(sid),
    isGuardActive: (sid) => ensureAgent(sid).restrictions.size > 0,
    handleApi: (req, res, subPath) => {
      if (subPath === '/quick-qa/promote' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            promoteHttpBodies.push(JSON.parse(raw || '{}'));
          } catch {
            promoteHttpBodies.push({ raw });
          }
          const replayReq = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
          replayReq.method = req.method;
          replayReq.url = req.url;
          replayReq.headers = req.headers;
          routeHandler(replayReq, res);
        });
        return;
      }
      routeHandler(req, res);
    },
    manualSendUserMessage: async (sid, text) => {
      const s = sessions.get(sid);
      assert(s, `Missing session ${sid}`);
      appendEvent(sid, 'user/message', text);
      s.running = true;
      ensureAgent(sid).agent.status = 'running';
      emitter.emit('session/event', { session: s, event: { type: 'turn/start', seq: s.events.length, time: Date.now() } });
      emitter.emit('api-session/status', sid, true);
      await sleep(60);
      appendEvent(sid, 'assistant/message', `已在工位按你的手动指令执行完成（只读已解除）：${text}`);
      s.running = false;
      ensureAgent(sid).agent.status = 'idle';
      emitter.emit('session/event', {
        session: s,
        event: { type: 'turn/end', seq: s.events.length, time: Date.now(), data: { turn: 2, reason: { kind: 'completed' } } }
      });
      emitter.emit('api-session/status', sid, false);
      await sleep(60);
    },
    cleanup: () => {
      try {
        if (typeof disposePlugin === 'function') disposePlugin();
      } catch {}
      restoreDshHome();
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
      } catch {}
    }
  };
}

const MINI_REACT_SOURCE = `
const MiniReact = (() => {
  const Fragment = Symbol('Fragment');
  let compStates = new Map();
  let currentComp = null;
  let hookIdx = 0;
  let roots = [];
  let renderQueued = false;

  function createElement(type, props, ...children) {
    const flat = [];
    const push = (c) => {
      if (Array.isArray(c)) c.forEach(push);
      else if (c !== null && c !== undefined && typeof c !== 'boolean') flat.push(c);
    };
    children.forEach(push);
    return { type, props: { ...(props || {}), children: flat } };
  }

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      for (const root of roots) root.render();
    });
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

  function mount(container, renderFn) {
    const root = {
      container,
      renderFn,
      render() {
        const activeKeys = new Set();
        const dom = renderNode(renderFn(), 'root', activeKeys);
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

  return { Fragment, createElement, useState, useRef, useMemo, useCallback, useEffect, mount };
})();
`;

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
    } catch {}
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
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(`Browser JS exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  };
  return { ws, send, evalJs };
}

async function run() {
  const browserBin = findBrowser();
  assert(browserBin, 'No Chrome/Edge executable found for real-browser test');

  const shotIdx = process.argv.indexOf('--screenshot-dir');
  const screenshotDir = shotIdx >= 0 ? process.argv[shotIdx + 1] : null;
  const bridge = await createRealHostBridge();

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Promote Quick Q&A Pure Conversion E2E</title>
<style>
  * { box-sizing: border-box; }
  html, body, #app {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    background: #141418; color: #e5e7eb;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  .mock-conv { display: flex; flex-direction: column; height: 100%; padding: 14px; gap: 10px; background: #141418; }
  .mock-msg { padding: 10px 12px; border-radius: 8px; font-size: 13px; line-height: 1.5; max-width: 92%; }
  .mock-msg.user { align-self: flex-end; background: #1e293b; border: 1px solid #334155; color: #e2e8f0; }
  .mock-msg.assistant { align-self: flex-start; background: #18181f; border: 1px solid #2b2b36; color: #d4d4dc; }
  .mock-conv-meta { font-size: 11px; color: #94a3b8; display: flex; justify-content: space-between; border-bottom: 1px solid #24242e; padding-bottom: 6px; }
  .mock-composer { margin-top: auto; display: flex; gap: 8px; padding-top: 8px; border-top: 1px solid #24242e; }
  .mock-composer input { flex: 1; background: #1b1b22; border: 1px solid #31313d; color: #e5e7eb; border-radius: 6px; padding: 8px 10px; font-size: 13px; }
  .mock-composer button { background: #2563eb; color: #fff; border: none; border-radius: 6px; padding: 8px 14px; cursor: pointer; font-size: 12.5px; }
</style>
<style id="studio-style"></style>
</head>
<body>
<div id="app"></div>
<script>
if (!sessionStorage.getItem('dsh.pixel-studio.active-target')) {
  sessionStorage.setItem('dsh.pixel-studio.active-target', JSON.stringify({ type: 'qa', pmId: '${bridge.pmId}', sessionId: '${bridge.qaSid}' }));
}
</script>
<script type="module">
${MINI_REACT_SOURCE}
import { createStudioMainPanel } from '/dist/client/components/StudioMainPanel.js';
import { STUDIO_CSS } from '/dist/client/styles.js';

document.getElementById('studio-style').textContent = STUDIO_CSS;
window.__ERRORS__ = [];
window.addEventListener('error', (ev) => window.__ERRORS__.push(String(ev.message || ev.error)));
window.addEventListener('unhandledrejection', (ev) => window.__ERRORS__.push(String(ev.reason)));

const h = MiniReact.createElement;
let liveSessionEvents = [];
let liveSessionTitle = '';
let liveSessionGuardActive = true;
let rerenderConv = null;

async function syncMockSession(sessionId) {
  const res = await fetch('/__test/session/' + encodeURIComponent(sessionId));
  const data = await res.json();
  liveSessionEvents = data.events || [];
  liveSessionTitle = data.title || '';
  liveSessionGuardActive = Boolean(data.guardActive);
  if (rerenderConv) rerenderConv((n) => n + 1);
}

const mockCtx = {
  get(name) {
    if (name === 'sessions') {
      return {
        list: { getSnapshot: () => ({ ids: ['${bridge.qaSid}'], byId: { '${bridge.qaSid}': { id: '${bridge.qaSid}', title: liveSessionTitle, displayTitle: liveSessionTitle, running: false, blank: false } }, phase: 'ready' }) },
        async refresh() {},
        retain(sessionId) {
          void syncMockSession(sessionId);
          return { sessionId, ready: Promise.resolve(), release() {} };
        }
      };
    }
    if (name === 'uiWorkspace') {
      return { openSession() {} };
    }
    return undefined;
  },
  slots: { inject: () => () => {}, register: () => () => {} },
  effect: () => () => {}
};

function MockSessionProvider(props) {
  const sid = props.session?.sessionId || props.sessionId || '';
  const [, bump] = MiniReact.useState(0);
  rerenderConv = bump;
  MiniReact.useEffect(() => {
    if (sid) void syncMockSession(sid);
  }, [sid]);
  return h('div', { 'data-mounted-session': sid, style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } }, props.children);
}

function mockRenderSlot(slotName) {
  if (!String(slotName).includes('conversation') && !String(slotName).includes('pixel-studio')) return null;
  const sendManual = async () => {
    const input = document.querySelector('#manual-prompt-input');
    const text = input ? input.value.trim() : '';
    if (!text) return;
    await fetch('/__test/manual-send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: '${bridge.qaSid}', text })
    });
    if (input) input.value = '';
    await syncMockSession('${bridge.qaSid}');
  };
  return h(
    'div',
    { className: 'mock-conv', 'data-chat-flow': 'true' },
    h(
      'div',
      { className: 'mock-conv-meta' },
      h('span', { 'data-session-title': 'true' }, 'DSH 会话标题：' + (liveSessionTitle || '加载中...')),
      h('span', { 'data-guard-state': String(liveSessionGuardActive) }, liveSessionGuardActive ? '只读调研模式' : '正式工位（可写）')
    ),
    ...liveSessionEvents.map((ev) =>
      h(
        'div',
        {
          key: String(ev.seq),
          className: 'mock-msg ' + (ev.type === 'user/message' ? 'user' : 'assistant'),
          'data-msg-type': ev.type
        },
        ev.text
      )
    ),
    h(
      'div',
      { className: 'mock-composer' },
      h('input', { id: 'manual-prompt-input', type: 'text', placeholder: '输入后续指令（安静待命，等待用户输入）...' }),
      h('button', { id: 'manual-send-btn', type: 'button', onClick: sendManual }, '发送')
    )
  );
}

const StudioMainPanel = createStudioMainPanel(MiniReact, mockCtx);
MiniReact.mount(document.getElementById('app'), () =>
  h(StudioMainPanel, {
    SessionProvider: MockSessionProvider,
    renderSlot: mockRenderSlot
  })
);
window.__SYNC_SESSION__ = () => syncMockSession('${bridge.qaSid}');
window.__BOOTED__ = true;
</script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/' || urlPath === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (urlPath.startsWith('/__test/session/')) {
      const sid = decodeURIComponent(urlPath.slice('/__test/session/'.length));
      const s = bridge.getSession(sid);
      const events = (s?.events ?? []).map((ev) => ({
        seq: ev.seq,
        type: ev.type,
        text: ev.data?.content?.[0]?.text ?? ''
      }));
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ id: sid, title: s?.title ?? '', guardActive: bridge.isGuardActive(sid), events }));
      return;
    }
    if (urlPath === '/__test/manual-send' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        await bridge.manualSendUserMessage(body.sessionId, body.text);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (urlPath.startsWith('/api/pixel-office-pm')) {
      const subPath = urlPath.slice('/api/pixel-office-pm'.length) || '/';
      bridge.handleApi(req, res, subPath);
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
  const cdpPort = 19322 + Math.floor(Math.random() * 900);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-promote-e2e-'));
  const browser = spawn(
    browserBin,
    [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1280,800',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  try {
    const { ws, send, evalJs } = await openCdp(cdpPort);
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

    const shot = async (name) => {
      if (!screenshotDir) return;
      fs.mkdirSync(screenshotDir, { recursive: true });
      const res = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(screenshotDir, name), Buffer.from(res.data, 'base64'));
    };

    const waitReady = async () => {
      for (let i = 0; i < 60; i++) {
        const ok = await evalJs('Boolean(window.__BOOTED__ && document.querySelector(".pm-studio-wb-head") && document.querySelector("[data-msg-type]"))');
        if (ok) break;
        await sleep(60);
      }
      await sleep(200);
    };

    await send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/` });
    await waitReady();

    // Verify BEFORE promote state in real DOM
    const beforeDom = await evalJs(`(() => {
      const btns = [...document.querySelectorAll('.pm-studio-wb-head button')].map((b) => b.textContent.trim());
      const msgs = [...document.querySelectorAll('[data-msg-type]')].map((m) => ({ type: m.getAttribute('data-msg-type'), text: m.textContent }));
      const titleEl = document.querySelector('[data-session-title]');
      const guardEl = document.querySelector('[data-guard-state]');
      return { btns, msgs, sessionTitle: titleEl ? titleEl.textContent : '', guardActive: guardEl ? guardEl.getAttribute('data-guard-state') : '' };
    })()`);
    assert(beforeDom.btns.includes('转入工位') && beforeDom.btns.includes('结束问答'), `Before promote: expected 转入工位 & 结束问答 buttons, got ${JSON.stringify(beforeDom)}`);
    assert(beforeDom.msgs.length === 2, `Before promote: expected 2 QA messages, got ${JSON.stringify(beforeDom.msgs)}`);
    assert(beforeDom.guardActive === 'true', `Before promote: expected read-only guard active`);
    await shot('01-before-promote.png');

    // Click the REAL 「转入工位」 button in DOM!
    await evalJs(`(() => {
      const btn = [...document.querySelectorAll('.pm-studio-wb-head button')].find((b) => b.textContent.trim() === '转入工位');
      if (!btn) throw new Error('转入工位 button not found');
      btn.click();
    })()`);

    // Wait for header to transition from QA to Desk
    for (let i = 0; i < 60; i++) {
      const transitioned = await evalJs(`(() => {
        const btns = [...document.querySelectorAll('.pm-studio-wb-head button')].map((b) => b.textContent.trim());
        return !btns.includes('转入工位') && btns.includes('跳转至会话');
      })()`);
      if (transitioned) break;
      await sleep(60);
    }
    await evalJs('window.__SYNC_SESSION__()');
    await sleep(220);

    // Assert ZERO auto-prompt, ZERO title rewrite, ZERO new messages, guard lifted, quiet standby!
    assert(bridge.promoteHttpBodies.length === 1, `Expected 1 POST /quick-qa/promote call, got ${bridge.promoteHttpBodies.length}`);
    assert(
      bridge.promoteHttpBodies[0].pmId === bridge.pmId &&
        bridge.promoteHttpBodies[0].sessionId === bridge.qaSid &&
        bridge.promoteHttpBodies[0].text === undefined &&
        bridge.promoteHttpBodies[0].title === undefined,
      `UI promote request must not send text/title, got ${JSON.stringify(bridge.promoteHttpBodies[0])}`
    );
    assert(bridge.promptCalls.length === 1, `Host MUST send zero prompts on UI promote click! got ${JSON.stringify(bridge.promptCalls)}`);
    assert(bridge.renameCalls.length === 1, `Host MUST NOT call rename on UI promote click (only initial QA creation rename)! got ${JSON.stringify(bridge.renameCalls)}`);
    assert(bridge.getSession(bridge.qaSid).events.length === 2, `Session events must remain 2 (zero auto-prompt), got ${JSON.stringify(bridge.getSession(bridge.qaSid).events)}`);
    assert(bridge.getSession(bridge.qaSid).title === '[调研] 排查登录接口超时', `Session title must not be overwritten, got ${bridge.getSession(bridge.qaSid).title}`);
    assert(bridge.isGuardActive(bridge.qaSid) === false, `Read-only guard must be lifted immediately`);

    const afterDom = await evalJs(`(() => {
      const btns = [...document.querySelectorAll('.pm-studio-wb-head button')].map((b) => b.textContent.trim());
      const msgs = [...document.querySelectorAll('[data-msg-type]')].map((m) => ({ type: m.getAttribute('data-msg-type'), text: m.textContent }));
      const mountedSid = document.querySelector('[data-mounted-session]')?.getAttribute('data-mounted-session') || '';
      const guardActive = document.querySelector('[data-guard-state]')?.getAttribute('data-guard-state') || '';
      const sessionTitle = document.querySelector('[data-session-title]')?.textContent || '';
      return { btns, msgs, mountedSid, guardActive, sessionTitle, errors: [...window.__ERRORS__] };
    })()`);
    assert(afterDom.errors.length === 0, `Unexpected browser errors: ${JSON.stringify(afterDom.errors)}`);
    assert(afterDom.mountedSid === bridge.qaSid, `Workbench must remain on same session ${bridge.qaSid}, got ${afterDom.mountedSid}`);
    assert(!afterDom.btns.includes('转入工位') && !afterDom.btns.includes('已读') && afterDom.btns.includes('跳转至会话'), `Expected clean Desk header buttons, got ${JSON.stringify(afterDom.btns)}`);
    assert(afterDom.msgs.length === 2, `DOM conversation must still have ONLY the original 2 QA messages (zero system/user prompt bubble), got ${JSON.stringify(afterDom.msgs)}`);
    assert(!afterDom.msgs.some((m) => m.text.includes('转入正式工位') || m.text.includes('继续推进落地实施')), `No auto-generated prompt text allowed in DOM!`);
    assert(afterDom.guardActive === 'false', `DOM must reflect read-only guard lifted`);
    await shot('02-after-pure-promote.png');

    // Reload browser page -> verify promoted desk persists with zero forged prompts
    await send('Page.reload', { ignoreCache: true });
    await waitReady();
    const reloadedDom = await evalJs(`(() => {
      const btns = [...document.querySelectorAll('.pm-studio-wb-head button')].map((b) => b.textContent.trim());
      const msgs = [...document.querySelectorAll('[data-msg-type]')].map((m) => m.textContent);
      const mountedSid = document.querySelector('[data-mounted-session]')?.getAttribute('data-mounted-session') || '';
      return { btns, msgs, mountedSid, errors: [...window.__ERRORS__] };
    })()`);
    assert(reloadedDom.errors.length === 0, `Reload browser errors: ${JSON.stringify(reloadedDom.errors)}`);
    assert(reloadedDom.mountedSid === bridge.qaSid && !reloadedDom.btns.includes('转入工位') && reloadedDom.btns.includes('跳转至会话'), `Reload must keep promoted desk view: ${JSON.stringify(reloadedDom)}`);
    assert(reloadedDom.msgs.length === 2, `Reload must still have only original 2 messages, got ${JSON.stringify(reloadedDom.msgs)}`);
    await shot('03-after-reload.png');

    // Manually type and send a follow-up message in the promoted desk
    await evalJs(`(() => {
      const input = document.querySelector('#manual-prompt-input');
      input.value = '请直接修复 token 刷新锁竞争并补单测';
      document.querySelector('#manual-send-btn').click();
    })()`);
    for (let i = 0; i < 40; i++) {
      const count = await evalJs('document.querySelectorAll("[data-msg-type]").length');
      if (count >= 4) break;
      await sleep(60);
    }
    await sleep(160);
    const manualDom = await evalJs(`(() => {
      const msgs = [...document.querySelectorAll('[data-msg-type]')].map((m) => ({ type: m.getAttribute('data-msg-type'), text: m.textContent }));
      return { msgs, errors: [...window.__ERRORS__] };
    })()`);
    assert(manualDom.errors.length === 0, `Manual send errors: ${JSON.stringify(manualDom.errors)}`);
    assert(
      manualDom.msgs.length === 4 &&
        manualDom.msgs[2].text.includes('请直接修复 token 刷新锁竞争并补单测') &&
        manualDom.msgs[3].text.includes('只读已解除'),
      `Manual message after pure promotion must execute normally, got ${JSON.stringify(manualDom.msgs)}`
    );
    await shot('04-after-manual-send.png');

    ws.close();
    console.log('[PASS] Real-browser E2E: UI 「转入工位」 converts purely (0 prompts, 0 title rewrite, standby desk, reload-safe, manual follow-up works)');
  } finally {
    try { browser.kill('SIGKILL'); } catch {}
    server.close();
    bridge.cleanup();
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); } catch {}
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
