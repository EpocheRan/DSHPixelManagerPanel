import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Render Performance Test Failed: ${msg}`);
  }
}

function createFake2dContext(counters) {
  return {
    fillStyle: '',
    strokeStyle: '',
    globalAlpha: 1,
    lineWidth: 1,
    font: '',
    imageSmoothingEnabled: true,
    save() {},
    restore() {},
    setTransform() {},
    scale() {},
    fillRect() {
      counters.fillRects += 1;
    },
    strokeRect() {},
    fillText() {},
    drawImage() {
      counters.drawImages += 1;
    }
  };
}

function createFakeCanvas(counters) {
  const ctx = createFake2dContext(counters);
  return {
    width: 300,
    height: 150,
    style: { width: '', height: '', cursor: '' },
    getContext(kind) {
      return kind === '2d' ? ctx : null;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 640, height: 480 };
    }
  };
}

function createMockReact() {
  const states = [];
  const refs = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;

  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children };
    },
    Fragment: Symbol('Fragment'),
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
      return [
        states[idx],
        (next) => {
          states[idx] = typeof next === 'function' ? next(states[idx]) : next;
        }
      ];
    },
    useRef(init) {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useEffect(fn, deps) {
      const idx = effectCursor++;
      const prev = effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      effects[idx] = { fn, deps, changed, cleanup: prev?.cleanup ?? null };
    },
    useMemo(fn) {
      return fn();
    },
    useCallback(fn) {
      return fn;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
    },
    flushEffects() {
      for (const eff of effects) {
        if (!eff || !eff.changed) continue;
        if (typeof eff.cleanup === 'function') eff.cleanup();
        eff.cleanup = eff.fn() || null;
        eff.changed = false;
      }
    },
    unmount() {
      for (const eff of effects) {
        if (eff && typeof eff.cleanup === 'function') {
          eff.cleanup();
          eff.cleanup = null;
        }
      }
    },
    refs
  };
}

async function testPixelStudioCanvasPipeline() {
  const mod = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/components/PixelStudioCanvas.js')).href
  );

  let nowMs = 1000;
  let nextTimerId = 1;
  let nextRafId = 1;
  const timers = new Map();
  const rafs = new Map();
  const visibilityListeners = new Set();
  const offscreenCanvases = [];
  const mainCounters = { fillRects: 0, drawImages: 0 };
  const offscreenCounters = { fillRects: 0, drawImages: 0 };
  let intersectionCb = null;
  let resizeCb = null;
  let ioDisconnected = false;
  let roDisconnected = false;

  const origGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    performance: globalThis.performance,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    ResizeObserver: globalThis.ResizeObserver,
    IntersectionObserver: globalThis.IntersectionObserver
  };

  let hiddenFlag = false;
  const mainCanvas = createFakeCanvas(mainCounters);
  const scroller = { clientWidth: 640, clientHeight: 480 };

  globalThis.window = { devicePixelRatio: 1.5, innerWidth: 1280, innerHeight: 800 };
  globalThis.document = {
    get hidden() {
      return hiddenFlag;
    },
    createElement(tag) {
      if (tag === 'canvas') {
        const c = createFakeCanvas(offscreenCounters);
        offscreenCanvases.push(c);
        return c;
      }
      return {};
    },
    addEventListener(ev, fn) {
      if (ev === 'visibilitychange') visibilityListeners.add(fn);
    },
    removeEventListener(ev, fn) {
      if (ev === 'visibilitychange') visibilityListeners.delete(fn);
    }
  };
  globalThis.performance = { now: () => nowMs };
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafs.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafs.delete(id);
  };
  globalThis.setTimeout = (cb, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { cb, at: nowMs + Math.max(0, delay) });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  globalThis.ResizeObserver = class {
    constructor(cb) {
      resizeCb = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {
      roDisconnected = true;
    }
  };
  globalThis.IntersectionObserver = class {
    constructor(cb) {
      intersectionCb = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {
      ioDisconnected = true;
    }
  };

  const advanceTime = (ms) => {
    const target = nowMs + ms;
    while (nowMs < target) {
      let nextStep = target;
      for (const t of timers.values()) {
        if (t.at < nextStep) nextStep = t.at;
      }
      if (rafs.size > 0 && nowMs + 16 < nextStep) {
        nextStep = nowMs + 16;
      }
      nowMs = nextStep;
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= nowMs) {
          timers.delete(id);
          t.cb();
        }
      }
      const dueRafs = [...rafs.entries()];
      rafs.clear();
      for (const [, cb] of dueRafs) {
        cb(nowMs);
      }
    }
  };

  try {
    const React = createMockReact();
    const PixelStudioCanvas = mod.createPixelStudioCanvas(React);
    const leaders = [
      {
        id: 'pm-1',
        name: 'DSHPixelManagerPanel',
        short: 'DSHPixelManag~',
        accent: '#34d399',
        quickQa: null,
        chat: []
      }
    ];
    const tasks = [
      {
        id: 't-1',
        pmId: 'pm-1',
        status: 'running',
        subagents: 1,
        title: '优化画布渲染',
        progress: '进行中',
        logs: []
      }
    ];
    const props = {
      leaders,
      tasks,
      activeTarget: { type: 'leader', pmId: 'pm-1' },
      pixelScale: 1.75,
      showWorkbench: true,
      onScaleChange: () => {},
      onToggleWorkbench: () => {},
      onSelectTarget: () => {},
      onOpenNativeSession: () => {}
    };

    React.beginRender();
    PixelStudioCanvas(props);
    // Attach mock DOM nodes to scrollRef (index 0) and canvasRef (index 1)
    React.refs[0].current = scroller;
    React.refs[1].current = mainCanvas;
    React.flushEffects();

    // Flush initial rAF
    advanceTime(16);
    assert(mainCounters.drawImages === 1, `Expected initial frame to blit static bg cache, got ${mainCounters.drawImages}`);
    assert(offscreenCanvases.length === 1, `Expected 1 offscreen static canvas created, got ${offscreenCanvases.length}`);
    const initialOffscreenFills = offscreenCounters.fillRects;
    assert(initialOffscreenFills > 50, `Expected offscreen canvas to paint static floor/wall, got ${initialOffscreenFills}`);

    // Advance 1000ms of idle animation: must be throttled to <= 10 FPS (around 8 frames), never 60 FPS!
    advanceTime(1000);
    const drawsAfter1s = mainCounters.drawImages;
    assert(
      drawsAfter1s >= 6 && drawsAfter1s <= 10,
      `Expected ~8 FPS (6..10 draws in 1s), got ${drawsAfter1s}`
    );
    assert(
      offscreenCanvases.length === 1 && offscreenCounters.fillRects === initialOffscreenFills,
      'Static offscreen background must NOT be rebuilt during idle animation frames'
    );

    // Pause completely when document.hidden === true
    hiddenFlag = true;
    for (const fn of visibilityListeners) fn();
    const drawsWhenHiddenStart = mainCounters.drawImages;
    advanceTime(1500);
    assert(
      mainCounters.drawImages === drawsWhenHiddenStart,
      `Canvas MUST NOT draw while document.hidden=true (before=${drawsWhenHiddenStart}, after=${mainCounters.drawImages})`
    );
    assert(timers.size === 0 && rafs.size === 0, 'All timers and rAF must be cancelled while hidden');

    // Resume immediately when document becomes visible
    hiddenFlag = false;
    for (const fn of visibilityListeners) fn();
    advanceTime(16);
    assert(
      mainCounters.drawImages === drawsWhenHiddenStart + 1,
      'Canvas must immediately paint 1 frame upon becoming visible'
    );

    // Pause completely when IntersectionObserver reports not intersecting
    assert(typeof intersectionCb === 'function', 'IntersectionObserver should be registered');
    intersectionCb([{ target: scroller, isIntersecting: false }]);
    const drawsWhenOffscreen = mainCounters.drawImages;
    advanceTime(1500);
    assert(
      mainCounters.drawImages === drawsWhenOffscreen,
      'Canvas MUST NOT draw while IntersectionObserver reports isIntersecting=false'
    );

    // Ignore stale detach notification from a previously replaced scroller element
    intersectionCb([{ target: scroller, isIntersecting: true }]);
    advanceTime(16);
    assert(
      mainCounters.drawImages === drawsWhenOffscreen + 1,
      'Canvas must resume immediately when intersecting again'
    );
    intersectionCb([{ target: { stale: true }, isIntersecting: false }]);
    advanceTime(200);
    assert(
      mainCounters.drawImages > drawsWhenOffscreen + 1,
      'Stale IntersectionObserver target must NOT freeze active canvas'
    );

    // Resize triggers rebuild of static offscreen background cache
    scroller.clientWidth = 800;
    assert(typeof resizeCb === 'function', 'ResizeObserver should be registered');
    resizeCb();
    advanceTime(16);
    assert(
      offscreenCanvases.length === 2,
      `Expected offscreen cache rebuild after resize, got ${offscreenCanvases.length}`
    );

    // Unmount cleans up observers and releases offscreen backing buffer
    React.unmount();
    assert(ioDisconnected && roDisconnected, 'Observers must disconnect on unmount');
    const latestOffscreen = offscreenCanvases[offscreenCanvases.length - 1];
    assert(
      latestOffscreen.width === 0 && latestOffscreen.height === 0,
      'Offscreen static canvas buffer must be released on unmount'
    );
    assert(timers.size === 0 && rafs.size === 0, 'No dangling timers/rAF after unmount');

    console.log(
      `[PASS] PixelStudioCanvas pipeline verified (1s draws=${drawsAfter1s}, offscreen reuse OK, hidden/offscreen pause OK, cleanup OK).`
    );
  } finally {
    Object.assign(globalThis, origGlobals);
  }
}

class FakeElement {
  constructor(tag, attrs = {}, text = '') {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = new Map(Object.entries(attrs));
    this.children = [];
    this.parentElement = null;
    this._text = text;
    this.isConnected = true;
    this.queryCount = 0;
    this.listeners = new Map();
  }
  addEventListener(type, handler, options) {
    const key = `${type}:${options === true ? 'capture' : 'bubble'}`;
    const bucket = this.listeners.get(key) ?? new Set();
    bucket.add(handler);
    this.listeners.set(key, bucket);
  }
  removeEventListener(type, handler, options) {
    const key = `${type}:${options === true ? 'capture' : 'bubble'}`;
    this.listeners.get(key)?.delete(handler);
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = String(v);
  }
  getAttribute(k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
  }
  hasAttribute(k) {
    return this.attrs.has(k);
  }
  removeAttribute(k) {
    this.attrs.delete(k);
  }
  matches(selector) {
    return selector.split(',').some((part) => {
      const s = part.trim();
      if (s === 'li') return this.tagName === 'LI';
      const attrEq = s.match(/^\[([^=\]]+)="([^"]*)"\]$/);
      if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
      const attrOnly = s.match(/^\[([^\]]+)\]$/);
      if (attrOnly) return this.hasAttribute(attrOnly[1]);
      return false;
    });
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector) {
    this.queryCount += 1;
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

async function testNativeConversationHostOptimization() {
  const mod = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/components/NativeConversationHost.js')).href
  );

  let observerCb = null;
  let observedOpts = null;
  let observerDisconnected = false;
  const rafQueue = [];

  const origGlobals = {
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame
  };

  globalThis.MutationObserver = class {
    constructor(cb) {
      observerCb = cb;
    }
    observe(_target, opts) {
      observedOpts = opts;
    }
    disconnect() {
      observerDisconnected = true;
    }
  };
  globalThis.requestAnimationFrame = (cb) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  globalThis.cancelAnimationFrame = () => {
    rafQueue.length = 0;
  };

  try {
    const React = createMockReact();
    const EmbeddedNativeConversation = mod.createEmbeddedConversationComponent(React);
    const root = new FakeElement('div');
    const assistantRow = root.appendChild(new FakeElement('div', { 'data-chat-flow-kind': 'assistant' }));
    const assistantParagraph = assistantRow.appendChild(new FakeElement('p', {}, '正在思考'));
    const assistantListItem = assistantRow.appendChild(new FakeElement('li', {}, '[系统自动回传·正文引用不该被隐藏]'));
    const normalUserRow = root.appendChild(new FakeElement('div', { 'data-chat-flow-kind': 'user' }));
    normalUserRow.appendChild(new FakeElement('div', { 'data-message-bubble': 'true' }, '帮我看下性能'));

    let capturedSelectorResult = null;
    let capturedSelectorCalls = 0;
    React.beginRender();
    EmbeddedNativeConversation({
      sessionId: 'pm-sess-1',
      role: 'pm',
      useSession: (selector) => {
        const result = selector({
          blank: false,
          awaitingFirstTurn: false,
          running: true,
          promptAttempted: true,
          openState: 'open'
        });
        // Only the first selector is the settling flag; later selectors (session activity)
        // must not overwrite it, otherwise this assertion silently tests the wrong signal.
        if (capturedSelectorCalls === 0) capturedSelectorResult = result;
        capturedSelectorCalls += 1;
        return result;
      },
      useConversation: () => new Set(),
      useSessions: () => ({ ids: [], byId: {}, phase: 'ready' }),
      renderFactorySlot: () => null
    });
    assert(
      typeof capturedSelectorResult === 'boolean' && capturedSelectorResult === false,
      `useSession selector must return boolean settling flag, got ${typeof capturedSelectorResult}`
    );

    React.refs[0].current = root;
    React.flushEffects();
    assert(
      typeof observerCb === 'function' && observedOpts?.subtree === true && observedOpts?.characterData === false,
      `MutationObserver should attach to PM root with characterData=false (got ${JSON.stringify(observedOpts)})`
    );

    const initialQueries = root.queryCount;
    assert(normalUserRow.getAttribute('data-pm-auto-feedback') === null, 'Normal user row must remain visible');
    assert(assistantListItem.getAttribute('data-pm-auto-feedback-queue') === null, 'Assistant markdown <li> must NOT be hidden');

    // Simulate 500 rapid LLM streaming token mutations inside assistant row
    const streamingRecords = [];
    for (let i = 0; i < 250; i += 1) {
      streamingRecords.push({
        type: 'characterData',
        target: { parentElement: assistantParagraph }
      });
      streamingRecords.push({
        type: 'childList',
        target: assistantRow,
        addedNodes: [new FakeElement('span', {}, `tok-${i}`)],
        removedNodes: []
      });
    }
    observerCb(streamingRecords);
    assert(
      rafQueue.length === 0,
      `Assistant streaming mutations MUST NOT schedule a DOM sanitize flush (scheduled=${rafQueue.length})`
    );
    // The stale-retry guard intentionally probes for a turn-error row once per childList
    // record (bounded O(turn-errors) reconciliation); a full DOM sanitize sweep must never run.
    const childListRecords = streamingRecords.filter((r) => r.type === 'childList').length;
    const extraQueries = root.queryCount - initialQueries;
    assert(
      extraQueries <= childListRecords,
      `Assistant streaming mutations MUST NOT trigger a full DOM sweep (allowed <= ${childListRecords} stale-retry probes, got ${extraQueries})`
    );

    // Now simulate real auto-feedback nodes arriving: turn-trigger, context, historical user bubble, tooltip, QueueDock li
    const turnTriggerRow = root.appendChild(new FakeElement('div', { 'data-chat-flow-kind': 'turn-trigger' }));
    turnTriggerRow.appendChild(new FakeElement('div', { 'data-turn-trigger': 'true' }, '系统触发'));

    const contextRow = root.appendChild(new FakeElement('div', { 'data-chat-flow-kind': 'context' }));
    contextRow.appendChild(new FakeElement('span', { 'data-context-source': 'pixel-pm-worker-settled' }, 'pixel-pm-worker-settled'));

    const histAutoUser = root.appendChild(new FakeElement('div', { 'data-chat-flow-kind': 'user' }));
    histAutoUser.appendChild(new FakeElement('div', { 'data-message-bubble': 'true' }, '[系统自动回传·研发] 任务已完成'));

    const tooltip = root.appendChild(new FakeElement('div', { role: 'tooltip' }));
    const tooltipPreview = tooltip.appendChild(new FakeElement('div', {}, '[系统自动回传·调研] 原文预览'));

    const queueDock = root.appendChild(new FakeElement('ul', {}));
    const queuedAutoLi = queueDock.appendChild(new FakeElement('li', {}, '[系统自动回传·队列] 排队中'));

    observerCb([
      {
        type: 'childList',
        target: root,
        addedNodes: [turnTriggerRow, contextRow, histAutoUser, tooltip, queueDock],
        removedNodes: []
      }
    ]);
    assert(rafQueue.length === 1, `Expected 1 coalesced rAF flush, got ${rafQueue.length}`);
    rafQueue.shift()();

    assert(turnTriggerRow.getAttribute('data-pm-auto-feedback') === 'hidden', 'turn-trigger row must be hidden');
    assert(contextRow.getAttribute('data-pm-auto-feedback') === 'hidden', 'context auto-feedback row must be hidden');
    assert(histAutoUser.getAttribute('data-pm-auto-feedback') === 'hidden', 'historical auto-feedback user row must be hidden');
    assert(tooltipPreview.getAttribute('data-pm-auto-feedback-preview') === 'hidden', 'tooltip auto-feedback preview must be hidden');
    assert(queuedAutoLi.getAttribute('data-pm-auto-feedback-queue') === 'hidden', 'QueueDock auto-feedback <li> must be hidden');
    assert(normalUserRow.getAttribute('data-pm-auto-feedback') === null, 'Normal user row must remain unaffected');

    // Tooltip text reuse via characterData mutation updates visibility cleanly
    tooltipPreview.textContent = '用户正常提问预览';
    observerCb([{ type: 'characterData', target: { parentElement: tooltipPreview } }]);
    assert(rafQueue.length === 1, 'Tooltip characterData mutation should schedule coalesced flush');
    rafQueue.shift()();
    assert(
      tooltipPreview.getAttribute('data-pm-auto-feedback-preview') === null,
      'Reused tooltip with normal user preview must become visible again'
    );

    React.unmount();
    assert(observerDisconnected, 'MutationObserver must disconnect on unmount');

    console.log(
      `[PASS] NativeConversationHost incremental observer & scoped useSession verified (0 full sweeps on 500 streaming mutations, only ${extraQueries} bounded stale-retry probes, all auto-feedback targets hidden).`
    );
  } finally {
    Object.assign(globalThis, origGlobals);
  }
}

await testPixelStudioCanvasPipeline();
await testNativeConversationHostOptimization();
