import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  throw new Error('No Chrome/Edge executable found for headless E2E test');
}

function assert(cond, msg) {
  if (!cond) throw new Error(`E2E Assertion Failed: ${msg}`);
}

async function startMockDshHost() {
  const tmpDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-e2e-home-'));
  const wsDirA = path.join(tmpDshHome, 'ws-pixel');
  const wsDirB = path.join(tmpDshHome, 'ws-downloads');
  const wsDirC = path.join(tmpDshHome, 'ws-product');
  fs.mkdirSync(wsDirA, { recursive: true });
  fs.mkdirSync(wsDirB, { recursive: true });
  fs.mkdirSync(wsDirC, { recursive: true });
  fs.writeFileSync(path.join(wsDirA, 'AGENTS.md'), '# E2E Agents\n- Keep clean\n', 'utf8');

  const workspaces = [
    {
      id: 'ws-a',
      defaultEnvironmentId: 'env-a',
      title: 'DSHPixelManagerPanel',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: ['session-live-run-001', 'session-old-idle-002']
    },
    {
      id: 'ws-b',
      defaultEnvironmentId: 'env-b',
      title: 'Downloads',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: ['session-dl-idle-1', 'session-dl-idle-2', 'session-dl-blank-3']
    },
    {
      id: 'ws-c',
      defaultEnvironmentId: 'env-c',
      title: 'DSHProductManager',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: []
    }
  ];
  const envPaths = { 'env-a': wsDirA, 'env-b': wsDirB, 'env-c': wsDirC };

  // Live DSH session catalog (mirrors DSH Host sessions + ApiSessionList)
  const liveSessions = new Map([
    [
      'session-live-run-001',
      { id: 'session-live-run-001', title: '修复侧栏闪烁', running: true, blank: false, cwd: wsDirA, updatedAt: Date.now() }
    ],
    [
      'session-old-idle-002',
      { id: 'session-old-idle-002', title: '旧任务已读', running: false, blank: false, cwd: wsDirA, updatedAt: Date.now() - 3600_000 }
    ],
    [
      'session-dl-idle-1',
      { id: 'session-dl-idle-1', title: '历史下载整理1', running: false, blank: false, cwd: wsDirB, updatedAt: Date.now() - 7200_000 }
    ],
    [
      'session-dl-idle-2',
      { id: 'session-dl-idle-2', title: '历史下载整理2', running: false, blank: false, cwd: wsDirB, updatedAt: Date.now() - 7200_000 }
    ],
    [
      'session-dl-blank-3',
      { id: 'session-dl-blank-3', title: '', running: false, blank: true, cwd: wsDirB, updatedAt: Date.now() - 7200_000 }
    ]
  ]);

  const registeredPromptSections = new Map();
  const registeredToolRestrictions = new Map();
  const registeredToolGuards = new Map();
  const registeredAgentOptions = new Map();
  const liveAgentCtxs = new Map();
  const sessionEventLogs = new Map();
  const sessionWorktreeState = new Map();
  const promptCalls = [];
  const followupCalls = [];
  const flushedSessions = [];
  const auxSlotCalls = [];
  class MockAuxiliaryModel {
    static bindSlot(_ctx, task) {
      return {
        resolve: async () => {
          auxSlotCalls.push(task);
          return {
            route: { provider: 'deepseek-official', model: 'deepseek-flash' },
            configure: (controls) => ({ ...controls, reasoningEffort: 'low' })
          };
        }
      };
    }
  }
  let registeredStudioTool = null;
  let prefixHandler = null;
  let nextAgentSeq = 1;
  const listeners = new Map();

  const hostCtx = {
    get(name) {
      return services[name];
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
      return () => listeners.get(event)?.delete(listener);
    },
    effect(fn) {
      const cleanup = fn();
      return () => {
        if (typeof cleanup === 'function') cleanup();
      };
    }
  };

  const services = {
    profileContext: { dshHome: tmpDshHome, dshVersion: '0.4.0-rc.1' },
    auxiliaryModel: new MockAuxiliaryModel(),
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' })
    },
    llm: {
      listProviders: () => [
        { id: 'antigravity', name: 'Antigravity' },
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'kimi-coding', name: 'Kimi' }
      ],
      listModels: async (provider) =>
        provider === 'deepseek-official'
          ? [
              { id: 'deepseek-flash', name: 'DeepSeek Flash' },
              { id: 'deepseek-chat', name: 'DeepSeek Chat' }
            ]
          : provider === 'kimi-coding'
            ? [{ id: 'k3.1-pro', name: 'K3.1 Pro' }]
          : [{ id: 'gemini-4-neon', name: 'Gemini Neon' }],
      isModelInCatalog: async (provider, model) =>
        (provider === 'deepseek-official' && (model === 'deepseek-flash' || model === 'deepseek-chat')) ||
        (provider === 'antigravity' && model === 'gemini-4-neon') ||
        (provider === 'kimi-coding' && model === 'k3.1-pro'),
      resolveModelInfo: async (provider, model) =>
        model === 'deepseek-chat'
          ? { provider, id: model, name: 'DeepSeek Chat' }
          : model === 'k3.1-pro'
            ? { provider, id: model, name: 'K3.1 Pro' }
          : {
              provider,
              id: model,
              name: model === 'deepseek-flash' ? 'DeepSeek Flash' : 'Gemini Neon',
              reasoning: {
                efforts: [
                  { id: 'low', name: '低' },
                  { id: 'medium', name: '中' },
                  { id: 'high', name: '高' },
                  { id: 'max', name: '最高' }
                ],
                defaultEffort: 'max'
              }
            },
      prepareCall: async (req) => ({
        config: { provider: req.provider, model: req.model, maxTokens: req.maxTokens },
        stream: async function* () {
          yield { type: 'reasoning-delta', index: 0, text: 'internal reasoning should be ignored' };
          yield { type: 'text-delta', index: 1, text: '重构工位悬停标题' };
        }
      })
    },
    workspaceRegistry: {
      environments: { mainDirectory: (id) => envPaths[id] },
      list: () => workspaces,
      get: (id) => workspaces.find((w) => w.id === id),
      resolveBySession: (sid) => workspaces.find((w) => w.sessionIds.includes(sid)),
      archiveSession: async () => undefined,
      unarchiveSession: async () => undefined
    },
    sessions: {
      get: (id) => {
        const s = liveSessions.get(id);
        return s
          ? {
              id: s.id,
              header: { id: s.id, cwd: s.cwd, origin: s.origin },
              readEvents: async () => sessionEventLogs.get(s.id) ?? []
            }
          : undefined;
      },
      list: () => [...liveSessions.values()].map((s) => ({ id: s.id, header: { id: s.id, cwd: s.cwd, origin: s.origin } })),
      flush: async (session) => {
        flushedSessions.push(session?.id ?? 'unknown');
        return true;
      }
    },
    sessionController: {
      list: async () => ({
        items: [...liveSessions.values()].map((s) => ({
          sessionId: s.id,
          id: s.id,
          title: s.title,
          running: s.running,
          blank: s.blank,
          cwd: s.cwd,
          origin: s.origin,
          updatedAt: s.updatedAt
        }))
      }),
      create: async ({ workspaceId, cwd }) => {
        if (workspaceId && cwd) {
          throw new Error('session.create accepts workspaceId or cwd, not both');
        }
        const id = `session-desk-${nextAgentSeq++}`;
        const ws = workspaces.find((w) => w.id === workspaceId);
        if (ws) ws.sessionIds.push(id);
        liveSessions.set(id, { id, title: '新派发工位', running: true, blank: false, cwd: cwd ?? wsDirA, updatedAt: Date.now() });
        return { sessionId: id };
      },
      prompt: async (req) => {
        if (!req || typeof req.requestId !== 'string' || !req.requestId) {
          throw new Error('session.prompt requires a non-empty requestId');
        }
        if (!req.sessionId || !req.mode) {
          throw new Error('session.prompt requires sessionId and mode');
        }
        promptCalls.push(req);
        return { accepted: true };
      },
      rename: async () => ({ ok: true }),
      resolveAgent: async (sessionId) =>
        liveSessions.has(sessionId)
          ? { agent: { id: sessionId, ctx: liveAgentCtxs.get(sessionId) } }
          : { error: `Unknown session ${sessionId}` }
    },
    worktrees: {
      sessionState: (session) => sessionWorktreeState.get(session.id) ?? { editable: true, created: null, request: null },
      create: async (agent, options = {}) => {
        const branch = options.name || `pm/e2e-${agent.id}`;
        const wtPath = path.join(tmpDshHome, 'worktrees', branch.replace(/[^a-zA-Z0-9_-]+/g, '_'));
        fs.mkdirSync(wtPath, { recursive: true });
        const created = { path: wtPath, branch, baseCommit: 'e2e-head', repositoryRoot: wsDirA };
        sessionWorktreeState.set(agent.id, { editable: false, created, request: null });
        const cur = liveSessions.get(agent.id);
        if (cur) cur.cwd = wtPath;
        return created;
      }
    },
    sessionQuery: {
      readTitleSnapshots: async (ids) =>
        ids
          .filter((id) => liveSessions.has(id))
          .map((id) => ({
            sessionId: id,
            title: { title: liveSessions.get(id).title },
            header: { id, origin: liveSessions.get(id).origin }
          }))
    },
    agents: {
      list: () =>
        [...liveSessions.values()].map((s) => ({
          id: s.id,
          session: services.sessions.get(s.id),
          ctx: liveAgentCtxs.get(s.id),
          followup: (message) => followupCalls.push({ sessionId: s.id, message })
        })),
      get: (id) =>
        liveSessions.has(id)
          ? {
              id,
              session: services.sessions.get(id),
              ctx: liveAgentCtxs.get(id),
              followup: (message) => followupCalls.push({ sessionId: id, message })
            }
          : undefined,
      create: async (opts = {}) => {
        const id = `pm-live-session-${nextAgentSeq++}`;
        registeredAgentOptions.set(id, {
          provider: opts.agentOptions?.provider,
          model: opts.agentOptions?.model,
          reasoningEffort: opts.agentOptions?.reasoningEffort
        });
        liveSessions.set(id, {
          id,
          title: '',
          running: false,
          blank: true,
          cwd: opts.meta?.cwd,
          origin: opts.meta?.origin,
          updatedAt: Date.now()
        });
        const agentCtx = {
          get: (name) => {
            if (name === 'systemPrompt') {
              return {
                section: (sec) => {
                  registeredPromptSections.set(id, sec);
                  return () => registeredPromptSections.delete(id);
                }
              };
            }
            if (name === 'tools') {
              return {
                restrict: (filter) => {
                  registeredToolRestrictions.set(id, filter);
                  return () => registeredToolRestrictions.delete(id);
                },
                guard: (fn) => {
                  registeredToolGuards.set(id, fn);
                  return () => registeredToolGuards.delete(id);
                }
              };
            }
            return services[name];
          },
          effect: (fn) => {
            const dispose = fn();
            return () => {
              if (typeof dispose === 'function') dispose();
            };
          }
        };
        liveAgentCtxs.set(id, agentCtx);
        const agent = {
          id,
          session: services.sessions.get(id),
          ctx: agentCtx,
          followup: (message) => followupCalls.push({ sessionId: id, message })
        };
        if (typeof opts.setup === 'function') {
          opts.setup(agentCtx, agent);
        }
        return {
          agent,
          dispose: async () => {
            liveSessions.delete(id);
            liveAgentCtxs.delete(id);
          }
        };
      }
    },
    webServer: {
      register: (route) => {
        prefixHandler = route.handler;
        return () => {
          prefixHandler = null;
        };
      }
    },
    tools: {
      register: (toolDef) => {
        if (toolDef?.name === 'pixel_pm_studio') registeredStudioTool = toolDef;
        return () => undefined;
      }
    }
  };

  // Load real compiled Host plugin isolated to tmpDshHome
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpDshHome;
  const hostMod = await import(`file:///${path.join(ROOT, 'dist', 'host', 'index.js').replace(/\\/g, '/')}`);
  hostMod.apply(hostCtx);
  if (prevDshHome === undefined) delete process.env['DSH_HOME'];
  else process.env['DSH_HOME'] = prevDshHome;

  // Wait for warmup and inject a STALE dead pmSessionId on ws-a to reproduce exact screenshot bug!
  await new Promise((r) => setTimeout(r, 80));
  const pmProjectsRoot = path.join(tmpDshHome, 'plugins', 'pixel-pm', 'projects');
  const firstDir = fs.readdirSync(pmProjectsRoot).find((d) => d.startsWith('DSHPixelManagerPanel--'));
  assert(firstDir, 'DSHPixelManagerPanel archive directory should exist after warmup');
  const metaPath = path.join(pmProjectsRoot, firstDir, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  meta.pmSessionId = 'stale-dead-session-9cd60cee';
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');

  // Serve both Host plugin routes + our E2E client harness page
  const clientJs = fs.readFileSync(path.join(ROOT, 'dist', 'client', 'client.js'), 'utf8');

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/pixel-office-pm')) {
      void prefixHandler(req, res);
      return;
    }
    if (url.pathname === '/api/mock/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          workspaces: workspaces.map((w) => ({
            workspaceId: w.id,
            path: envPaths[w.defaultEnvironmentId],
            title: w.title,
            sessionIds: w.sessionIds
          })),
          sessions: [...liveSessions.values()]
        })
      );
      return;
    }
    if (url.pathname === '/client.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(clientJs);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(buildHarnessHtml());
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    registeredPromptSections,
    registeredToolRestrictions,
    registeredToolGuards,
    registeredAgentOptions,
    getStudioTool: () => registeredStudioTool,
    liveSessions,
    sessionEventLogs,
    promptCalls,
    followupCalls,
    flushedSessions,
    auxSlotCalls,
    emitEvent: (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
    close: () => {
      server.close();
      // Windows may still hold the temp directory briefly after the headless browser closes.
      // Assertions have already run; a late EPERM must not turn a green E2E run into a failure.
      try {
        fs.rmSync(tmpDshHome, { recursive: true, force: true });
      } catch (error) {
        console.warn(`[E2E] Temp directory cleanup skipped (${error?.code ?? 'unknown'}): ${tmpDshHome}`);
      }
    }
  };
}

function buildHarnessHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-alias-bg-base: #171717;
    --dsw-alias-bg-layer-1: #212121;
    --dsw-alias-bg-layer-2: #2b2b2b;
    --dsw-alias-label-primary: #ececec;
    --dsw-alias-label-secondary: #9a9a9a;
    --dsw-alias-border-l1: rgba(255,255,255,0.1);
    --dsw-alias-border-l2: rgba(255,255,255,0.18);
    --dsw-alias-brand-primary: #ffffff;
    --dsw-alias-state-business-primary: #4e8ef7;
    --dsw-alias-state-success-primary: #34d399;
    --dsw-alias-state-warn-primary: #facc15;
    --dsw-alias-state-error-primary: #f87171;
  }
  * { box-sizing: border-box; }
  html, body, #app { margin: 0; padding: 0; width: 100%; height: 100%; background: #171717; color: #ececec; font-family: "Segoe UI", sans-serif; }
  #app { display: flex; }
  #sidebar { width: 220px; padding: 12px; border-right: 1px solid rgba(255,255,255,0.08); display: flex; flex-direction: column; gap: 10px; }
  #main { flex: 1; min-width: 0; min-height: 0; display: flex; }
  .mock-native-conv { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  .mock-native-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 16px 24px 12px 16px; }
  .mock-native-composer { flex: none; margin: 0 12px 12px; border: 1px solid rgba(255,255,255,0.16); border-radius: 12px; padding: 10px 12px; background: #212121; }
  .mock-native-composer textarea { width: 100%; border: none; outline: none; background: transparent; color: #ececec; resize: none; font-size: 13px; }
</style>
</head>
<body data-ds-dark-theme>
<div id="app">
  <div id="sidebar"></div>
  <div id="main"></div>
</div>
<script>
// Minimal faithful React 19 hook runtime for real DOM rendering of dist/client/client.js
const MiniReact = (() => {
  const Fragment = Symbol('Fragment');
  let roots = [];
  let currentComp = null;
  let hookIdx = 0;
  const compStates = new Map();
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

  function useCallback(fn, deps) {
    return useMemo(() => fn, deps);
  }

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
    if ((vnode.type === 'select' || vnode.type === 'input') && props.value !== undefined && props.value !== null) {
      el.value = String(props.value);
    }
    return el;
  }

  function mount(container, renderFn) {
    const entry = {
      render() {
        const activeKeys = new Set();
        const dom = renderNode(renderFn(), 'root:' + container.id, activeKeys);
        const prevScrollEl = container.querySelector('[data-conversation-scroll]');
        const savedScrollTop = prevScrollEl ? prevScrollEl.scrollTop : 0;
        const prevFlashed = container.querySelector('[data-pm-jump-flash="true"]');
        const savedFlashRow = prevFlashed ? prevFlashed.getAttribute('data-e2e-row') : null;
        container.innerHTML = '';
        container.appendChild(dom);
        const nextScrollEl = container.querySelector('[data-conversation-scroll]');
        if (nextScrollEl && savedScrollTop > 0) nextScrollEl.scrollTop = savedScrollTop;
        if (savedFlashRow) {
          const nextFlashed = container.querySelector('[data-e2e-row="' + savedFlashRow + '"]');
          if (nextFlashed) nextFlashed.setAttribute('data-pm-jump-flash', 'true');
        }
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

window.E2E_METRICS = { errors: [], openedNativeSessions: [], retainCalls: [], conversationCalls: [] };
window.addEventListener('error', (e) => window.E2E_METRICS.errors.push(e.message));
window.addEventListener('unhandledrejection', (e) => window.E2E_METRICS.errors.push(String(e.reason)));

async function boot() {
  const initialData = await (await fetch('/api/mock/sessions')).json();
  let wsItems = initialData.workspaces;
  let sessionRows = initialData.sessions;

  const toById = () => {
    const byId = {};
    for (const s of sessionRows) {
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

  let activePanelId = 'pixel-studio';
  const slotsMap = new Map();
  const childDecls = new Map();

  const ctx = {
    slots: {
      inject: (_key, fn) => fn(),
      register: (opts, comp) => {
        slotsMap.set(opts.name + (opts.key ? ':' + opts.key : ''), { opts, comp });
        if (opts.children) {
          for (const [k, v] of Object.entries(opts.children)) childDecls.set(k, v);
        }
        return () => slotsMap.delete(opts.name + (opts.key ? ':' + opts.key : ''));
      }
    },
    effect: (fn) => { const c = fn(); return () => { if (typeof c === 'function') c(); }; },
    get: (name) => {
      if (name === 'layout') {
        return {
          selectPanel: (id) => { activePanelId = id; MiniReact.scheduleRender(); }
        };
      }
      if (name === 'uiWorkspace') {
        return {
          openSession: (sid) => { window.E2E_METRICS.openedNativeSessions.push(sid); }
        };
      }
      if (name === 'sessions') {
        return {
          list: { getSnapshot: () => ({ ids: sessionRows.map((s) => s.id), byId: toById(), phase: 'ready' }) },
          refresh: async () => {
            const latest = await (await fetch('/api/mock/sessions')).json();
            wsItems = latest.workspaces;
            sessionRows = latest.sessions;
            MiniReact.scheduleRender();
          },
          retain: (id, opts) => {
            window.E2E_METRICS.retainCalls.push({ id, facets: opts?.facets ?? null });
            if (!opts?.facets || Array.isArray(opts.facets) || opts.facets.conversation !== true) {
              throw new Error('sessions.retain MUST pass facets: { conversation: true } (record, not array!) or UiConversation stays empty!');
            }
            const found = sessionRows.find((s) => s.id === id);
            if (!found) {
              throw new Error('sessions.retain: unknown session ' + id);
            }
            return { sessionId: id, ready: Promise.resolve(), release: () => undefined };
          }
        };
      }
      return undefined;
    }
  };

  // Load real compiled dist/client/client.js via exact DSH window.__ModuleLoader__.load contract!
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
  if (!loadedPlugin || typeof loadedPlugin.apply !== 'function') {
    throw new Error('Client plugin did not register via __ModuleLoader__.load');
  }
  loadedPlugin.apply(ctx);

  const sidebarEntry = slotsMap.get('sidebar.session.action')?.comp;
  const mainEntry = slotsMap.get('main:pixel-studio')?.comp;
  const convEntry = slotsMap.get('pixel.studio.conversation')?.comp;

  if (!sidebarEntry || !mainEntry || !convEntry) {
    throw new Error('Missing expected DSH slot registrations');
  }
  if (childDecls.get('pixel.studio.conversation')?.scope !== 'session') {
    throw new Error('pixel.studio.conversation must declare scope: session');
  }

  let currentSessionRef = null;
  function SessionProvider(p) {
    currentSessionRef = p.session;
    return MiniReact.createElement(MiniReact.Fragment, null, p.children);
  }

  // Exact replica of DSH ConversationContent.tsx:154 workspace/inert logic!
  function renderFactorySlot(factoryName, input) {
    window.E2E_METRICS.conversationCalls.push({ factoryName, ...input, sessionId: currentSessionRef?.sessionId });
    const sid = currentSessionRef?.sessionId;
    const inWorkspace = wsItems.some((w) => w.sessionIds.includes(sid));
    const chipTitle = inWorkspace ? 'bound' : undefined;
    const inert = sid === undefined || (input.hero && chipTitle === undefined);
    return MiniReact.createElement(
      'div',
      { className: 'mock-native-conv', 'data-e2e-native-conv': sid, 'data-e2e-inert': String(inert), 'data-e2e-hero': String(Boolean(input.hero)) },
      input.hero
        ? MiniReact.createElement('div', { 'data-e2e-hero-picker': 'true' }, '选择工作区')
        : MiniReact.createElement(
            'div',
            { className: 'mock-native-scroll', 'data-conversation-scroll': '' },
            MiniReact.createElement(
              'div',
              { 'data-e2e-native-turn-nav-slot': 'true' },
              MiniReact.createElement(
                'nav',
                { 'aria-label': 'Turn navigation', 'data-e2e-native-turn-nav': 'true' },
                MiniReact.createElement('button', { type: 'button', 'data-index': '0' }, ''),
                MiniReact.createElement('button', { type: 'button', 'data-index': '1' }, '')
              )
            ),
            MiniReact.createElement(
              'div',
              { 'data-chat-flow': '', 'data-e2e-chat-flow': 'true', style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
              MiniReact.createElement('div', { style: { fontSize: '12px', opacity: 0.65 } }, 'DSH 原生对话流已连接 · ' + sid),
              MiniReact.createElement(
                'div',
                { 'data-chat-flow-kind': 'user', 'data-e2e-row': 'normal-user', style: { padding: '10px 12px', minHeight: '96px', borderRadius: '10px', background: '#26272f' } },
                MiniReact.createElement('div', { 'data-message-bubble': '' }, '帮我修一下并行 Worktree 隔离')
              ),
              MiniReact.createElement(
                'div',
                { 'data-chat-flow-kind': 'user', 'data-e2e-row': 'historical-auto' },
                MiniReact.createElement(
                  'div',
                  { 'data-message-bubble': '' },
                  '[系统自动回传·工位任务已完成] 工位「并行隔离」（会话 9b42c1a0）已完成本轮执行：\\n### 改动\\n**完整内部报告** 禁止露出'
                )
              ),
              MiniReact.createElement(
                'div',
                { 'data-chat-flow-kind': 'turn-trigger', 'data-e2e-row': 'new-trigger' },
                MiniReact.createElement(
                  'section',
                  { 'data-turn-trigger': '' },
                  MiniReact.createElement('button', { type: 'button' }, '系统触发器（若未隐藏则可展开原始载荷）')
                )
              ),
              MiniReact.createElement(
                'div',
                { 'data-chat-flow-kind': 'context', 'data-e2e-row': 'mid-turn-context' },
                MiniReact.createElement('span', { 'data-context-source': '' }, 'pixel-pm-worker-settled'),
                MiniReact.createElement('div', { 'data-context-injection-body': '' }, '内部上下文载荷不应暴露')
              ),
              MiniReact.createElement(
                'div',
                { 'data-chat-flow-kind': 'assistant-step', 'data-e2e-row': 'pm-summary', style: { padding: '10px 12px', minHeight: '140px', borderRadius: '10px', background: '#1e1f26' } },
                MiniReact.createElement('div', null, '并行 Worktree 隔离已修复并提交（31ef3d2）。')
              ),
              MiniReact.createElement(
                'div',
                { 'data-chat-flow-kind': 'user', 'data-e2e-row': 'turn-2', style: { padding: '10px 12px', minHeight: '120px', borderRadius: '10px', background: '#26272f' } },
                MiniReact.createElement('div', { 'data-message-bubble': '' }, '把当前轮次的图片和文件附件透传给工位会话')
              ),
              MiniReact.createElement(
                'div',
                { 'data-chat-flow-kind': 'assistant-step', 'data-e2e-row': 'pm-reply-2', style: { padding: '10px 12px', minHeight: '140px', borderRadius: '10px', background: '#1e1f26' } },
                MiniReact.createElement('div', null, '附件透传已完成并在目标模型不支持图片时安全降级（0eb08f9）。')
              ),
              MiniReact.createElement(
                'div',
                { 'data-chat-flow-kind': 'user', 'data-e2e-row': 'turn-3', style: { padding: '10px 12px', minHeight: '120px', borderRadius: '10px', background: '#26272f' } },
                MiniReact.createElement('div', { 'data-message-bubble': '' }, '确认当前宽度下右侧对话快速跳转微缩条是否可见')
              ),
              MiniReact.createElement(
                'div',
                { 'data-chat-flow-kind': 'assistant-step', 'data-e2e-row': 'pm-reply-3', style: { padding: '10px 12px', minHeight: '140px', borderRadius: '10px', background: '#1e1f26' } },
                MiniReact.createElement('div', null, '已排查并补齐窄窗自收敛与右侧紧凑微缩时间轴。')
              ),
              ...(window.__E2E_EXTRA_TURNS || []).map((txt, idx) =>
                MiniReact.createElement(
                  'div',
                  { 'data-chat-flow-kind': 'user', 'data-e2e-row': 'turn-extra-' + idx, style: { padding: '10px 12px', minHeight: '80px', borderRadius: '10px', background: '#26272f' } },
                  MiniReact.createElement('div', { 'data-message-bubble': '' }, txt)
                )
              ),
              MiniReact.createElement(
                'div',
                { role: 'tooltip', 'data-e2e-tooltip': 'historical' },
                MiniReact.createElement('div', { 'data-e2e-tip-prompt': 'true' }, '[系统自动回传·工位任务已完成] 工位「并行隔离」…'),
                MiniReact.createElement('div', { 'data-e2e-tip-response': 'true' }, '并行 Worktree 隔离已修复并提交（31ef3d2）。')
              )
            )
          ),
      MiniReact.createElement(
        'div',
        { className: 'mock-native-composer', 'data-conversation-composer': '' },
        MiniReact.createElement('textarea', {
          'data-e2e-composer': 'true',
          disabled: inert,
          placeholder: inert ? '选择一个工作区开始' : '输入消息给项目经理...'
        })
      )
    );
  }

  function renderSlot(slotName, ownerProps) {
    if (slotName === 'pixel.studio.conversation') {
      const sid = currentSessionRef?.sessionId;
      const sObj = sessionRows.find((s) => s.id === sid);
      return MiniReact.createElement(convEntry, {
        sessionId: sid,
        headline: ownerProps?.headline,
        role: ownerProps?.role,
        timeline: ownerProps?.timeline,
        useSession: (sel) => sel({ blank: Boolean(sObj?.blank), awaitingFirstTurn: Boolean(sObj?.blank), running: Boolean(sObj?.running), promptAttempted: false, openState: 'open' }),
        useConversation: (sel) => sel({ activeTargets: new Set() }),
        useSessions: (sel) => sel({ ids: sessionRows.map((s) => s.id), byId: toById(), phase: 'ready' }),
        renderFactorySlot
      });
    }
    return null;
  }

  const usePanelInfo = (sel) => sel({ activePanelId });
  const useWorkspaces = (sel) => sel({ items: wsItems, archivedSessionIds: [], phase: 'ready' });
  const useSessions = (sel) => sel({ ids: sessionRows.map((s) => s.id), byId: toById(), phase: 'ready' });
  const useSessionStatus = (sel) => {
    const m = new Map();
    for (const s of sessionRows) {
      m.set(s.id, { running: Boolean(s.running), pendingInteraction: undefined, completionUnread: false, completionFailed: false });
    }
    return sel(m);
  };

  MiniReact.mount(document.getElementById('sidebar'), () =>
    MiniReact.createElement(sidebarEntry, { wide: true, usePanelInfo })
  );
  MiniReact.mount(document.getElementById('main'), () =>
    MiniReact.createElement(mainEntry, { SessionProvider, renderSlot, useWorkspaces, useSessions, useSessionStatus })
  );
  window.E2E_BOOTED = true;
}

void boot();
</script>
</body>
</html>`;
}

async function runCdpTest(baseUrl) {
  const browserPath = findBrowser();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-chrome-'));
  const chrome = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--window-size=1440,900',
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let wsUrl = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Chrome DevTools WS URL')), 15_000);
    const onData = (chunk) => {
      const m = String(chunk).match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        wsUrl = m[1];
        clearTimeout(timer);
        resolve();
      }
    };
    chrome.stderr.on('data', onData);
    chrome.stdout.on('data', onData);
    chrome.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code})`));
    });
  });

  // Get first page target
  const httpBase = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
  const targets = await (await fetch(`${httpBase}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
  assert(pageTarget?.webSocketDebuggerUrl, 'No CDP page target found');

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
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  };

  try {
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    const navStart = Date.now();
    await send('Page.navigate', { url: baseUrl });

    // Wait for boot + stale PM session auto-recovery + native conversation mount
    let state = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 100));
      state = await evalJs(`(() => {
        const composer = document.querySelector('[data-e2e-composer="true"]');
        const conv = document.querySelector('[data-e2e-native-conv]');
        const fallback = document.querySelector('.pm-studio-native-fallback');
        const canvas = document.querySelector('canvas.pm-studio-canvas');
        let nonZeroPixels = 0;
        if (canvas && canvas.width > 0 && canvas.height > 0) {
          try {
            const c2d = canvas.getContext('2d');
            const data = c2d.getImageData(0, 0, Math.min(canvas.width, 400), Math.min(canvas.height, 240)).data;
            for (let p = 0; p < data.length; p += 16) {
              if (data[p + 3] > 0 && (data[p] > 10 || data[p + 1] > 10 || data[p + 2] > 10)) nonZeroPixels++;
            }
          } catch {}
        }
        const bodyText = document.body.innerText || '';
        const drawerRows = [...document.querySelectorAll('.pm-studio-drawer-row')].map(el => el.innerText.trim());
        const wbButtons = [...document.querySelectorAll('.pm-studio-wb-top button')].map(el => el.innerText.trim());
        return {
          booted: Boolean(window.E2E_BOOTED),
          hasCanvas: Boolean(canvas),
          canvasW: canvas ? canvas.width : 0,
          nonZeroPixels,
          hasComposer: Boolean(composer),
          composerDisabled: composer ? Boolean(composer.disabled) : null,
          composerPlaceholder: composer ? composer.getAttribute('placeholder') : null,
          convSessionId: conv ? conv.getAttribute('data-e2e-native-conv') : null,
          convInert: conv ? conv.getAttribute('data-e2e-inert') : null,
          convHero: conv ? conv.getAttribute('data-e2e-hero') : null,
          fallbackText: fallback ? fallback.innerText : null,
          hasWorkspacePicker: bodyText.includes('选择工作区'),
          hasNoWorkspaceMsg: bodyText.includes('暂无已注册工作区'),
          hasFakeSessionTitle: bodyText.includes('工位 session-'),
          wbButtons,
          drawerRows,
          errors: window.E2E_METRICS?.errors ?? []
        };
      })()`);
      if (state?.hasComposer && state?.hasCanvas && state?.nonZeroPixels > 500) break;
    }
    const loadMs = Date.now() - navStart;

    console.log('[E2E] Render state:', JSON.stringify({ ...state, loadMs }, null, 2));

    assert(state.booted, 'Harness failed to boot');
    assert(state.errors.length === 0, `Uncaught page errors: ${state.errors.join('; ')}`);
    assert(state.hasCanvas && state.canvasW > 400 && state.nonZeroPixels > 500, `Pixel studio canvas did not paint (canvasW=${state.canvasW}, nonZeroPixels=${state.nonZeroPixels})`);
    assert(!state.hasNoWorkspaceMsg, 'False "暂无已注册工作区" shown');
    assert(!state.fallbackText, `Native session failed with fallback: ${state.fallbackText}`);
    assert(state.hasComposer, 'Native DSH composer did not mount');
    assert(state.composerDisabled === false, 'Native DSH composer is DISABLED (inert)!');
    assert(state.convHero === 'false', 'Embedded conversation entered hero mode!');
    assert(!state.hasWorkspacePicker, 'Stray "选择工作区" workspace picker appeared!');
    assert(!state.wbButtons.includes('简单问答'), 'Stray "简单问答" button appeared in PM header!');
    assert(!state.hasFakeSessionTitle, 'Fake "工位 session-" title appeared!');
    assert(state.convSessionId && state.convSessionId !== 'stale-dead-session-9cd60cee', 'Stale PM session was NOT auto-recovered!');

    // Expand bottom TaskDrawer and assert only the 1 real running task appears (zero phantom Downloads tasks)
    await evalJs(`(() => {
      const handle = document.querySelector('.pm-studio-drawer-head');
      if (handle) handle.click();
    })()`);
    await new Promise((r) => setTimeout(r, 120));

    const drawerRows = await evalJs(`[...document.querySelectorAll('.pm-studio-drawer-body > div')].map(el => el.innerText.trim())`);
    console.log('[E2E] Expanded drawer rows:', JSON.stringify(drawerRows));
    assert(drawerRows.length === 1 && drawerRows[0].includes('修复侧栏闪烁'), `Expected exactly 1 real running task, got: ${JSON.stringify(drawerRows)}`);
    assert(!drawerRows.some((r) => r.includes('Downloads') || r.includes('工位 session-')), 'Phantom Downloads or fake session title leaked into TaskDrawer!');

    // Switch to 项目状态 tab and verify collapsible sections (without removed 当前进展) + zero Emoji
    await evalJs(`(() => {
      const tabs = [...document.querySelectorAll('.pm-studio-tab')];
      const statusTab = tabs.find(t => t.innerText.trim() === '项目状态');
      if (statusTab) statusTab.click();
    })()`);
    await new Promise((r) => setTimeout(r, 120));

    const statusState = await evalJs(`(() => {
      const text = document.body.innerText || '';
      const hasEmoji = /[\\u{1F300}-\\u{1FAFF}\\u{2600}-\\u{27BF}]/u.test(text);
      return {
        hasProgress: text.includes('当前进展'),
        hasInbox: text.includes('待定口径'),
        hasFiles: text.includes('记忆与规范'),
        hasPrefs: text.includes('PM 协作偏好'),
        hasEmoji
      };
    })()`);
    assert(!statusState.hasProgress && statusState.hasInbox && statusState.hasFiles, `Unexpected 项目状态 sections: ${JSON.stringify(statusState)}`);
    assert(!statusState.hasEmoji, 'Emoji detected in rendered DOM!');

    // Expand 记忆与规范 and capture 项目状态 tab screenshot for visual QA
    await evalJs(`(() => {
      const heads = [...document.querySelectorAll('.pm-studio-sec-head')];
      const filesHead = heads.find(el => el.innerText.includes('记忆与规范'));
      if (filesHead) filesHead.click();
    })()`);
    await new Promise((r) => setTimeout(r, 150));

    const segCount = await evalJs(`document.querySelectorAll('.pm-studio-pb-seg-btn').length`);
    assert(segCount >= 10, `Expected v0.7 segmented pref buttons in 项目状态, got ${segCount}`);

    // Verify wood floor fills full canvas scroll viewport height AND vertical splitter resizes left/right!
    const layoutMetrics = await evalJs(`(() => {
      const scroller = document.querySelector('.pm-studio-canvas-scroll');
      const canvas = document.querySelector('canvas.pm-studio-canvas');
      const rightWrap = document.querySelector('.pm-studio-right-wrap');
      const split = document.querySelector('.pm-studio-vsplit');
      return {
        scrollerH: scroller ? scroller.clientHeight : 0,
        canvasCssH: canvas ? canvas.getBoundingClientRect().height : 0,
        rightWBefore: rightWrap ? rightWrap.getBoundingClientRect().width : 0,
        splitRect: split ? { x: split.getBoundingClientRect().left + 3, y: split.getBoundingClientRect().top + 100 } : null
      };
    })()`);
    console.log('[E2E] Floor & splitter metrics:', JSON.stringify(layoutMetrics));
    assert(
      layoutMetrics.canvasCssH >= layoutMetrics.scrollerH - 2,
      `Wood floor did not fill full height: canvasCssH=${layoutMetrics.canvasCssH} < scrollerH=${layoutMetrics.scrollerH}`
    );
    assert(layoutMetrics.splitRect, 'Horizontal resize splitter (.pm-studio-vsplit) missing!');

    // Drag splitter 120px to the left (widening right workbench by 120px)
    const sx = layoutMetrics.splitRect.x;
    const sy = layoutMetrics.splitRect.y;
    await evalJs(`(() => {
      const split = document.querySelector('.pm-studio-vsplit');
      split.dispatchEvent(new MouseEvent('mousedown', { clientX: ${sx}, clientY: ${sy}, bubbles: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: ${sx - 120}, clientY: ${sy}, bubbles: true }));
      window.dispatchEvent(new MouseEvent('mouseup', { clientX: ${sx - 120}, clientY: ${sy}, bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 120));
    const rightWAfter = await evalJs(`document.querySelector('.pm-studio-right-wrap')?.getBoundingClientRect().width ?? 0`);
    console.log('[E2E] Right width after 120px drag:', rightWAfter);
    assert(
      Math.abs(rightWAfter - (layoutMetrics.rightWBefore + 120)) <= 4,
      `Horizontal splitter did not resize workbench: before=${layoutMetrics.rightWBefore}, after=${rightWAfter}`
    );

    // Zero-oscillation stress test across tricky non-divisible widths (e.g. 699, 701, 703)
    const oscSamples = await evalJs(`(async () => {
      const scroller = document.querySelector('.pm-studio-canvas-scroll');
      const canvas = document.querySelector('canvas.pm-studio-canvas');
      const widths = new Set();
      for (let i = 0; i < 12; i++) {
        await new Promise(r => requestAnimationFrame(r));
        widths.add(scroller.clientWidth + 'x' + canvas.width);
      }
      return [...widths];
    })()`);
    console.log('[E2E] Canvas width stability samples (12 RAF frames):', JSON.stringify(oscSamples));
    assert(oscSamples.length === 1, `Canvas oscillated across RAF frames: ${JSON.stringify(oscSamples)}`);

    // Regression guard: verify ZERO canvas/scrollbar oscillation across tricky viewport sizes, DPRs, and zoom scales
    const jitterCases = [
      { width: 1453, height: 651, dpr: 1.5, scaleLabel: '中' },
      { width: 1421, height: 645, dpr: 1.5, scaleLabel: '中' },
      { width: 1417, height: 644, dpr: 1.25, scaleLabel: '中' },
      { width: 1453, height: 651, dpr: 1.5, scaleLabel: '小' },
      { width: 1453, height: 651, dpr: 1.5, scaleLabel: '大' },
      { width: 1020, height: 540, dpr: 1.5, scaleLabel: '大' }
    ];
    for (const tc of jitterCases) {
      await send('Emulation.setDeviceMetricsOverride', {
        width: tc.width,
        height: tc.height,
        deviceScaleFactor: tc.dpr,
        mobile: false
      });
      await evalJs(`(() => {
        const btns = [...document.querySelectorAll('.pm-studio-seg-btn')];
        const target = btns.find((b) => b.innerText.trim() === ${JSON.stringify(tc.scaleLabel)});
        if (target) target.click();
      })()`);
      const samples = await evalJs(`new Promise((resolve) => {
        const out = [];
        let warmup = 4;
        const step = () => {
          if (warmup > 0) {
            warmup -= 1;
            requestAnimationFrame(step);
            return;
          }
          const sc = document.querySelector('.pm-studio-canvas-scroll');
          const cv = document.querySelector('canvas.pm-studio-canvas');
          out.push({
            cw: sc ? sc.clientWidth : 0,
            ch: sc ? sc.clientHeight : 0,
            sw: sc ? sc.scrollWidth : 0,
            sh: sc ? sc.scrollHeight : 0,
            bw: cv ? cv.width : 0,
            bh: cv ? cv.height : 0
          });
          if (out.length >= 16) resolve(out);
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      })`);
      const first = JSON.stringify(samples[0]);
      const unstable = samples.some((s) => JSON.stringify(s) !== first);
      assert(
        !unstable,
        `Canvas/scrollbar jitter detected at ${tc.width}x${tc.height}@${tc.dpr}x (${tc.scaleLabel}): ${JSON.stringify(samples.slice(0, 6))}`
      );
    }
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    });
    await evalJs(`(() => {
      const btns = [...document.querySelectorAll('.pm-studio-seg-btn')];
      const target = btns.find((b) => b.innerText.trim() === '中');
      if (target) target.click();
    })()`);
    console.log(`[E2E] Anti-jitter guard passed across ${jitterCases.length} viewport/DPR/scale combinations.`);

    // Regression guard: verify row 7 「新任务模型偏好」 UI in 项目状态 tab:
    // 「同 PM 模型」是/否 switch, DSH-style searchable provider-rail picker + reasoning effort slider,
    // preselecting PM's current model on first 否, restoring last valid custom choice on 是->否,
    // hiding effort slider when unsupported, stale warning, persistence & reset, and zero panel overflow!
    const prefModelUiPhase1 = await evalJs(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const tabs = [...document.querySelectorAll('.pm-studio-tab')];
      const statusTab = tabs.find((t) => t.innerText.trim() === '项目状态');
      if (statusTab) statusTab.click();
      await wait(120);

      const rows = [...document.querySelectorAll('.pm-studio-pref-row')];
      const modelRow = document.querySelector('[data-pm-pref-row="taskModel"]');
      const yesBtn = document.querySelector('[data-pm-task-model-follow="yes"]');
      const noBtn = document.querySelector('[data-pm-task-model-follow="no"]');
      if (!modelRow || !yesBtn || !noBtn) {
        return { ok: false, reason: 'missing taskModel row or follow_pm switch', rowCount: rows.length };
      }

      const defaultYesActive = yesBtn.classList.contains('active');
      const defaultTriggerHidden = !document.querySelector('[data-pm-task-model-trigger]');
      const defaultPickerHidden = !document.querySelector('[data-pm-task-model-picker]');

      // Click 「否」 -> MUST preselect PM's live model (deepseek-official / deepseek-flash) and open picker!
      noBtn.click();
      await wait(160);
      const triggerAfterNo = document.querySelector('[data-pm-task-model-trigger]');
      const pickerAfterNo = document.querySelector('[data-pm-task-model-picker]');
      const preselectedTriggerText = triggerAfterNo ? triggerAfterNo.innerText : '';
      const providerTabs = [...document.querySelectorAll('[data-pm-provider-tab]')].map((el) => el.getAttribute('data-pm-provider-tab'));
      const preselectedOption = document.querySelector('[data-pm-model-option].active')?.getAttribute('data-pm-model-option') ?? null;
      const savedTagVisible = Boolean(document.querySelector('[data-pm-pref-saved]'));
      const initialEffortLabel = document.querySelector('[data-pm-task-effort-label]')?.textContent ?? null;

      // Provider icon unification: trigger, rail and group heading must all use the shared mark registry.
      const decodeLogoSvg = (mark) => {
        const src = mark?.querySelector('img')?.getAttribute('src') ?? '';
        if (!src.startsWith('data:image/svg+xml;base64,')) return '';
        try {
          return atob(src.slice('data:image/svg+xml;base64,'.length));
        } catch {
          return '';
        }
      };
      const describeMark = (mark) => {
        if (!mark) return null;
        const svg = decodeLogoSvg(mark);
        const rect = mark.getBoundingClientRect();
        return {
          key: mark.getAttribute('data-pm-provider-mark'),
          kind: mark.getAttribute('data-pm-provider-mark-kind'),
          ariaHidden: mark.getAttribute('aria-hidden'),
          imgCount: mark.querySelectorAll('img').length,
          text: (mark.textContent ?? '').trim(),
          whale: svg.includes('M23.748 4.651') && svg.includes('#5786FE'),
          legacyFish: svg.includes('M4.5 13.5'),
          antigravityGradient: svg.includes('id="ag-r"'),
          size: Math.round(rect.width) + 'x' + Math.round(rect.height)
        };
      };
      const initialTriggerMark = describeMark(document.querySelector('[data-pm-task-model-trigger] [data-pm-provider-mark]'));
      const railMarkEntries = [...document.querySelectorAll('[data-pm-provider-tab]')].map((tab) => {
        const mark = tab.querySelector('[data-pm-provider-mark]');
        const tabRect = tab.getBoundingClientRect();
        const markRect = mark?.getBoundingClientRect();
        return {
          provider: tab.getAttribute('data-pm-provider-tab'),
          mark: describeMark(mark),
          markCount: tab.querySelectorAll('[data-pm-provider-mark]').length,
          insideTab: Boolean(
            markRect &&
              markRect.left >= tabRect.left - 1 &&
              markRect.right <= tabRect.right + 1 &&
              markRect.top >= tabRect.top - 1 &&
              markRect.bottom <= tabRect.bottom + 1
          )
        };
      });
      const initialGroupHeadEntry = (() => {
        const head = document.querySelector('.pm-studio-mp-group-head');
        if (!head) return null;
        const markRect = head.querySelector('[data-pm-provider-mark]')?.getBoundingClientRect();
        const nameRect = head.querySelector('.pm-studio-mp-group-name')?.getBoundingClientRect();
        return {
          name: (head.querySelector('.pm-studio-mp-group-name')?.textContent ?? '').trim(),
          mark: describeMark(head.querySelector('[data-pm-provider-mark]')),
          markCount: head.querySelectorAll('[data-pm-provider-mark]').length,
          iconBeforeName: Boolean(markRect && nameRect && markRect.right <= nameRect.left + 1)
        };
      })();
      // Dual-artwork mark (Kimi) must swap dark/light variants with the DSH theme attribute.
      const kimiMarkNode = [...document.querySelectorAll('[data-pm-provider-tab] [data-pm-provider-mark]')].find(
        (mark) => mark.getAttribute('data-pm-provider-mark') === 'kimi'
      );
      let kimiTheme = null;
      if (kimiMarkNode) {
        const darkLogo = kimiMarkNode.querySelector('.pm-studio-provider-mark-logo--dark');
        const lightLogo = kimiMarkNode.querySelector('.pm-studio-provider-mark-logo--light');
        const snapshotTheme = () => ({
          darkDisplay: darkLogo ? getComputedStyle(darkLogo).display : null,
          lightDisplay: lightLogo ? getComputedStyle(lightLogo).display : null,
          tileBackground: getComputedStyle(kimiMarkNode).backgroundColor
        });
        const darkTheme = snapshotTheme();
        const hadDarkAttr = document.body.hasAttribute('data-ds-dark-theme');
        document.body.removeAttribute('data-ds-dark-theme');
        await wait(40);
        const lightTheme = snapshotTheme();
        if (hadDarkAttr) document.body.setAttribute('data-ds-dark-theme', '');
        await wait(40);
        kimiTheme = {
          darkTheme,
          lightTheme,
          restored: document.body.hasAttribute('data-ds-dark-theme') === hadDarkAttr
        };
      }

      // Search across all providers for "gemini" -> filters to Antigravity / Gemini Neon
      const searchInput = document.querySelector('[data-pm-task-model-search]');
      if (!searchInput) {
        return {
          ok: false,
          reason: 'missing search input',
          hadTrigger: Boolean(triggerAfterNo),
          hadPicker: Boolean(pickerAfterNo),
          preselectedTriggerText,
          initialTriggerMark,
          railMarkEntries,
          initialGroupHeadEntry
        };
      }
      searchInput.value = 'gemini';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(80);
      const filteredOptions = [...document.querySelectorAll('[data-pm-model-option]')].map((el) => el.getAttribute('data-pm-model-option'));

      // Pick Gemini Neon
      const geminiOpt = document.querySelector('[data-pm-model-option="antigravity:::gemini-4-neon"]');
      if (!geminiOpt) return { ok: false, reason: 'missing gemini option after search', filteredOptions };
      geminiOpt.click();
      await wait(150);

      // Clear search so provider rail + group view is visible and adjust effort slider to index 0 (低)
      const clearBtn = document.querySelector('.pm-studio-mp-clear');
      if (clearBtn) {
        clearBtn.click();
        await wait(60);
      }
      const rangeInput = document.querySelector('[data-pm-task-effort-range]');
      if (!rangeInput) return { ok: false, reason: 'missing effort range slider for Gemini Neon' };
      rangeInput.value = '0';
      rangeInput.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(150);

      const effortAfterSlide = document.querySelector('[data-pm-task-effort-label]')?.textContent ?? null;
      const triggerEffortAfterSlide = document.querySelector('[data-pm-trigger-effort]')?.textContent ?? null;

      // Check zero horizontal overflow on row 7 & picker card
      const rightRect = document.querySelector('.pm-studio-right').getBoundingClientRect();
      const rowRect = modelRow.getBoundingClientRect();
      const cardRect = document.querySelector('[data-pm-task-model-picker]')?.getBoundingClientRect();
      const noOverflow =
        rowRect.right <= rightRect.right + 1 && (!cardRect || cardRect.right <= rightRect.right + 1);
      const groupHeadsNoOverflow = [...document.querySelectorAll('.pm-studio-mp-group-head')].every(
        (head) => head.getBoundingClientRect().right <= rightRect.right + 1
      );
      const finalTriggerMark = describeMark(document.querySelector('[data-pm-task-model-trigger] [data-pm-provider-mark]'));
      const finalGroupHeadMark = describeMark(document.querySelector('.pm-studio-mp-group-head [data-pm-provider-mark]'));

      // Narrow right-pane regression: ~340px is the minimum supported workbench width.
      const narrowLayout = { ok: false };
      const rightWrap = document.querySelector('.pm-studio-right-wrap');
      if (rightWrap) {
        const previousWidth = rightWrap.style.width;
        rightWrap.style.width = '340px';
        await wait(90);
        const narrowRightRect = document.querySelector('.pm-studio-right').getBoundingClientRect();
        const narrowRowRect = modelRow.getBoundingClientRect();
        const narrowCardRect = document.querySelector('[data-pm-task-model-picker]')?.getBoundingClientRect();
        const narrowTrigger = document.querySelector('[data-pm-task-model-trigger]');
        const narrowTriggerRect = narrowTrigger?.getBoundingClientRect();
        const narrowGroupHeads = [...document.querySelectorAll('.pm-studio-mp-group-head')];
        narrowLayout.noOverflow =
          narrowRowRect.right <= narrowRightRect.right + 1 &&
          (!narrowCardRect || narrowCardRect.right <= narrowRightRect.right + 1) &&
          narrowGroupHeads.every((head) => head.getBoundingClientRect().right <= narrowRightRect.right + 1);
        narrowLayout.triggerSingleRow = Boolean(
          narrowTrigger &&
            narrowTriggerRect &&
            narrowTriggerRect.height <= 40 &&
            narrowTrigger.scrollWidth <= narrowTrigger.clientWidth + 1
        );
        narrowLayout.groupHeadTitleFits = narrowGroupHeads.every((head) => {
          const name = head.querySelector('.pm-studio-mp-group-name');
          const count = head.querySelector('.pm-studio-mp-group-count');
          if (!name || !count) return false;
          return name.getBoundingClientRect().right <= count.getBoundingClientRect().left + 1;
        });
        narrowLayout.marksVisible = [...document.querySelectorAll('[data-pm-provider-tab] [data-pm-provider-mark]')].every((mark) => {
          const rect = mark.getBoundingClientRect();
          return rect.width >= 20 && rect.height >= 20;
        });
        narrowLayout.ok =
          narrowLayout.noOverflow &&
          narrowLayout.triggerSingleRow &&
          narrowLayout.groupHeadTitleFits &&
          narrowLayout.marksVisible;
        rightWrap.style.width = previousWidth;
        await wait(60);
      }

      // Scroll the right pane to bottom so the entire open DSH-style picker + effort slider is visible in screenshot
      let scrollHost = modelRow.parentElement;
      while (scrollHost && scrollHost !== document.body) {
        const style = getComputedStyle(scrollHost);
        if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && scrollHost.scrollHeight > scrollHost.clientHeight) {
          scrollHost.scrollTop = scrollHost.scrollHeight;
          break;
        }
        scrollHost = scrollHost.parentElement;
      }
      const pickerEl = document.querySelector('[data-pm-task-model-picker]');
      if (pickerEl) pickerEl.scrollIntoView({ block: 'end' });
      await wait(80);

      return {
        ok: true,
        rowCount: rows.length,
        defaultYesActive,
        defaultTriggerHidden,
        defaultPickerHidden,
        pickerOpenAfterNo: Boolean(pickerAfterNo),
        preselectedTriggerText,
        providerTabs,
        preselectedOption,
        savedTagVisible,
        initialEffortLabel,
        initialTriggerMark,
        railMarkEntries,
        initialGroupHeadEntry,
        kimiTheme,
        finalTriggerMark,
        finalGroupHeadMark,
        filteredOptions,
        effortAfterSlide,
        triggerEffortAfterSlide,
        noOverflow,
        groupHeadsNoOverflow,
        narrowLayout
      };
    })()`);

    const statusShotPath = process.env['E2E_STATUS_SCREENSHOT_PATH'];
    if (statusShotPath) {
      const statusShot = await send('Page.captureScreenshot', { format: 'png' });
      if (statusShot?.data) {
        fs.mkdirSync(path.dirname(statusShotPath), { recursive: true });
        fs.writeFileSync(statusShotPath, Buffer.from(statusShot.data, 'base64'));
        console.log(`[E2E] Saved status tab & DSH model picker screenshot: ${statusShotPath}`);
      }
    }

    // Real full page reload verification: refresh browser and verify 同 PM 模型 = 否 + Gemini Neon + 低 persists!
    await send('Page.reload', { ignoreCache: true });
    await new Promise((r) => setTimeout(r, 350));
    const reloadCheck = await evalJs(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 30; i++) {
        const tabs = [...document.querySelectorAll('.pm-studio-tab')];
        if (tabs.length >= 2) break;
        await wait(50);
      }
      const statusTab = [...document.querySelectorAll('.pm-studio-tab')].find((t) => t.innerText.trim() === '项目状态');
      if (statusTab) statusTab.click();
      await wait(160);
      return {
        ok: true,
        noActiveAfterReload: Boolean(document.querySelector('[data-pm-task-model-follow="no"]')?.classList.contains('active')),
        triggerTextAfterReload: document.querySelector('[data-pm-task-model-trigger]')?.innerText ?? '',
        triggerEffortAfterReload: document.querySelector('[data-pm-trigger-effort]')?.textContent ?? null,
        hasOverrideTagAfterReload: Boolean(document.querySelector('.pm-studio-override-tag'))
      };
    })()`);

    const prefModelUiPhase2 = await evalJs(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      // Switch to 对话 and back to 项目状态 to verify persisted UI restore across tab remounts
      const chatTab = [...document.querySelectorAll('.pm-studio-tab')].find((t) => t.innerText.trim() === '对话');
      if (chatTab) chatTab.click();
      await wait(80);
      const statusTab2 = [...document.querySelectorAll('.pm-studio-tab')].find((t) => t.innerText.trim() === '项目状态');
      if (statusTab2) statusTab2.click();
      await wait(120);

      const restoredNoActive = Boolean(document.querySelector('[data-pm-task-model-follow="no"]')?.classList.contains('active'));
      const restoredTriggerText = document.querySelector('[data-pm-task-model-trigger]')?.innerText ?? '';
      const restoredTriggerEffort = document.querySelector('[data-pm-trigger-effort]')?.textContent ?? null;

      // Toggle 「同 PM 模型」 -> 是 (hides custom controls), switch tabs (remount), then back -> 否 (MUST restore Gemini Neon + 低!)
      document.querySelector('[data-pm-task-model-follow="yes"]')?.click();
      await wait(140);
      const hiddenAfterYes = !document.querySelector('[data-pm-task-model-trigger]') && !document.querySelector('[data-pm-task-model-picker]');

      const chatTabRemount = [...document.querySelectorAll('.pm-studio-tab')].find((t) => t.innerText.trim() === '对话');
      if (chatTabRemount) chatTabRemount.click();
      await wait(60);
      const statusTabRemount = [...document.querySelectorAll('.pm-studio-tab')].find((t) => t.innerText.trim() === '项目状态');
      if (statusTabRemount) statusTabRemount.click();
      await wait(120);

      document.querySelector('[data-pm-task-model-follow="no"]')?.click();
      await wait(160);
      const restoredAfterReToggleOption = document.querySelector('[data-pm-model-option].active')?.getAttribute('data-pm-model-option') ?? null;
      const restoredAfterReToggleEffort = document.querySelector('[data-pm-task-effort-label]')?.textContent ?? null;

      // Test 「设为全局」 -> global default promotion & per-project override separation
      const promoteBtn = [...document.querySelectorAll('.pm-studio-sec-right button')].find((b) => b.innerText.trim() === '设为全局');
      if (promoteBtn) promoteBtn.click();
      await wait(160);
      const defaultTagAfterPromote = document.querySelector('.pm-studio-default-tag')?.textContent ?? null;
      const snapAfterPromote = await (await fetch('/api/pixel-office-pm/snapshot')).json();
      const globalTaskModelAfterPromote = snapAfterPromote.globalPreferences?.taskModel ?? null;

      // Switch provider rail tab to DeepSeek and pick DeepSeek Chat (NO reasoning efforts) -> creates per-project override & hides effort slider!
      document.querySelector('[data-pm-provider-tab="deepseek-official"]')?.click();
      await wait(80);
      document.querySelector('[data-pm-model-option="deepseek-official:::deepseek-chat"]')?.click();
      await wait(150);
      const chatHasEffortSlider = Boolean(document.querySelector('[data-pm-task-effort-slider]'));
      const overrideTagAfterDiverge = document.querySelector('.pm-studio-override-tag')?.textContent ?? null;

      // Inject a stale/unavailable custom model via API and verify UI shows stale badge & warning!
      const snap = await (await fetch('/api/pixel-office-pm/snapshot')).json();
      const pmId = snap.leaders[0].id;
      await fetch('/api/pixel-office-pm/prefs/set', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pmId,
          overrides: { taskModel: { mode: 'custom', provider: 'retired-vendor', model: 'retired-x1', reasoningEffort: 'high' } }
        })
      });
      await wait(160);
      const staleNote = document.querySelector('[data-pm-task-model-stale]')?.innerText ?? null;
      const staleTriggerText = document.querySelector('[data-pm-task-model-trigger]')?.innerText ?? null;
      const staleMarkNode = document.querySelector('[data-pm-task-model-trigger] [data-pm-provider-mark]');
      const staleMark = staleMarkNode
        ? {
            key: staleMarkNode.getAttribute('data-pm-provider-mark'),
            kind: staleMarkNode.getAttribute('data-pm-provider-mark-kind'),
            text: (staleMarkNode.textContent ?? '').trim(),
            imgCount: staleMarkNode.querySelectorAll('img').length,
            ariaHidden: staleMarkNode.getAttribute('aria-hidden')
          }
        : null;

      // Restore global default back to follow_pm and click 还原默认 so subsequent checks stay clean
      await fetch('/api/pixel-office-pm/prefs/set', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pmId,
          overrides: { taskModel: { mode: 'follow_pm' } }
        })
      });
      await fetch('/api/pixel-office-pm/prefs/promote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pmId })
      });
      await wait(160);
      const afterResetYesActive = Boolean(document.querySelector('[data-pm-task-model-follow="yes"]')?.classList.contains('active'));
      const afterResetTriggerHidden = !document.querySelector('[data-pm-task-model-trigger]');

      return {
        ok: true,
        restoredNoActive,
        restoredTriggerText,
        restoredTriggerEffort,
        hiddenAfterYes,
        restoredAfterReToggleOption,
        restoredAfterReToggleEffort,
        defaultTagAfterPromote,
        globalTaskModelAfterPromote,
        overrideTagAfterDiverge,
        chatHasEffortSlider,
        staleNote,
        staleTriggerText,
        staleMark,
        afterResetYesActive,
        afterResetTriggerHidden
      };
    })()`);

    assert(
      prefModelUiPhase1.ok &&
        prefModelUiPhase1.rowCount === 8 &&
        prefModelUiPhase1.defaultYesActive === true &&
        prefModelUiPhase1.defaultTriggerHidden === true &&
        prefModelUiPhase1.defaultPickerHidden === true &&
        prefModelUiPhase1.pickerOpenAfterNo === true &&
        prefModelUiPhase1.preselectedOption === 'deepseek-official:::deepseek-flash' &&
        prefModelUiPhase1.preselectedTriggerText.includes('DeepSeek Flash') &&
        prefModelUiPhase1.providerTabs.includes('deepseek-official') &&
        prefModelUiPhase1.providerTabs.includes('antigravity') &&
        prefModelUiPhase1.savedTagVisible === true &&
        prefModelUiPhase1.initialEffortLabel === '最高' &&
        prefModelUiPhase1.filteredOptions.length === 1 &&
        prefModelUiPhase1.filteredOptions[0] === 'antigravity:::gemini-4-neon' &&
        prefModelUiPhase1.effortAfterSlide === '低' &&
        prefModelUiPhase1.triggerEffortAfterSlide === '低' &&
        prefModelUiPhase1.noOverflow === true &&
        prefModelUiPhase1.groupHeadsNoOverflow === true &&
        prefModelUiPhase1.narrowLayout?.ok === true &&
        prefModelUiPhase1.initialTriggerMark?.key === 'deepseek' &&
        prefModelUiPhase1.initialTriggerMark?.kind === 'brand' &&
        prefModelUiPhase1.initialTriggerMark?.ariaHidden === 'true' &&
        prefModelUiPhase1.initialTriggerMark?.imgCount === 1 &&
        prefModelUiPhase1.initialTriggerMark?.whale === true &&
        prefModelUiPhase1.initialTriggerMark?.legacyFish === false &&
        prefModelUiPhase1.initialTriggerMark?.size === '18x18' &&
        prefModelUiPhase1.railMarkEntries?.length >= 2 &&
        prefModelUiPhase1.railMarkEntries?.every(
          (entry) =>
            entry.markCount === 1 &&
            entry.insideTab === true &&
            entry.mark?.ariaHidden === 'true' &&
            entry.mark?.legacyFish === false &&
            entry.mark?.size === '24x24'
        ) &&
        prefModelUiPhase1.railMarkEntries?.find((entry) => entry.provider === 'deepseek-official')?.mark?.key === 'deepseek' &&
        prefModelUiPhase1.railMarkEntries?.find((entry) => entry.provider === 'deepseek-official')?.mark?.whale === true &&
        prefModelUiPhase1.railMarkEntries?.find((entry) => entry.provider === 'antigravity')?.mark?.key === 'antigravity' &&
        prefModelUiPhase1.railMarkEntries?.find((entry) => entry.provider === 'antigravity')?.mark?.antigravityGradient === true &&
        prefModelUiPhase1.initialGroupHeadEntry?.name === 'DeepSeek' &&
        prefModelUiPhase1.initialGroupHeadEntry?.markCount === 1 &&
        prefModelUiPhase1.initialGroupHeadEntry?.mark?.key === 'deepseek' &&
        prefModelUiPhase1.initialGroupHeadEntry?.mark?.whale === true &&
        prefModelUiPhase1.initialGroupHeadEntry?.mark?.size === '16x16' &&
        prefModelUiPhase1.initialGroupHeadEntry?.iconBeforeName === true &&
        prefModelUiPhase1.kimiTheme?.restored === true &&
        prefModelUiPhase1.kimiTheme?.darkTheme?.darkDisplay === 'block' &&
        prefModelUiPhase1.kimiTheme?.darkTheme?.lightDisplay === 'none' &&
        prefModelUiPhase1.kimiTheme?.lightTheme?.darkDisplay === 'none' &&
        prefModelUiPhase1.kimiTheme?.lightTheme?.lightDisplay === 'block' &&
        prefModelUiPhase1.kimiTheme?.darkTheme?.tileBackground !== 'rgba(0, 0, 0, 0)' &&
        prefModelUiPhase1.kimiTheme?.lightTheme?.tileBackground !== 'rgba(0, 0, 0, 0)' &&
        prefModelUiPhase1.finalTriggerMark?.key === 'antigravity' &&
        prefModelUiPhase1.finalTriggerMark?.antigravityGradient === true &&
        prefModelUiPhase1.finalTriggerMark?.legacyFish === false &&
        prefModelUiPhase1.finalGroupHeadMark?.key === 'antigravity' &&
        prefModelUiPhase1.finalGroupHeadMark?.antigravityGradient === true &&
        reloadCheck.ok &&
        reloadCheck.noActiveAfterReload === true &&
        reloadCheck.triggerTextAfterReload.includes('Gemini Neon') &&
        reloadCheck.triggerEffortAfterReload === '低' &&
        reloadCheck.hasOverrideTagAfterReload === true &&
        prefModelUiPhase2.ok &&
        prefModelUiPhase2.restoredNoActive === true &&
        prefModelUiPhase2.restoredTriggerText.includes('Gemini Neon') &&
        prefModelUiPhase2.restoredTriggerEffort === '低' &&
        prefModelUiPhase2.hiddenAfterYes === true &&
        prefModelUiPhase2.restoredAfterReToggleOption === 'antigravity:::gemini-4-neon' &&
        prefModelUiPhase2.restoredAfterReToggleEffort === '低' &&
        prefModelUiPhase2.defaultTagAfterPromote === '全局默认' &&
        prefModelUiPhase2.globalTaskModelAfterPromote?.mode === 'custom' &&
        prefModelUiPhase2.globalTaskModelAfterPromote?.model === 'gemini-4-neon' &&
        prefModelUiPhase2.overrideTagAfterDiverge === '本项目已覆盖' &&
        prefModelUiPhase2.chatHasEffortSlider === false &&
        typeof prefModelUiPhase2.staleNote === 'string' &&
        prefModelUiPhase2.staleNote.includes('不可用') &&
        typeof prefModelUiPhase2.staleTriggerText === 'string' &&
        prefModelUiPhase2.staleTriggerText.includes('已失效') &&
        prefModelUiPhase2.staleMark?.key === 'monogram' &&
        prefModelUiPhase2.staleMark?.kind === 'monogram' &&
        prefModelUiPhase2.staleMark?.text === 'R' &&
        prefModelUiPhase2.staleMark?.imgCount === 0 &&
        prefModelUiPhase2.staleMark?.ariaHidden === 'true' &&
        prefModelUiPhase2.afterResetYesActive === true &&
        prefModelUiPhase2.afterResetTriggerHidden === true,
      `Row 7 新任务模型偏好 DSH-style Chrome UI check failed: ${JSON.stringify({ prefModelUiPhase1, reloadCheck, prefModelUiPhase2 })}`
    );
    console.log('[E2E] Row 7 新任务模型偏好 DSH-style Chrome UI check passed (同PM开关, 搜索, provider分组, 统一官方图标与字母回退, 滑块, 刷新回显, 切页记忆恢复, 全局/覆盖, 失效回退, 零溢出).');

    // Regression guard: HTTP 409 responses returning { ok: false, message } (e.g. /worktree/merge dirtyMain)
    // MUST display the real backend message in the status banner instead of generic "Request failed (409)"!
    const http409UiCheck = await evalJs(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const snap = await (await fetch('/api/pixel-office-pm/snapshot')).json();
      const pmId = snap.leaders[0].id;
      const real409Res = await fetch('/api/pixel-office-pm/worktree/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pmId, branch: 'pm/missing-branch-409-test' })
      });
      const real409Body = await real409Res.json();

      // Intercept one client POST call to simulate /worktree/merge 409 { ok: false, message } through bundled postJson
      const origFetch = window.fetch.bind(window);
      let intercepted = false;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        if (!intercepted && url.includes('/api/pixel-office-pm/prefs/set')) {
          intercepted = true;
          return new Response(
            JSON.stringify({
              ok: false,
              message: '主工作区存在未提交改动，请先提交或暂存后再合并 pm/7-ui-xajmmh 到 main'
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return origFetch(input, init);
      };
      try {
        const noBtn = document.querySelector('[data-pm-task-model-follow="no"]');
        if (noBtn) noBtn.click();
        await wait(120);
      } finally {
        window.fetch = origFetch;
      }
      const chatTabForBanner = [...document.querySelectorAll('.pm-studio-tab')].find((t) => t.innerText.trim() === '对话');
      if (chatTabForBanner) chatTabForBanner.click();
      await wait(80);
      const rightText = document.querySelector('.pm-studio-right')?.innerText ?? '';
      return {
        real409Status: real409Res.status,
        real409Message: real409Body?.message ?? null,
        bannerShowsRealReason: rightText.includes('主工作区存在未提交改动，请先提交或暂存后再合并 pm/7-ui-xajmmh 到 main'),
        bannerShowsGeneric409: rightText.includes('Request failed (409)')
      };
    })()`);
    assert(
      http409UiCheck.real409Status === 409 &&
        typeof http409UiCheck.real409Message === 'string' &&
        http409UiCheck.real409Message.includes('pm/missing-branch-409-test') &&
        http409UiCheck.bannerShowsRealReason === true &&
        http409UiCheck.bannerShowsGeneric409 === false,
      `HTTP 409 backend message propagation check failed: ${JSON.stringify(http409UiCheck)}`
    );
    console.log('[E2E] HTTP 409 backend message propagation check passed (surfaces exact backend reason instead of Request failed (409)).');

    // Switch back to 对话 tab and capture screenshot for visual verification
    await evalJs(`(() => {
      const tabs = [...document.querySelectorAll('.pm-studio-tab')];
      const chatTab = tabs.find(t => t.innerText.trim() === '对话');
      if (chatTab) chatTab.click();
    })()`);
    await new Promise((r) => setTimeout(r, 150));

    // Regression guard: PM conversation MUST hide BOTH historical user-bubble auto-feedback AND new turn-trigger/context
    // auto-feedback (plus dynamic MutationObserver arrivals & historical tooltip prompts), while keeping real user messages & PM summaries visible!
    const pmAutoFeedbackCheck = await evalJs(`(async () => {
      const conv = document.querySelector('.pm-studio-native-conv');
      const flow = conv && conv.querySelector('[data-e2e-chat-flow]');
      if (!conv || !flow) return { ok: false, reason: 'missing conv/flow' };

      // Dynamically append a live auto-feedback row AFTER mount to prove MutationObserver hides live arrivals too
      const liveRow = document.createElement('div');
      liveRow.setAttribute('data-chat-flow-kind', 'user');
      liveRow.setAttribute('data-e2e-row', 'live-auto');
      const liveBubble = document.createElement('div');
      liveBubble.setAttribute('data-message-bubble', '');
      liveBubble.textContent = '[系统自动回传·只读调研已完成] 调研「架构核查」（会话 abcd1234）已输出结论：### 内部原文';
      liveRow.appendChild(liveBubble);
      flow.appendChild(liveRow);

      await new Promise((r) => setTimeout(r, 40));

      const measure = (sel) => {
        const el = conv.querySelector(sel);
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        const firstChild = el.firstElementChild;
        return {
          hiddenAttr: el.getAttribute('data-pm-auto-feedback'),
          ariaHidden: el.getAttribute('aria-hidden'),
          height: rect.height,
          childDisplay: firstChild ? getComputedStyle(firstChild).display : null
        };
      };

      const tipPrompt = conv.querySelector('[data-e2e-tip-prompt]');
      const tipResponse = conv.querySelector('[data-e2e-tip-response]');
      const visibleText = conv.innerText || '';

      return {
        ok: true,
        role: conv.getAttribute('data-pixel-studio-role'),
        normalUser: measure('[data-e2e-row="normal-user"]'),
        pmSummary: measure('[data-e2e-row="pm-summary"]'),
        historicalAuto: measure('[data-e2e-row="historical-auto"]'),
        newTrigger: measure('[data-e2e-row="new-trigger"]'),
        midTurnContext: measure('[data-e2e-row="mid-turn-context"]'),
        liveAuto: measure('[data-e2e-row="live-auto"]'),
        tipPromptDisplay: tipPrompt ? getComputedStyle(tipPrompt).display : null,
        tipResponseDisplay: tipResponse ? getComputedStyle(tipResponse).display : null,
        visibleText
      };
    })()`);
    assert(
      pmAutoFeedbackCheck.ok &&
        pmAutoFeedbackCheck.role === 'pm' &&
        pmAutoFeedbackCheck.normalUser.height > 0 &&
        pmAutoFeedbackCheck.normalUser.hiddenAttr === null &&
        pmAutoFeedbackCheck.pmSummary.height > 0 &&
        pmAutoFeedbackCheck.historicalAuto.hiddenAttr === 'hidden' &&
        pmAutoFeedbackCheck.historicalAuto.height === 0 &&
        pmAutoFeedbackCheck.historicalAuto.childDisplay === 'none' &&
        pmAutoFeedbackCheck.newTrigger.height === 0 &&
        pmAutoFeedbackCheck.newTrigger.childDisplay === 'none' &&
        pmAutoFeedbackCheck.midTurnContext.hiddenAttr === 'hidden' &&
        pmAutoFeedbackCheck.midTurnContext.height === 0 &&
        pmAutoFeedbackCheck.liveAuto.hiddenAttr === 'hidden' &&
        pmAutoFeedbackCheck.liveAuto.height === 0 &&
        pmAutoFeedbackCheck.tipPromptDisplay === 'none' &&
        pmAutoFeedbackCheck.tipResponseDisplay !== 'none' &&
        pmAutoFeedbackCheck.visibleText.includes('帮我修一下并行 Worktree 隔离') &&
        pmAutoFeedbackCheck.visibleText.includes('并行 Worktree 隔离已修复并提交') &&
        !pmAutoFeedbackCheck.visibleText.includes('[系统自动回传') &&
        !pmAutoFeedbackCheck.visibleText.includes('9b42c1a0') &&
        !pmAutoFeedbackCheck.visibleText.includes('abcd1234') &&
        !pmAutoFeedbackCheck.visibleText.includes('### 改动'),
      `PM auto-feedback hiding failed in Chrome DOM: ${JSON.stringify(pmAutoFeedbackCheck)}`
    );
    console.log('[E2E] PM auto-feedback DOM hiding passed (historical + new turn-trigger + context + live MutationObserver + tooltip).');

    // Regression guard: PM right-side quick-jump minimap MUST be visible, unclipped, clear of composer,
    // hover-expandable, click-to-scroll with flash highlight, active-synced, and live-updating across
    // current plugin window widths (~700-800px), narrower (640px), and wider (1280px) viewports!
    const inspectMinimapAtWidth = async (viewportWidth, viewportHeight, sidebarWidthPx) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width: viewportWidth,
        height: viewportHeight,
        deviceScaleFactor: 1,
        mobile: false
      });
      await evalJs(`(() => {
        const sb = document.getElementById('sidebar');
        if (sb) sb.style.width = '${sidebarWidthPx}px';
        window.dispatchEvent(new Event('resize'));
      })()`);
      await new Promise((r) => setTimeout(r, 180));
      return evalJs(`(() => {
        const root = document.querySelector('.pm-studio-root');
        const rightWrap = document.querySelector('.pm-studio-right-wrap');
        const conv = document.querySelector('.pm-studio-native-conv');
        const composer = conv && conv.querySelector('[data-conversation-composer]');
        const minimap = conv && conv.querySelector('[data-pm-minimap="true"]');
        const nativeNavSlot = conv && conv.querySelector('[data-e2e-native-turn-nav-slot]');
        const nativeNav = conv && conv.querySelector('[data-e2e-native-turn-nav]');
        const dashes = minimap ? [...minimap.querySelectorAll('[data-pm-minimap-dash]')] : [];
        if (!root || !rightWrap || !conv || !composer || !minimap) {
          return { ok: false, reason: 'missing elements', hasMinimap: Boolean(minimap) };
        }
        const rootRect = root.getBoundingClientRect();
        const rightRect = rightWrap.getBoundingClientRect();
        const convRect = conv.getBoundingClientRect();
        const composerRect = composer.getBoundingClientRect();
        const mapRect = minimap.getBoundingClientRect();
        const mapStyle = getComputedStyle(minimap);
        const nativeSlotDisplay = nativeNavSlot ? getComputedStyle(nativeNavSlot).display : null;
        const nativeNavDisplay = nativeNav ? getComputedStyle(nativeNav).display : null;
        const nativeSlotRect = nativeNavSlot ? nativeNavSlot.getBoundingClientRect() : null;
        return {
          ok: true,
          viewportWidth: window.innerWidth,
          rootWidth: Math.round(rootRect.width),
          rightWidth: Math.round(rightRect.width),
          rightClippedPx: Math.round(rightRect.right - rootRect.right),
          convWidth: Math.round(convRect.width),
          minimapDisplay: mapStyle.display,
          minimapCompact: minimap.getAttribute('data-pm-minimap-compact'),
          dashCount: dashes.length,
          mapRect: {
            left: Math.round(mapRect.left),
            right: Math.round(mapRect.right),
            top: Math.round(mapRect.top),
            bottom: Math.round(mapRect.bottom),
            width: Math.round(mapRect.width),
            height: Math.round(mapRect.height)
          },
          convRect: {
            left: Math.round(convRect.left),
            right: Math.round(convRect.right),
            top: Math.round(convRect.top),
            bottom: Math.round(convRect.bottom)
          },
          composerTop: Math.round(composerRect.top),
          nativeSlotDisplay,
          nativeNavDisplay,
          nativeSlotWidth: nativeSlotRect ? Math.round(nativeSlotRect.width) : 0,
          nativeSlotHeight: nativeSlotRect ? Math.round(nativeSlotRect.height) : 0
        };
      })()`);
    };

    const widthCases = [
      { label: 'current-760-wide-sidebar', w: 760, h: 720, sb: 220 },
      { label: 'current-760-collapsed-sidebar', w: 760, h: 720, sb: 56 },
      { label: 'narrow-640', w: 640, h: 680, sb: 56 },
      { label: 'wide-1280', w: 1280, h: 800, sb: 220 }
    ];

    for (const tc of widthCases) {
      const m = await inspectMinimapAtWidth(tc.w, tc.h, tc.sb);
      assert(
        m.ok &&
          m.minimapDisplay !== 'none' &&
          m.dashCount === 3 &&
          m.rightClippedPx <= 1 &&
          m.mapRect.width > 0 &&
          m.mapRect.height > 0 &&
          m.mapRect.right <= m.convRect.right + 1 &&
          m.mapRect.left >= m.convRect.left &&
          m.mapRect.top >= m.convRect.top - 1 &&
          m.mapRect.bottom <= m.composerTop + 2 &&
          m.nativeSlotDisplay === 'none' &&
          m.nativeNavDisplay === 'none' &&
          m.nativeSlotWidth === 0 &&
          m.nativeSlotHeight === 0,
        `PM minimap visibility/layout check failed for ${tc.label}: ${JSON.stringify(m)}`
      );
      if (m.convWidth < 460) {
        assert(m.minimapCompact === 'true', `Expected compact minimap at convWidth=${m.convWidth} (${tc.label})`);
      }
      console.log(
        `[E2E] Minimap OK @ ${tc.label} (${tc.w}x${tc.h}, conv=${m.convWidth}px, compact=${m.minimapCompact}, dashes=${m.dashCount}, bottom=${m.mapRect.bottom}<=composerTop=${m.composerTop}).`
      );
    }

    // Switch to current plugin window width (760x720, collapsed sidebar -> 704px studio root, ~460px workbench)
    // and verify hover expand + click smooth scroll + flash highlight + active update + live message sync!
    await inspectMinimapAtWidth(760, 720, 56);
    const restingShotPath = process.env['E2E_MINIMAP_760_SHOT'];
    if (restingShotPath) {
      const restingShot = await send('Page.captureScreenshot', { format: 'png' });
      if (restingShot?.data) {
        fs.mkdirSync(path.dirname(restingShotPath), { recursive: true });
        fs.writeFileSync(restingShotPath, Buffer.from(restingShot.data, 'base64'));
        console.log(`[E2E] Saved 760px resting minimap screenshot: ${restingShotPath}`);
      }
    }

    // Scroll to bottom first, confirm active dash updates to last turn, then hover & click first turn!
    const interactionCheck = await evalJs(`(async () => {
      let conv = document.querySelector('.pm-studio-native-conv');
      let scroller = conv.querySelector('[data-conversation-scroll]');
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 120));

      conv = document.querySelector('.pm-studio-native-conv');
      scroller = conv.querySelector('[data-conversation-scroll]');
      const minimap = conv.querySelector('[data-pm-minimap="true"]');
      const bottomScrollTop = scroller.scrollTop;
      const dashesAtBottom = [...minimap.querySelectorAll('[data-pm-minimap-dash]')];
      const lastDashId = dashesAtBottom[dashesAtBottom.length - 1]?.getAttribute('data-pm-minimap-dash') ?? null;
      const activeAtBottom = minimap.querySelector('[data-pm-minimap-dash][aria-current="true"]')?.getAttribute('data-pm-minimap-dash') ?? null;

      // Hover over minimap rail to expand popover
      minimap.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      await new Promise((r) => setTimeout(r, 100));
      conv = document.querySelector('.pm-studio-native-conv');
      const pop = conv.querySelector('[data-pm-minimap-pop="true"]');
      const popItems = pop ? [...pop.querySelectorAll('[data-pm-minimap-item]')] : [];
      const popRect = pop ? pop.getBoundingClientRect() : null;
      const convRect = conv.getBoundingClientRect();
      const popText = pop ? pop.innerText : '';
      return {
        bottomScrollTop,
        lastDashId,
        activeAtBottom,
        hasPop: Boolean(pop),
        popItemCount: popItems.length,
        popInsideConv: Boolean(popRect && popRect.left >= convRect.left - 1 && popRect.right <= convRect.right + 1),
        popContainsRealTurn: popText.includes('Worktree') && popText.includes('附件透传'),
        popLeaksAutoFeedback: popText.includes('系统自动回传') || popText.includes('9b42c1a0')
      };
    })()`);
    assert(
      interactionCheck.bottomScrollTop > 50 &&
        interactionCheck.lastDashId &&
        interactionCheck.activeAtBottom === interactionCheck.lastDashId &&
        interactionCheck.hasPop &&
        interactionCheck.popItemCount === 3 &&
        interactionCheck.popInsideConv &&
        interactionCheck.popContainsRealTurn &&
        !interactionCheck.popLeaksAutoFeedback,
      `PM minimap hover/popover check failed: ${JSON.stringify(interactionCheck)}`
    );

    const hoverShotPath = process.env['E2E_MINIMAP_760_HOVER_SHOT'];
    if (hoverShotPath) {
      const hoverShot = await send('Page.captureScreenshot', { format: 'png' });
      if (hoverShot?.data) {
        fs.mkdirSync(path.dirname(hoverShotPath), { recursive: true });
        fs.writeFileSync(hoverShotPath, Buffer.from(hoverShot.data, 'base64'));
        console.log(`[E2E] Saved 760px hover minimap screenshot: ${hoverShotPath}`);
      }
    }

    const clickAndSyncCheck = await evalJs(`(async () => {
      let conv = document.querySelector('.pm-studio-native-conv');
      let scroller = conv.querySelector('[data-conversation-scroll]');
      const firstItem = conv.querySelector('[data-pm-minimap-item]');
      const firstItemId = firstItem?.getAttribute('data-pm-minimap-item') ?? null;
      const beforeTop = scroller.scrollTop;
      firstItem.click();
      await new Promise((r) => setTimeout(r, 420));
      conv = document.querySelector('.pm-studio-native-conv');
      scroller = conv.querySelector('[data-conversation-scroll]');
      const afterTop = scroller.scrollTop;
      const firstRow = conv.querySelector('[data-e2e-row="normal-user"]');
      const flashed = firstRow?.getAttribute('data-pm-jump-flash') === 'true';
      const activeAfterClick = conv.querySelector('[data-pm-minimap-dash][aria-current="true"]')?.getAttribute('data-pm-minimap-dash') ?? null;

      // Append a brand new real user turn via DOM mutation (without calling scheduleRender)
      // and verify MutationObserver auto-syncs minimap count from 3 -> 4!
      window.__E2E_EXTRA_TURNS = ['新增第四轮验证实时同步'];
      const flow = conv.querySelector('[data-chat-flow]');
      const newTurn = document.createElement('div');
      newTurn.setAttribute('data-chat-flow-kind', 'user');
      newTurn.setAttribute('data-e2e-row', 'turn-extra-0');
      const bubble = document.createElement('div');
      bubble.setAttribute('data-message-bubble', '');
      bubble.textContent = '新增第四轮验证实时同步';
      newTurn.appendChild(bubble);
      flow.appendChild(newTurn);
      await new Promise((r) => setTimeout(r, 150));
      conv = document.querySelector('.pm-studio-native-conv');
      const countAfterLiveAppend = conv.querySelectorAll('[data-pm-minimap-dash]').length;

      return { beforeTop, afterTop, flashed, firstItemId, activeAfterClick, countAfterLiveAppend };
    })()`);
    assert(
      clickAndSyncCheck.afterTop < clickAndSyncCheck.beforeTop &&
        clickAndSyncCheck.flashed &&
        clickAndSyncCheck.activeAfterClick === clickAndSyncCheck.firstItemId &&
        clickAndSyncCheck.countAfterLiveAppend === 4,
      `PM minimap click/flash/live-sync check failed: ${JSON.stringify(clickAndSyncCheck)}`
    );
    console.log(
      `[E2E] PM minimap hover + click smooth scroll (${Math.round(clickAndSyncCheck.beforeTop)}->${Math.round(clickAndSyncCheck.afterTop)}) + flash highlight + live sync (3->4) passed!`
    );

    // Restore 1280x800 wide viewport for default screenshot
    await inspectMinimapAtWidth(1280, 800, 220);

    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const outPath = process.env['E2E_SCREENSHOT_PATH'];
    if (outPath && shot?.data) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      console.log(`[E2E] Saved screenshot: ${outPath}`);
    }

    return { loadMs, convSessionId: state.convSessionId };
  } finally {
    ws.close();
    chrome.kill();
    await new Promise((r) => setTimeout(r, 150));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Windows Chrome lock cleanup best-effort
    }
  }
}

