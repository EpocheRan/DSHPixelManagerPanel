import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
  return null;
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Worktree Palette Test Failed: ${msg}`);
  }
}

function hexToRgb(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  assert(Boolean(m), `Invalid hex color: ${hex}`);
  return {
    r: parseInt(m[1], 16),
    g: parseInt(m[2], 16),
    b: parseInt(m[3], 16)
  };
}

function rgbToHsl({ r, g, b }) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l: l * 100 };
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: h * 60, s: s * 100, l: l * 100 };
}

function relativeLuminance({ r, g, b }) {
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(a, b) {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function compositeOver(fg, bg, alpha) {
  const inv = 1 - alpha;
  return {
    r: fg.r * alpha + bg.r * inv,
    g: fg.g * alpha + bg.g * inv,
    b: fg.b * alpha + bg.b * inv
  };
}

function rgbDistance(a, b) {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function fnv1a32(input) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function makeTask(id, pmId, branch, opts = {}) {
  return {
    id,
    pmId,
    sessionId: `sess-${id}`,
    status: opts.status ?? 'running',
    subagents: 0,
    title: opts.title ?? `Task ${id}`,
    progress: '执行中...',
    logs: [],
    ...(branch
      ? {
          worktree: {
            branch,
            path: `D:/repo/.agents/worktrees/${branch}`,
            changedFiles: opts.changedFiles ?? 2,
            conflicts: opts.conflicts ?? 0,
            testsPassed: true,
            waitingMerge: opts.waitingMerge ?? false
          }
        }
      : {})
  };
}

function createMockReact(initialStates = {}) {
  const states = [];
  const refs = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;

  return {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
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
      return { type, props: props ?? {}, children: flat };
    },
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] =
          idx in initialStates
            ? initialStates[idx]
            : typeof init === 'function'
              ? init()
              : init;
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
    refs,
    states
  };
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      findNodes(child, predicate, out);
    }
  }
  return out;
}

function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object' && Array.isArray(node.children)) {
    return node.children.map(collectText).join('');
  }
  return '';
}

function assertPaletteVisualQuality(pal, label) {
  const bodyRgb = hexToRgb(pal.body);
  const topRgb = hexToRgb(pal.top);
  const badgeRgb = hexToRgb(pal.badge);
  const bodyHsl = rgbToHsl(bodyRgb);
  const topHsl = rgbToHsl(topRgb);

  // Must stay low-saturation classy desk, clearly distinct from neutral empty desk & walnut wood
  assert(
    bodyHsl.s >= 22 && bodyHsl.s <= 58,
    `${label}: desk body saturation ${bodyHsl.s.toFixed(1)}% out of low-sat band`
  );
  assert(
    bodyHsl.l >= 14 && bodyHsl.l <= 35,
    `${label}: desk body lightness ${bodyHsl.l.toFixed(1)}% out of dark desk band`
  );
  assert(
    topHsl.l > bodyHsl.l + 5,
    `${label}: desk top lightness (${topHsl.l.toFixed(1)}%) must exceed body (${bodyHsl.l.toFixed(1)}%)`
  );

  // Must avoid walnut wood desk hue zone [18, 38] and maintain RGB separation from walnut & empty desk
  const inWalnutHue = bodyHsl.h >= 18 && bodyHsl.h <= 38;
  assert(!inWalnutHue, `${label}: desk body hue ${bodyHsl.h.toFixed(1)}deg overlaps walnut wood band`);

  const walnutBody = hexToRgb('#523f2e');
  const emptyBody = hexToRgb('#3a3442');
  assert(
    rgbDistance(bodyRgb, walnutBody) >= 18,
    `${label}: desk body ${pal.body} too close to walnut wood #523f2e`
  );
  assert(
    rgbDistance(bodyRgb, emptyBody) >= 18,
    `${label}: desk body ${pal.body} too close to empty desk #3a3442`
  );

  // Chip text badge must satisfy WCAG AA >= 4.5:1 on composited chip background & dark card surface
  const chipBg = compositeOver(bodyRgb, hexToRgb('#181822'), 0x88 / 255);
  const cardBg = hexToRgb('#1c1a24');
  const ratioChip = contrastRatio(badgeRgb, chipBg);
  const ratioCard = contrastRatio(badgeRgb, cardBg);
  assert(
    ratioChip >= 4.5,
    `${label}: chip badge ${pal.badge} contrast ${ratioChip.toFixed(2)}:1 < 4.5:1 on chip bg`
  );
  assert(
    ratioCard >= 4.5,
    `${label}: chip badge ${pal.badge} contrast ${ratioCard.toFixed(2)}:1 < 4.5:1 on dark card bg`
  );
}

