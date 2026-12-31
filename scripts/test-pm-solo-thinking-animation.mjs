import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function createMockReact() {
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let memoCursor = 0;
  let effectCursor = 0;

  return {
    Fragment: Symbol.for('react.fragment'),
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      memoCursor = 0;
      effectCursor = 0;
    },
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children };
    },
    useState(initial) {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next;
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx];
    },
    useMemo(factory, deps) {
      const idx = memoCursor++;
      const prev = memos[idx];
      if (
        prev &&
        Array.isArray(deps) &&
        Array.isArray(prev.deps) &&
        deps.length === prev.deps.length &&
        deps.every((d, i) => Object.is(d, prev.deps[i]))
      ) {
        return prev.value;
      }
      const value = factory();
      memos[idx] = { deps, value };
      return value;
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(fn, deps) {
      const idx = effectCursor++;
      const prev = effects[idx];
      const changed =
        !prev ||
        !Array.isArray(deps) ||
        !Array.isArray(prev.deps) ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        effects[idx] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
    flushEffects() {
      for (const eff of effects) {
        if (!eff || !eff.pending) continue;
        eff.pending = false;
        if (typeof eff.cleanup === 'function') eff.cleanup();
        eff.cleanup = eff.fn();
      }
    },
    unmount() {
      for (const eff of effects) {
        if (typeof eff?.cleanup === 'function') eff.cleanup();
      }
    },
    refs
  };
}

function createRecordingCanvas(frameRecords) {
  let currentFrame = [];
  const ctx2d = {
    imageSmoothingEnabled: true,
    fillStyle: '#000',
    strokeStyle: '#000',
    globalAlpha: 1,
    lineWidth: 1,
    font: '',
    textBaseline: 'alphabetic',
    textAlign: 'left',
    save() {},
    restore() {},
    setTransform() {},
    scale() {},
    drawImage() {
      currentFrame = [];
      frameRecords.push(currentFrame);
    },
    fillRect(x, y, w, h) {
      currentFrame.push({ x, y, w, h, color: String(this.fillStyle) });
    },
    strokeRect() {},
    fillText() {},
    measureText(t) {
      return { width: String(t).length * 6 };
    }
  };
  return {
    width: 0,
    height: 0,
    style: { width: '', height: '', cursor: 'default' },
    getContext() {
      return ctx2d;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 640, height: 480 };
    }
  };
}

function extractText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join(' ');
  if (typeof node === 'object') {
    const childText = Array.isArray(node.children) ? node.children.map(extractText).join(' ') : '';
    const propChildText = node.props?.children ? extractText(node.props.children) : '';
    return `${childText} ${propChildText}`.trim();
  }
  return '';
}

function findCanvasElement(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findCanvasElement(item);
      if (found) return found;
    }
    return null;
  }
  if (node.type === 'canvas') return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findCanvasElement(child);
      if (found) return found;
    }
  }
  return null;
}

async function testContractAndDelta() {
  const indexMod = await import(pathToFileURL(path.join(ROOT, 'dist/index.js')).href);
  const baseLeader = {
    id: 'pm-a',
    name: 'AlphaProject',
    short: 'Alpha',
    accent: '#5b8def',
    quickQa: null
  };
  const runningLeader = { ...baseLeader, pmRunning: true };
  indexMod.assertValidContract(indexMod.PmLeaderSchema, baseLeader, 'baseLeader');
  indexMod.assertValidContract(indexMod.PmLeaderSchema, runningLeader, 'runningLeader');

  const prefs = {
    concurrency: 'worktree',
    autoMerge: 'ask',
    archivePolicy: 'rounds',
    pmRollover: 'day_and_ctx',
    pmToolPolicy: {
      allowShell: false,
      allowWrite: false,
      allowSubagent: true,
      allowMcp: true,
      allowWebSearch: false
    },
    taskModel: { mode: 'inherit' }
  };

  const snapIdle = {
    revision: 1,
    hostInstanceId: 'host-1',
    dshVersion: '0.4.0',
    globalPreferences: prefs,
    leaders: [baseLeader, { id: 'pm-b', name: 'BetaProject', short: 'Beta', accent: '#a78bfa', quickQa: null }],
    tasks: [],
    unboundArchives: []
  };
  const snapRunning = {
    ...snapIdle,
    revision: 2,
    leaders: [runningLeader, snapIdle.leaders[1]]
  };

  const deltaStart = indexMod.computeStudioSnapshotDelta(snapIdle, snapRunning);
  assert(deltaStart && deltaStart.leaderPatches?.['pm-a']?.pmRunning === true, 'Expected SSE delta patch pmRunning=true for pm-a');
  assert(!deltaStart.leaderPatches?.['pm-b'], 'Expected idle pm-b to be untouched in SSE delta');
  const mergedRunning = indexMod.applyStudioSnapshotDelta(snapIdle, deltaStart);
  assert(mergedRunning?.leaders[0]?.pmRunning === true, 'Expected merged snapshot pm-a.pmRunning=true');
  assert(mergedRunning?.leaders[1]?.pmRunning === undefined, 'Expected merged snapshot pm-b.pmRunning=undefined');

  const snapBackToIdle = { ...snapIdle, revision: 3 };
  const deltaStop = indexMod.computeStudioSnapshotDelta(snapRunning, snapBackToIdle);
  assert(
    deltaStop?.leaderRemovedFields?.['pm-a']?.includes('pmRunning'),
    'Expected SSE delta to remove pmRunning when PM returns to idle'
  );
  const mergedIdle = indexMod.applyStudioSnapshotDelta(mergedRunning, deltaStop);
  assert(mergedIdle?.leaders[0]?.pmRunning === undefined, 'Expected pmRunning cleared after idle delta');
  console.log('[PASS] Contract validation and SSE pmRunning delta roundtrip verified.');
}

