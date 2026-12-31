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

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function findBrowser() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const browserPath = findBrowser();
assert(browserPath, 'Chrome/Edge executable not found for headless browser regression');

const bundleJs = fs.readFileSync(path.join(ROOT, 'dist', 'client', 'client.js'), 'utf8');
const shotDir = process.env['MINIMAP_SHOT_DIR'] || '';

const harnessHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>PM Timeline Minimap Scroll Sync Regression</title>
  <style>
    /* Authentic DSH light & dark theme token pairs (from @deepseek-ai/dsh-client-ui-theme design-platform.css) */
    body {
      --dsw-alias-bg-base: rgb(255, 255, 255);
      --dsw-alias-bg-layer-1: rgb(255, 255, 255);
      --dsw-alias-bg-layer-2: rgb(255, 255, 255);
      --dsw-alias-bg-overlay: rgb(233, 236, 242);
      --dsw-specific-sidebar-fill: rgb(249, 250, 251);
      --dsw-alias-border-l1: rgba(0, 0, 0, 0.04);
      --dsw-alias-border-l2: rgba(0, 0, 0, 0.1);
      --dsw-alias-border-l4: rgba(0, 0, 0, 0.16);
      --dsw-alias-interactive-bg-hover: rgba(38, 49, 72, 0.06);
      --dsw-alias-label-primary: rgb(15, 17, 21);
      --dsw-alias-label-secondary: rgb(97, 102, 107);
      --dsw-alias-label-tertiary: rgb(129, 133, 140);
      --dsw-alias-state-business-primary: rgb(65, 118, 230);
      --dsw-alias-state-warn-primary: rgb(245, 158, 11);
      --dsw-alias-state-warn-secondary: rgb(247, 173, 49);
      --dsw-alias-scrollbar-bg-l2: rgb(229, 229, 229);
      --dsw-alias-scrollbar-hover-l2: rgb(212, 212, 212);
      --dsw-shadow-lv3: 0 0 1px 0 rgba(0, 0, 0, 0.2), 0 0 4px 0 rgba(0, 0, 0, 0.02), 0 12px 32px 0 rgba(0, 0, 0, 0.08);
    }
    body[data-ds-dark-theme] {
      --dsw-alias-bg-base: rgb(21, 21, 23);
      --dsw-alias-bg-layer-1: rgb(35, 35, 36);
      --dsw-alias-bg-layer-2: rgb(44, 44, 46);
      --dsw-alias-bg-overlay: rgb(97, 102, 107);
      --dsw-specific-sidebar-fill: rgb(27, 27, 28);
      --dsw-alias-border-l1: rgba(255, 255, 255, 0.06);
      --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
      --dsw-alias-border-l4: rgba(255, 255, 255, 0.2);
      --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
      --dsw-alias-label-primary: rgb(249, 250, 251);
      --dsw-alias-label-secondary: rgb(207, 211, 214);
      --dsw-alias-label-tertiary: rgb(173, 178, 184);
      --dsw-alias-state-business-primary: rgb(122, 170, 255);
      --dsw-alias-state-warn-primary: rgb(245, 158, 11);
      --dsw-alias-state-warn-secondary: rgb(247, 173, 49);
      --dsw-alias-scrollbar-bg-l2: rgb(84, 85, 87);
      --dsw-alias-scrollbar-hover-l2: rgb(101, 103, 107);
    }
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: "Segoe UI", sans-serif; }
    .host-grid { display: flex; gap: 16px; width: 100%; height: 100%; box-sizing: border-box; padding: 12px; }
    .pane { width: 820px; height: 760px; border: 1px solid var(--dsw-alias-border-l2); display: flex; flex-direction: column; position: relative; overflow: hidden; background: var(--dsw-alias-bg-base); flex-shrink: 0; }
    .pane.desk { width: 420px; }
    .pm-studio-native-conv { flex: 1 1 auto; display: flex; flex-direction: column; min-height: 0; position: relative; }
    [data-conversation-content] { flex: 1 1 auto; display: flex; flex-direction: column; min-height: 0; position: relative; }
    [data-conversation-scroll] { flex: 1 1 auto; overflow-y: auto; position: relative; padding: 18px 54px 28px 24px; --dsh-composer-height: 98px; }
    .dsh-chat-frame { position: relative; }
    .dsh-turn-slot { position: sticky; top: 0; left: 0; z-index: 7; height: 0; width: 48px; pointer-events: none; }
    .dsh-turn-nav { position: absolute; top: 200px; left: 10px; width: 28px; height: 220px; background: rgba(120,120,130,0.22); pointer-events: auto; }
    .dsh-turn-marks { position: relative; height: 320px; }
    .dsh-turn-mark { position: absolute; left: 0; right: 0; height: 10px; border: 0; padding: 0; background: #888; }
    [data-chat-flow] { display: flex; flex-direction: column; gap: 14px; max-width: 680px; margin: 0 auto; }
    [data-chat-flow-kind="user"] { align-self: flex-end; max-width: 78%; min-height: 54px; padding: 12px 16px; border-radius: 12px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 1.5; box-sizing: border-box; }
    [data-chat-flow-kind="assistant"] { min-height: 196px; padding: 14px 12px; border-radius: 8px; background: var(--dsw-alias-bg-base); border-bottom: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 1.6; box-sizing: border-box; }
    [data-chat-flow-kind="process-group"] { min-height: 32px; padding: 6px 10px; border-radius: 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
    [data-chat-flow-kind="compaction"] { min-height: 44px; padding: 8px 12px; border-radius: 8px; background: rgba(250, 204, 21, 0.12); color: #d97706; font-size: 12px; }
    [data-chat-flow-kind="turn-trigger"], [data-chat-flow-kind="context"] { min-height: 28px; padding: 6px 10px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
    [data-conversation-composer] { height: 98px; flex-shrink: 0; background: var(--dsw-specific-sidebar-fill); border-top: 1px solid var(--dsw-alias-border-l2); padding: 12px 16px; box-sizing: border-box; color: var(--dsw-alias-label-secondary); font-size: 13px; }
    .inner-code-scroll { max-height: 44px; overflow-y: auto; background: var(--dsw-specific-sidebar-fill); padding: 6px; font-family: monospace; font-size: 11px; }
  </style>
</head>
<body data-ds-dark-theme="">
  <div class="host-grid">
    <div id="pm-mount" class="pane"></div>
    <div id="desk-mount" class="pane desk"></div>
  </div>
  <script>
    // Instrument Observer and scroll/resize listener tracking to verify zero leaks on unmount
    window.__TRACK = {
      activeMutationObservers: 0,
      activeResizeObservers: 0,
      scrollListeners: new Map(),
      windowResizeListeners: 0
    };
    const OrigMO = window.MutationObserver;
    window.MutationObserver = class TrackedMO extends OrigMO {
      constructor(cb) {
        super(cb);
        this.__active = false;
      }
      observe(target, opts) {
        if (!this.__active) {
          this.__active = true;
          window.__TRACK.activeMutationObservers += 1;
        }
        return super.observe(target, opts);
      }
      disconnect() {
        if (this.__active) {
          this.__active = false;
          window.__TRACK.activeMutationObservers -= 1;
        }
        return super.disconnect();
      }
    };
    const OrigRO = window.ResizeObserver;
    window.ResizeObserver = class TrackedRO extends OrigRO {
      constructor(cb) {
        super(cb);
        this.__active = false;
      }
      observe(target, opts) {
        if (!this.__active) {
          this.__active = true;
          window.__TRACK.activeResizeObservers += 1;
        }
        return super.observe(target, opts);
      }
      disconnect() {
        if (this.__active) {
          this.__active = false;
          window.__TRACK.activeResizeObservers -= 1;
        }
        return super.disconnect();
      }
    };
    const origAddEl = EventTarget.prototype.addEventListener;
    const origRemEl = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function(type, fn, opts) {
      if (this === window && type === 'resize') window.__TRACK.windowResizeListeners += 1;
      if (this instanceof HTMLElement && (type === 'scroll' || type === 'scrollend')) {
        const key = type;
        const cur = window.__TRACK.scrollListeners.get(key) || 0;
        window.__TRACK.scrollListeners.set(key, cur + 1);
      }
      return origAddEl.call(this, type, fn, opts);
    };
    EventTarget.prototype.removeEventListener = function(type, fn, opts) {
      if (this === window && type === 'resize') window.__TRACK.windowResizeListeners = Math.max(0, window.__TRACK.windowResizeListeners - 1);
      if (this instanceof HTMLElement && (type === 'scroll' || type === 'scrollend')) {
        const key = type;
        const cur = window.__TRACK.scrollListeners.get(key) || 0;
        window.__TRACK.scrollListeners.set(key, Math.max(0, cur - 1));
      }
      return origRemEl.call(this, type, fn, opts);
    };

    function createMiniReact() {
      const FRAGMENT = Symbol.for('mini.fragment');
      const roots = new Map();
      const instances = new Map();

      function createElement(type, props, ...children) {
        const flat = [];
        const push = (c) => {
          if (c === null || c === undefined || c === false || c === true) return;
          if (Array.isArray(c)) {
            for (const x of c) push(x);
          } else {
            flat.push(c);
          }
        };
        push(children);
        return { type, props: props ?? {}, children: flat };
      }

      let currentInst = null;
      let hookIdx = 0;

      function getHook(init) {
        const inst = currentInst;
        const idx = hookIdx++;
        if (idx >= inst.hooks.length) {
          inst.hooks.push(typeof init === 'function' ? init() : init);
        }
        return [inst.hooks, idx];
      }

      const React = {
        Fragment: FRAGMENT,
        createElement,
        memo(fn) { return fn; },
        useState(init) {
          const [hooks, idx] = getHook(() => ({ value: typeof init === 'function' ? init() : init }));
          const setState = (next) => {
            const val = typeof next === 'function' ? next(hooks[idx].value) : next;
            if (!Object.is(val, hooks[idx].value)) {
              hooks[idx].value = val;
              scheduleRender();
            }
          };
          return [hooks[idx].value, setState];
        },
        useRef(init) {
          const [hooks, idx] = getHook(() => ({ current: init }));
          return hooks[idx];
        },
        useMemo(factory, deps) {
          const [hooks, idx] = getHook(() => ({ value: undefined, deps: null }));
          const prev = hooks[idx];
          if (!prev.deps || !deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
            prev.value = factory();
            prev.deps = deps ? [...deps] : null;
          }
          return prev.value;
        },
        useCallback(fn, deps) {
          return React.useMemo(() => fn, deps);
        },
        useEffect(fn, deps) {
          const inst = currentInst;
          const [hooks, idx] = getHook(() => ({ deps: null, cleanup: null }));
          const prev = hooks[idx];
          const changed = !prev.deps || !deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
          if (changed) {
            inst.pendingEffects.push(() => {
              if (typeof prev.cleanup === 'function') prev.cleanup();
              prev.cleanup = fn() ?? null;
              prev.deps = deps ? [...deps] : null;
            });
          }
        }
      };

      const prevRefMap = new WeakMap();
      function applyProps(dom, nextProps) {
        const prevProps = prevRefMap.get(dom) ?? {};
        for (const [k] of Object.entries(prevProps)) {
          if (k === 'children' || k === 'ref' || k === 'key') continue;
          if (!(k in nextProps)) {
            if (k.startsWith('on')) dom[k.toLowerCase()] = null;
            else if (k === 'className') dom.className = '';
            else if (k === 'style') dom.removeAttribute('style');
            else dom.removeAttribute(k);
          }
        }
        for (const [k, v] of Object.entries(nextProps)) {
          if (k === 'children' || k === 'ref' || k === 'key') continue;
          if (k === 'className') {
            dom.className = v ?? '';
          } else if (k === 'style' && v && typeof v === 'object') {
            for (const [sk, sv] of Object.entries(v)) dom.style[sk] = sv ?? '';
          } else if (k.startsWith('on') && typeof v === 'function') {
            dom[k.toLowerCase()] = v;
          } else if (v === null || v === undefined || v === false) {
            dom.removeAttribute(k);
          } else {
            dom.setAttribute(k, v === true ? '' : String(v));
          }
        }
        prevRefMap.set(dom, nextProps);
      }

      const activeEffects = [];
      let renderedPaths = new Set();

      function renderNode(vnode, pathKey, existingDom) {
        if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null;
        if (typeof vnode === 'string' || typeof vnode === 'number') {
          return document.createTextNode(String(vnode));
        }
        if (vnode.type === FRAGMENT) {
          const frag = document.createDocumentFragment();
          vnode.children.forEach((child, i) => {
            const node = renderNode(child, pathKey + '.f' + i, null);
            if (node) frag.appendChild(node);
          });
          return frag;
        }
        if (typeof vnode.type === 'function') {
          let inst = instances.get(pathKey);
          if (!inst || inst.fn !== vnode.type) {
            if (inst) unmountInstance(inst);
            inst = { fn: vnode.type, hooks: [], pendingEffects: [], pathKey };
            instances.set(pathKey, inst);
          }
          renderedPaths.add(pathKey);
          currentInst = inst;
          hookIdx = 0;
          inst.pendingEffects = [];
          const out = vnode.type(vnode.props);
          currentInst = null;
          activeEffects.push(...inst.pendingEffects);
          return renderNode(out, pathKey + '.c', existingDom);
        }

        const isSvgTag = vnode.type === 'svg' || vnode.type === 'path' || vnode.type === 'polygon' || vnode.type === 'polyline' || vnode.type === 'rect' || vnode.type === 'circle' || vnode.type === 'line';
        const reuse = existingDom && existingDom.nodeType === 1 && existingDom.tagName.toLowerCase() === vnode.type;
        const dom = reuse
          ? existingDom
          : isSvgTag
            ? document.createElementNS('http://www.w3.org/2000/svg', vnode.type)
            : document.createElement(vnode.type);
        applyProps(dom, vnode.props);

        if (vnode.props['data-preserve-children'] !== 'true') {
          const existingChildren = [...dom.childNodes];
          const nextChildren = [];
          vnode.children.forEach((child, i) => {
            const node = renderNode(child, pathKey + '.' + i, existingChildren[i] ?? null);
            if (node) nextChildren.push(node);
          });
          while (dom.childNodes.length > nextChildren.length) {
            dom.removeChild(dom.lastChild);
          }
          nextChildren.forEach((node, i) => {
            const cur = dom.childNodes[i];
            if (cur !== node) {
              if (cur) dom.replaceChild(node, cur);
              else dom.appendChild(node);
            }
          });
        }

        if (typeof vnode.props.ref === 'function') {
          vnode.props.ref(dom);
        } else if (vnode.props.ref && typeof vnode.props.ref === 'object') {
          vnode.props.ref.current = dom;
        }
        return dom;
      }

      function unmountInstance(inst) {
        for (const h of inst.hooks) {
          if (h && typeof h.cleanup === 'function') {
            h.cleanup();
            h.cleanup = null;
          }
        }
      }

      let scheduled = false;
      function flushRender() {
        scheduled = false;
        renderedPaths = new Set();
        activeEffects.length = 0;
        for (const [rootId, entry] of roots.entries()) {
          if (!entry.factory) continue;
          const vnode = entry.factory();
          const existingFirst = entry.container.firstChild;
          const nextDom = renderNode(vnode, rootId, existingFirst);
          if (!nextDom) {
            entry.container.textContent = '';
          } else if (nextDom !== existingFirst) {
            entry.container.textContent = '';
            entry.container.appendChild(nextDom);
          }
        }
        for (const [k, inst] of [...instances.entries()]) {
          if (!renderedPaths.has(k)) {
            unmountInstance(inst);
            instances.delete(k);
          }
        }
        const effs = activeEffects.splice(0, activeEffects.length);
        for (const ef of effs) ef();
      }

      function scheduleRender() {
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(flushRender);
        }
      }

      return {
        React,
        mount(rootId, container, factory) {
          roots.set(rootId, { container, factory });
          flushRender();
        },
        unmount(rootId) {
          const entry = roots.get(rootId);
          roots.delete(rootId);
          flushRender();
          if (entry) entry.container.textContent = '';
        }
      };
    }

    window.__loadPlugin = function (reactRuntime) {
      let registered = null;
      window.__ModuleLoader__ = {
        load(entry) {
          registered = entry;
        }
      };
      const fn = new Function(window.__BUNDLE_JS__);
      fn();
      return registered.factory((id) => (id === 'react' ? reactRuntime : {}));
    };

    window.createMiniReact = createMiniReact;
  </script>
</body>
</html>`;

async function run() {
  const server = http.createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(`window.__BUNDLE_JS__ = ${JSON.stringify(bundleJs)};`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(harnessHtml.replace('</head>', '<script src="/bundle.js"></script></head>'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-minimap-scroll-test-'));
  const chrome = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-extensions',
      '--window-size=1360,840',
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      baseUrl
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let wsUrl = null;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Chrome DevTools WS')), 15000);
    const onData = (chunk) => {
      const m = chunk.toString('utf8').match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        wsUrl = m[1];
        clearTimeout(timer);
        resolve();
      }
    };
    chrome.stderr.on('data', onData);
    chrome.stdout.on('data', onData);
  });

  const listRes = await fetch(wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '/json/list'));
  const pages = await listRes.json();
  const pageTarget = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
  assert(pageTarget, 'No debuggable Chrome page found');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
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
      throw new Error(`Browser exception: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
    }
    return res.result?.value;
  };

  async function saveShot(name) {
    if (!shotDir) return;
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (shot?.data) {
      fs.mkdirSync(shotDir, { recursive: true });
      const outPath = path.join(shotDir, name);
      fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      console.log(`[SHOT] Saved ${outPath}`);
    }
  }

  try {
    await send('Runtime.enable');
    await new Promise((r) => setTimeout(r, 250));

    // Bootstrap harness helpers inside browser
    await evalJs(`(() => {
      const hostRuntime = window.createMiniReact();
      const plugin = window.__loadPlugin(hostRuntime.React);
      const pluginObj = plugin?.default ?? plugin;
      let EmbeddedNativeConversation = null;
      const disposers = [];
      const mockCtx = {
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') disposers.push(d);
        },
        get() { return undefined; },
        slots: {
          inject(_name, fn) { return fn(); },
          register(meta, comp) {
            if (meta.name === 'pixel.studio.conversation') EmbeddedNativeConversation = comp;
            return () => {};
          }
        }
      };
      pluginObj.apply(mockCtx);
      if (!EmbeddedNativeConversation) throw new Error('EmbeddedNativeConversation was not registered');

      function populateTurns(flow, spec) {
        flow.textContent = '';
        for (const item of spec) {
          if (item.kind === 'compaction') {
            const row = document.createElement('div');
            row.setAttribute('data-chat-flow-kind', 'compaction');
            row.textContent = item.text || '上下文轻装衔接';
            flow.appendChild(row);
            continue;
          }
          if (item.kind === 'auto-hidden') {
            const trig = document.createElement('div');
            trig.setAttribute('data-chat-flow-kind', 'turn-trigger');
            const marker = document.createElement('span');
            marker.setAttribute('data-turn-trigger', 'true');
            marker.textContent = '[系统自动回传·研发] 工位完成';
            trig.appendChild(marker);
            flow.appendChild(trig);

            const ctxRow = document.createElement('div');
            ctxRow.setAttribute('data-chat-flow-kind', 'context');
            const src = document.createElement('span');
            src.setAttribute('data-context-source', 'pixel-pm-worker-settled');
            src.textContent = 'pixel-pm-worker-settled';
            ctxRow.appendChild(src);
            flow.appendChild(ctxRow);

            const histUser = document.createElement('div');
            histUser.setAttribute('data-chat-flow-kind', 'user');
            const hb = document.createElement('div');
            hb.setAttribute('data-message-bubble', 'true');
            hb.textContent = '[系统自动回传·历史] 内部回传不应入索引';
            histUser.appendChild(hb);
            flow.appendChild(histUser);
            continue;
          }
          if (item.kind === 'time-context-noise') {
            const ctxRow = document.createElement('div');
            ctxRow.setAttribute('data-chat-flow-kind', 'context');
            const label = document.createElement('span');
            label.textContent = '上下文注入 ';
            const src = document.createElement('span');
            src.setAttribute('data-context-source', 'time-context');
            src.textContent = 'time-context';
            ctxRow.appendChild(label);
            ctxRow.appendChild(src);
            flow.appendChild(ctxRow);
            continue;
          }
          if (item.kind === 'process-dup-status') {
            const pg = document.createElement('div');
            pg.setAttribute('data-chat-flow-kind', 'process-group');
            const sr = document.createElement('span');
            sr.textContent = item.statusPrefix || '已完成';
            const hdr = document.createElement('span');
            hdr.textContent = item.statusText || '已完成，用时 15秒';
            pg.appendChild(sr);
            pg.appendChild(hdr);
            flow.appendChild(pg);
            continue;
          }
          const u = document.createElement('div');
          u.setAttribute('data-chat-flow-kind', 'user');
          u.setAttribute('data-test-turn', String(item.turn));
          if (item.userHeight) u.style.minHeight = item.userHeight + 'px';
          const b = document.createElement('div');
          b.setAttribute('data-message-bubble', 'true');
          b.textContent = item.userText;
          u.appendChild(b);
          flow.appendChild(u);

          if (item.replyText !== null && item.replyText !== undefined) {
            const a = document.createElement('div');
            a.setAttribute('data-chat-flow-kind', 'assistant');
            a.setAttribute('data-test-reply', String(item.turn));
            if (item.replyHeight) a.style.minHeight = item.replyHeight + 'px';
            if (item.leadingDupStatus) {
              const hdr = document.createElement('div');
              hdr.textContent = item.leadingDupStatus;
              a.appendChild(hdr);
            }
            const p = document.createElement('div');
            if (item.asProseSource) p.setAttribute('data-text-interaction-source', 'true');
            p.textContent = item.replyText;
            a.appendChild(p);
            if (item.withInnerCodeScroll) {
              const code = document.createElement('div');
              code.className = 'inner-code-scroll';
              code.textContent = 'line1\\nline2\\nline3\\nline4\\nline5\\nline6\\nline7';
              a.appendChild(code);
            }
            flow.appendChild(a);
          }
        }
      }

      function buildShell(container, spec, withNativeTurnNav) {
        container.textContent = '';
        const content = document.createElement('div');
        content.setAttribute('data-conversation-content', '');
        const scroll = document.createElement('div');
        scroll.setAttribute('data-conversation-scroll', '');
        const frame = document.createElement('div');
        frame.className = 'dsh-chat-frame';

        let nativeTurnNav = null;
        if (withNativeTurnNav) {
          const slot = document.createElement('div');
          slot.className = 'dsh-turn-slot';
          const nav = document.createElement('nav');
          nav.className = 'dsh-turn-nav';
          nav.setAttribute('aria-label', '轮次导航');
          const marks = document.createElement('div');
          marks.className = 'dsh-turn-marks';
          for (let i = 0; i < 6; i += 1) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'dsh-turn-mark';
            btn.setAttribute('data-index', String(i));
            btn.style.top = (i * 14) + 'px';
            marks.appendChild(btn);
          }
          nav.appendChild(marks);
          slot.appendChild(nav);
          frame.appendChild(slot);
          nativeTurnNav = { slot, nav };
        }

        const flow = document.createElement('div');
        flow.setAttribute('data-chat-flow', '');
        populateTurns(flow, spec);
        frame.appendChild(flow);
        scroll.appendChild(frame);
        content.appendChild(scroll);

        const composer = document.createElement('div');
        composer.setAttribute('data-conversation-composer', '');
        composer.textContent = '发消息或创建任务，/ 调用指令，@ 文件或对话';
        content.appendChild(composer);
        container.appendChild(content);
        return { content, scroll, frame, flow, composer, nativeTurnNav };
      }

      const pmMount = document.getElementById('pm-mount');
      const deskMount = document.getElementById('desk-mount');
      const mockSession = { blank: false, promptAttempted: true, openState: 'open' };
      const useSession = (sel) => sel(mockSession);
      const useConversation = () => new Set();
      const useSessions = () => ({ ids: [], byId: {}, phase: 'ready' });

      window.__H = {
        hostRuntime,
        EmbeddedNativeConversation,
        disposers,
        pmShell: null,
        deskShell: null,
        mountPm({ sessionId, spec, timeline = [], milestones = [], withNativeTurnNav = true }) {
          window.__H.pmShell = null;
          hostRuntime.mount('pm', pmMount, () =>
            hostRuntime.React.createElement(EmbeddedNativeConversation, {
              sessionId,
              role: 'pm',
              timeline,
              milestones,
              useSession,
              useConversation,
              useSessions,
              renderFactorySlot: () =>
                hostRuntime.React.createElement('div', {
                  'data-preserve-children': 'true',
                  style: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: '0' },
                  ref: (el) => {
                    if (el && !window.__H.pmShell) {
                      window.__H.pmShell = buildShell(el, spec, withNativeTurnNav);
                    }
                  }
                })
            })
          );
        },
        mountDesk({ sessionId, spec }) {
          window.__H.deskShell = null;
          hostRuntime.mount('desk', deskMount, () =>
            hostRuntime.React.createElement(EmbeddedNativeConversation, {
              sessionId,
              role: 'desk',
              useSession,
              useConversation,
              useSessions,
              renderFactorySlot: () =>
                hostRuntime.React.createElement('div', {
                  'data-preserve-children': 'true',
                  style: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: '0' },
                  ref: (el) => {
                    if (el && !window.__H.deskShell) {
                      window.__H.deskShell = buildShell(el, spec, true);
                    }
                  }
                })
            })
          );
        },
        inspectMinimap() {
          const minimap = document.querySelector('#pm-mount [data-pm-minimap="true"]');
          const rail = document.querySelector('#pm-mount [data-pm-minimap-rail="true"]');
          const dashes = [...document.querySelectorAll('#pm-mount [data-pm-minimap-dash]')];
          const activeIdx = dashes.findIndex((d) => d.getAttribute('aria-current') === 'true');
          const activeEl = activeIdx >= 0 ? dashes[activeIdx] : null;
          const activeId = activeEl?.getAttribute('data-pm-minimap-dash') ?? null;
          const firstId = dashes[0]?.getAttribute('data-pm-minimap-dash') ?? null;
          const lastId = dashes[dashes.length - 1]?.getAttribute('data-pm-minimap-dash') ?? null;
          const scroller = window.__H.pmShell?.scroll;
          const railRect = rail?.getBoundingClientRect();
          const activeRect = activeEl?.getBoundingClientRect();
          const activeVisibleInRail = Boolean(
            railRect && activeRect && activeRect.top >= railRect.top - 1 && activeRect.bottom <= railRect.bottom + 1
          );
          return {
            hasMinimap: Boolean(minimap),
            compact: minimap?.getAttribute('data-pm-minimap-compact') ?? null,
            dashCount: dashes.length,
            activeIdx,
            activeId,
            firstId,
            lastId,
            scrollTop: scroller ? scroller.scrollTop : 0,
            maxScroll: scroller ? Math.max(0, scroller.scrollHeight - scroller.clientHeight) : 0,
            railScrollTop: rail ? rail.scrollTop : 0,
            railMaxScroll: rail ? Math.max(0, rail.scrollHeight - rail.clientHeight) : 0,
            activeVisibleInRail
          };
        }
      };
    })()`);

    // -------------------------------------------------------------------------
    // Scenario 1: Exact 3-turn screenshot layout + hidden auto-feedback rows + REAL mouseWheel to bottom
    // -------------------------------------------------------------------------
    await evalJs(`(async () => {
      const spec3 = [
        { turn: 1, userText: '整理 konhong-re1216 移动端小程序调整清单', replyText: '已完成，用时 20秒。已派出工位 session-9ba4f11d，产物写入 docs/konhong-re1216/mobile-miniprogram-adjustments.html。', replyHeight: 220 },
        { kind: 'auto-hidden' },
        { turn: 2, userText: '分析子项目 konhong-re1216：移动端的订单状态机以及修改信息的逻辑，结果以 html 的形式展示，要可视化好', replyText: '已完成，用时 11秒。已派出工位 session-1a4b55d9，产出带 evidence 的可视化 HTML 文件。', replyHeight: 220 },
        { turn: 3, userText: '整理下投诉的状态机，结果以html的形式展示，要可视化好', replyText: '已完成，用时 19秒。已派出工位 session-1ecf4b2c，整理移动端投诉状态机。用量 69.4K tok 14:02', replyHeight: 190, withInnerCodeScroll: true }
      ];
      window.__H.mountPm({ sessionId: 'pm-3turn', spec: spec3, withNativeTurnNav: true });
      window.__H.mountDesk({ sessionId: 'desk-1', spec: spec3 });
      await new Promise((r) => setTimeout(r, 240));
      window.__H.pmShell.scroll.scrollTop = 0;
      window.__H.pmShell.scroll.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 120));
    })()`);

    const s1Top = await evalJs(`window.__H.inspectMinimap()`);
    assert(s1Top.dashCount === 3, `3-turn chat must filter hidden auto-feedback and render 3 dashes, got ${JSON.stringify(s1Top)}`);
    assert(s1Top.activeIdx === 0 && s1Top.activeId === s1Top.firstId, `At scrollTop=0, active dash must be first node (idx 0), got ${JSON.stringify(s1Top)}`);

    // Dispatch REAL mouseWheel events down to the bottom of the 3-turn PM conversation!
    const wheelTarget = await evalJs(`(() => {
      const r = window.__H.pmShell.scroll.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    for (let i = 0; i < 8; i += 1) {
      await send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: wheelTarget.x,
        y: wheelTarget.y,
        deltaX: 0,
        deltaY: 220
      });
      await new Promise((r) => setTimeout(r, 45));
    }
    await new Promise((r) => setTimeout(r, 180));

    const s1Bottom = await evalJs(`window.__H.inspectMinimap()`);
    await saveShot('01-short-3turn-bottom.png');
    assert(
      s1Bottom.maxScroll > 100 &&
        s1Bottom.maxScroll - s1Bottom.scrollTop <= 2 &&
        s1Bottom.activeIdx === 2 &&
        s1Bottom.activeId === s1Bottom.lastId,
      `3-turn mouseWheel to bottom MUST highlight last dash (idx 2 / ${s1Bottom.lastId}), got ${JSON.stringify(s1Bottom)}`
    );

    // Check subpixel zoom residual (maxScroll - 1.5) still counts as bottom, and middle scroll highlights turn 2
    const s1SubAndMid = await evalJs(`(async () => {
      const scroller = window.__H.pmShell.scroll;
      const maxS = scroller.scrollHeight - scroller.clientHeight;
      scroller.scrollTop = Math.max(1, maxS - 1.5);
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 80));
      const subpixelBottom = window.__H.inspectMinimap();

      // Scroll to middle (turn 2 in upper reading zone)
      const turn2 = window.__H.pmShell.flow.querySelector('[data-test-turn="2"]');
      const sRect = scroller.getBoundingClientRect();
      const tRect = turn2.getBoundingClientRect();
      scroller.scrollTop = Math.max(10, scroller.scrollTop + (tRect.top - sRect.top) - 160);
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 80));
      const middle = window.__H.inspectMinimap();

      // Native TurnNavigator isolation check: hidden in PM, visible in Desk
      const pmNativeNavDisplay = getComputedStyle(window.__H.pmShell.nativeTurnNav.nav).display;
      const deskNativeNavDisplay = getComputedStyle(window.__H.deskShell.nativeTurnNav.nav).display;
      const deskHasMinimap = Boolean(document.querySelector('#desk-mount [data-pm-minimap="true"]'));

      return { subpixelBottom, middle, pmNativeNavDisplay, deskNativeNavDisplay, deskHasMinimap };
    })()`);
    assert(
      s1SubAndMid.subpixelBottom.activeIdx === 2,
      `Subpixel bottom (maxScroll - 1.5) must stay on last node: ${JSON.stringify(s1SubAndMid.subpixelBottom)}`
    );
    assert(
      s1SubAndMid.middle.activeIdx === 1,
      `Scrolling to middle must highlight Turn 2 (idx 1): ${JSON.stringify(s1SubAndMid.middle)}`
    );
    assert(
      s1SubAndMid.pmNativeNavDisplay === 'none' && s1SubAndMid.deskNativeNavDisplay !== 'none' && !s1SubAndMid.deskHasMinimap,
      `Native TurnNavigator isolation broken: ${JSON.stringify(s1SubAndMid)}`
    );
    console.log('[PASS] Scenario 1: 3-turn screenshot layout (top / middle / real mouseWheel bottom / subpixel / auto-feedback filter / native nav isolation).');

    // -------------------------------------------------------------------------
    // Scenario 2: Streaming output height growth & content expansion + hover & click jump then back to bottom
    // -------------------------------------------------------------------------
    const s2 = await evalJs(`(async () => {
      const scroller = window.__H.pmShell.scroll;
      const minimap = document.querySelector('#pm-mount [data-pm-minimap="true"]');
      // Hover & click first node
      minimap.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      await new Promise((r) => setTimeout(r, 80));
      const pop = document.querySelector('#pm-mount [data-pm-minimap-pop="true"]');
      const popItems = pop ? [...pop.querySelectorAll('[data-pm-minimap-item]')] : [];
      const firstItem = popItems[0];
      firstItem.click();
      await new Promise((r) => setTimeout(r, 420));
      const afterClickFirst = window.__H.inspectMinimap();
      const firstFlashed = window.__H.pmShell.flow.querySelector('[data-test-turn="1"]')?.getAttribute('data-pm-jump-flash') === 'true';
      minimap.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
      await new Promise((r) => setTimeout(r, 200));

      // Now scroll back to bottom
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 100));
      const backAtBottom = window.__H.inspectMinimap();

      // Simulate streaming growth of last assistant reply (+320px height) while staying at bottom
      const lastReply = window.__H.pmShell.flow.querySelector('[data-test-reply="3"]');
      const tokenSpan = document.createElement('div');
      tokenSpan.style.height = '320px';
      tokenSpan.textContent = '流式输出长内容增高验证...';
      lastReply.appendChild(tokenSpan);
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 120));
      const afterStreaming = window.__H.inspectMinimap();

      // Simulate partial DOM replacement of last user row (disconnected domEl ref)
      const oldLastUser = window.__H.pmShell.flow.querySelector('[data-test-turn="3"]');
      const newLastUser = oldLastUser.cloneNode(true);
      oldLastUser.parentNode.replaceChild(newLastUser, oldLastUser);
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 120));
      const afterDomReplace = window.__H.inspectMinimap();

      return { popCount: popItems.length, afterClickFirst, firstFlashed, backAtBottom, afterStreaming, afterDomReplace };
    })()`);
    assert(
      s2.popCount === 3 &&
        s2.afterClickFirst.activeIdx === 0 &&
        s2.firstFlashed &&
        s2.backAtBottom.activeIdx === 2 &&
        s2.afterStreaming.activeIdx === 2 &&
        s2.afterDomReplace.activeIdx === 2,
      `Scenario 2 failed: ${JSON.stringify(s2)}`
    );
    console.log('[PASS] Scenario 2: Hover/click jump + flash + scroll back to bottom + streaming height growth + DOM row replacement.');

    // -------------------------------------------------------------------------
    // Scenario 3: 1-turn non-overflowing conversation
    // -------------------------------------------------------------------------
    const s3 = await evalJs(`(async () => {
      window.__H.mountPm({
        sessionId: 'pm-1turn',
        spec: [{ turn: 1, userText: '单轮短问题', replyText: '单轮短回复', replyHeight: 100 }]
      });
      await new Promise((r) => setTimeout(r, 220));
      return window.__H.inspectMinimap();
    })()`);
    assert(
      s3.dashCount === 1 && s3.activeIdx === 0 && s3.activeId === s3.lastId,
      `1-turn chat must highlight its single node: ${JSON.stringify(s3)}`
    );
    console.log('[PASS] Scenario 3: 1-turn conversation active node sync.');

    // -------------------------------------------------------------------------
    // Scenario 4: 36-turn long conversation + archived timeline segment + compaction + scrollable rail bottom alignment
    // -------------------------------------------------------------------------
    const s4 = await evalJs(`(async () => {
      const longSpec = [];
      for (let i = 1; i <= 36; i += 1) {
        if (i === 19) longSpec.push({ kind: 'compaction', text: '上下文轻装衔接 #1' });
        longSpec.push({
          turn: i,
          userText: '第 ' + i + ' 轮需求讨论与排查记录',
          replyText: '第 ' + i + ' 轮 PM 汇总与工位派发结果。',
          userHeight: 52,
          replyHeight: 165
        });
      }
      const timeline = [
        { id: 'old-seg-1', dateLabel: '昨天', title: '历史归档切段', summary: '上一阶段汇总', messages: [{ id: 'm1', role: 'user', text: '旧问题' }] },
        { id: 'cur-seg-2', dateLabel: '今日', title: '当前对话', messages: [{ id: 'm2', role: 'user', text: '当前问题' }] }
      ];
      window.__H.mountPm({ sessionId: 'pm-36turn', spec: longSpec, timeline });
      await new Promise((r) => setTimeout(r, 240));

      const scroller = window.__H.pmShell.scroll;
      // Scroll to very bottom
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 150));
      const atBottom = window.__H.inspectMinimap();

      // Open popover at bottom and verify last popover item is scrolled into view
      const minimap = document.querySelector('#pm-mount [data-pm-minimap="true"]');
      minimap.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      await new Promise((r) => setTimeout(r, 100));
      const popList = document.querySelector('#pm-mount .pm-studio-minimap-pop-list');
      const activePopItem = popList?.querySelector('[aria-current="true"]');
      const popRect = popList?.getBoundingClientRect();
      const activePopRect = activePopItem?.getBoundingClientRect();
      const popActiveVisible = Boolean(
        popRect && activePopRect && activePopRect.top >= popRect.top - 1 && activePopRect.bottom <= popRect.bottom + 1
      );
      minimap.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
      await new Promise((r) => setTimeout(r, 200));

      // Scroll to middle (turn 18)
      const turn18 = window.__H.pmShell.flow.querySelector('[data-test-turn="18"]');
      const sRect = scroller.getBoundingClientRect();
      const tRect = turn18.getBoundingClientRect();
      scroller.scrollTop = Math.max(0, scroller.scrollTop + (tRect.top - sRect.top) - 180);
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 150));
      const atMiddle = window.__H.inspectMinimap();

      // Scroll to very top
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 150));
      const atTop = window.__H.inspectMinimap();

      // Scroll back to bottom (checking rail snaps all the way to bottom without 12px deadzone drift)
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 150));
      const backBottom = window.__H.inspectMinimap();

      return { atBottom, popActiveVisible, atMiddle, atTop, backBottom };
    })()`);
    await saveShot('02-long-36turn-bottom.png');
    assert(
      s4.atBottom.dashCount === 38 &&
        s4.atBottom.railMaxScroll > 80 &&
        s4.atBottom.activeIdx === 37 &&
        s4.atBottom.activeId === s4.atBottom.lastId &&
        s4.atBottom.railMaxScroll - s4.atBottom.railScrollTop <= 1 &&
        s4.atBottom.activeVisibleInRail &&
        s4.popActiveVisible,
      `36-turn + segment + compaction bottom check failed: ${JSON.stringify(s4.atBottom)} popActiveVisible=${s4.popActiveVisible}`
    );
    assert(
      s4.atMiddle.activeIdx > 10 && s4.atMiddle.activeIdx < 28 && s4.atMiddle.activeVisibleInRail,
      `36-turn middle scroll check failed: ${JSON.stringify(s4.atMiddle)}`
    );
    assert(
      s4.atTop.activeIdx === 0 && s4.atTop.railScrollTop <= 1 && s4.atTop.activeVisibleInRail,
      `36-turn top scroll check failed: ${JSON.stringify(s4.atTop)}`
    );
    assert(
      s4.backBottom.activeIdx === 37 &&
        s4.backBottom.railMaxScroll - s4.backBottom.railScrollTop <= 1 &&
        s4.backBottom.activeVisibleInRail,
      `36-turn return-to-bottom check failed: ${JSON.stringify(s4.backBottom)}`
    );
    console.log('[PASS] Scenario 4: 36-turn + segment + compaction scrollable rail (bottom / popover / middle / top / return-bottom).');

    // -------------------------------------------------------------------------
    // Scenario 5: Window/container resize (narrow compact & short) + keep-alive hide/show + session switch + unmount cleanup
    // -------------------------------------------------------------------------
    const s5 = await evalJs(`(async () => {
      const pmMount = document.getElementById('pm-mount');
      const scroller = window.__H.pmShell.scroll;

      // Shrink to narrow & shorter pane (compact mode)
      pmMount.style.width = '410px';
      pmMount.style.height = '520px';
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 150));
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 150));
      const afterNarrowResize = window.__H.inspectMinimap();

      // Keep-alive hide (display: none) -> restore (display: flex)
      pmMount.style.display = 'none';
      await new Promise((r) => setTimeout(r, 100));
      pmMount.style.display = 'flex';
      pmMount.style.width = '820px';
      pmMount.style.height = '760px';
      await new Promise((r) => setTimeout(r, 160));
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 120));
      const afterKeepAlive = window.__H.inspectMinimap();

      // Switch session back to a fresh 3-turn session and scroll to bottom
      window.__H.mountPm({
        sessionId: 'pm-switched-3',
        spec: [
          { turn: 1, userText: '切换会话第一轮', replyText: '回复 1', replyHeight: 210 },
          { turn: 2, userText: '切换会话第二轮', replyText: '回复 2', replyHeight: 210 },
          { turn: 3, userText: '切换会话第三轮', replyText: '回复 3', replyHeight: 200 }
        ]
      });
      await new Promise((r) => setTimeout(r, 220));
      window.__H.pmShell.scroll.scrollTop = window.__H.pmShell.scroll.scrollHeight;
      window.__H.pmShell.scroll.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 120));
      const afterSwitch = window.__H.inspectMinimap();

      return { afterNarrowResize, afterKeepAlive, afterSwitch };
    })()`);
    assert(
      s5.afterNarrowResize.compact === 'true' &&
        s5.afterNarrowResize.activeIdx === 37 &&
        s5.afterNarrowResize.railMaxScroll - s5.afterNarrowResize.railScrollTop <= 1 &&
        s5.afterNarrowResize.activeVisibleInRail,
      `Narrow resize bottom alignment failed: ${JSON.stringify(s5.afterNarrowResize)}`
    );
    assert(
      s5.afterKeepAlive.activeIdx === 37 && s5.afterKeepAlive.activeVisibleInRail,
      `Keep-alive hide/restore failed: ${JSON.stringify(s5.afterKeepAlive)}`
    );
    assert(
      s5.afterSwitch.dashCount === 3 && s5.afterSwitch.activeIdx === 2 && s5.afterSwitch.activeId === s5.afterSwitch.lastId,
      `Session switch back to 3-turn bottom check failed: ${JSON.stringify(s5.afterSwitch)}`
    );
    console.log('[PASS] Scenario 5: Narrow resize + keep-alive restore + session switch.');

    // -------------------------------------------------------------------------
    // Scenario 6: Popover subtext cleaning (dedupe status/duration, strip time-context),
    //             Dark + Light theme token adaptation, WCAG contrast >= 4.5:1, wide + narrow screenshots,
    //             then unmount & verify zero observer/listener leaks
    // -------------------------------------------------------------------------
    await evalJs(`(async () => {
      const pmMount = document.getElementById('pm-mount');
      pmMount.style.width = '820px';
      pmMount.style.height = '760px';
      const uiSpec = [
        { turn: 1, userText: '梳理像素办公室主画布与任务抽屉协同架构', replyText: '已完成主画布与抽屉契约对齐。', replyHeight: 150, asProseSource: true },
        { turn: 2, userText: '头顶任务计时器设计没毛病，把他实施了吧', replyText: null },
        { kind: 'process-dup-status', statusPrefix: '已完成', statusText: '已完成，用时 15秒' },
        { turn: 3, userText: '每次点击虚拟工作室时，要记忆当前办公室缩放比例和视口平移偏移量并自动恢复到上次浏览位置', replyText: null },
        { kind: 'process-dup-status', statusPrefix: '已完成', statusText: '已完成，用时 22秒' },
        { turn: 4, userText: '每次有内容产出的时候，让他在 PM 的对话流里面以可直达卡片的形式展示交付路径', replyText: '已实现 PM 产物直达卡片，支持系统默认应用打开。', replyHeight: 180, leadingDupStatus: '已完成已完成，用时 27秒', asProseSource: true },
        { turn: 5, userText: '修复滚轮已滚至底部，但是左侧提示栏未到底的问题，同时优化弹层在亮暗双主题下的可读性与层级', replyText: null },
        { kind: 'time-context-noise' }
      ];
      const timeline = [
        { id: 'prev-1', dateLabel: '12/29', title: '上一阶段归档摘要', summary: '上一阶段已完成基础架构搭建', messages: [{ id: 'pm-0', role: 'user', text: '旧问题' }] },
        { id: 'cur-2', dateLabel: '12/30', title: '当前对话', messages: [{ id: 'pm-1', role: 'user', text: '新问题' }] }
      ];
      const milestones = [
        {
          id: 'env-3',
          rev: 3,
          archiveId: 'arch-1',
          topic: 'direct_override_done',
          priority: 'low',
          deliveryMode: 'cc_only',
          ackState: 'consumed',
          origin: 'user_direct',
          title: '直聊微调计时器样式',
          summary: '用户直聊马仔并已完成按钮微调',
          createdAt: '2026-12-30T10:30:00Z',
          retryCount: 0
        },
        {
          id: 'env-2',
          rev: 2,
          archiveId: 'arch-1',
          topic: 'branch_blocked',
          priority: 'urgent',
          deliveryMode: 'wake_pm',
          ackState: 'delivered',
          origin: 'system',
          title: '分支合并冲突',
          summary: 'src/client/styles.ts 存在合并冲突，已自动派发解冲突',
          createdAt: '2026-12-30T10:20:00Z',
          retryCount: 0
        },
        {
          id: 'env-1',
          rev: 1,
          archiveId: 'arch-1',
          topic: 'worker_done',
          priority: 'normal',
          deliveryMode: 'wake_pm',
          ackState: 'consumed',
          origin: 'pm_dispatched',
          title: 'PM 产物直达卡片',
          summary: '已实现 PM 产物直达卡片，支持工作室内轻预览。',
          createdAt: '2026-12-30T10:10:00Z',
          retryCount: 0
        }
      ];
      window.__H.mountPm({ sessionId: 'pm-ui-theme-test', spec: uiSpec, timeline, milestones });
      await new Promise((r) => setTimeout(r, 240));
      const scroller = window.__H.pmShell.scroll;
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 120));
      const minimap = document.querySelector('#pm-mount [data-pm-minimap="true"]');
      minimap.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      await new Promise((r) => setTimeout(r, 120));
      // Also hover item #3 so both active and hovered states are visible in screenshots
      const items = [...document.querySelectorAll('#pm-mount [data-pm-minimap-item]')];
      items[2]?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 80));
    })()`);

    const inspectPopoverTheme = async () =>
      evalJs(`(() => {
        function parseRgb(str) {
          const m = String(str || '').match(/rgba?\\((\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?)(?:,\\s*(\\d+(?:\\.\\d+)?))?\\)/);
          if (!m) return null;
          return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
        }
        function composite(fg, bg) {
          const a = fg.a;
          return {
            r: fg.r * a + bg.r * (1 - a),
            g: fg.g * a + bg.g * (1 - a),
            b: fg.b * a + bg.b * (1 - a),
            a: 1
          };
        }
        function relLum(c) {
          const f = (v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
        }
        function contrast(fgStr, bgStr) {
          const bg = parseRgb(bgStr);
          const fgRaw = parseRgb(fgStr);
          if (!bg || !fgRaw) return 0;
          const fg = fgRaw.a < 1 ? composite(fgRaw, bg) : fgRaw;
          const l1 = relLum(fg);
          const l2 = relLum(bg);
          return Number((((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05))).toFixed(2));
        }

        const conv = document.querySelector('#pm-mount .pm-studio-native-conv');
        const pop = document.querySelector('#pm-mount [data-pm-minimap-pop="true"]');
        const list = pop?.querySelector('.pm-studio-minimap-pop-list');
        const items = pop ? [...pop.querySelectorAll('[data-pm-minimap-item]')] : [];
        const convRect = conv.getBoundingClientRect();
        const popRect = pop.getBoundingClientRect();
        const popStyle = getComputedStyle(pop);
        const firstTextEl = pop.querySelector('.pm-studio-minimap-item-text');
        const firstSubEl = pop.querySelector('.pm-studio-minimap-item-sub');
        const hoveredItem = pop.querySelector('.pm-studio-minimap-item.hovered');
        const activeItem = pop.querySelector('.pm-studio-minimap-item.active');

        const parsedItems = items.map((el) => ({
          badge: el.querySelector('.pm-studio-minimap-item-badge')?.textContent ?? '',
          tone: el.getAttribute('data-pm-minimap-tone') ?? '',
          title: el.querySelector('.pm-studio-minimap-item-text')?.textContent ?? '',
          sub: el.querySelector('.pm-studio-minimap-item-sub')?.textContent ?? null,
          active: el.getAttribute('aria-current') === 'true',
          overflowsX: el.scrollWidth > el.clientWidth + 1
        }));
        const dashColors = {};
        for (const tone of ['segment', 'turn', 'ok', 'err', 'info']) {
          const btn = document.querySelector('#pm-mount [data-pm-minimap-dash][data-pm-minimap-tone="' + tone + '"]:not(.active)');
          const bar = btn?.querySelector('.pm-studio-minimap-dash');
          if (bar) dashColors[tone] = getComputedStyle(bar).backgroundColor;
        }

        return {
          darkTheme: document.body.hasAttribute('data-ds-dark-theme'),
          sourceMode: document.querySelector('#pm-mount [data-pm-minimap="true"]')?.getAttribute('data-pm-minimap-source') ?? '',
          popBg: popStyle.backgroundColor,
          primaryContrast: firstTextEl ? contrast(getComputedStyle(firstTextEl).color, popStyle.backgroundColor) : 0,
          secondaryContrast: firstSubEl ? contrast(getComputedStyle(firstSubEl).color, popStyle.backgroundColor) : 0,
          hoveredBg: hoveredItem ? getComputedStyle(hoveredItem).backgroundColor : null,
          activeBg: activeItem ? getComputedStyle(activeItem).backgroundColor : null,
          popInsideConv: popRect.left >= convRect.left - 1 && popRect.right <= convRect.right + 1,
          listOverflowX: list ? list.scrollWidth > list.clientWidth + 1 : false,
          dashColors,
          items: parsedItems
        };
      })()`);

    const darkWide = await inspectPopoverTheme();
    await saveShot('03-popover-dark-wide.png');

    // Switch to LIGHT theme (remove data-ds-dark-theme from body)
    await evalJs(`(async () => {
      document.body.removeAttribute('data-ds-dark-theme');
      document.documentElement.dataset.dsThemeSource = 'light';
      await new Promise((r) => setTimeout(r, 120));
    })()`);
    const lightWide = await inspectPopoverTheme();
    await saveShot('04-popover-light-wide.png');

    // Switch to NARROW compact width in LIGHT theme
    await evalJs(`(async () => {
      const pmMount = document.getElementById('pm-mount');
      pmMount.style.width = '380px';
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 160));
    })()`);
    const lightNarrow = await inspectPopoverTheme();
    await saveShot('05-popover-light-narrow.png');

    // Switch to NARROW compact width in DARK theme
    await evalJs(`(async () => {
      document.body.setAttribute('data-ds-dark-theme', '');
      document.documentElement.dataset.dsThemeSource = 'dark';
      await new Promise((r) => setTimeout(r, 120));
    })()`);
    const darkNarrow = await inspectPopoverTheme();
    await saveShot('06-popover-dark-narrow.png');

    // Verify 6B lightweight rules: zero assistant DOM scraping on user turns + distinct structured milestone tones
    const segItem = darkWide.items.find((x) => x.badge === '切段');
    const turn2Item = darkWide.items.find((x) => x.badge === '#2');
    const turn4Item = darkWide.items.find((x) => x.badge === '#4');
    const turn5Item = darkWide.items.find((x) => x.badge === '#5');
    const msDoneItem = darkWide.items.find((x) => x.badge === '完工');
    const msErrItem = darkWide.items.find((x) => x.badge === '冲突');
    const msInfoItem = darkWide.items.find((x) => x.badge === '直聊');
    assert(darkWide.sourceMode === 'structured', `Minimap must activate structured 6B mode when milestones exist, got: ${darkWide.sourceMode}`);
    assert(segItem && segItem.tone === 'segment' && segItem.sub === '上一阶段已完成基础架构搭建', `Segment item mismatch: ${JSON.stringify(segItem)}`);
    assert(turn2Item && turn2Item.tone === 'turn' && turn2Item.sub === null, `Turn #2 must NOT scrape assistant DOM status: ${JSON.stringify(turn2Item)}`);
    assert(turn4Item && turn4Item.tone === 'turn' && turn4Item.sub === null, `Turn #4 must NOT scrape assistant DOM prose: ${JSON.stringify(turn4Item)}`);
    assert(turn5Item && turn5Item.tone === 'turn' && turn5Item.sub === null, `Turn #5 must NOT scrape time-context noise: ${JSON.stringify(turn5Item)}`);
    assert(msDoneItem && msDoneItem.tone === 'ok' && msDoneItem.sub?.includes('已实现 PM 产物直达卡片'), `Worker done milestone mismatch: ${JSON.stringify(msDoneItem)}`);
    assert(msErrItem && msErrItem.tone === 'err' && msErrItem.sub?.includes('合并冲突'), `Conflict milestone mismatch: ${JSON.stringify(msErrItem)}`);
    assert(msInfoItem && msInfoItem.tone === 'info' && msInfoItem.active, `Direct override milestone mismatch: ${JSON.stringify(msInfoItem)}`);
    assert(
      darkWide.dashColors.ok &&
        darkWide.dashColors.err &&
        darkWide.dashColors.ok !== darkWide.dashColors.turn &&
        darkWide.dashColors.err !== darkWide.dashColors.ok &&
        darkWide.dashColors.ok !== darkWide.dashColors.segment,
      `Milestone dashes must have distinct colors in dark theme: ${JSON.stringify(darkWide.dashColors)}`
    );
    assert(
      lightWide.dashColors.ok &&
        lightWide.dashColors.err &&
        lightWide.dashColors.ok !== lightWide.dashColors.turn &&
        lightWide.dashColors.err !== lightWide.dashColors.ok,
      `Milestone dashes must have distinct colors in light theme: ${JSON.stringify(lightWide.dashColors)}`
    );
    assert(
      darkWide.items.every((x) => !x.overflowsX && !(x.sub ?? '').includes('上下文注入') && !(x.sub ?? '').includes('time-context') && !(x.sub ?? '').includes('已完成已完成')),
      `No item may overflow or contain noise/duplicate status: ${JSON.stringify(darkWide.items)}`
    );

    // Verify Dark & Light theme tokens, contrast >= 4.5:1, and non-overflow in wide & narrow viewports
    assert(
      darkWide.darkTheme &&
        darkWide.popBg === 'rgb(35, 35, 36)' &&
        darkWide.primaryContrast >= 4.5 &&
        darkWide.secondaryContrast >= 4.5 &&
        darkWide.popInsideConv &&
        !darkWide.listOverflowX,
      `Dark wide popover theme/contrast/layout failed: ${JSON.stringify(darkWide)}`
    );
    assert(
      !lightWide.darkTheme &&
        lightWide.popBg === 'rgb(255, 255, 255)' &&
        lightWide.primaryContrast >= 4.5 &&
        lightWide.secondaryContrast >= 4.5 &&
        lightWide.hoveredBg !== 'rgb(255, 255, 255)' &&
        lightWide.hoveredBg !== 'rgba(0, 0, 0, 0)' &&
        lightWide.popInsideConv &&
        !lightWide.listOverflowX,
      `Light wide popover theme/contrast/layout failed: ${JSON.stringify(lightWide)}`
    );
    assert(
      lightNarrow.popInsideConv && !lightNarrow.listOverflowX && darkNarrow.popInsideConv && !darkNarrow.listOverflowX,
      `Narrow popover layout overflowed: light=${JSON.stringify(lightNarrow)} dark=${JSON.stringify(darkNarrow)}`
    );
    console.log(
      `[PASS] Scenario 6: Subtext dedupe/noise-filter + Dark/Light theme tokens & WCAG contrast (dark=${darkWide.primaryContrast}/${darkWide.secondaryContrast}, light=${lightWide.primaryContrast}/${lightWide.secondaryContrast}) + wide/narrow layout.`
    );

    // Unmount both PM & Desk and verify ZERO leaked observers or listeners
    const leaks = await evalJs(`(async () => {
      window.__H.hostRuntime.unmount('pm');
      window.__H.hostRuntime.unmount('desk');
      for (const d of window.__H.disposers) d();
      await new Promise((r) => setTimeout(r, 80));
      return {
        activeMutationObservers: window.__TRACK.activeMutationObservers,
        activeResizeObservers: window.__TRACK.activeResizeObservers,
        scrollListeners: window.__TRACK.scrollListeners.get('scroll') || 0,
        scrollendListeners: window.__TRACK.scrollListeners.get('scrollend') || 0,
        windowResizeListeners: window.__TRACK.windowResizeListeners
      };
    })()`);
    assert(
      leaks.activeMutationObservers === 0 &&
        leaks.activeResizeObservers === 0 &&
        leaks.scrollListeners === 0 &&
        leaks.scrollendListeners === 0 &&
        leaks.windowResizeListeners === 0,
      `Observer/listener leak detected after unmount: ${JSON.stringify(leaks)}`
    );
    console.log('[PASS] Cleanup: Zero leaked observers or scroll/resize listeners after unmount.');
    console.log('\n[PASS] All PM Timeline Minimap scroll sync & UI/theme regression checks passed!');
  } finally {
    ws.close();
    chrome.kill();
    server.close();
    await new Promise((r) => setTimeout(r, 150));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore Windows profile cleanup lock
    }
  }
}

await run();