async function runTests() {
  const paletteMod = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/worktree-palette.js')).href
  );
  const canvasMod = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/components/PixelStudioCanvas.js')).href
  );
  const drawerMod = await import(
    pathToFileURL(path.join(ROOT, 'dist/client/components/TaskDrawer.js')).href
  );

  const { buildWorktreePaletteMap, resolveWorktreePalette, getWorktreeChipPresentation } = paletteMod;

  // --- 1. >= 5 distinct branches (including real repo branches & forced hash collisions) ---
  const realBranches = [
    'pm/worktree-ejpzod',
    'pm/pm-37s9p9',
    'pm/pm-nblljq',
    'pm/provider-taskmodelpick-ataqyl',
    'pm/task-r4xxwy',
    'pm/workspaceregistry-arch-auwei4',
    'pm/worktree-6mkky5'
  ];
  const realTasks = realBranches.map((br, idx) =>
    makeTask(`t-real-${idx}`, 'pm-main', br, {
      status: idx === 0 ? 'done' : 'running',
      waitingMerge: idx === 0
    })
  );
  const realMap = buildWorktreePaletteMap(realTasks);
  const seenRealBodies = new Set();
  const seenRealBadges = new Set();
  for (const t of realTasks) {
    const pal = resolveWorktreePalette(realMap, t.pmId, t.worktree.branch);
    assert(!seenRealBodies.has(pal.body), `Duplicate body color ${pal.body} for ${t.worktree.branch}`);
    assert(!seenRealBadges.has(pal.badge), `Duplicate badge color ${pal.badge} for ${t.worktree.branch}`);
    seenRealBodies.add(pal.body);
    seenRealBadges.add(pal.badge);
    assertPaletteVisualQuality(pal, t.worktree.branch);
  }

  // Deliberately craft 8 branches that ALL hash to primary slot 0
  const collidingBranches = [];
  for (let i = 0; collidingBranches.length < 8 && i < 2000; i++) {
    const candidate = `pm/collide-${i}`;
    if (fnv1a32(`pm-main\u0000${candidate}`) % 12 === 0) {
      collidingBranches.push(candidate);
    }
  }
  assert(collidingBranches.length === 8, 'Could not find 8 colliding branches for slot 0');
  const collidingTasks = collidingBranches.map((br, i) => makeTask(`tc-${i}`, 'pm-main', br));
  const collidingMap = buildWorktreePaletteMap(collidingTasks);
  const collidingBodies = new Set(
    collidingTasks.map((t) => resolveWorktreePalette(collidingMap, t.pmId, t.worktree.branch).body)
  );
  const collidingBadges = new Set(
    collidingTasks.map((t) => resolveWorktreePalette(collidingMap, t.pmId, t.worktree.branch).badge)
  );
  assert(collidingBodies.size === 8, `Expected 8 unique bodies under hash collision, got ${collidingBodies.size}`);
  assert(collidingBadges.size === 8, `Expected 8 unique badges under hash collision, got ${collidingBadges.size}`);

  // Same branch name in two different projects -> distinct worktrees -> distinct colors
  const crossProjectTasks = [
    makeTask('xp-1', 'pm-alpha', 'feat/shared-name'),
    makeTask('xp-2', 'pm-beta', 'feat/shared-name')
  ];
  const crossProjectMap = buildWorktreePaletteMap(crossProjectTasks);
  const pAlpha = resolveWorktreePalette(crossProjectMap, 'pm-alpha', 'feat/shared-name');
  const pBeta = resolveWorktreePalette(crossProjectMap, 'pm-beta', 'feat/shared-name');
  assert(pAlpha.body !== pBeta.body, 'Distinct projects with same branch name must get distinct colors');

  // --- 2. Multiple sessions sharing the same Worktree stay identical ---
  const sharedWtTasks = [
    makeTask('sh-1', 'pm-main', 'pm/shared-branch', { status: 'running' }),
    makeTask('sh-2', 'pm-main', 'pm/shared-branch', { status: 'done', waitingMerge: true }),
    makeTask('sh-3', 'pm-main', 'pm/other-branch-a', { status: 'running' }),
    makeTask('sh-4', 'pm-main', 'pm/other-branch-b', { status: 'confirm' }),
    makeTask('sh-5', 'pm-main', 'pm/other-branch-c', { status: 'error' }),
    makeTask('sh-6', 'pm-main', 'pm/other-branch-d', { status: 'running' })
  ];
  const sharedMap = buildWorktreePaletteMap(sharedWtTasks);
  const sh1Pal = resolveWorktreePalette(sharedMap, 'pm-main', 'pm/shared-branch');
  const sh2Pal = resolveWorktreePalette(sharedMap, 'pm-main', 'pm/shared-branch');
  assert(
    sh1Pal.body === sh2Pal.body && sh1Pal.top === sh2Pal.top && sh1Pal.badge === sh2Pal.badge,
    'Two sessions on the same Worktree must share identical palette'
  );
  const uniqueSharedBodies = new Set(
    sharedWtTasks.map((t) => resolveWorktreePalette(sharedMap, t.pmId, t.worktree.branch).body)
  );
  assert(uniqueSharedBodies.size === 5, `Expected 5 distinct Worktree colors across 6 sessions, got ${uniqueSharedBodies.size}`);

  // --- 3. Overflow capacity expansion (16, 30, 60 distinct branches) ---
  for (const count of [16, 30, 60]) {
    const manyTasks = Array.from({ length: count }, (_, i) =>
      makeTask(`ov-${count}-${i}`, i % 2 === 0 ? 'pm-a' : 'pm-b', `pm/overflow-branch-${i}`)
    );
    const manyMap = buildWorktreePaletteMap(manyTasks);
    const bodies = new Set();
    const tops = new Set();
    const badges = new Set();
    for (const t of manyTasks) {
      const pal = resolveWorktreePalette(manyMap, t.pmId, t.worktree.branch);
      bodies.add(pal.body);
      tops.add(pal.top);
      badges.add(pal.badge);
      assertPaletteVisualQuality(pal, `overflow-${count}:${t.worktree.branch}`);
    }
    assert(bodies.size === count, `Overflow(${count}): expected ${count} unique bodies, got ${bodies.size}`);
    assert(tops.size === count, `Overflow(${count}): expected ${count} unique tops, got ${tops.size}`);
    assert(badges.size === count, `Overflow(${count}): expected ${count} unique badges, got ${badges.size}`);
  }

  // --- 4. Order invariance, reload reproducibility & minimal churn ---
  const baseBranches = [
    'pm/alpha-1',
    'pm/beta-2',
    'pm/gamma-3',
    'pm/delta-4',
    'pm/epsilon-5',
    'pm/zeta-6',
    'pm/eta-7'
  ];
  const baseTasks = baseBranches.map((br, i) => makeTask(`st-${i}`, 'pm-main', br));
  const mapA = buildWorktreePaletteMap(baseTasks);
  const reversedMap = buildWorktreePaletteMap([...baseTasks].reverse());
  const rotatedMap = buildWorktreePaletteMap([...baseTasks.slice(3), ...baseTasks.slice(0, 3)]);
  for (const br of baseBranches) {
    const pA = resolveWorktreePalette(mapA, 'pm-main', br);
    const pRev = resolveWorktreePalette(reversedMap, 'pm-main', br);
    const pRot = resolveWorktreePalette(rotatedMap, 'pm-main', br);
    assert(
      pA.body === pRev.body && pA.badge === pRev.badge && pA.body === pRot.body && pA.badge === pRot.badge,
      `Order permutation changed palette for ${br}`
    );
  }

  // Adding a new non-colliding worktree must NOT cause mass recoloring
  const usedPrimarySlots = new Set(baseBranches.map((br) => fnv1a32(`pm-main\u0000${br}`) % 12));
  let nonCollidingBranch = null;
  for (let i = 0; i < 500; i++) {
    const br = `pm/extra-${i}`;
    if (!usedPrimarySlots.has(fnv1a32(`pm-main\u0000${br}`) % 12)) {
      nonCollidingBranch = br;
      break;
    }
  }
  assert(Boolean(nonCollidingBranch), 'Could not find non-colliding extra branch');
  const mapWithExtra = buildWorktreePaletteMap([
    ...baseTasks,
    makeTask('st-extra', 'pm-main', nonCollidingBranch)
  ]);
  let unchanged = 0;
  for (const br of baseBranches) {
    const before = resolveWorktreePalette(mapA, 'pm-main', br);
    const after = resolveWorktreePalette(mapWithExtra, 'pm-main', br);
    if (before.body === after.body && before.badge === after.badge) unchanged += 1;
  }
  assert(
    unchanged >= baseBranches.length - 1,
    `Adding one non-colliding worktree changed too many colors (${baseBranches.length - unchanged} changed)`
  );

  // --- 5. End-to-end UI consistency: PixelStudioCanvas desks + Hover Cards + TaskDrawer ---
  const leaders = [
    {
      id: 'pm-main',
      name: 'DSHPixelManagerPanel',
      short: 'DSHPixelM~',
      accent: '#34d399',
      quickQa: null,
      chat: []
    }
  ];
  const uiTasks = [
    makeTask('u-1', 'pm-main', 'pm/worktree-ejpzod', { status: 'done', waitingMerge: true, title: 'Fix palette' }),
    makeTask('u-2', 'pm-main', 'pm/pm-37s9p9', { status: 'running', title: 'Merge perf' }),
    makeTask('u-3', 'pm-main', 'pm/task-r4xxwy', { status: 'running', title: 'Task A' }),
    makeTask('u-4', 'pm-main', 'pm/task-r4xxwy', { status: 'confirm', title: 'Task A peer' }),
    makeTask('u-5', 'pm-main', 'pm/worktree-6mkky5', { status: 'running', title: 'Task B' }),
    makeTask('u-6', 'pm-main', 'pm/pm-nblljq', { status: 'error', conflicts: 1, title: 'Conflict branch' }),
    makeTask('u-7', 'pm-main', null, { status: 'running', title: 'Main workspace doc' })
  ];
  const sharedUiPalettes = buildWorktreePaletteMap(uiTasks);

  // 5a. PixelStudioCanvas desk rendering + hover card check
  const drawOps = [];
  const fakeCtx2d = {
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
    fillRect(x, y, w, h) {
      drawOps.push({ x, y, w, h, fill: this.fillStyle });
    },
    strokeRect() {},
    fillText() {},
    drawImage() {}
  };
  const fakeCanvas = {
    width: 0,
    height: 0,
    style: { width: '', height: '', cursor: '' },
    getContext(kind) {
      return kind === '2d' ? fakeCtx2d : null;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 800, height: 420 };
    }
  };
  const fakeScroller = { clientWidth: 800, clientHeight: 420 };

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const rafQueue = [];

  globalThis.window = { devicePixelRatio: 1, innerWidth: 1280, innerHeight: 800 };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    createElement() {
      return {
        width: 0,
        height: 0,
        getContext() {
          return {
            fillStyle: '',
            imageSmoothingEnabled: true,
            scale() {},
            fillRect() {}
          };
        }
      };
    }
  };
  globalThis.requestAnimationFrame = (cb) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  globalThis.cancelAnimationFrame = () => {};

  const canvasReact = createMockReact();
  const PixelStudioCanvas = canvasMod.createPixelStudioCanvas(canvasReact);
  const canvasProps = {
    leaders,
    tasks: uiTasks,
    worktreePalettes: sharedUiPalettes,
    activeTarget: null,
    loading: false,
    pixelScale: 1.75,
    showWorkbench: true,
    onScaleChange() {},
    onToggleWorkbench() {},
    onSelectTarget() {},
    onOpenNativeSession() {}
  };

  let canvasTree;
  try {
    canvasReact.beginRender();
    canvasTree = PixelStudioCanvas(canvasProps);
    // Attach fake refs (scrollRef = refs[0], canvasRef = refs[1])
    canvasReact.refs[0].current = fakeScroller;
    canvasReact.refs[1].current = fakeCanvas;
    canvasReact.flushEffects();
    while (rafQueue.length > 0) {
      const cb = rafQueue.shift();
      cb(16);
    }

    // Collect rendered 18x7 desk bodies (excluding empty desk #3a3442 and walnut desk #523f2e)
    const deskBodies = drawOps.filter((op) => op.w === 18 && op.h === 7);
    const drawnWorktreeBodies = deskBodies
      .map((op) => op.fill)
      .filter((c) => c !== '#3a3442' && c !== '#523f2e');
    const drawnWalnutBodies = deskBodies.filter((op) => op.fill === '#523f2e');
    const drawnEmptyBodies = deskBodies.filter((op) => op.fill === '#3a3442');

    assert(drawnWorktreeBodies.length === 6, `Expected 6 rendered worktree desks, got ${drawnWorktreeBodies.length}`);
    assert(drawnWalnutBodies.length === 1, `Expected 1 walnut main-workspace desk, got ${drawnWalnutBodies.length}`);
    assert(drawnEmptyBodies.length >= 1, `Expected >=1 empty desk, got ${drawnEmptyBodies.length}`);

    // The 6 worktree tasks span 5 distinct worktrees (u-3 & u-4 share pm/task-r4xxwy)
    const expectedBodies = uiTasks
      .filter((t) => t.worktree)
      .map((t) => resolveWorktreePalette(sharedUiPalettes, t.pmId, t.worktree.branch).body);
    assert(
      new Set(drawnWorktreeBodies).size === 5,
      `Expected 5 distinct desk body colors on canvas, got ${new Set(drawnWorktreeBodies).size}: ${JSON.stringify(drawnWorktreeBodies)}`
    );
    for (const expBody of expectedBodies) {
      assert(
        drawnWorktreeBodies.includes(expBody),
        `Expected desk body ${expBody} to be drawn on canvas`
      );
    }

    // Trigger Task Hover Card for u-1 (waitingMerge: true) and verify chip matches canvas desk palette
    const hitboxes = canvasReact.refs[2].current;
    const mapSize = canvasReact.refs[4].current;
    const canvasEl = findNodes(canvasTree, (n) => n.type === 'canvas')[0];
    assert(Boolean(canvasEl), 'Canvas element not found');

    const hoverCheckTask = (task) => {
      const hb = hitboxes.find((h) => h.type === 'task' && h.id === task.id);
      assert(Boolean(hb), `Hitbox missing for task ${task.id}`);
      const clientX = ((hb.x + hb.w / 2) / mapSize.w) * 800;
      const clientY = ((hb.y + hb.h / 2) / mapSize.h) * 420;
      canvasEl.props.onMouseMove({ clientX, clientY });
      canvasReact.beginRender();
      const hoverTree = PixelStudioCanvas(canvasProps);
      const chips = findNodes(
        hoverTree,
        (n) => typeof n.props?.className === 'string' && n.props.className.includes('pm-studio-drawer-wt-chip')
      );
      assert(chips.length === 1, `Expected 1 worktree chip in task hover for ${task.id}, got ${chips.length}`);
      return chips[0];
    };

    for (const t of uiTasks.filter((x) => x.worktree)) {
      const chip = hoverCheckTask(t);
      const expectedPal = resolveWorktreePalette(sharedUiPalettes, t.pmId, t.worktree.branch);
      const expectedPres = getWorktreeChipPresentation(expectedPal, t.worktree);
      assert(
        chip.props.className === expectedPres.className,
        `Task hover chip class mismatch for ${t.id}: ${chip.props.className} !== ${expectedPres.className}`
      );
      if (t.worktree.conflicts > 0) {
        assert(chip.props.style === undefined, `Conflict chip for ${t.id} should use conflict CSS style`);
      } else {
        assert(
          chip.props.style?.color === expectedPal.badge &&
            chip.props.style?.background === `${expectedPal.body}88` &&
            chip.props.style?.borderColor === `${expectedPal.badge}55`,
          `Task hover chip color mismatch for ${t.id}: got ${JSON.stringify(chip.props.style)} expected ${JSON.stringify(expectedPal)}`
        );
      }
    }

    // Trigger Leader Hover Card and verify all chips match
    const leaderHb = hitboxes.find((h) => h.type === 'leader' && h.id === 'pm-main');
    assert(Boolean(leaderHb), 'Leader hitbox missing');
    canvasEl.props.onMouseMove({
      clientX: ((leaderHb.x + leaderHb.w / 2) / mapSize.w) * 800,
      clientY: ((leaderHb.y + leaderHb.h / 2) / mapSize.h) * 420
    });
    canvasReact.beginRender();
    const leaderHoverTree = PixelStudioCanvas(canvasProps);
    const leaderChips = findNodes(
      leaderHoverTree,
      (n) => typeof n.props?.className === 'string' && n.props.className.includes('pm-studio-drawer-wt-chip')
    );
    assert(leaderChips.length === 6, `Expected 6 worktree chips in leader hover card, got ${leaderChips.length}`);
    for (const chip of leaderChips) {
      const branch = collectText(chip).trim();
      const matchingTask = uiTasks.find((t) => t.worktree?.branch === branch);
      assert(Boolean(matchingTask), `Leader hover chip branch not found: ${branch}`);
      const expectedPal = resolveWorktreePalette(sharedUiPalettes, matchingTask.pmId, branch);
      if (matchingTask.worktree.conflicts > 0) {
        assert(chip.props.className.includes('conflict'), `Conflict chip missing class for ${branch}`);
      } else {
        assert(
          chip.props.style?.color === expectedPal.badge &&
            chip.props.style?.background === `${expectedPal.body}88`,
          `Leader hover chip color mismatch for ${branch}`
        );
      }
    }

    canvasReact.unmount();
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }

  // 5b. TaskDrawer chip consistency (both without passing worktreePalettes and with filtering)
  const drawerReact = createMockReact({
    0: 260, // height (expanded)
    3: 'current', // scope = current
    4: 'all', // statusFilter
    5: '' // search
  });
  const TaskDrawer = drawerMod.createTaskDrawer(drawerReact);
  drawerReact.beginRender();
  const drawerTree = TaskDrawer({
    leaders,
    tasks: uiTasks,
    activePmId: 'pm-main',
    onSelectTask() {},
    onOpenNativeSession() {},
    onMarkRead() {},
    onRetryTask() {},
    onFocusMergeBranch() {}
  });
  const drawerChips = findNodes(
    drawerTree,
    (n) => typeof n.props?.className === 'string' && n.props.className.includes('pm-studio-drawer-wt-chip')
  );
  assert(drawerChips.length === 6, `Expected 6 worktree chips in expanded TaskDrawer, got ${drawerChips.length}`);
  const drawerColorByBranch = new Map();
  for (const chip of drawerChips) {
    const branch = collectText(chip).trim();
    const matchingTask = uiTasks.find((t) => t.worktree?.branch === branch);
    assert(Boolean(matchingTask), `Drawer chip branch not found: ${branch}`);
    const expectedPal = resolveWorktreePalette(sharedUiPalettes, matchingTask.pmId, branch);
    if (matchingTask.worktree.conflicts > 0) {
      assert(chip.props.style === undefined && chip.props.className.includes('conflict'), 'Drawer conflict chip mismatch');
    } else {
      assert(
        chip.props.style?.color === expectedPal.badge &&
          chip.props.style?.background === `${expectedPal.body}88` &&
          chip.props.style?.borderColor === `${expectedPal.badge}55`,
        `Drawer chip mismatch for ${branch}: got ${JSON.stringify(chip.props.style)} expected ${JSON.stringify(expectedPal)}`
      );
      if (drawerColorByBranch.has(branch)) {
        assert(
          drawerColorByBranch.get(branch) === chip.props.style.color,
          `Same-worktree sessions in drawer had differing chip colors for ${branch}`
        );
      }
      drawerColorByBranch.set(branch, chip.props.style.color);
    }
  }
  assert(drawerColorByBranch.size === 4, `Expected 4 unique non-conflict branch colors in drawer, got ${drawerColorByBranch.size}`);
  assert(
    new Set(drawerColorByBranch.values()).size === 4,
    'Non-conflict drawer branch chips must all have distinct colors'
  );

  console.log(
    '[PASS] Part 1 (Unit & Virtual-DOM): >=5 unique + collision resolution + shared-branch consistency + Canvas/Hover/Drawer parity + 60-branch overflow + WCAG AA contrast + order invariance.'
  );

  // --- Part 2: Real Headless Chrome Canvas Pixel Readback + Hover Card + TaskDrawer Visual Verification ---
  const browserBin = findBrowser();
  const screenshotArg = process.argv.find((a) => a.startsWith('--screenshot='));
  const screenshotPath = screenshotArg ? screenshotArg.slice('--screenshot='.length) : null;
  if (!browserBin) {
    if (screenshotPath) {
      throw new Error('Requested --screenshot but no Chrome/Edge executable found');
    }
    console.log('[SKIP] Part 2: Chrome/Edge not found, skipped headless browser visual check.');
    return;
  }

  await runBrowserVisualCheck(browserBin, screenshotPath);
}

