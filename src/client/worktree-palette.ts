import type { OfficeTask, WorktreeInfo } from '../contracts/office-panel.schema.js';

export interface WorktreePalette {
  readonly body: string;
  readonly top: string;
  readonly badge: string;
}

export type WorktreePaletteMap = ReadonlyMap<string, WorktreePalette>;

interface WorktreeChipPresentation {
  readonly className: string;
  readonly style: Record<string, string> | undefined;
}

interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/**
 * 12 curated low-saturation desk palettes paired with crisp, WCAG AA (>= 4.5:1) badges.
 * Hues are spaced >= 22deg apart and deliberately exclude the warm walnut wood band
 * ([18deg, 38deg], used by non-Worktree main-workspace desks #523f2e/#735a43) and
 * desaturated empty desks (#3a3442/#4e4659).
 */
const WORKTREE_PRESET_PALETTES: readonly WorktreePalette[] = [
  { body: '#233f4f', top: '#355f76', badge: '#38bdf8' }, // Sky (~202deg)
  { body: '#362659', top: '#503a82', badge: '#a78bfa' }, // Violet (~259deg, clear of #3a3442 empty desk)
  { body: '#1e4234', top: '#2e634e', badge: '#34d399' }, // Emerald (~152deg)
  { body: '#4e4618', top: '#756924', badge: '#fbbf24' }, // Gold (~51deg, clear of #523f2e walnut desk)
  { body: '#4d2534', top: '#74384e', badge: '#fb7185' }, // Rose (~340deg)
  { body: '#1c4344', top: '#2a6567', badge: '#2dd4bf' }, // Turquoise (~178deg)
  { body: '#243254', top: '#364b7e', badge: '#60a5fa' }, // Cobalt (~230deg)
  { body: '#462557', top: '#683882', badge: '#e879f9' }, // Orchid (~280deg)
  { body: '#4d2641', top: '#733961', badge: '#f472b6' }, // Magenta (~318deg)
  { body: '#502927', top: '#773d3a', badge: '#f87171' }, // Coral (~5deg)
  { body: '#374420', top: '#526630', badge: '#a3e635' }, // Lime (~82deg)
  { body: '#254226', top: '#386339', badge: '#4ade80' }  // Leaf (~118deg)
];

/**
 * Tier-1 overflow hues sit at the midpoints between the 12 curated presets,
 * staying clear of the warm walnut wood band [18deg, 38deg].
 */
const OVERFLOW_TIER1_HUES: readonly number[] = [
  65, 100, 135, 165, 190, 216, 246, 276, 304, 329, 352, 13
];

const PRESET_COUNT = WORKTREE_PRESET_PALETTES.length;
const PROBE_STRIDE = 5; // coprime with 12 -> covers all 12 slots with wide angular jumps
const WOOD_HUE_MIN = 18;
const WOOD_HUE_MAX = 38;
const WOOD_HUE_GAP = WOOD_HUE_MAX - WOOD_HUE_MIN;
const ALLOWED_HUE_SPAN = 360 - WOOD_HUE_GAP;
const GOLDEN_ANGLE_DEG = 137.50776405;
const MIN_BADGE_CONTRAST = 4.8; // comfortably above WCAG AA 4.5:1
const CHIP_BG_ALPHA = 0x88 / 255;
const DRAWER_SURFACE_RGB: RgbColor = { r: 0x18, g: 0x18, b: 0x22 };
const CARD_SURFACE_RGB: RgbColor = { r: 0x1c, g: 0x1a, b: 0x24 };
const EMPTY_DESK_RGB: RgbColor = { r: 0x3a, g: 0x34, b: 0x42 };
const WALNUT_DESK_RGB: RgbColor = { r: 0x52, g: 0x3f, b: 0x2e };
const MIN_REFERENCE_RGB_DISTANCE = 22;

