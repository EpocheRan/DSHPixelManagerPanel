import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STUDIO_CSS } from '../dist/client/styles.js';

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

// --- Static Guard: Never depend on volatile CSS Module hashed class names ---
{
  const turnNavCssSection = STUDIO_CSS.slice(
    STUDIO_CSS.indexOf('.pm-studio-native-conv'),
    STUDIO_CSS.indexOf('.pm-studio-native-fallback')
  );
  assert(turnNavCssSection.length > 0, 'Expected .pm-studio-native-conv CSS section in STUDIO_CSS');
  assert(
    !/TurnNavigator|_slot_|_frame_|_[a-f0-9]{6,}/i.test(turnNavCssSection),
    'Native TurnNavigator hiding CSS must not depend on volatile CSS Module hash class names'
  );
  assert(
    turnNavCssSection.includes('[data-pixel-studio-role="pm"]'),
    'Native TurnNavigator hiding CSS must stay scoped to [data-pixel-studio-role="pm"]'
  );
  console.log('[PASS] Static CSS scoping & hash-independence checks passed.');
}

const browserPath = findBrowser();
assert(browserPath, 'Chrome/Edge executable not found for headless browser regression');

const bundleJs = fs.readFileSync(path.join(ROOT, 'dist', 'client', 'client.js'), 'utf8');

const harnessHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>PM Native TurnNavigator Regression</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #171717; color: #ececec; font-family: sans-serif; }
    .host-grid { display: flex; gap: 16px; width: 100%; height: 100%; box-sizing: border-box; padding: 12px; }
    .pane { flex: 1 1 0; min-width: 0; height: 680px; border: 1px solid #333; display: flex; flex-direction: column; position: relative; overflow: hidden; }
    [data-conversation-content] { flex: 1 1 auto; display: flex; flex-direction: column; min-height: 0; position: relative; }
    [data-conversation-scroll] { flex: 1 1 auto; overflow-y: auto; position: relative; padding: 16px 56px 120px; }
    .dsh-chat-frame { position: relative; min-height: 1200px; }
    .dsh-turn-slot { position: sticky; top: 0; left: 0; z-index: 7; height: 0; width: 48px; pointer-events: none; }
    .dsh-turn-nav { position: absolute; top: 220px; left: 12px; width: 28px; height: 220px; background: rgba(120,120,130,0.22); pointer-events: auto; }
    .dsh-turn-scroller { max-height: 220px; overflow-y: auto; }
    .dsh-turn-marks { position: relative; height: 420px; }
    .dsh-turn-mark { position: absolute; left: 0; right: 0; height: 10px; border: 0; padding: 0; background: #888; cursor: pointer; }
    [data-chat-flow] { display: flex; flex-direction: column; gap: 16px; max-width: 640px; margin: 0 auto; }
    [data-chat-flow-kind] { min-height: 160px; padding: 12px; border-radius: 8px; background: #23242b; }
    [data-composer-seat] { position: sticky; bottom: 0; height: 84px; background: #1c1c22; border-top: 1px solid #333; }
    .dsh-breadcrumbs { display: flex; gap: 6px; padding: 6px 12px; font-size: 12px; background: #202026; }
  </style>
</head>
<body>
  <div class="host-grid">
    <div id="pm-mount" class="pane"></div>
    <div id="desk-mount" class="pane"></div>
    <div id="native-mount" class="pane"></div>
  </div>
  <script>
    // Minimal React-compatible hooks runtime supporting multiple roots, rerender, role switch & unmount cleanup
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
          const inst = currentInst;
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
        for (const [k, v] of Object.entries(prevProps)) {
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

        const reuse = existingDom && existingDom.nodeType === 1 && existingDom.tagName.toLowerCase() === vnode.type;
        const dom = reuse ? existingDom : document.createElement(vnode.type);
        applyProps(dom, vnode.props);

        // Preserve imperative DOM children on [data-preserve-children="true"]
        if (vnode.props['data-preserve-children'] !== 'true') {
          const existingChildren = [...dom.childNodes];
          const nextChildren = [];
          vnode.children.forEach((child, i) => {
            const node = renderNode(child, pathKey + '.' + i, existingChildren[i] ?? null);
            if (node) nextChildren.push(node);
          });
          // Sync children minimally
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
      if (!registered || typeof registered.factory !== 'function') {
        throw new Error('Bundle did not call window.__ModuleLoader__.load');
      }
      return registered.factory((id) => {
        if (id === 'react') return reactRuntime;
        return {};
      });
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

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-turn-nav-test-'));
  const chrome = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-extensions',
      '--window-size=1600,820',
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
      const text = chunk.toString('utf8');
      const m = text.match(/DevTools listening on (ws:\/\/[^\s]+)/);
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

  try {
    await send('Runtime.enable');
    await new Promise((r) => setTimeout(r, 250));

    const result = await evalJs(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const hostRuntime = window.createMiniReact();

      const plugin = window.__loadPlugin(hostRuntime.React);
      const pluginObj = plugin?.default ?? plugin;
      if (!pluginObj || typeof pluginObj.apply !== 'function') {
        throw new Error('Missing plugin.apply in dist/client/client.js');
      }

      // Register real plugin to inject real STUDIO_CSS and real EmbeddedNativeConversation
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

      // Build realistic DSH conversation shell DOM helper
      function buildConversationShell(container, variant) {
        container.innerHTML = '';
        const crumbs = document.createElement('nav');
        crumbs.className = 'dsh-breadcrumbs';
        crumbs.setAttribute('aria-label', '会话层级');
        crumbs.textContent = 'DSHPixelManagerPanel / PM';
        container.appendChild(crumbs);

        const content = document.createElement('div');
        content.setAttribute('data-conversation-content', '');
        content.setAttribute('data-conversation-variant', variant);

        const scroll = document.createElement('div');
        scroll.setAttribute('data-conversation-scroll', '');

        const frame = document.createElement('div');
        frame.className = 'dsh-chat-frame';

        const aside = document.createElement('div');
        aside.setAttribute('data-chat-aside', '');

        const chatRoot = document.createElement('div');
        const chatScroll = document.createElement('div');
        const flow = document.createElement('div');
        flow.setAttribute('data-chat-flow', '');

        for (let i = 1; i <= 4; i += 1) {
          const u = document.createElement('div');
          u.setAttribute('data-chat-flow-kind', 'user');
          u.setAttribute('data-test-turn', String(i));
          const b = document.createElement('div');
          b.setAttribute('data-message-bubble', '');
          b.textContent = '用户第 ' + i + ' 轮真实提问';
          u.appendChild(b);
          flow.appendChild(u);

          const a = document.createElement('div');
          a.setAttribute('data-chat-flow-kind', 'assistant-step');
          const innerNav = document.createElement('nav');
          innerNav.setAttribute('data-test-content-nav', 'true');
          innerNav.textContent = '消息内导航片段';
          a.appendChild(innerNav);
          flow.appendChild(a);
        }

        chatScroll.appendChild(flow);
        chatRoot.appendChild(chatScroll);
        frame.appendChild(aside);
        frame.appendChild(chatRoot);
        scroll.appendChild(frame);

        const composer = document.createElement('div');
        composer.setAttribute('data-composer-seat', '');
        scroll.appendChild(composer);

        content.appendChild(scroll);
        container.appendChild(content);

        return { crumbs, content, scroll, frame, flow, composer };
      }

      function mountTurnNavigator(frame, { withButtons = false, buttonCount = 0, insertAfter = false } = {}) {
        const slot = document.createElement('div');
        slot.className = 'dsh-turn-slot';
        slot.setAttribute('data-test-turn-slot', insertAfter ? 'after' : 'before');

        const nav = document.createElement('nav');
        nav.className = 'dsh-turn-nav';
        nav.setAttribute('aria-label', '轮次导航');
        nav.setAttribute('data-test-turn-nav', insertAfter ? 'after' : 'before');

        const scroller = document.createElement('div');
        scroller.className = 'dsh-turn-scroller';
        const marks = document.createElement('div');
        marks.className = 'dsh-turn-marks';

        if (withButtons) {
          for (let i = 0; i < buttonCount; i += 1) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'dsh-turn-mark';
            btn.setAttribute('data-index', String(i));
            btn.setAttribute('aria-label', '跳转到第 ' + (i + 1) + ' 轮');
            btn.style.top = (i * 10) + 'px';
            marks.appendChild(btn);
          }
        }

        scroller.appendChild(marks);
        nav.appendChild(scroller);
        slot.appendChild(nav);

        if (insertAfter) frame.appendChild(slot);
        else frame.insertBefore(slot, frame.firstChild);

        return { slot, nav, scroller, marks };
      }

      // 1. Mount PM EmbeddedNativeConversation with NO TurnNavigator initially (scroll.initialized === false)
      let pmRole = 'pm';
      let pmSessionId = 'pm-session-1';
      let pmShell = null;
      const pmMountEl = document.getElementById('pm-mount');
      const deskMountEl = document.getElementById('desk-mount');
      const pmHostFactory = () => hostRuntime.React.createElement(EmbeddedNativeConversation, {
        sessionId: pmSessionId,
        role: pmRole,
        useSession: (sel) => sel({ promptAttempted: true, openState: 'open', blank: false }),
        renderFactorySlot: () => hostRuntime.React.createElement('div', {
          'data-preserve-children': 'true',
          style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: '0', overflow: 'hidden' },
          ref: (el) => {
            if (el && !el.dataset.initialized) {
              el.dataset.initialized = '1';
              pmShell = buildConversationShell(el, 'embedded');
            }
          }
        })
      });
      hostRuntime.mount('pm', pmMountEl, pmHostFactory);
      await sleep(80);

      // 2. Mount Desk (non-PM) EmbeddedNativeConversation with active TurnNavigator
      let deskShell = null;
      let deskNav = null;
      hostRuntime.mount('desk', deskMountEl, () => hostRuntime.React.createElement(EmbeddedNativeConversation, {
        sessionId: 'desk-session-1',
        role: 'desk',
        useSession: (sel) => sel({ promptAttempted: true, openState: 'open', blank: false }),
        renderFactorySlot: () => hostRuntime.React.createElement('div', {
          'data-preserve-children': 'true',
          style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: '0', overflow: 'hidden' },
          ref: (el) => {
            if (el && !el.dataset.initialized) {
              el.dataset.initialized = '1';
              deskShell = buildConversationShell(el, 'embedded');
              deskNav = mountTurnNavigator(deskShell.frame, { withButtons: true, buttonCount: 18 });
            }
          }
        })
      }));

      // 3. Mount standalone native DSH full-screen session outside .pm-studio-native-conv
      const nativeShell = buildConversationShell(document.getElementById('native-mount'), 'main');
      const nativeNav = mountTurnNavigator(nativeShell.frame, { withButtons: true, buttonCount: 18 });
      await sleep(100);

      // 4. PM Scenario A: Deferred mount of EMPTY TurnNavigator (scroll.initialized -> true, virtualizer initialRect=0x0)
      const pmTurnNav = mountTurnNavigator(pmShell.frame, { withButtons: false });
      await sleep(80);
      const afterEmptyMount = {
        slotDisplay: getComputedStyle(pmTurnNav.slot).display,
        navDisplay: getComputedStyle(pmTurnNav.nav).display,
        slotRect: pmTurnNav.slot.getBoundingClientRect().toJSON(),
        navRect: pmTurnNav.nav.getBoundingClientRect().toJSON(),
        slotAttr: pmTurnNav.slot.getAttribute('data-pm-native-turn-nav'),
        navAttr: pmTurnNav.nav.getAttribute('data-pm-native-turn-nav'),
        navAriaHidden: pmTurnNav.nav.getAttribute('aria-hidden')
      };

      // 5. PM Scenario B: Async virtualizer ResizeObserver inserts 40 <button data-index> (< 48 threshold!)
      for (let i = 0; i < 40; i += 1) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'dsh-turn-mark';
        btn.setAttribute('data-index', String(i));
        btn.setAttribute('aria-label', '跳转到第 ' + (i + 1) + ' 轮');
        btn.style.top = (i * 10) + 'px';
        pmTurnNav.marks.appendChild(btn);
      }
      await sleep(100);
      const pmConvRect = document.querySelector('#pm-mount .pm-studio-native-conv').getBoundingClientRect();
      const leftHitEl = document.elementFromPoint(pmConvRect.left + 20, pmConvRect.top + 240);
      const afterAsyncButtons = {
        slotDisplay: getComputedStyle(pmTurnNav.slot).display,
        navDisplay: getComputedStyle(pmTurnNav.nav).display,
        slotWidth: pmTurnNav.slot.getBoundingClientRect().width,
        slotHeight: pmTurnNav.slot.getBoundingClientRect().height,
        navWidth: pmTurnNav.nav.getBoundingClientRect().width,
        navHeight: pmTurnNav.nav.getBoundingClientRect().height,
        firstBtnWidth: pmTurnNav.marks.firstElementChild.getBoundingClientRect().width,
        slotAttr: pmTurnNav.slot.getAttribute('data-pm-native-turn-nav'),
        navAttr: pmTurnNav.nav.getAttribute('data-pm-native-turn-nav'),
        leftHitIsTurnNav: Boolean(leftHitEl && (leftHitEl.closest('[data-test-turn-slot]') || leftHitEl.closest('[data-test-turn-nav]')))
      };

      // 6. PM Scenario C: Post-flow TurnNavigator variant (inserted AFTER [data-chat-flow] with async buttons)
      const pmPostTurnNav = mountTurnNavigator(pmShell.frame, { withButtons: false, insertAfter: true });
      await sleep(60);
      for (let i = 0; i < 12; i += 1) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'dsh-turn-mark';
        btn.setAttribute('data-index', String(i));
        pmPostTurnNav.marks.appendChild(btn);
      }
      await sleep(100);
      const afterPostFlowButtons = {
        slotDisplay: getComputedStyle(pmPostTurnNav.slot).display,
        navDisplay: getComputedStyle(pmPostTurnNav.nav).display,
        slotAttr: pmPostTurnNav.slot.getAttribute('data-pm-native-turn-nav'),
        navAttr: pmPostTurnNav.nav.getAttribute('data-pm-native-turn-nav')
      };

      // 7. Verify right-side PmTimelineMinimap is visible, interactive & NOT hidden, and breadcrumbs/content nav NOT hidden
      const minimap = document.querySelector('#pm-mount [data-pm-minimap="true"]');
      const minimapRect = minimap ? minimap.getBoundingClientRect().toJSON() : null;
      pmShell.scroll.scrollTop = pmShell.scroll.scrollHeight;
      pmShell.scroll.dispatchEvent(new Event('scroll'));
      await sleep(80);
      minimap.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      await sleep(80);
      const pop = document.querySelector('#pm-mount [data-pm-minimap-pop="true"]');
      const firstPopItem = pop?.querySelector('[data-pm-minimap-item]');
      const beforeJumpTop = pmShell.scroll.scrollTop;
      firstPopItem?.click();
      await sleep(220);
      const afterJumpTop = pmShell.scroll.scrollTop;

      const preservationCheck = {
        hasMinimap: Boolean(minimap),
        minimapDisplay: minimap ? getComputedStyle(minimap).display : null,
        minimapAttr: minimap?.getAttribute('data-pm-native-turn-nav') ?? null,
        minimapWidth: minimapRect?.width ?? 0,
        minimapHeight: minimapRect?.height ?? 0,
        minimapPopItems: pop ? pop.querySelectorAll('[data-pm-minimap-item]').length : 0,
        minimapJumped: afterJumpTop < beforeJumpTop,
        crumbsDisplay: getComputedStyle(pmShell.crumbs).display,
        crumbsAttr: pmShell.crumbs.getAttribute('data-pm-native-turn-nav'),
        contentNavDisplay: getComputedStyle(pmShell.flow.querySelector('[data-test-content-nav="true"]')).display
      };

      // 8. Verify non-PM desk & standalone native DSH session TurnNavigators are NOT hidden
      const nonPmCheck = {
        deskSlotDisplay: getComputedStyle(deskNav.slot).display,
        deskNavDisplay: getComputedStyle(deskNav.nav).display,
        deskNavWidth: deskNav.nav.getBoundingClientRect().width,
        deskNavHeight: deskNav.nav.getBoundingClientRect().height,
        deskSlotAttr: deskNav.slot.getAttribute('data-pm-native-turn-nav'),
        nativeSlotDisplay: getComputedStyle(nativeNav.slot).display,
        nativeNavDisplay: getComputedStyle(nativeNav.nav).display,
        nativeNavWidth: nativeNav.nav.getBoundingClientRect().width,
        nativeNavHeight: nativeNav.nav.getBoundingClientRect().height,
        nativeSlotAttr: nativeNav.slot.getAttribute('data-pm-native-turn-nav')
      };

      // 9. Streaming mutation check: appending assistant text keeps native nav hidden
      const streamChunk = document.createElement('span');
      streamChunk.textContent = ' streaming token...';
      pmShell.flow.lastElementChild.appendChild(streamChunk);
      await sleep(80);
      const afterStreamingHidden = getComputedStyle(pmTurnNav.slot).display === 'none' && getComputedStyle(pmTurnNav.nav).display === 'none';

      // 10. Role switch / cleanup restoration check: switching role 'pm' -> 'desk' MUST clear attributes and restore visibility!
      pmRole = 'desk';
      hostRuntime.mount('pm', pmMountEl, pmHostFactory);
      await sleep(100);
      const afterRoleSwitchToDesk = {
        slotDisplay: getComputedStyle(pmTurnNav.slot).display,
        navDisplay: getComputedStyle(pmTurnNav.nav).display,
        navWidth: pmTurnNav.nav.getBoundingClientRect().width,
        navHeight: pmTurnNav.nav.getBoundingClientRect().height,
        slotAttr: pmTurnNav.slot.getAttribute('data-pm-native-turn-nav'),
        navAttr: pmTurnNav.nav.getAttribute('data-pm-native-turn-nav'),
        slotAriaHidden: pmTurnNav.slot.getAttribute('aria-hidden'),
        navAriaHidden: pmTurnNav.nav.getAttribute('aria-hidden')
      };

      // 11. Switch back to 'pm' & session switch & full unmount + remount (close/reopen workbench)
      pmRole = 'pm';
      pmSessionId = 'pm-session-2';
      hostRuntime.mount('pm', pmMountEl, pmHostFactory);
      await sleep(100);
      const afterSwitchBackPm = {
        slotDisplay: getComputedStyle(pmTurnNav.slot).display,
        navDisplay: getComputedStyle(pmTurnNav.nav).display,
        slotAttr: pmTurnNav.slot.getAttribute('data-pm-native-turn-nav'),
        navAttr: pmTurnNav.nav.getAttribute('data-pm-native-turn-nav')
      };

      // Unmount PM component completely and verify detached DOM attributes were cleaned up
      const savedSlot = pmTurnNav.slot;
      const savedNav = pmTurnNav.nav;
      hostRuntime.unmount('pm');
      await sleep(60);
      const afterUnmountCleanup = {
        slotAttr: savedSlot.getAttribute('data-pm-native-turn-nav'),
        navAttr: savedNav.getAttribute('data-pm-native-turn-nav'),
        slotAriaHidden: savedSlot.getAttribute('aria-hidden'),
        navAriaHidden: savedNav.getAttribute('aria-hidden'),
        deskStillVisible: getComputedStyle(deskNav.nav).display !== 'none',
        nativeStillVisible: getComputedStyle(nativeNav.nav).display !== 'none'
      };

      // Remount PM (simulating closing and reopening right workbench)
      pmShell = null;
      hostRuntime.mount('pm', pmMountEl, pmHostFactory);
      await sleep(80);
      const remountedTurnNav = mountTurnNavigator(pmShell.frame, { withButtons: true, buttonCount: 25 });
      await sleep(80);
      const afterRemount = {
        slotDisplay: getComputedStyle(remountedTurnNav.slot).display,
        navDisplay: getComputedStyle(remountedTurnNav.nav).display,
        navWidth: remountedTurnNav.nav.getBoundingClientRect().width,
        minimapVisible: getComputedStyle(document.querySelector('#pm-mount [data-pm-minimap="true"]')).display !== 'none'
      };

      for (const d of disposers) d();

      return {
        afterEmptyMount,
        afterAsyncButtons,
        afterPostFlowButtons,
        preservationCheck,
        nonPmCheck,
        afterStreamingHidden,
        afterRoleSwitchToDesk,
        afterSwitchBackPm,
        afterUnmountCleanup,
        afterRemount
      };
    })()`);

    assert(
      result.afterEmptyMount.slotDisplay === 'none' &&
        result.afterEmptyMount.navDisplay === 'none' &&
        result.afterEmptyMount.slotRect.width === 0 &&
        result.afterEmptyMount.navRect.width === 0 &&
        result.afterEmptyMount.slotAttr === 'hidden' &&
        result.afterEmptyMount.navAttr === 'hidden' &&
        result.afterEmptyMount.navAriaHidden === 'true',
      `Deferred empty TurnNavigator mount must be hidden immediately: ${JSON.stringify(result.afterEmptyMount)}`
    );
    console.log('[PASS] Deferred empty TurnNavigator mount hidden immediately with zero width.');

    assert(
      result.afterAsyncButtons.slotDisplay === 'none' &&
        result.afterAsyncButtons.navDisplay === 'none' &&
        result.afterAsyncButtons.slotWidth === 0 &&
        result.afterAsyncButtons.slotHeight === 0 &&
        result.afterAsyncButtons.navWidth === 0 &&
        result.afterAsyncButtons.navHeight === 0 &&
        result.afterAsyncButtons.firstBtnWidth === 0 &&
        result.afterAsyncButtons.slotAttr === 'hidden' &&
        result.afterAsyncButtons.navAttr === 'hidden' &&
        !result.afterAsyncButtons.leftHitIsTurnNav,
      `Async virtualized buttons (<48) must stay hidden with zero hit area: ${JSON.stringify(result.afterAsyncButtons)}`
    );
    console.log('[PASS] Async 40 virtualized button[data-index] insertion hidden with zero hit area.');

    assert(
      result.afterPostFlowButtons.slotDisplay === 'none' &&
        result.afterPostFlowButtons.navDisplay === 'none' &&
        result.afterPostFlowButtons.slotAttr === 'hidden' &&
        result.afterPostFlowButtons.navAttr === 'hidden',
      `Post-flow TurnNavigator with async buttons must be hidden: ${JSON.stringify(result.afterPostFlowButtons)}`
    );
    console.log('[PASS] Post-flow TurnNavigator with async buttons caught via ancestor nav lookup.');

    assert(
      result.preservationCheck.hasMinimap &&
        result.preservationCheck.minimapDisplay !== 'none' &&
        result.preservationCheck.minimapAttr === null &&
        result.preservationCheck.minimapWidth > 0 &&
        result.preservationCheck.minimapHeight > 0 &&
        result.preservationCheck.minimapPopItems === 4 &&
        result.preservationCheck.minimapJumped &&
        result.preservationCheck.crumbsDisplay !== 'none' &&
        result.preservationCheck.crumbsAttr === null &&
        result.preservationCheck.contentNavDisplay !== 'none',
      `Right minimap / breadcrumbs / content nav must stay intact: ${JSON.stringify(result.preservationCheck)}`
    );
    console.log('[PASS] Right PmTimelineMinimap (hover + click jump), breadcrumbs & message nav preserved.');

    assert(
      result.nonPmCheck.deskSlotDisplay !== 'none' &&
        result.nonPmCheck.deskNavDisplay !== 'none' &&
        result.nonPmCheck.deskNavWidth > 0 &&
        result.nonPmCheck.deskNavHeight > 0 &&
        result.nonPmCheck.deskSlotAttr === null &&
        result.nonPmCheck.nativeSlotDisplay !== 'none' &&
        result.nonPmCheck.nativeNavDisplay !== 'none' &&
        result.nonPmCheck.nativeNavWidth > 0 &&
        result.nonPmCheck.nativeNavHeight > 0 &&
        result.nonPmCheck.nativeSlotAttr === null,
      `Non-PM desk and standalone native DSH sessions must keep TurnNavigator visible: ${JSON.stringify(result.nonPmCheck)}`
    );
    console.log('[PASS] Non-PM desk and standalone native DSH TurnNavigator unaffected.');

    assert(result.afterStreamingHidden, 'Streaming mutations must not unhide native TurnNavigator');
    assert(
      result.afterRoleSwitchToDesk.slotDisplay !== 'none' &&
        result.afterRoleSwitchToDesk.navDisplay !== 'none' &&
        result.afterRoleSwitchToDesk.navWidth > 0 &&
        result.afterRoleSwitchToDesk.navHeight > 0 &&
        result.afterRoleSwitchToDesk.slotAttr === null &&
        result.afterRoleSwitchToDesk.navAttr === null &&
        result.afterRoleSwitchToDesk.slotAriaHidden === null &&
        result.afterRoleSwitchToDesk.navAriaHidden === null,
      `Switching role pm->desk must restore TurnNavigator attributes and visibility: ${JSON.stringify(result.afterRoleSwitchToDesk)}`
    );
    assert(
      result.afterSwitchBackPm.slotDisplay === 'none' &&
        result.afterSwitchBackPm.navDisplay === 'none' &&
        result.afterSwitchBackPm.slotAttr === 'hidden' &&
        result.afterSwitchBackPm.navAttr === 'hidden',
      `Switching back to pm + session switch must re-hide TurnNavigator: ${JSON.stringify(result.afterSwitchBackPm)}`
    );
    assert(
      result.afterUnmountCleanup.slotAttr === null &&
        result.afterUnmountCleanup.navAttr === null &&
        result.afterUnmountCleanup.slotAriaHidden === null &&
        result.afterUnmountCleanup.navAriaHidden === null &&
        result.afterUnmountCleanup.deskStillVisible &&
        result.afterUnmountCleanup.nativeStillVisible,
      `Unmount cleanup must clear attributes without leaving global suppression: ${JSON.stringify(result.afterUnmountCleanup)}`
    );
    assert(
      result.afterRemount.slotDisplay === 'none' &&
        result.afterRemount.navDisplay === 'none' &&
        result.afterRemount.navWidth === 0 &&
        result.afterRemount.minimapVisible,
      `Remount after workbench close/reopen must hide left TurnNavigator and keep right minimap: ${JSON.stringify(result.afterRemount)}`
    );
    console.log('[PASS] Streaming, role-switch restoration, session switch, unmount cleanup & remount passed.');
    console.log('\n[PASS] All PM native TurnNavigator regression checks passed!');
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