async function runBrowserVisualCheck(browserBin, screenshotPath) {
  const stylesMod = await import(pathToFileURL(path.join(ROOT, 'dist/client/styles.js')).href);
  const { STUDIO_CSS } = stylesMod;

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-alias-bg-base: #13131b;
    --dsw-alias-bg-container: #181822;
    --dsw-alias-bg-elevated: #1e1e2b;
    --dsw-alias-border-subtle: rgba(255,255,255,0.08);
    --dsw-alias-border-default: rgba(255,255,255,0.12);
    --dsw-alias-label-primary: #ececf2;
    --dsw-alias-label-secondary: #9b9ba8;
    --dsw-alias-state-business-primary: #4e8ef7;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: #13131b; color: #ececf2;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    overflow: hidden;
  }
  #app { width: 100vw; height: 100vh; display: flex; flex-direction: column; }
  .pm-studio-left { width: 100%; height: 100%; position: relative; display: flex; flex-direction: column; }
  ${STUDIO_CSS}
</style>
</head>
<body>
  <div id="app"></div>
  <script type="module">
    import { buildWorktreePaletteMap, resolveWorktreePalette } from '/dist/client/worktree-palette.js';
    import { createPixelStudioCanvas } from '/dist/client/components/PixelStudioCanvas.js';
    import { createTaskDrawer } from '/dist/client/components/TaskDrawer.js';

    const MiniReact = (() => {
      const Fragment = Symbol('Fragment');
      const compStates = new Map();
      const roots = [];
      let currentComp = null;
      let hookIdx = 0;
      let renderScheduled = false;

      function ensureState(key) {
        if (!compStates.has(key)) compStates.set(key, { hooks: [], effects: [] });
        return compStates.get(key);
      }

      function scheduleRender() {
        if (renderScheduled) return;
        renderScheduled = true;
        Promise.resolve().then(() => {
          renderScheduled = false;
          for (const r of roots) r.render();
        });
      }

      function createElement(type, props, ...children) {
        const flat = [];
        const push = (item) => {
          if (item === null || item === undefined || item === false || item === true) return;
          if (Array.isArray(item)) item.forEach(push);
          else flat.push(item);
        };
        push(children);
        return { type, props: { ...(props || {}), children: flat } };
      }

      function useState(init) {
        const comp = currentComp;
        const idx = hookIdx++;
        if (!(idx in comp.hooks)) {
          comp.hooks[idx] = { value: typeof init === 'function' ? init() : init };
        }
        const slot = comp.hooks[idx];
        const set = (next) => {
          const v = typeof next === 'function' ? next(slot.value) : next;
          if (!Object.is(v, slot.value)) {
            slot.value = v;
            scheduleRender();
          }
        };
        return [slot.value, set];
      }

      function useRef(init) {
        const comp = currentComp;
        const idx = hookIdx++;
        if (!(idx in comp.hooks)) comp.hooks[idx] = { current: init };
        return comp.hooks[idx];
      }

      function useMemo(fn, deps) {
        const comp = currentComp;
        const idx = hookIdx++;
        const prev = comp.hooks[idx];
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
        if (changed) comp.hooks[idx] = { value: fn(), deps };
        return comp.hooks[idx].value;
      }

      function useCallback(fn, deps) {
        return useMemo(() => fn, deps);
      }

      function useEffect(fn, deps) {
        const comp = currentComp;
        const idx = hookIdx++;
        const prev = comp.hooks[idx];
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
        if (!prev) comp.hooks[idx] = { deps, cleanup: null, pending: fn };
        else if (changed) {
          prev.deps = deps;
          prev.pending = fn;
        }
        if (changed) comp.effects.push(idx);
      }

      function renderNode(vnode, pathKey, activeKeys) {
        if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return document.createTextNode('');
        if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
        if (vnode.type === Fragment) {
          const frag = document.createDocumentFragment();
          for (let i = 0; i < (vnode.props.children || []).length; i++) {
            frag.appendChild(renderNode(vnode.props.children[i], pathKey + '/f' + i, activeKeys));
          }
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
        const isSvg = ['svg', 'path', 'rect', 'circle', 'line', 'polyline'].includes(vnode.type);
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
            const dom = renderNode(renderFn(), 'root', activeKeys);
            container.replaceChildren(dom);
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
      }

      return { createElement, Fragment, useState, useEffect, useRef, useMemo, useCallback, mount };
    })();

    const leaders = [
      { id: 'pm-main', name: 'DSHPixelManagerPanel', short: 'DSHPixelM~', accent: '#34d399', quickQa: null, chat: [] },
      { id: 'pm-overflow', name: 'Overflow16Worktrees', short: 'Overflow16', accent: '#60a5fa', quickQa: null, chat: [] }
    ];

    const mkTask = (id, pmId, branch, status, title, waitingMerge = false) => ({
      id,
      pmId,
      sessionId: 'sess-' + id,
      status,
      subagents: 0,
      title,
      progress: status === 'done' ? '任务已完成，等待合并验收' : '正在并行开发...',
      logs: [],
      ...(branch
        ? {
            worktree: {
              branch,
              path: 'D:/DSHPixelManagerPanel/.agents/worktrees/' + branch,
              changedFiles: 3,
              conflicts: 0,
              testsPassed: true,
              waitingMerge
            }
          }
        : {})
    });

    const mainTasks = [
      mkTask('m-1', 'pm-main', 'pm/worktree-ejpzod', 'done', '修复 Worktree 桌色重复', true),
      mkTask('m-2', 'pm-main', 'pm/pm-37s9p9', 'running', '优化合并清理性能'),
      mkTask('m-3', 'pm-main', 'pm/task-r4xxwy', 'running', '共享分支会话 A'),
      mkTask('m-4', 'pm-main', 'pm/task-r4xxwy', 'confirm', '共享分支会话 B（同分支同色）'),
      mkTask('m-5', 'pm-main', 'pm/worktree-6mkky5', 'running', '独立分支工位 C'),
      mkTask('m-6', 'pm-main', 'pm/pm-nblljq', 'running', '独立分支工位 D'),
      mkTask('m-7', 'pm-main', null, 'running', '主工作区文档调研（暖木桌）')
    ];

    const overflowTasks = Array.from({ length: 16 }, (_, i) =>
      mkTask('ov-' + i, 'pm-overflow', 'pm/parallel-wt-' + String(i + 1).padStart(2, '0'), 'running', '超容量工位 #' + (i + 1))
    );

    const tasks = [...mainTasks, ...overflowTasks];
    const worktreePalettes = buildWorktreePaletteMap(tasks);

    const PixelStudioCanvas = createPixelStudioCanvas(MiniReact);
    const TaskDrawer = createTaskDrawer(MiniReact);

    const App = () =>
      MiniReact.createElement(
        'div',
        { className: 'pm-studio-left' },
        MiniReact.createElement(PixelStudioCanvas, {
          leaders,
          tasks,
          worktreePalettes,
          activeTarget: { type: 'leader', pmId: 'pm-main' },
          loading: false,
          pixelScale: 2.15,
          showWorkbench: false,
          onScaleChange: () => {},
          onToggleWorkbench: () => {},
          onSelectTarget: () => {},
          onOpenNativeSession: () => {}
        }),
        MiniReact.createElement(TaskDrawer, {
          leaders,
          tasks,
          worktreePalettes,
          activePmId: 'pm-main',
          onSelectTask: () => {},
          onOpenNativeSession: () => {},
          onMarkRead: () => {},
          onRetryTask: () => {},
          onFocusMergeBranch: () => {}
        })
      );

    MiniReact.mount(document.getElementById('app'), App);

    window.__VERIFY_PALETTES__ = () => {
      const canvas = document.querySelector('canvas.pm-studio-canvas');
      const ctx = canvas.getContext('2d');
      const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      const scale = 2.15;
      const toHex = (r, g, b) => '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('');
      const sample = (lx, ly) => {
        const px = Math.round(lx * scale * dpr);
        const py = Math.round(ly * scale * dpr);
        const d = ctx.getImageData(px, py, 1, 1).data;
        return toHex(d[0], d[1], d[2]);
      };

      const cssW = canvas.getBoundingClientRect().width;
      const logicalW = cssW / scale;
      const POD_W = 132, POD_GAP_X = 8, PAD_X = 10, PAD_TOP = 38, POD_H = 58, POD_GAP_Y = 8;
      const gridCols = Math.max(1, Math.floor((logicalW - PAD_X * 2 + POD_GAP_X) / (POD_W + POD_GAP_X)));
      const gridW = gridCols * POD_W + (gridCols - 1) * POD_GAP_X;
      const gridStartX = Math.max(PAD_X, Math.floor((logicalW - gridW) / 2));

      // Main pod is at (gridStartX, PAD_TOP), colSpan = 2 (desksPerRow = 8, stepX = 27)
      // Status sort order in PixelStudioCanvas: error(0), confirm(1), done(2), running(3)
      // So mainTasks sorted: m-4 (confirm), m-1 (done), m-2, m-3, m-5, m-6, m-7 (running), [empty]
      const mainDesks = [];
      for (let i = 0; i < 8; i++) {
        const dx = gridStartX + 52 + i * 27;
        const dy = PAD_TOP + 20;
        // Sample unobstructed desk body (below monitor/paper/branch dot at dy+18.4) and center of badge trim (dy+19.5)
        mainDesks.push({
          slot: i,
          body: sample(dx + 2, dy + 18.4),
          top: sample(dx + 2, dy + 13.8),
          badge: sample(dx + 9, dy + 19.5)
        });
      }

      // Overflow pod starts at row 1 -> by = PAD_TOP + POD_H + POD_GAP_Y, colSpan = 2, rowSpan = 2 (16 desks across 2 rows of 8)
      const ovBy = PAD_TOP + POD_H + POD_GAP_Y;
      const overflowDesks = [];
      for (let i = 0; i < 16; i++) {
        const rIdx = Math.floor(i / 8);
        const cIdx = i % 8;
        const dx = gridStartX + 52 + cIdx * 27;
        const dy = ovBy + 20 + rIdx * 62;
        overflowDesks.push({
          slot: i,
          body: sample(dx + 2, dy + 18.4),
          badge: sample(dx + 9, dy + 19.5)
        });
      }

      const rgbStrToHex = (s) => {
        const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/i.exec(s || '');
        return m ? toHex(Number(m[1]), Number(m[2]), Number(m[3])) : s;
      };

      const drawerChips = [...document.querySelectorAll('.pm-studio-drawer-body .pm-studio-drawer-wt-chip')].map((el) => ({
        branch: el.textContent.trim(),
        color: rgbStrToHex(getComputedStyle(el).color)
      }));

      const hoverChips = [...document.querySelectorAll('.pm-studio-hover-card .pm-studio-drawer-wt-chip')].map((el) => ({
        branch: el.textContent.trim(),
        color: rgbStrToHex(getComputedStyle(el).color)
      }));

      const expected = {};
      for (const t of mainTasks) {
        if (t.worktree) {
          expected[t.worktree.branch] = resolveWorktreePalette(worktreePalettes, t.pmId, t.worktree.branch);
        }
      }

      return { mainDesks, overflowDesks, drawerChips, hoverChips, expected, gridStartX, scale };
    };
  </script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (reqPath.startsWith('/dist/')) {
      const fullPath = path.resolve(ROOT, reqPath.slice(1));
      if (fullPath.startsWith(path.resolve(ROOT, 'dist')) && fs.existsSync(fullPath)) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(fullPath, 'utf8'));
        return;
      }
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const debugPort = 19320 + Math.floor(Math.random() * 500);
  const chrome = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      `--remote-debugging-port=${debugPort}`,
      '--window-size=1180,820',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let ws = null;
  try {
    let wsUrl = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // waiting for CDP
      }
    }
    assert(Boolean(wsUrl), 'Failed to connect to headless Chrome CDP');

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let msgId = 1;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const data = JSON.parse(String(ev.data));
      if (data.id && pending.has(data.id)) {
        const { resolve, reject } = pending.get(data.id);
        pending.delete(data.id);
        if (data.error) reject(new Error(data.error.message));
        else resolve(data.result);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = msgId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 820, deviceScaleFactor: 2, mobile: false });
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
    await new Promise((r) => setTimeout(r, 450));

    // Expand the TaskDrawer (click "当前 · DSHPixelM~" scope button so it expands showing the 7 main tasks)
    // and move mouse onto Desk 1 (slot 1: pm/worktree-ejpzod, done + waitingMerge) to show live Hover Card!
    await send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const scopeBtns = [...document.querySelectorAll('.pm-studio-scope-btn')];
        if (scopeBtns[1]) scopeBtns[1].click();
      })()`
    });
    await new Promise((r) => setTimeout(r, 200));

    // Dispatch mousemove over Desk slot 0 (done waitingMerge desk: m-1 / pm/worktree-ejpzod,
    // seated in stable order m-1..m-7 rather than re-sorted by status)
    await send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const canvas = document.querySelector('canvas.pm-studio-canvas');
        const rect = canvas.getBoundingClientRect();
        const scale = 2.15;
        const logicalW = rect.width / scale;
        const gridCols = Math.max(1, Math.floor((logicalW - 20 + 8) / (132 + 8)));
        const gridW = gridCols * 132 + (gridCols - 1) * 8;
        const gridStartX = Math.max(10, Math.floor((logicalW - gridW) / 2));
        const desk0X = rect.left + (gridStartX + 52 + 0 * 27 + 9) * scale;
        const desk0Y = rect.top + (38 + 20 + 12) * scale;
        canvas.dispatchEvent(new MouseEvent('mousemove', { clientX: desk0X, clientY: desk0Y, bubbles: true }));
      })()`
    });
    await new Promise((r) => setTimeout(r, 200));

    const evalRes = await send('Runtime.evaluate', {
      returnByValue: true,
      expression: 'window.__VERIFY_PALETTES__()'
    });
    const data = evalRes.result.value;

    // Verify real rendered <canvas> pixels on main pod (stable seat order m-1..m-7):
    // slot 0 = m-1 (pm/worktree-ejpzod), slot 1 = m-2 (pm/pm-37s9p9),
    // slot 2 = m-3 (pm/task-r4xxwy), slot 3 = m-4 (pm/task-r4xxwy),
    // slot 4 = m-5 (pm/worktree-6mkky5), slot 5 = m-6 (pm/pm-nblljq),
    // slot 6 = m-7 (main workspace walnut wood), slot 7 = empty desk
    assert(
      data.mainDesks[2].body === data.mainDesks[3].body &&
        data.mainDesks[2].badge === data.mainDesks[3].badge,
      `Shared Worktree desks (slots 2 & 3) must have identical rendered canvas pixels: ${JSON.stringify([data.mainDesks[2], data.mainDesks[3]])}`
    );
    const distinctMainWtSlots = [0, 1, 2, 4, 5].map((i) => data.mainDesks[i].body);
    assert(
      new Set(distinctMainWtSlots).size === 5,
      `5 distinct Worktrees on main pod must have 5 unique rendered canvas desk colors, got: ${JSON.stringify(distinctMainWtSlots)}`
    );
    assert(
      data.mainDesks[6].body === '#523f2e',
      `Main workspace desk (slot 6) must render walnut wood #523f2e, got ${data.mainDesks[6].body}`
    );
    assert(
      data.mainDesks[7].body === '#3a3442',
      `Empty desk (slot 7) must render #3a3442, got ${data.mainDesks[7].body}`
    );

    // Verify all 16 overflow Worktree desks have 16 distinct rendered canvas colors!
    const ovBodies = data.overflowDesks.map((d) => d.body);
    const ovBadges = data.overflowDesks.map((d) => d.badge);
    assert(
      new Set(ovBodies).size === 16,
      `Overflow 16-Worktree pod must render 16 distinct desk body colors on canvas, got ${new Set(ovBodies).size}`
    );
    assert(
      new Set(ovBadges).size === 16,
      `Overflow 16-Worktree pod must render 16 distinct desk badge colors on canvas, got ${new Set(ovBadges).size}`
    );

    // Verify real DOM Hover Card chip matches slot 0 (pm/worktree-ejpzod, waitingMerge: true)
    assert(data.hoverChips.length === 1, `Expected 1 live hover card chip, got ${data.hoverChips.length}`);
    assert(
      data.hoverChips[0].color === data.mainDesks[0].badge,
      `Live hover card chip color (${data.hoverChips[0].color}) must match canvas desk badge (${data.mainDesks[0].badge})`
    );

    // Verify real DOM TaskDrawer chips match their exact rendered canvas desk colors
    assert(data.drawerChips.length === 6, `Expected 6 worktree chips in expanded TaskDrawer, got ${data.drawerChips.length}`);
    for (const chip of data.drawerChips) {
      const exp = data.expected[chip.branch];
      assert(Boolean(exp), `Unexpected drawer chip branch: ${chip.branch}`);
      assert(
        chip.color === exp.badge,
        `Live TaskDrawer chip for ${chip.branch} (${chip.color}) must match expected badge (${exp.badge})`
      );
    }

    if (screenshotPath) {
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'));
      console.log(`[SCREENSHOT] Saved verified browser render: ${screenshotPath}`);
    }

    console.log(
      '[PASS] Part 2 (Real Headless Chrome Canvas + DOM): 5 distinct main worktree desks + shared-branch pair + walnut/empty desks + 16-worktree overflow pod + live hover card + expanded TaskDrawer pixel parity verified.'
    );
  } finally {
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    try {
      chrome.kill();
    } catch {
      // ignore
    }
    server.close();
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