async function testResolveLeaderPmRunning() {
  const selMod = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/session-selectors.js')).href
  );
  const { resolveLeaderPmRunning } = selMod;

  assert(
    resolveLeaderPmRunning(
      { pmSessionId: 'pm-s1' },
      { byId: { 'pm-s1': { running: true, pending: false, unread: false, failed: false } } },
      { phase: 'ready', byId: {} }
    ) === true,
    'Client statusSnap running=true must report PM running'
  );
  assert(
    resolveLeaderPmRunning(
      { pmSessionId: 'pm-s1', pmRunning: true },
      { byId: { 'pm-s1': { running: true, pending: true, unread: false, failed: false } } },
      { phase: 'ready', byId: {} }
    ) === false,
    'Pending confirmation state must suppress PM thinking bounce'
  );
  assert(
    resolveLeaderPmRunning(
      { pmSessionId: 'pm-s2', pmRunning: true },
      { byId: {} },
      { phase: 'ready', byId: {} }
    ) === true,
    'Background project PM with Host SSE pmRunning=true must report PM running even without client statusSnap'
  );
  assert(
    resolveLeaderPmRunning(
      { pmSessionId: 'pm-s2' },
      { byId: { 'pm-s2': { running: false, pending: false, unread: false, failed: false } } },
      { phase: 'ready', byId: { 'pm-s2': { displayTitle: 'PM', running: true, blank: false } } }
    ) === false,
    'Explicit statusSnap running=false with no Host pmRunning must stay idle'
  );
  assert(
    resolveLeaderPmRunning(
      { pmSessionId: 'pm-s3' },
      { byId: {} },
      { phase: 'ready', byId: { 'pm-s3': { displayTitle: 'PM', running: true, blank: false } } }
    ) === true,
    'Fallback to sessions.byId.running when statusSnap and leader.pmRunning are absent'
  );
  assert(
    resolveLeaderPmRunning({ pmSessionId: 'pm-s3' }, { byId: {} }, { phase: 'ready', byId: {} }) === false,
    'Idle PM with no active signals must return false'
  );
  console.log('[PASS] resolveLeaderPmRunning signal fusion verified.');
}