const host = await startMockDshHost();
try {
  // 1. Measure real Host snapshot API latency (warmed cache)
  const t0 = performance.now();
  const snapRes = await fetch(`${host.baseUrl}/api/pixel-office-pm/snapshot`);
  const snapJson = await snapRes.json();
  const snapMs = Math.round((performance.now() - t0) * 10) / 10;
  console.log(`[E2E] Host /snapshot latency: ${snapMs}ms (${snapJson.leaders.length} leaders, ${snapJson.tasks.length} host tasks)`);
  assert(snapMs < 150, `Snapshot too slow: ${snapMs}ms`);

  // 2. Run real headless Chrome CDP E2E test
  const result = await runCdpTest(host.baseUrl);

  // 3. Verify Host attached exclusive PM system prompt (complete: true) with DEFAULT full tool access (zero unauthorized restrict/guard)
  const sec = host.registeredPromptSections.get(result.convSessionId);
  assert(sec && sec.name === 'pixel-pm-leader' && sec.complete === true, 'PM systemPrompt.section must be registered with complete: true!');
  const promptText = typeof sec.text === 'function' ? sec.text() : sec.text;
  assert(promptText.includes('project.md') && promptText.includes('pixel_pm_studio'), 'Injected PM prompt missing project.md / tool guidance');
  const restriction = host.registeredToolRestrictions.get(result.convSessionId);
  assert(
    restriction === undefined,
    `PM agent must default to full tool access with ZERO plugin-level tools.restrict, got: ${JSON.stringify(restriction)}`
  );
  const agentOpts = host.registeredAgentOptions.get(result.convSessionId);
  assert(
    agentOpts &&
      agentOpts.provider === 'deepseek-official' &&
      agentOpts.model === 'deepseek-flash' &&
      agentOpts.reasoningEffort === undefined,
    `PM agent must pick fast direct LLM with native default reasoningEffort (not forced off), got: ${JSON.stringify(agentOpts)}`
  );
  const guardFn = host.registeredToolGuards.get(result.convSessionId);
  assert(
    guardFn === undefined ||
      (guardFn({ name: 'cua_run_code' }) === undefined &&
        guardFn({ name: 'pwsh' }) === undefined &&
        guardFn({ name: 'read' }) === undefined &&
        guardFn({ name: 'write' }) === undefined &&
        guardFn({ name: 'pixel_pm_studio' }) === undefined),
    'Default full_access PM tools.guard must NOT block cua_run_code/pwsh/read/write/pixel_pm_studio (only post-dispatch anti-polling)'
  );
  const studioTool = host.getStudioTool();
  assert(studioTool, 'pixel_pm_studio tool must be registered on Host');
  const scopedSnap = await studioTool.execute({ action: 'snapshot', pmId: snapJson.leaders[0].id });
  const scopedStr = JSON.stringify(scopedSnap);
  assert(
    scopedSnap.scope === 'workspace' &&
      scopedSnap.workspaceName === 'DSHPixelManagerPanel' &&
      !scopedStr.includes('Downloads') &&
      !scopedStr.includes('DSHProductManager'),
    `Scoped PM snapshot leaked other workspaces: ${scopedStr.slice(0, 300)}`
  );
  const globalSnap = await studioTool.execute({ action: 'snapshot', scope: 'all' });
  assert(Array.isArray(globalSnap.leaders) && globalSnap.leaders.length === 3, 'Global snapshot (scope: "all") must still return all workspaces');
  const dispatchResult = await studioTool.execute({
    action: 'dispatch_desk',
    pmId: snapJson.leaders[0].id,
    title: '缩短工作区短名',
    text: '把底部抽屉当前工作区短名显示缩短'
  });
  assert(
    dispatchResult &&
      dispatchResult.ok === true &&
      dispatchResult.async === true &&
      dispatchResult.sessionId &&
      dispatchResult.usedWorktree === true &&
      typeof dispatchResult.worktreeBranch === 'string' &&
      dispatchResult.worktreeBranch.startsWith('pm/'),
    `dispatch_desk under parallel running desk must isolate in worktree: ${JSON.stringify(dispatchResult)}`
  );

  // 4. Regression: if DSH auto-resumes a persisted PM session without our disposer (e.g. post-reload race),
  // ensure-pm-session MUST preserve the exact same pmSessionId and re-attach PM prompt in place while preserving default full access!
  host.emitEvent('agent/disposed', { agent: { id: result.convSessionId } });
  assert(!host.registeredPromptSections.has(result.convSessionId), 'Prompt section should clear on agent/disposed');
  const adoptRes = await fetch(`${host.baseUrl}/api/pixel-office-pm/pm/ensure-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pmId: snapJson.leaders[0].id, forceRecreate: false })
  });
  const adoptJson = await adoptRes.json();
  assert(
    adoptJson.sessionId === result.convSessionId && adoptJson.created === false,
    `Existing live PM session MUST be adopted in place without creating a blank replacement! got: ${JSON.stringify(adoptJson)}`
  );
  const adoptedGuard = host.registeredToolGuards.get(result.convSessionId);
  assert(
    host.registeredPromptSections.has(result.convSessionId) &&
      !host.registeredToolRestrictions.has(result.convSessionId) &&
      (adoptedGuard === undefined || adoptedGuard({ name: 'cua_run_code' }) === undefined),
    'Adopted PM session must regain controlled prompt while keeping default full tool access (zero unauthorized tool restriction)'
  );
  // 5. Regression: read-only research creates a FRESH workspace session every time AND auto-reports back to PM on completion
  const qa1 = await studioTool.execute({
    action: 'start_quick_qa',
    pmId: snapJson.leaders[0].id,
    title: '调研子模块一',
    text: '查一下 src/host 有哪些模块'
  });
  const qa2 = await studioTool.execute({
    action: 'start_quick_qa',
    pmId: snapJson.leaders[0].id,
    title: '调研子模块二',
    text: '查一下 src/client 有哪些模块'
  });
  assert(
    qa1?.ok && qa2?.ok && qa1.sessionId && qa2.sessionId && qa1.sessionId !== qa2.sessionId,
    `start_quick_qa MUST create a brand-new session every time! got qa1=${qa1?.sessionId}, qa2=${qa2?.sessionId}`
  );
  host.sessionEventLogs.set(qa2.sessionId, [
    { type: 'user/message', seq: 1, data: { message: { role: 'user', content: [{ type: 'text', text: '查一下 src/client' }] } } },
    {
      type: 'assistant/message',
      seq: 2,
      data: {
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'internal thinking should not leak' },
            { type: 'text', text: 'src/client 包含 StudioMainPanel、PmWorkbench、PixelStudioCanvas 三个核心视图。' }
          ]
        }
      }
    }
  ]);
  const followupsBeforeQa = host.followupCalls.length;
  const promptsBeforeQa = host.promptCalls.length;
  host.emitEvent('api-session/status', qa2.sessionId, true);
  host.emitEvent('api-session/status', qa2.sessionId, false);
  await new Promise((r) => setTimeout(r, 80));
  const qaFeedback = host.followupCalls.slice(followupsBeforeQa).find((f) => f.sessionId === result.convSessionId);
  assert(
    qaFeedback &&
      host.promptCalls.slice(promptsBeforeQa).filter((p) => p.sessionId === result.convSessionId).length === 0 &&
      qaFeedback.message.source?.kind === 'pixel-pm-worker-settled' &&
      qaFeedback.message.source?.form === 'notice' &&
      typeof qaFeedback.message.source?.summary === 'string' &&
      qaFeedback.message.source.summary.includes('调研子模块二') &&
      !qaFeedback.message.source.summary.includes(qa2.sessionId) &&
      qaFeedback.message.content[0].text.includes('[系统自动回传·只读调研已完成]') &&
      qaFeedback.message.content[0].text.includes('StudioMainPanel') &&
      !qaFeedback.message.content[0].text.includes('internal thinking should not leak'),
    `QA completion MUST auto-feedback via non-user Agent.followup notice (not user prompt) with full text! got: ${JSON.stringify(qaFeedback)}`
  );
  assert(
    host.flushedSessions.includes(result.convSessionId),
    'Host must flush PM session after Agent.followup auto-feedback'
  );

  // 6. Regression: coding desk (dispatch_desk) completion ALSO auto-reports to PM via non-user Agent.followup, deduplicates, and unrelated sessions never spam PM
  host.sessionEventLogs.set(dispatchResult.sessionId, [
    { type: 'user/message', seq: 1, data: { message: { role: 'user', content: [{ type: 'text', text: '缩短工作区短名' }] } } },
    {
      type: 'assistant/message',
      seq: 5,
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '已将底部抽屉当前工作区短名上限调整为 10 字符并通过单测。' }]
        }
      }
    }
  ]);
  const followupsBeforeDesk = host.followupCalls.length;
  const promptsBeforeDesk = host.promptCalls.length;
  host.emitEvent('api-session/status', dispatchResult.sessionId, true);
  host.emitEvent('api-session/status', dispatchResult.sessionId, false);
  await new Promise((r) => setTimeout(r, 80));
  const deskFeedbacks = host.followupCalls.slice(followupsBeforeDesk).filter((f) => f.sessionId === result.convSessionId);
  assert(
    deskFeedbacks.length === 1 &&
      host.promptCalls.slice(promptsBeforeDesk).filter((p) => p.sessionId === result.convSessionId).length === 0 &&
      deskFeedbacks[0].message.source?.kind === 'pixel-pm-worker-settled' &&
      deskFeedbacks[0].message.source?.form === 'notice' &&
      deskFeedbacks[0].message.source?.summary === '工位「缩短工作区短名」已完成' &&
      deskFeedbacks[0].message.content[0].text.includes('[系统自动回传·工位任务已完成]') &&
      deskFeedbacks[0].message.content[0].text.includes('10 字符'),
    `Coding desk completion MUST auto-feedback to PM exactly once via non-user Agent.followup! got: ${JSON.stringify(deskFeedbacks)}`
  );
  // Duplicate idle event must NOT re-send
  host.emitEvent('api-session/status', dispatchResult.sessionId, false);
  await new Promise((r) => setTimeout(r, 50));
  assert(
    host.followupCalls.slice(followupsBeforeDesk).filter((f) => f.sessionId === result.convSessionId).length === 1,
    'Duplicate idle event must NOT trigger a second PM auto-report'
  );
  // Unrelated user session finishing must NOT spam PM
  const unrelatedSid = snapJson.tasks[0]?.sessionId;
  if (unrelatedSid) {
    host.sessionEventLogs.set(unrelatedSid, [
      { type: 'assistant/message', seq: 9, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'unrelated user chat' }] } } }
    ]);
    const beforeUnrelated = host.followupCalls.length;
    host.emitEvent('api-session/status', unrelatedSid, true);
    host.emitEvent('api-session/status', unrelatedSid, false);
    await new Promise((r) => setTimeout(r, 50));
    assert(
      host.followupCalls.slice(beforeUnrelated).filter((f) => f.sessionId === result.convSessionId).length === 0,
      'Unrelated non-PM-dispatched workspace session must NOT spam PM'
    );
  }
  // 7. Regression: idle finished standing QuickQA auto-clears from canvas after TTL without bouncing to a coding desk
  const prevIdleMs = process.env['PIXEL_PM_QA_IDLE_MS'];
  process.env['PIXEL_PM_QA_IDLE_MS'] = '40';
  try {
    await new Promise((r) => setTimeout(r, 70));
    const afterIdleSnap = await (await fetch(`${host.baseUrl}/api/pixel-office-pm/snapshot`)).json();
    const firstLeaderAfterIdle = afterIdleSnap.leaders.find((l) => l.id === snapJson.leaders[0].id);
    assert(
      firstLeaderAfterIdle && firstLeaderAfterIdle.quickQa === null && firstLeaderAfterIdle.quickQaSessionId === null,
      `Idle standing QuickQA MUST auto-clear from canvas after TTL! got: ${JSON.stringify(firstLeaderAfterIdle?.quickQa)}`
    );
    assert(
      !afterIdleSnap.tasks.some((t) => (t.sessionId ?? t.id) === qa2.sessionId),
      'Cleared idle QuickQA session must NOT bounce onto a coding desk'
    );
  } finally {
    if (prevIdleMs === undefined) delete process.env['PIXEL_PM_QA_IDLE_MS'];
    else process.env['PIXEL_PM_QA_IDLE_MS'] = prevIdleMs;
  }
  // 8. Regression: current task title is generated via DSH auxiliaryModel (ignoring reasoning-delta) rather than showing stale session title
  const deskSid = dispatchResult.sessionId;
  const userEv = {
    type: 'user/message',
    seq: 12,
    data: {
      source: { kind: 'user' },
      message: { role: 'user', content: [{ type: 'text', text: '把悬停卡片里的会话名改成当前任务名，用辅助模型生成' }] }
    }
  };
  host.sessionEventLogs.set(deskSid, [userEv]);
  host.emitEvent('api-session/status', deskSid, true);
  host.emitEvent('session/event', { id: deskSid, header: { id: deskSid } }, userEv);
  await new Promise((r) => setTimeout(r, 80));
  const afterTitleSnap = await (await fetch(`${host.baseUrl}/api/pixel-office-pm/snapshot`)).json();
  const titledTask = afterTitleSnap.tasks.find((t) => (t.sessionId ?? t.id) === deskSid);
  assert(
    host.auxSlotCalls.some((t) => t.id === 'pixel-pm-task-title' && t.defaultModel === 'auxiliary' && t.defaultEffort === 'lowest'),
    `Must resolve DSH auxiliaryModel slot for task title! got: ${JSON.stringify(host.auxSlotCalls)}`
  );
  assert(
    titledTask && titledTask.taskTitle === '重构工位悬停标题' && titledTask.title === '重构工位悬停标题',
    `Task must display auxiliary-model generated current task title instead of stale session title! got: ${JSON.stringify(titledTask)}`
  );
  console.log(`[E2E] PASS: All browser + Host + facets:{conversation:true} + guard + scoped-snapshot + session-preservation + fresh-qa + auto-feedback + qa-idle-dismiss + aux-task-title assertions passed! (total ${result.loadMs}ms)`);
} finally {
  host.close();
}
process.exit(0);