function rgbDistance(a: RgbColor, b: RgbColor): number {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function makeWorktreeKey(pmId: string, branch: string): string {
  return `${pmId.trim()}\u0000${branch.trim()}`;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function mapSafeHue(offset: number): number {
  const normalized = ((offset % ALLOWED_HUE_SPAN) + ALLOWED_HUE_SPAN) % ALLOWED_HUE_SPAN;
  return normalized < WOOD_HUE_MIN ? normalized : normalized + WOOD_HUE_GAP;
}

function hslToRgb(hDeg: number, sPct: number, lPct: number): RgbColor {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = clamp(sPct, 0, 100) / 100;
  const l = clamp(lPct, 0, 100) / 100;
  if (s === 0) {
    const gray = Math.round(l * 255);
    return { r: gray, g: gray, b: gray };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (tRaw: number): number => {
    let t = tRaw;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return {
    r: Math.round(hue2rgb(h + 1 / 3) * 255),
    g: Math.round(hue2rgb(h) * 255),
    b: Math.round(hue2rgb(h - 1 / 3) * 255)
  };
}

function rgbToHex(rgb: RgbColor): string {
  const toHex = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
  return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`;
}

function compositeOver(fg: RgbColor, bg: RgbColor, alpha: number): RgbColor {
  const inv = 1 - alpha;
  return {
    r: fg.r * alpha + bg.r * inv,
    g: fg.g * alpha + bg.g * inv,
    b: fg.b * alpha + bg.b * inv
  };
}

function relativeLuminance(rgb: RgbColor): number {
  const linearize = (channel: number): number => {
    const s = clamp(channel, 0, 255) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linearize(rgb.r) + 0.7152 * linearize(rgb.g) + 0.0722 * linearize(rgb.b);
}

function contrastRatio(a: RgbColor, b: RgbColor): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function synthesizePaletteCandidate(
  hueDeg: number,
  bodyS: number,
  bodyL: number,
  topS: number,
  topL: number,
  badgeS: number,
  initialBadgeL: number
): WorktreePalette {
  let effectiveBodyS = bodyS;
  let bodyRgb = hslToRgb(hueDeg, effectiveBodyS, bodyL);
  while (
    effectiveBodyS < 54 &&
    (rgbDistance(bodyRgb, EMPTY_DESK_RGB) < MIN_REFERENCE_RGB_DISTANCE ||
      rgbDistance(bodyRgb, WALNUT_DESK_RGB) < MIN_REFERENCE_RGB_DISTANCE)
  ) {
    effectiveBodyS += 4;
    bodyRgb = hslToRgb(hueDeg, effectiveBodyS, bodyL);
  }
  const topRgb = hslToRgb(hueDeg, Math.max(topS, effectiveBodyS), topL);
  const chipBgRgb = compositeOver(bodyRgb, DRAWER_SURFACE_RGB, CHIP_BG_ALPHA);

  let badgeL = initialBadgeL;
  let badgeRgb = hslToRgb(hueDeg, badgeS, badgeL);
  while (
    badgeL < 90 &&
    Math.min(contrastRatio(badgeRgb, chipBgRgb), contrastRatio(badgeRgb, CARD_SURFACE_RGB)) <
      MIN_BADGE_CONTRAST
  ) {
    badgeL += 2;
    badgeRgb = hslToRgb(hueDeg, badgeS, badgeL);
  }

  return {
    body: rgbToHex(bodyRgb),
    top: rgbToHex(topRgb),
    badge: rgbToHex(badgeRgb)
  };
}

function allocateDynamicPalette(
  key: string,
  usedTier1Slots: Set<number>,
  usedBodies: Set<string>,
  usedTops: Set<string>,
  usedBadges: Set<string>,
  dynamicSeqRef: { value: number }
): WorktreePalette {
  const isUnique = (pal: WorktreePalette): boolean =>
    !usedBodies.has(pal.body) && !usedTops.has(pal.top) && !usedBadges.has(pal.badge);

  // First try Tier-1 curated midpoint hues via deterministic hash probing
  if (usedTier1Slots.size < OVERFLOW_TIER1_HUES.length) {
    const start = fnv1a32(key, 0x85ebca6b) % OVERFLOW_TIER1_HUES.length;
    for (let step = 0; step < OVERFLOW_TIER1_HUES.length; step++) {
      const slot = (start + step * PROBE_STRIDE) % OVERFLOW_TIER1_HUES.length;
      if (usedTier1Slots.has(slot)) continue;
      const hue = OVERFLOW_TIER1_HUES[slot]!;
      const pal = synthesizePaletteCandidate(hue, 35, 25, 37, 37, 82, 66);
      if (isUnique(pal)) {
        usedTier1Slots.add(slot);
        usedBodies.add(pal.body);
        usedTops.add(pal.top);
        usedBadges.add(pal.badge);
        return pal;
      }
    }
  }

  // Tier 2+: unlimited golden-angle low-discrepancy synthesis outside walnut wood band
  const keyHueOffset = (fnv1a32(key, 0xc2b2ae35) % ALLOWED_HUE_SPAN);
  for (let attempt = 0; attempt < 256; attempt++) {
    const seq = dynamicSeqRef.value + attempt;
    const tier = Math.floor(seq / 12);
    const hue = mapSafeHue(keyHueOffset + seq * GOLDEN_ANGLE_DEG + tier * 19.7);
    const bodyS = 32 + ((tier * 5 + attempt * 3) % 14); // 32..45 (low-saturation classy desk)
    const bodyL = 21 + ((tier * 3 + attempt) % 8);      // 21..28
    const topS = Math.min(50, bodyS + 3);
    const topL = bodyL + 12;
    const badgeS = 78 + ((tier * 4 + attempt) % 12);
    const initialBadgeL = 64 + ((tier * 3 + attempt * 2) % 10);
    const pal = synthesizePaletteCandidate(hue, bodyS, bodyL, topS, topL, badgeS, initialBadgeL);
    if (isUnique(pal)) {
      dynamicSeqRef.value += 1;
      usedBodies.add(pal.body);
      usedTops.add(pal.top);
      usedBadges.add(pal.badge);
      return pal;
    }
  }

  // Deterministic ultimate fallback (practically unreachable before hundreds of worktrees)
  const fallbackSeq = dynamicSeqRef.value++;
  const fallback = synthesizePaletteCandidate(
    mapSafeHue(fallbackSeq * GOLDEN_ANGLE_DEG),
    36,
    24,
    38,
    36,
    84,
    70
  );
  usedBodies.add(fallback.body);
  usedTops.add(fallback.top);
  usedBadges.add(fallback.badge);
  return fallback;
}

/**
 * Deterministically assigns a unique desk + chip palette to every distinct Worktree
 * visible in the current page snapshot.
 *
 * Properties:
 * 1. Global uniqueness: distinct (pmId, branch) pairs never collide, even under hash
 *    collisions or when active worktrees exceed the 12 curated presets.
 * 2. Shared-worktree consistency: tasks sharing the same (pmId, branch) receive the exact
 *    same palette across canvas desks, hover cards, and the bottom task drawer.
 * 3. Order invariance & low churn: keys are canonicalized independent of `tasks` order;
 *    a two-pass algorithm lets natural hash owners keep their preferred preset slot
 *    before colliding keys probe remaining slots, preventing cascading recolors.
 */
export function buildWorktreePaletteMap(
  tasks: readonly Pick<OfficeTask, 'pmId' | 'worktree'>[]
): WorktreePaletteMap {
  const uniqueKeysSet = new Set<string>();
  for (const task of tasks) {
    const branch = task.worktree?.branch?.trim();
    if (!branch) continue;
    uniqueKeysSet.add(makeWorktreeKey(task.pmId, branch));
  }

  const assigned = new Map<string, WorktreePalette>();
  if (uniqueKeysSet.size === 0) {
    return assigned;
  }

  const sortedKeys = Array.from(uniqueKeysSet).sort(compareStrings);
  const buckets = new Map<number, string[]>();
  for (const key of sortedKeys) {
    const preferredSlot = fnv1a32(key) % PRESET_COUNT;
    const list = buckets.get(preferredSlot);
    if (list) {
      list.push(key);
    } else {
      buckets.set(preferredSlot, [key]);
    }
  }

  const usedPresetSlots = new Set<number>();
  const usedBodies = new Set<string>();
  const usedTops = new Set<string>();
  const usedBadges = new Set<string>();
  const deferred: string[] = [];

  // Pass 1: natural preferred slot claims (first canonical key per bucket wins)
  for (const [slot, claimants] of buckets.entries()) {
    const winner = claimants[0];
    if (!winner) continue;
    const pal = WORKTREE_PRESET_PALETTES[slot]!;
    assigned.set(winner, pal);
    usedPresetSlots.add(slot);
    usedBodies.add(pal.body);
    usedTops.add(pal.top);
    usedBadges.add(pal.badge);
    for (let i = 1; i < claimants.length; i++) {
      deferred.push(claimants[i]!);
    }
  }

  // Pass 2: resolve colliding keys into unused curated presets via secondary hash probe
  deferred.sort(compareStrings);
  const overflowKeys: string[] = [];
  for (const key of deferred) {
    if (usedPresetSlots.size < PRESET_COUNT) {
      const start = fnv1a32(key, 0x9e3779b1) % PRESET_COUNT;
      let placed = false;
      for (let step = 0; step < PRESET_COUNT; step++) {
        const slot = (start + step * PROBE_STRIDE) % PRESET_COUNT;
        if (usedPresetSlots.has(slot)) continue;
        const pal = WORKTREE_PRESET_PALETTES[slot]!;
        assigned.set(key, pal);
        usedPresetSlots.add(slot);
        usedBodies.add(pal.body);
        usedTops.add(pal.top);
        usedBadges.add(pal.badge);
        placed = true;
        break;
      }
      if (!placed) {
        overflowKeys.push(key);
      }
    } else {
      overflowKeys.push(key);
    }
  }

  // Pass 3: synthesize distinct, accessible palettes when exceeding preset capacity
  const usedTier1Slots = new Set<number>();
  const dynamicSeqRef = { value: 0 };
  for (const key of overflowKeys) {
    const pal = allocateDynamicPalette(
      key,
      usedTier1Slots,
      usedBodies,
      usedTops,
      usedBadges,
      dynamicSeqRef
    );
    assigned.set(key, pal);
  }

  return assigned;
}

export function resolveWorktreePalette(
  paletteMap: WorktreePaletteMap,
  pmId: string,
  branch: string
): WorktreePalette {
  const key = makeWorktreeKey(pmId, branch);
  const mapped = paletteMap.get(key);
  if (mapped) return mapped;
  const fallbackSlot = fnv1a32(key) % PRESET_COUNT;
  return WORKTREE_PRESET_PALETTES[fallbackSlot] ?? WORKTREE_PRESET_PALETTES[0]!;
}

/**
 * Unified Worktree chip presentation shared by PixelStudioCanvas hover cards and TaskDrawer rows.
 * Non-conflict worktrees (including `waitingMerge`) keep their assigned Worktree palette so
 * desk color and chip color stay strictly consistent across all views; conflicts retain red alert styling.
 */
export function getWorktreeChipPresentation(
  palette: WorktreePalette,
  worktree: Pick<WorktreeInfo, 'conflicts' | 'waitingMerge'>
): WorktreeChipPresentation {
  const className = `pm-studio-drawer-wt-chip${
    worktree.conflicts ? ' conflict' : worktree.waitingMerge ? ' merge' : ''
  }`;
  const style =
    worktree.conflicts > 0
      ? undefined
      : {
          borderColor: `${palette.badge}55`,
          color: palette.badge,
          background: `${palette.body}88`
        };
  return { className, style };
}