async function testCanvasSoloPmBounce() {
  const mod = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/components/PixelStudioCanvas.js')).href
  );

  let nowMs = 1000;
  let nextTimerId = 1;
  let nextRafId = 1;
  const timers = new Map();
  const rafs = new Map();
  const frameRecords = [];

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

  const mainCanvas = createRecordingCanvas(frameRecords);
  const scroller = { clientWidth: 640, clientHeight: 480 };

  globalThis.window = { devicePixelRatio: 1, innerWidth: 1280, innerHeight: 800 };
  globalThis.document = {
    hidden: false,
    createElement(tag) {
      if (tag === 'canvas') return createRecordingCanvas([]);
      return {};
    },
    addEventListener() {},
    removeEventListener() {}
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
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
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

  const getBodyY = (frame, shirtColor) => {
    const hit = frame.find((r) => r.color === shirtColor && r.w === 7 && r.h === 5);
    assert(hit, `Expected seated character torso rect for shirt=${shirtColor}`);
    return hit.y;
  };

  try {
    const React = createMockReact();
    const PixelStudioCanvas = mod.createPixelStudioCanvas(React);
    const SHIRT_A = '#3b82f6';
    const SHIRT_B = '#a855f7';
    const WORKER_SHIRT = '#394158';
    const selectedTargets = [];

    const makeProps = (leaders, tasks) => ({
      leaders,
      tasks,
      activeTarget: { type: 'leader', pmId: 'pm-a' },
      pixelScale: 1.75,
      showWorkbench: true,
      onScaleChange: () => {},
      onToggleWorkbench: () => {},
      onSelectTarget: (target) => selectedTargets.push(target),
      onOpenNativeSession: () => {}
    });

    const renderWith = (props) => {
      React.beginRender();
      const tree = PixelStudioCanvas(props);
      if (!React.refs[0].current) React.refs[0].current = scroller;
      if (!React.refs[1].current) React.refs[1].current = mainCanvas;
      React.flushEffects();
      return tree;
    };

    // Baseline: both PMs idle -> capture resting torso y coordinates
    const leaderAIdle = {
      id: 'pm-a',
      name: 'AlphaProject',
      short: 'Alpha',
      accent: '#5b8def',
      shirt: SHIRT_A,
      quickQa: null
    };
    const leaderBIdle = {
      id: 'pm-b',
      name: 'BetaProject',
      short: 'Beta',
      accent: '#a78bfa',
      shirt: SHIRT_B,
      quickQa: null
    };

    renderWith(makeProps([leaderAIdle, leaderBIdle], []));
    advanceTime(1000);
    assert(frameRecords.length >= 6, `Expected >=6 frames drawn, got ${frameRecords.length}`);
    const baseYA = getBodyY(frameRecords[0], SHIRT_A);
    const baseYB = getBodyY(frameRecords[0], SHIRT_B);
    for (const fr of frameRecords) {
      assert(getBodyY(fr, SHIRT_A) === baseYA, 'Idle PM A must remain completely stationary');
      assert(getBodyY(fr, SHIRT_B) === baseYB, 'Idle PM B must remain completely stationary');
    }

    // Scenario A: Only PM A is thinking/streaming (no workers, no QA); PM B stays idle
    frameRecords.length = 0;
    const leaderASoloThinking = { ...leaderAIdle, pmRunning: true };
    const treeThinking = renderWith(makeProps([leaderASoloThinking, leaderBIdle], []));
    advanceTime(1200);
    assert(frameRecords.length >= 8, `Expected >=8 frames during solo PM thinking, got ${frameRecords.length}`);
    const offsetsA = new Set(frameRecords.map((fr) => getBodyY(fr, SHIRT_A) - baseYA));
    const offsetsB = new Set(frameRecords.map((fr) => getBodyY(fr, SHIRT_B) - baseYB));
    assert(
      offsetsA.has(0) && offsetsA.has(-1) && offsetsA.has(-2),
      `Expected solo thinking PM A to actively bounce across [0, -1, -2], got ${JSON.stringify([...offsetsA])}`
    );
    assert(
      offsetsB.size === 1 && offsetsB.has(0),
      `Expected idle PM B to stay completely stationary while PM A thinks, got ${JSON.stringify([...offsetsB])}`
    );

    // Scenario E (Hover card): hovering solo-thinking PM A should show "思考中", not "当前空闲"
    const canvasEl = findCanvasElement(treeThinking);
    assert(canvasEl && typeof canvasEl.props.onMouseMove === 'function', 'Expected canvas mouseMove handler');
    const leaderAHit = React.refs[2].current.find((hb) => hb.type === 'leader' && hb.pmId === 'pm-a');
    assert(leaderAHit, 'Expected leader hitbox for pm-a');
    const mapSize = React.refs[4].current;
    const clientX = ((leaderAHit.x + leaderAHit.w / 2) / mapSize.w) * 640;
    const clientY = ((leaderAHit.y + leaderAHit.h / 2) / mapSize.h) * 480;
    canvasEl.props.onMouseMove({ clientX, clientY });
    const hoveredThinkingTree = renderWith(makeProps([leaderASoloThinking, leaderBIdle], []));
    const hoverThinkingText = extractText(hoveredThinkingTree);
    assert(
      hoverThinkingText.includes('思考中') && !hoverThinkingText.includes('当前空闲'),
      `Expected solo thinking PM hover card to show 思考中, got: ${hoverThinkingText}`
    );

    // Scenario B: PM A finishes output and returns to idle -> must stop bouncing immediately
    frameRecords.length = 0;
    const hoveredIdleTree = renderWith(makeProps([leaderAIdle, leaderBIdle], []));
    const hoverIdleText = extractText(hoveredIdleTree);
    assert(
      hoverIdleText.includes('空闲'),
      `Expected idle PM hover card to return to 空闲, got: ${hoverIdleText}`
    );
    advanceTime(1000);
    const idleAfterOffsetsA = new Set(frameRecords.map((fr) => getBodyY(fr, SHIRT_A) - baseYA));
    assert(
      idleAfterOffsetsA.size === 1 && idleAfterOffsetsA.has(0),
      `PM A must stop bouncing once idle, got offsets ${JSON.stringify([...idleAfterOffsetsA])}`
    );

    // Scenario C: PM A has a running worker desk (and pmRunning=true) -> keeps existing working bob [0, +1], worker animates, click interaction intact
    frameRecords.length = 0;
    const runningTask = {
      id: 'task-1',
      pmId: 'pm-a',
      status: 'running',
      subagents: 0,
      title: '实现画布优化',
      progress: '进行中',
      logs: []
    };
    const treeWithWorker = renderWith(makeProps([leaderASoloThinking, leaderBIdle], [runningTask]));
    advanceTime(1200);
    const offsetsAWithWorker = new Set(frameRecords.map((fr) => getBodyY(fr, SHIRT_A) - baseYA));
    assert(
      offsetsAWithWorker.has(0) && offsetsAWithWorker.has(1) && !offsetsAWithWorker.has(-2),
      `Expected PM A with running worker to keep standard working bob [0, 1], got ${JSON.stringify([...offsetsAWithWorker])}`
    );
    const workerYs = new Set(frameRecords.map((fr) => getBodyY(fr, WORKER_SHIRT)));
    assert(workerYs.size === 2, `Expected running worker to animate across 2 y positions, got ${JSON.stringify([...workerYs])}`);

    // Click interaction check on both worker and leader
    const canvasWithWorker = findCanvasElement(treeWithWorker);
    const taskHit = React.refs[2].current.find((hb) => hb.type === 'task' && hb.id === 'task-1');
    assert(taskHit, 'Expected task hitbox for task-1');
    canvasWithWorker.props.onClick({
      clientX: ((taskHit.x + taskHit.w / 2) / React.refs[4].current.w) * 640,
      clientY: ((taskHit.y + taskHit.h / 2) / React.refs[4].current.h) * 480
    });
    canvasWithWorker.props.onClick({ clientX, clientY });
    assert(
      selectedTargets.some((t) => t.type === 'task' && t.taskId === 'task-1') &&
        selectedTargets.some((t) => t.type === 'leader' && t.pmId === 'pm-a'),
      `Expected click interactions for task and leader to remain intact, got ${JSON.stringify(selectedTargets)}`
    );

    // Scenario D: PM A has a running standing QuickQa (no worker desks) -> keeps standard working bob [0, +1]
    frameRecords.length = 0;
    const leaderAWithRunningQa = {
      ...leaderASoloThinking,
      quickQas: [
        {
          sessionId: 'qa-1',
          title: '调研画布渲染',
          status: 'running',
          logs: []
        }
      ]
    };
    renderWith(makeProps([leaderAWithRunningQa, leaderBIdle], []));
    advanceTime(1200);
    const offsetsAWithQa = new Set(frameRecords.map((fr) => getBodyY(fr, SHIRT_A) - baseYA));
    assert(
      offsetsAWithQa.has(0) && offsetsAWithQa.has(1) && !offsetsAWithQa.has(-2),
      `Expected PM A with running QuickQa to keep standard working bob [0, 1], got ${JSON.stringify([...offsetsAWithQa])}`
    );

    React.unmount();
    console.log(
      '[PASS] PixelStudioCanvas solo PM bounce, idle stop, multi-project isolation, worker/QA compatibility & click interaction verified.'
    );
  } finally {
    Object.assign(globalThis, origGlobals);
  }
}

await testContractAndDelta();
await testResolveLeaderPmRunning();
await testCanvasSoloPmBounce();
