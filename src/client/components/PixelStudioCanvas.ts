import type {
  OfficeTask,
  PmLeader,
  PmPreferences,
  QuickQaSession,
  TaskStatus
} from '../../contracts/office-panel.schema.js';
import { computeBentoPodLayoutsCore, type BentoLayoutRaw } from '../../layout/bento-core.js';
import {
  compareTasksByStableSeatOrder,
  computeDismissingVisualState,
  type DismissingReadTaskEntry
} from '../desk-lifecycle.js';
import { renderIcon } from '../icons.js';
import { resolveTaskMergeUiPhase } from '../merge-ui-state.js';
import { isUnreadDoneTask, taskVisualStatus } from '../session-selectors.js';
import { getLeaderStandingQuickQas } from '../task-synthesis.js';
import {
  computeTaskElapsedMs,
  formatWorkerTimerText,
  resolveWorkerTimerTier,
  type ClockAnchor,
  type WorkerTimerDisplayMode
} from '../task-timer.js';
import type { ActiveTarget, ReactElementLike, ReactRuntime } from '../types.js';
import {
  buildWorktreePaletteMap,
  getWorktreeChipPresentation,
  resolveWorktreePalette,
  type WorktreePaletteMap
} from '../worktree-palette.js';

const WALL_H = 30;
const POD_W = 132;
const POD_H = 58;
const POD_GAP_X = 8;
const POD_GAP_Y = 8;
const PAD_X = 10;
const PAD_TOP = 38;
const ANIMATION_FRAME_INTERVAL_MS = 125;
const DISMISSING_FRAME_INTERVAL_MS = 50;
const LEGACY_TICK_MS = 1000 / 60;
const MAX_CANVAS_DPR = 2;
/** 4-beat gentle upward bounce sequence (logical px) when only the PM session itself is thinking/streaming. */
const SOLO_PM_BOUNCE_OFFSETS = [0, -1, -2, -1] as const;

function getNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function px(
  ctx2d: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  hgt: number,
  color: string
): void {
  ctx2d.fillStyle = color;
  ctx2d.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(hgt));
}

function drawWoodFloor(ctx2d: CanvasRenderingContext2D, mapW: number, mapH: number): void {
  const fullW = Math.ceil(mapW) + 2;
  px(ctx2d, 0, WALL_H, fullW, mapH - WALL_H + 2, '#241e22');
  const plankColors = ['#262024', '#231d21', '#282226', '#251f23'];
  for (let y = WALL_H; y < mapH + 6; y += 6) {
    const r = Math.floor((y - WALL_H) / 6);
    px(ctx2d, 0, y, fullW, 5, plankColors[r % plankColors.length]!);
    px(ctx2d, 0, y + 5, fullW, 1, '#1c171b');
    const offset = (r % 3) * 18;
    for (let x = offset; x < fullW; x += 48) {
      px(ctx2d, x, y, 1, 5, '#1c171b');
      px(ctx2d, x + 1, y, 1, 5, 'rgba(255,235,215,0.025)');
    }
  }
}

function drawBackWallStatic(ctx2d: CanvasRenderingContext2D, mapW: number): void {
  const fullW = Math.ceil(mapW) + 2;
  px(ctx2d, 0, 0, fullW, WALL_H - 2, '#2a2634');
  px(ctx2d, 0, WALL_H - 4, fullW, 4, '#38303b');
  px(ctx2d, 0, WALL_H - 1, fullW, 1, '#1a151b');

  const usableW = Math.max(0, mapW - 58);
  let b = 0;
  for (let wx = 12; wx + 44 < usableW; wx += 58) {
    if (b === 2 && usableW > 190) {
      px(ctx2d, wx, 6, 36, 15, '#4a3a35');
      px(ctx2d, wx + 2, 8, 32, 11, '#e2e8f0');
      px(ctx2d, wx + 5, 10, 10, 2, '#5b8def');
      px(ctx2d, wx + 5, 14, 14, 2, '#34d399');
      px(ctx2d, wx + 21, 10, 8, 2, '#f59e0b');
      px(ctx2d, wx + 21, 14, 10, 2, '#a78bfa');
    } else {
      px(ctx2d, wx, 5, 36, 16, '#3f3848');
      px(ctx2d, wx + 2, 7, 32, 12, '#121a2e');
      px(ctx2d, wx + 17, 7, 2, 12, '#3f3848');
      px(ctx2d, wx + 6, 10, 1, 1, '#fef08a');
      px(ctx2d, wx + 27, 9, 1, 1, '#93c5fd');
      px(ctx2d, wx + 4, 14, 6, 5, '#1a2642');
      px(ctx2d, wx + 11, 13, 5, 6, '#223052');
      px(ctx2d, wx + 21, 14, 6, 5, '#19243d');
      px(ctx2d, wx + 28, 12, 5, 7, '#202e4d');
      px(ctx2d, wx + 13, 15, 1, 1, '#fbbf24');
      px(ctx2d, wx + 24, 16, 1, 1, '#60a5fa');
      px(ctx2d, wx + 2, WALL_H, 32, 5, 'rgba(147, 197, 253, 0.035)');
    }
    const lx = wx + 44;
    if (lx + 6 < usableW) {
      px(ctx2d, lx, 10, 4, 5, '#fbbf24');
      px(ctx2d, lx + 1, 11, 2, 3, '#fef3c7');
      px(ctx2d, lx - 4, 7, 12, 13, 'rgba(251, 191, 36, 0.06)');
    }
    b++;
  }

  if (mapW >= 95) {
    const cx = mapW - 54;
    px(ctx2d, cx, 16, 24, 13, '#4b3832');
    px(ctx2d, cx, 16, 24, 2, '#694e45');
    px(ctx2d, cx + 3, 10, 8, 7, '#3c4358');
    px(ctx2d, cx + 5, 12, 4, 3, '#171a24');
    px(ctx2d, cx + 15, 13, 4, 3, '#f8fafc');

    const sx = mapW - 24;
    px(ctx2d, sx, 6, 18, 23, '#24293a');
    px(ctx2d, sx + 2, 8, 14, 19, '#141724');
    for (let r = 0; r < 5; r++) {
      px(ctx2d, sx + 4, 10 + r * 3.5, 10, 2, '#282f46');
    }
  }
}

function drawBackWallAnimatedLeds(ctx2d: CanvasRenderingContext2D, mapW: number, f: number): void {
  if (mapW < 95) return;
  const cx = mapW - 54;
  px(ctx2d, cx + 8, 11, 2, 1, Math.floor(f / 30) % 2 ? '#34d399' : '#065f46');

  const sx = mapW - 24;
  for (let r = 0; r < 5; r++) {
    const on = (Math.floor(f / 20) + r) % 3 !== 0;
    px(ctx2d, sx + 12, 10 + r * 3.5, 2, 2, on ? '#34d399' : '#18362f');
  }
}

function drawSubagentPapers(ctx2d: CanvasRenderingContext2D, x: number, y: number, count: number): void {
  const stacks = Math.min(3, count);
  for (let i = 0; i < stacks; i++) {
    const sy = y - i * 2;
    px(ctx2d, x, sy, 5, 3, '#cbd5e1');
    px(ctx2d, x + 1, sy, 4, 2, '#f8fafc');
    px(ctx2d, x + 1, sy + 1, 3, 1, i % 2 === 0 ? '#5b8def' : '#34d399');
  }
}

function drawMiniMonitor(
  ctx2d: CanvasRenderingContext2D,
  x: number,
  y: number,
  status: string,
  accent: string,
  f: number
): void {
  px(ctx2d, x + 3, y + 6, 3, 1, '#42475e');
  px(ctx2d, x, y, 9, 6, '#2e3347');
  px(
    ctx2d,
    x + 1,
    y + 1,
    7,
    4,
    status === 'empty'
      ? '#161924'
      : status === 'error'
        ? '#2c1217'
        : status === 'done'
          ? '#0c261d'
          : '#0f1629'
  );
  if (status === 'running') {
    const s = Math.floor(f / 16) % 3;
    px(ctx2d, x + 2, y + 2, 3 + s, 1, accent);
    px(ctx2d, x + 2, y + 4, 5 - (s % 2), 1, '#34d399');
  } else if (status === 'confirm') {
    px(ctx2d, x + 2, y + 2, 5, 1, '#facc15');
    px(ctx2d, x + 2, y + 4, 4, 1, '#a16207');
  } else if (status === 'error') {
    px(ctx2d, x + 2, y + 2, 5, 1, '#f87171');
    px(ctx2d, x + 2, y + 4, 5, 1, '#ef4444');
  } else if (status === 'done') {
    px(ctx2d, x + 2, y + 2, 5, 1, '#34d399');
    px(ctx2d, x + 2, y + 4, 3, 1, '#6ee7b7');
  } else if (status === 'idle') {
    px(ctx2d, x + 2, y + 3, 4, 1, '#3f475c');
  }
}

function drawGreenDoneBubble(ctx2d: CanvasRenderingContext2D, bx: number, by: number): void {
  px(ctx2d, bx, by, 7, 7, '#16a34a');
  px(ctx2d, bx + 1, by, 5, 1, '#4ade80');
  px(ctx2d, bx + 1, by + 4, 1, 1, '#ffffff');
  px(ctx2d, bx + 2, by + 5, 1, 1, '#ffffff');
  px(ctx2d, bx + 3, by + 4, 1, 1, '#ffffff');
  px(ctx2d, bx + 4, by + 3, 1, 1, '#ffffff');
  px(ctx2d, bx + 5, by + 2, 1, 1, '#ffffff');
}

function drawDeskSurface(
  ctx2d: CanvasRenderingContext2D,
  dx: number,
  dy: number,
  task: OfficeTask | undefined,
  worktreePalettes: WorktreePaletteMap
): void {
  if (!task) {
    px(ctx2d, dx, dy + 13, 18, 7, '#3a3442');
    px(ctx2d, dx, dy + 13, 18, 2, '#4e4659');
    return;
  }
  if (task.worktree) {
    const pal = resolveWorktreePalette(worktreePalettes, task.pmId, task.worktree.branch);
    px(ctx2d, dx, dy + 13, 18, 7, pal.body);
    px(ctx2d, dx, dy + 13, 18, 2, pal.top);
    px(ctx2d, dx + 1, dy + 19, 16, 1, pal.badge);
    px(ctx2d, dx + 14, dy + 15, 1, 3, pal.badge);
    px(ctx2d, dx + 16, dy + 15, 1, 2, pal.badge);
    px(ctx2d, dx + 15, dy + 17, 1, 1, pal.badge);
  } else {
    px(ctx2d, dx, dy + 13, 18, 7, '#523f2e');
    px(ctx2d, dx, dy + 13, 18, 2, '#735a43');
    px(ctx2d, dx + 1, dy + 19, 16, 1, '#9c7c5c');
    px(ctx2d, dx + 1, dy + 15, 4, 3, '#efe6d5');
    px(ctx2d, dx + 2, dy + 16, 2, 1, '#9c7c5c');
  }
}

type SeatedCharBobMode = 'idle' | 'working' | 'active_bounce';

function drawSeatedChar(
  ctx2d: CanvasRenderingContext2D,
  x: number,
  y: number,
  opts: {
    isLeader: boolean;
    skin: string;
    hair: string;
    shirt: string;
    accent: string;
    status: string;
    isWorking: boolean;
    bobMode?: SeatedCharBobMode;
    raiseHand: boolean;
    suppressRunningDot?: boolean;
  },
  f: number
): void {
  const bobMode: SeatedCharBobMode = opts.bobMode ?? (opts.isWorking ? 'working' : 'idle');
  const bob =
    bobMode === 'active_bounce'
      ? SOLO_PM_BOUNCE_OFFSETS[Math.floor(f / 8) % SOLO_PM_BOUNCE_OFFSETS.length]!
      : bobMode === 'working'
        ? Math.floor(f / 12) % 2
        : 0;
  const cy = y + bob;
  px(ctx2d, x - 1, y + 5, 9, 6, '#2a2d3d');
  px(ctx2d, x, cy + 7, 7, 5, opts.shirt);
  px(ctx2d, x + 1, cy + 7, 5, 1, opts.accent);

  if (opts.raiseHand) {
    px(ctx2d, x - 1, cy + 8, 1, 3, opts.skin);
    px(ctx2d, x + 7, cy + 3, 1, 5, opts.shirt);
    px(ctx2d, x + 7, cy + 1, 2, 2, opts.skin);
  } else if (opts.isWorking) {
    const a = Math.floor(f / 10) % 2;
    px(ctx2d, x - 1, cy + 8 + a, 1, 2, opts.skin);
    px(ctx2d, x + 7, cy + 9 - a, 1, 2, opts.skin);
  } else {
    px(ctx2d, x - 1, cy + 9, 1, 2, opts.skin);
    px(ctx2d, x + 7, cy + 9, 1, 2, opts.skin);
  }

  px(ctx2d, x + 1, cy + 2, 5, 5, opts.skin);
  px(ctx2d, x, cy + 1, 7, 2, opts.hair);
  const blink = f % 340 >= 330;
  px(ctx2d, x + 2, cy + (blink ? 5 : 4), 1, 1, '#12131d');
  px(ctx2d, x + 4, cy + (blink ? 5 : 4), 1, 1, '#12131d');

  if (opts.isLeader) {
    px(ctx2d, x + 1, cy - 1, 5, 1, '#facc15');
    px(ctx2d, x + 1, cy - 2, 1, 1, '#fef08a');
    px(ctx2d, x + 3, cy - 2, 1, 1, '#fef08a');
    px(ctx2d, x + 5, cy - 2, 1, 1, '#fef08a');
  } else {
    px(ctx2d, x, cy + 3, 1, 2, opts.accent);
    px(ctx2d, x + 6, cy + 3, 1, 2, opts.accent);
  }

  if (opts.status === 'error') {
    px(ctx2d, x + 7, cy - 5, 7, 7, '#dc2626');
    px(ctx2d, x + 8, cy - 5, 5, 1, '#f87171');
    px(ctx2d, x + 10, cy - 4, 1, 3, '#ffffff');
    px(ctx2d, x + 10, cy + 0, 1, 1, '#ffffff');
  } else if (opts.status === 'confirm') {
    px(ctx2d, x + 7, cy - 5, 7, 7, '#facc15');
    px(ctx2d, x + 8, cy - 5, 5, 1, '#fef08a');
    px(ctx2d, x + 9, cy - 4, 3, 1, '#1a1608');
    px(ctx2d, x + 11, cy - 3, 1, 1, '#1a1608');
    px(ctx2d, x + 10, cy - 2, 1, 1, '#1a1608');
    px(ctx2d, x + 10, cy + 0, 1, 1, '#1a1608');
  } else if (opts.raiseHand || opts.status === 'done') {
    drawGreenDoneBubble(ctx2d, x + 7, cy - 5);
  } else if (opts.status === 'running' && !opts.suppressRunningDot) {
    const on = Math.floor(f / 22) % 2 === 0;
    px(ctx2d, x + 8, cy - 1, 2, 2, on ? '#34d399' : '#1b7a58');
  }
}

function drawStandingQuickQa(
  ctx2d: CanvasRenderingContext2D,
  x: number,
  y: number,
  f: number,
  isSelected: boolean,
  isHover: boolean,
  qaStatus: 'running' | 'confirm' | 'done' | 'error' | 'idle',
  suppressThinkingBubble = false
): void {
  if (isSelected || isHover) {
    px(ctx2d, x - 2, y - 6, 12, 24, 'rgba(56, 189, 248, 0.2)');
    ctx2d.strokeStyle = '#38bdf8';
    ctx2d.lineWidth = 0.75;
    ctx2d.strokeRect(x - 1.5, y - 5.5, 11, 23);
  }
  px(ctx2d, x + 1, y + 15, 6, 2, 'rgba(0,0,0,0.4)');
  px(ctx2d, x + 1, y + 12, 2, 4, '#334155');
  px(ctx2d, x + 5, y + 12, 2, 4, '#334155');
  px(ctx2d, x + 1, y + 7, 6, 5, '#cbd5e1');
  px(ctx2d, x + 2, y + 8, 4, 2, '#38bdf8');
  px(ctx2d, x, y + 8, 1, 3, '#f3c6a5');
  px(ctx2d, x + 7, y + 8, 1, 3, '#f3c6a5');
  px(ctx2d, x + 1, y + 2, 6, 5, '#f3c6a5');
  px(ctx2d, x + 1, y + 1, 6, 2, '#1e293b');
  px(ctx2d, x + 2, y + 4, 1, 1, '#0f172a');
  if (qaStatus === 'done') {
    px(ctx2d, x + 1, y - 6, 7, 7, '#10b981');
    px(ctx2d, x + 2, y - 3, 1, 1, '#ffffff');
    px(ctx2d, x + 3, y - 2, 1, 1, '#ffffff');
    px(ctx2d, x + 4, y - 3, 1, 1, '#ffffff');
    px(ctx2d, x + 5, y - 4, 1, 1, '#ffffff');
    px(ctx2d, x + 6, y - 5, 1, 1, '#ffffff');
  } else if (qaStatus === 'confirm') {
    px(ctx2d, x + 1, y - 6, 7, 7, '#facc15');
    px(ctx2d, x + 2, y - 6, 5, 1, '#fef08a');
    px(ctx2d, x + 3, y - 5, 3, 1, '#1a1608');
    px(ctx2d, x + 5, y - 4, 1, 1, '#1a1608');
    px(ctx2d, x + 4, y - 3, 1, 1, '#1a1608');
    px(ctx2d, x + 4, y - 1, 1, 1, '#1a1608');
  } else if (qaStatus === 'error') {
    px(ctx2d, x + 1, y - 6, 7, 7, '#ef4444');
    px(ctx2d, x + 4, y - 5, 1, 3, '#ffffff');
    px(ctx2d, x + 4, y - 1, 1, 1, '#ffffff');
  } else if (qaStatus === 'running' && !suppressThinkingBubble) {
    px(ctx2d, x - 1, y - 4, 8, 4, '#e0f2fe');
    const d = Math.floor(f / 26) % 3;
    px(ctx2d, x, y - 2, 1, 1, d === 0 ? '#0284c7' : '#7dd3fc');
    px(ctx2d, x + 2, y - 2, 1, 1, d === 1 ? '#0284c7' : '#7dd3fc');
    px(ctx2d, x + 4, y - 2, 1, 1, d === 2 ? '#0284c7' : '#7dd3fc');
  }
}

interface QueuedTimerCapsule {
  readonly kind: 'worker' | 'qa';
  readonly anchorX: number;
  readonly anchorBottomY: number;
  readonly stemPx: number;
  readonly ultra: boolean;
  readonly text: string;
  readonly elapsedMs: number;
}

function drawTimerCapsulesOverlay(
  ctx2d: CanvasRenderingContext2D,
  queue: readonly QueuedTimerCapsule[],
  scale: number,
  dpr: number,
  f: number,
  canvasCssW: number
): void {
  if (queue.length === 0) return;
  const pulse = Math.floor(f / 14) % 2 === 0;
  const baseFontSize = scale <= 1.5 ? 8.5 : scale <= 1.85 ? 9.5 : 11;
  const basePillH = scale <= 1.5 ? 12 : scale <= 1.85 ? 14 : 15;
  const dotSize = scale <= 1.5 ? 2 : 3;
  const padX = scale <= 1.5 ? 3 : 4;
  const innerGap = scale <= 1.5 ? 2 : 3;

  ctx2d.save();
  ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx2d.textBaseline = 'middle';
  ctx2d.textAlign = 'left';

  let lastFont = '';
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i]!;
    const fontSize = item.kind === 'qa' && item.ultra ? Math.max(8, baseFontSize - 0.8) : baseFontSize;
    const pillH = item.kind === 'qa' && item.ultra ? Math.max(11, basePillH - 1) : basePillH;
    const nextFont = `700 ${fontSize}px ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace`;
    if (nextFont !== lastFont) {
      ctx2d.font = nextFont;
      lastFont = nextFont;
    }

    let bgColor: string;
    let borderColor: string;
    let dotColor: string;
    let textColor: string;
    if (item.kind === 'qa') {
      bgColor = 'rgba(8, 22, 36, 0.92)';
      borderColor = 'rgba(56, 189, 248, 0.58)';
      dotColor = pulse ? '#38bdf8' : '#0284c7';
      textColor = '#e0f2fe';
    } else {
      const tier = resolveWorkerTimerTier(item.elapsedMs);
      if (tier === 'hot') {
        bgColor = 'rgba(30, 14, 18, 0.92)';
        borderColor = 'rgba(248, 113, 113, 0.58)';
        dotColor = pulse ? '#f87171' : '#991b1b';
        textColor = '#fecaca';
      } else if (tier === 'warm') {
        bgColor = 'rgba(28, 22, 10, 0.92)';
        borderColor = 'rgba(251, 191, 36, 0.52)';
        dotColor = pulse ? '#fbbf24' : '#92400e';
        textColor = '#fde68a';
      } else {
        bgColor = 'rgba(11, 16, 28, 0.90)';
        borderColor = 'rgba(52, 211, 153, 0.44)';
        dotColor = pulse ? '#34d399' : '#0f766e';
        textColor = '#f1f5f9';
      }
    }

    const textW = Math.ceil(ctx2d.measureText(item.text).width);
    const pillW = textW + padX * 2 + dotSize + innerGap;
    const cx = Math.round(item.anchorX * scale);
    const bottomY = Math.round(item.anchorBottomY * scale);
    const maxX = Math.max(2, Math.floor(canvasCssW - pillW - 2));
    const x = Math.min(maxX, Math.max(2, Math.round(cx - pillW / 2)));
    const y = Math.max(2, Math.round(bottomY - pillH));

    if (item.stemPx > 0) {
      ctx2d.fillStyle = borderColor;
      ctx2d.fillRect(cx, y + pillH, 1, Math.round(item.stemPx));
    }

    // Crisp pixel-cut corner capsule
    ctx2d.fillStyle = bgColor;
    ctx2d.fillRect(x + 1, y, pillW - 2, pillH);
    ctx2d.fillRect(x, y + 1, pillW, pillH - 2);

    // 1px pixel-stepped border
    ctx2d.fillStyle = borderColor;
    ctx2d.fillRect(x + 1, y, pillW - 2, 1);
    ctx2d.fillRect(x + 1, y + pillH - 1, pillW - 2, 1);
    ctx2d.fillRect(x, y + 1, 1, pillH - 2);
    ctx2d.fillRect(x + pillW - 1, y + 1, 1, pillH - 2);

    // Pulsing square LED dot
    const dotY = Math.round(y + (pillH - dotSize) / 2);
    ctx2d.fillStyle = dotColor;
    ctx2d.fillRect(x + padX, dotY, dotSize, dotSize);

    // Tabular monospace text
    ctx2d.fillStyle = textColor;
    ctx2d.fillText(item.text, x + padX + dotSize + innerGap, Math.round(y + pillH / 2) + 0.5);
  }
  ctx2d.restore();
}

const QA_STEP_X = 11;

function getQaHitId(leaderId: string, qa: QuickQaSession, qIdx: number): string {
  return qa.sessionId ?? `${leaderId}:qa:${qIdx}`;
}

function isQuickQaActive(qa: QuickQaSession, qaTaskById: ReadonlyMap<string, OfficeTask>, leaderId: string, qIdx: number): boolean {
  const hitId = getQaHitId(leaderId, qa, qIdx);
  const matchedTask = qaTaskById.get(hitId) ?? (qa.sessionId ? qaTaskById.get(qa.sessionId) : undefined);
  if (matchedTask) {
    return matchedTask.read !== true;
  }
  return !(qa.status === 'done' && qa.read === true);
}

interface Hitbox {
  readonly type: 'leader' | 'qa' | 'task' | 'pod';
  readonly id: string;
  readonly pmId: string;
  readonly sessionId?: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface HoverState {
  readonly hit: Hitbox;
  readonly clientX: number;
  readonly clientY: number;
}

interface PreparedLeaderGroup {
  readonly leader: PmLeader;
  readonly idx: number;
  readonly lay: BentoLayoutRaw;
  readonly sortedTasks: readonly OfficeTask[];
  readonly standingQas: readonly QuickQaSession[];
  readonly qaTasks: readonly OfficeTask[];
  readonly hasError: boolean;
  readonly hasConfirm: boolean;
  readonly hasDone: boolean;
  readonly hasRunning: boolean;
  readonly isSoloPmThinking: boolean;
  readonly leaderStatus: 'error' | 'confirm' | 'done' | 'running' | 'idle';
  readonly hasQuickQa: boolean;
}

interface LayoutCache {
  readonly leaders: readonly PmLeader[];
  readonly tasks: readonly OfficeTask[];
  readonly dismissingReadTasks: Readonly<Record<string, DismissingReadTaskEntry>> | undefined;
  readonly pixelScale: number;
  readonly clientW: number;
  readonly clientH: number;
  readonly dpr: number;
  readonly mapW: number;
  readonly mapH: number;
  readonly targetCssW: number;
  readonly targetCssH: number;
  readonly targetBufW: number;
  readonly targetBufH: number;
  readonly nextStyleW: string;
  readonly nextStyleH: string;
  readonly groups: readonly PreparedLeaderGroup[];
  readonly hitboxes: readonly Hitbox[];
  readonly worktreePalettes: WorktreePaletteMap;
}

interface StaticBgCache {
  readonly canvas: HTMLCanvasElement;
  readonly bufW: number;
  readonly bufH: number;
  readonly scale: number;
  readonly dpr: number;
}

function buildLayoutCache(
  leaders: readonly PmLeader[],
  tasks: readonly OfficeTask[],
  dismissingReadTasks: Readonly<Record<string, DismissingReadTaskEntry>> | undefined,
  scale: number,
  clientW: number,
  clientH: number,
  dpr: number
): LayoutCache {
  const minContentLogicalW = PAD_X * 2 + POD_W;
  const minContentCssW = Math.ceil(minContentLogicalW * scale);
  const needsHScroll = clientW < minContentCssW;
  const targetCssW = needsHScroll ? minContentCssW : clientW;
  const logicalW = targetCssW / scale;

  const gridCols = Math.max(1, Math.floor((logicalW - PAD_X * 2 + POD_GAP_X) / (POD_W + POD_GAP_X)));
  const gridW = gridCols * POD_W + (gridCols - 1) * POD_GAP_X;
  const gridStartX = Math.max(PAD_X, Math.floor((logicalW - gridW) / 2));

  const deskTasks = tasks.filter((t) => t.kind !== 'qa' && t.status !== 'queued');
  const qaTasksAll = tasks.filter((t) => t.kind === 'qa');

  const bento = computeBentoPodLayoutsCore(leaders, deskTasks, {
    podW: POD_W,
    podH: POD_H,
    gapX: POD_GAP_X,
    gapY: POD_GAP_Y,
    padTop: PAD_TOP,
    gridStartX,
    gridCols
  });

  const contentLogicalH =
    PAD_TOP + bento.totalRows * POD_H + Math.max(0, bento.totalRows - 1) * POD_GAP_Y + 48;
  const contentCssH = Math.ceil(contentLogicalH * scale);
  const needsVScroll = contentCssH > clientH;
  const targetCssH = needsVScroll ? contentCssH : clientH;

  const mapW = logicalW;
  const mapH = targetCssH / scale;
  const targetBufW = Math.max(1, Math.round(targetCssW * dpr));
  const targetBufH = Math.max(1, Math.round(targetCssH * dpr));
  const nextStyleW = needsHScroll ? `${targetCssW}px` : '100%';
  const nextStyleH = needsVScroll ? `${targetCssH}px` : '100%';

  const layMap = new Map<string, BentoLayoutRaw>();
  for (const lay of bento.layouts) {
    layMap.set(lay.leaderId, lay);
  }

  const tasksByPm = new Map<string, OfficeTask[]>();
  for (const t of deskTasks) {
    const bucket = tasksByPm.get(t.pmId);
    if (bucket) {
      bucket.push(t);
    } else {
      tasksByPm.set(t.pmId, [t]);
    }
  }
  const qaTasksByPm = new Map<string, OfficeTask[]>();
  for (const t of qaTasksAll) {
    const bucket = qaTasksByPm.get(t.pmId);
    if (bucket) {
      bucket.push(t);
    } else {
      qaTasksByPm.set(t.pmId, [t]);
    }
  }

  const groups: PreparedLeaderGroup[] = [];
  const hitboxes: Hitbox[] = [];

  leaders.forEach((leader, idx) => {
    const lay = layMap.get(leader.id);
    if (!lay) return;
    const { x: bx, y: by, w: bw, h: bh, colSpan, desksPerRow, deskRows } = lay;
    const pmTasks = tasksByPm.get(leader.id) ?? [];
    const pmQaTasks = qaTasksByPm.get(leader.id) ?? [];
    const sortedTasks = [...pmTasks].sort((a, b) => compareTasksByStableSeatOrder(a, b));
    const standingQas = getLeaderStandingQuickQas(leader);
    const qaTaskById = new Map(pmQaTasks.map((t) => [t.id, t]));

    let hasError = false;
    let hasConfirm = false;
    let hasDone = false;
    let hasRunning = false;
    for (const t of pmTasks) {
      if (dismissingReadTasks?.[t.id]) continue;
      if (t.status === 'error') hasError = true;
      else if (t.status === 'confirm') hasConfirm = true;
      else if (isUnreadDoneTask(t)) hasDone = true;
      else if (t.status === 'running') hasRunning = true;
    }
    standingQas.forEach((qa, qIdx) => {
      const matchedTask =
        qaTaskById.get(getQaHitId(leader.id, qa, qIdx)) ??
        (qa.sessionId ? qaTaskById.get(qa.sessionId) : undefined);
      if (matchedTask) {
        if (dismissingReadTasks?.[matchedTask.id] || matchedTask.read === true) return;
        if (matchedTask.status === 'error') hasError = true;
        else if (matchedTask.status === 'confirm') hasConfirm = true;
        else if (matchedTask.status === 'done') hasDone = true;
        else if (matchedTask.status === 'running') hasRunning = true;
      } else {
        const qaStatus = qa.status ?? 'done';
        if (qaStatus === 'done' && qa.read === true) return;
        if (qaStatus === 'error') hasError = true;
        else if (qaStatus === 'confirm') hasConfirm = true;
        else if (qaStatus === 'done') hasDone = true;
        else if (qaStatus === 'running') hasRunning = true;
      }
    });

    const pmSelfRunning = Boolean(leader.pmRunning);
    const isSoloPmThinking = pmSelfRunning && !hasRunning;
    const leaderStatus: PreparedLeaderGroup['leaderStatus'] = hasError
      ? 'error'
      : hasConfirm
        ? 'confirm'
        : hasDone
          ? 'done'
          : hasRunning || pmSelfRunning
            ? 'running'
            : 'idle';
    const hasQuickQa = standingQas.length > 0;

    groups.push({
      leader,
      idx,
      lay,
      sortedTasks,
      standingQas,
      qaTasks: pmQaTasks,
      hasError,
      hasConfirm,
      hasDone,
      hasRunning,
      isSoloPmThinking,
      leaderStatus,
      hasQuickQa
    });

    const lx = bx + 6;
    const ly = by + 19;
    const rowStrideY = 62;
    const maxQaPerRow = lay.maxQaPerRow;
    if (hasQuickQa) {
      hitboxes.push({
        type: 'leader',
        id: leader.id,
        pmId: leader.id,
        x: bx + 2,
        y: by + 2,
        w: 26,
        h: Math.min(bh - 4, 54)
      });
      standingQas.forEach((qa, qIdx) => {
        const qRow = Math.floor(qIdx / maxQaPerRow);
        const qCol = qIdx % maxQaPerRow;
        const qx = lx + 24 + qCol * QA_STEP_X;
        const qy = ly + 8 + qRow * rowStrideY;
        hitboxes.push({
          type: 'qa',
          id: getQaHitId(leader.id, qa, qIdx),
          pmId: leader.id,
          ...(qa.sessionId ? { sessionId: qa.sessionId } : {}),
          x: qx - 1,
          y: qy - 6,
          w: 10,
          h: 24
        });
      });
    } else {
      hitboxes.push({
        type: 'leader',
        id: leader.id,
        pmId: leader.id,
        x: bx + 2,
        y: by + 2,
        w: 44,
        h: Math.min(bh - 4, 54)
      });
    }

    const totalDesks = desksPerRow * deskRows;
    const stepX = colSpan === 2 ? 27 : 26;
    const deskStartX = lay.deskStartX;
    for (let sIdx = 0; sIdx < totalDesks; sIdx++) {
      const task = sortedTasks[sIdx];
      if (!task) continue;
      const rIdx = Math.floor(sIdx / desksPerRow);
      const cIdx = sIdx % desksPerRow;
      const dx = deskStartX + cIdx * stepX;
      const dy = by + 20 + rIdx * rowStrideY;
      hitboxes.push({
        type: 'task',
        id: task.id,
        pmId: leader.id,
        x: dx - 2,
        y: dy - 5,
        w: 22,
        h: 32
      });
    }

    hitboxes.push({ type: 'pod', id: leader.id, pmId: leader.id, x: bx, y: by, w: bw, h: bh });
  });

  return {
    leaders,
    tasks,
    dismissingReadTasks,
    pixelScale: scale,
    clientW,
    clientH,
    dpr,
    mapW,
    mapH,
    targetCssW,
    targetCssH,
    targetBufW,
    targetBufH,
    nextStyleW,
    nextStyleH,
    groups,
    hitboxes,
    worktreePalettes: buildWorktreePaletteMap(tasks)
  };
}

function createStaticBgCache(
  bufW: number,
  bufH: number,
  mapW: number,
  mapH: number,
  scale: number,
  dpr: number
): StaticBgCache | null {
  if (typeof document === 'undefined') return null;
  const offscreen = document.createElement('canvas');
  offscreen.width = bufW;
  offscreen.height = bufH;
  const offCtx = offscreen.getContext('2d');
  if (!offCtx) return null;
  offCtx.imageSmoothingEnabled = false;
  offCtx.scale(scale * dpr, scale * dpr);
  drawWoodFloor(offCtx, mapW, mapH);
  drawBackWallStatic(offCtx, mapW);
  return { canvas: offscreen, bufW, bufH, scale, dpr };
}

export interface PixelStudioCanvasProps {
  readonly leaders: readonly PmLeader[];
  readonly tasks: readonly OfficeTask[];
  readonly globalPreferences?: PmPreferences;
  readonly dismissingReadTasks?: Readonly<Record<string, DismissingReadTaskEntry>>;
  readonly worktreePalettes?: WorktreePaletteMap;
  readonly clockAnchor?: ClockAnchor | null;
  readonly timerDisplayMode?: WorkerTimerDisplayMode;
  readonly activeTarget: ActiveTarget | null;
  readonly loading?: boolean;
  readonly pixelScale: number;
  readonly showWorkbench: boolean;
  readonly onScaleChange: (scale: number) => void;
  readonly onTimerDisplayModeChange?: (mode: WorkerTimerDisplayMode) => void;
  readonly onToggleWorkbench: () => void;
  readonly onSelectTarget: (target: ActiveTarget) => void;
  readonly onOpenNativeSession: (sessionId: string) => void;
}

export function createPixelStudioCanvas(React: ReactRuntime) {
  const h = React.createElement;

  return function PixelStudioCanvas(props: PixelStudioCanvasProps): ReactElementLike {
    const scrollRef = React.useRef<HTMLDivElement>(null);
    const canvasRef = React.useRef<HTMLCanvasElement>(null);
    const hitboxesRef = React.useRef<readonly Hitbox[]>([]);
    const hoveredRef = React.useRef<Hitbox | null>(null);
    const mapSizeRef = React.useRef<{ w: number; h: number }>({ w: 480, h: 320 });
    const requestRedrawRef = React.useRef<(() => void) | null>(null);
    const hoverCardRef = React.useRef<HTMLDivElement>(null);
    const hoverTimerRef = React.useRef<HTMLSpanElement>(null);

    const [hoverState, setHoverState] = React.useState<HoverState | null>(null);
    const worktreePalettes = React.useMemo(
      () => props.worktreePalettes ?? buildWorktreePaletteMap(props.tasks),
      [props.worktreePalettes, props.tasks]
    );

    const propsRef = React.useRef<PixelStudioCanvasProps>(props);
    propsRef.current = props;
    const hasLeaders = props.leaders.length > 0;

    React.useEffect(() => {
      if (!hasLeaders) {
        requestRedrawRef.current = null;
        return;
      }

      let disposed = false;
      let rafId = 0;
      let timerId: ReturnType<typeof setTimeout> | null = null;
      let isIntersecting = true;
      let lastDrawAt = 0;
      const startTimeMs = getNowMs();

      let layoutCache: LayoutCache | null = null;
      let bgCache: StaticBgCache | null = null;
      let observedScroller: HTMLDivElement | null = null;
      let resizeObserver: ResizeObserver | null = null;
      let intersectionObserver: IntersectionObserver | null = null;

      const handleScrollerScroll = () => {
        requestImmediateDraw();
      };

      const syncObservedScroller = () => {
        const nextScroller = scrollRef.current;
        if (nextScroller === observedScroller) return;
        if (observedScroller) {
          resizeObserver?.unobserve(observedScroller);
          intersectionObserver?.unobserve(observedScroller);
          observedScroller.removeEventListener?.('scroll', handleScrollerScroll);
        }
        observedScroller = nextScroller;
        isIntersecting = true;
        if (nextScroller) {
          resizeObserver?.observe(nextScroller);
          intersectionObserver?.observe(nextScroller);
          nextScroller.addEventListener?.('scroll', handleScrollerScroll, { passive: true });
        }
      };

      const isVisible = () =>
        !disposed &&
        isIntersecting &&
        (typeof document === 'undefined' || !document.hidden);

      const cancelScheduled = () => {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      };

      const scheduleNextTick = (delayMs?: number) => {
        if (!isVisible() || rafId !== 0 || timerId !== null) return;
        const waitMs =
          delayMs ?? Math.max(16, ANIMATION_FRAME_INTERVAL_MS - (getNowMs() - lastDrawAt));
        timerId = setTimeout(() => {
          timerId = null;
          if (!isVisible() || rafId !== 0) return;
          rafId = requestAnimationFrame(renderFrame);
        }, waitMs);
      };

      const requestImmediateDraw = () => {
        syncObservedScroller();
        if (!isVisible()) return;
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        if (rafId === 0) {
          rafId = requestAnimationFrame(renderFrame);
        }
      };

      const renderFrame = () => {
        rafId = 0;
        syncObservedScroller();
        if (!isVisible()) return;

        const canvas = canvasRef.current;
        const scroller = scrollRef.current;
        if (!canvas || !scroller) {
          scheduleNextTick(250);
          return;
        }

        const clientW = scroller.clientWidth;
        const clientH = scroller.clientHeight;
        if (clientW <= 0 || clientH <= 0) {
          if (typeof ResizeObserver === 'undefined') {
            scheduleNextTick(400);
          }
          return;
        }

        const ctx2d = canvas.getContext('2d');
        if (!ctx2d) return;

        const now = getNowMs();
        lastDrawAt = now;
        const f = Math.floor((now - startTimeMs) / LEGACY_TICK_MS);
        const cur = propsRef.current;
        const scale = cur.pixelScale;
        const rawDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        const dpr = Math.min(MAX_CANVAS_DPR, Math.max(1, rawDpr));

        if (
          !layoutCache ||
          layoutCache.leaders !== cur.leaders ||
          layoutCache.tasks !== cur.tasks ||
          layoutCache.dismissingReadTasks !== cur.dismissingReadTasks ||
          layoutCache.pixelScale !== scale ||
          layoutCache.clientW !== clientW ||
          layoutCache.clientH !== clientH ||
          layoutCache.dpr !== dpr
        ) {
          layoutCache = buildLayoutCache(
            cur.leaders,
            cur.tasks,
            cur.dismissingReadTasks,
            scale,
            clientW,
            clientH,
            dpr
          );
          mapSizeRef.current = { w: layoutCache.mapW, h: layoutCache.mapH };
          hitboxesRef.current = layoutCache.hitboxes;
        }

        const lay = layoutCache;
        if (canvas.style.width !== lay.nextStyleW) {
          canvas.style.width = lay.nextStyleW;
        }
        if (canvas.style.height !== lay.nextStyleH) {
          canvas.style.height = lay.nextStyleH;
        }
        if (canvas.width !== lay.targetBufW || canvas.height !== lay.targetBufH) {
          canvas.width = lay.targetBufW;
          canvas.height = lay.targetBufH;
        }

        if (
          !bgCache ||
          bgCache.bufW !== lay.targetBufW ||
          bgCache.bufH !== lay.targetBufH ||
          bgCache.scale !== scale ||
          bgCache.dpr !== dpr
        ) {
          if (bgCache) {
            bgCache.canvas.width = 0;
            bgCache.canvas.height = 0;
          }
          bgCache = createStaticBgCache(
            lay.targetBufW,
            lay.targetBufH,
            lay.mapW,
            lay.mapH,
            scale,
            dpr
          );
        }

        ctx2d.save();
        ctx2d.setTransform(1, 0, 0, 1, 0, 0);
        ctx2d.imageSmoothingEnabled = false;
        if (bgCache) {
          ctx2d.drawImage(bgCache.canvas, 0, 0);
          ctx2d.scale(scale * dpr, scale * dpr);
        } else {
          ctx2d.scale(scale * dpr, scale * dpr);
          drawWoodFloor(ctx2d, lay.mapW, lay.mapH);
          drawBackWallStatic(ctx2d, lay.mapW);
        }

        drawBackWallAnimatedLeds(ctx2d, lay.mapW, f);

        const hovered = hoveredRef.current;
        const frameWorktreePalettes = cur.worktreePalettes ?? lay.worktreePalettes;
        const timerMode: WorkerTimerDisplayMode = cur.timerDisplayMode ?? 'always';
        const timerQueue: QueuedTimerCapsule[] = [];
        let hoveredRunningElapsedMs: number | null = null;
        let hoveredRunningPrefix = '已运行 ';

        const scrollerEl = scrollRef.current;
        const cullEnabled = Boolean(scrollerEl && scrollerEl.clientHeight > 0 && lay.groups.length > 6);
        const visTopLogical = cullEnabled && scrollerEl ? scrollerEl.scrollTop / scale - 32 : -Infinity;
        const visBottomLogical =
          cullEnabled && scrollerEl
            ? (scrollerEl.scrollTop + scrollerEl.clientHeight) / scale + 32
            : Infinity;

        for (const group of lay.groups) {
          const {
            leader,
            idx,
            lay: podLay,
            sortedTasks,
            standingQas,
            qaTasks: pmQaTasks,
            hasError,
            hasConfirm,
            hasDone,
            hasRunning,
            isSoloPmThinking,
            leaderStatus,
            hasQuickQa
          } = group;
          const { x: bx, y: by, w: bw, h: bh, colSpan, rowSpan, desksPerRow, deskRows, maxQaPerRow, qaRows, dividerX, deskStartX } = podLay;
          if (cullEnabled && (by + bh < visTopLogical || by > visBottomLogical) && hovered?.pmId !== leader.id) {
            continue;
          }
          const totalDesks = desksPerRow * deskRows;
          const qaTaskById = new Map(pmQaTasks.map((t) => [t.id, t]));
          const activeDeskCount = sortedTasks.filter((task) => task.read !== true).length;
          const activeQaCount = standingQas.filter((qa, qIdx) =>
            isQuickQaActive(qa, qaTaskById, leader.id, qIdx)
          ).length;
          const activeTaskCount = activeDeskCount + activeQaCount;

          const isPodSelected = cur.activeTarget?.pmId === leader.id;
          const isPodHovered = hovered?.type === 'pod' && hovered.id === leader.id;

          px(ctx2d, bx, by, bw, bh, isPodSelected ? '#211f2c' : isPodHovered ? '#1f1d29' : '#1c1a24');
          px(ctx2d, bx, by, bw, 2, isPodSelected || isPodHovered ? leader.accent : '#463a39');
          px(ctx2d, bx, by + 2, 1, bh - 2, '#352c2e');
          px(ctx2d, bx + bw - 1, by + 2, 1, bh - 2, '#352c2e');
          px(ctx2d, bx, by + bh - 1, bw, 1, '#2b242a');

          if (isPodSelected) {
            ctx2d.strokeStyle = leader.accent;
            ctx2d.globalAlpha = 0.55 + Math.sin(f / 24) * 0.25;
            ctx2d.lineWidth = 1.1;
            ctx2d.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
            ctx2d.globalAlpha = 1;
          } else if (isPodHovered) {
            ctx2d.strokeStyle = leader.accent;
            ctx2d.globalAlpha = 0.35;
            ctx2d.lineWidth = 0.9;
            ctx2d.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
            ctx2d.globalAlpha = 1;
          }

          ctx2d.fillStyle = leader.accent;
          ctx2d.font = 'bold 5.5px monospace';
          ctx2d.fillText(leader.short, bx + 5, by + 9.5);

          ctx2d.fillStyle = hasError
            ? '#f87171'
            : hasConfirm
              ? '#facc15'
              : hasDone
                ? '#34d399'
                : hasRunning
                  ? '#5b8def'
                  : '#64748b';
          ctx2d.font = 'bold 5px monospace';
          ctx2d.fillText(`${activeTaskCount}`, bx + bw - (activeTaskCount >= 10 ? 14 : 10), by + 9.5);

          const lx = bx + 6;
          const ly = by + 19;
          const lHover = hovered?.type === 'leader' && hovered.id === leader.id;
          if (lHover || (cur.activeTarget?.type === 'leader' && cur.activeTarget.pmId === leader.id)) {
            px(ctx2d, lx - 2, ly - 5, hasQuickQa ? 24 : 38, 35, `${leader.accent}1e`);
          }

          px(ctx2d, lx, ly + 14, 21, 8, '#574138');
          px(ctx2d, lx, ly + 14, 21, 2, '#73574b');
          px(ctx2d, lx, ly + 22, 2, 3, '#3b2c26');
          px(ctx2d, lx + 19, ly + 22, 2, 3, '#3b2c26');

          drawSeatedChar(
            ctx2d,
            lx + 7,
            ly + 2,
            {
              isLeader: true,
              skin: leader.skin ?? '#f3c6a5',
              hair: leader.hair ?? '#2a2232',
              shirt: leader.shirt ?? '#3a66c4',
              accent: leader.accent,
              status: leaderStatus,
              isWorking: hasRunning || isSoloPmThinking,
              bobMode: isSoloPmThinking ? 'active_bounce' : hasRunning ? 'working' : 'idle',
              raiseHand: hasDone
            },
            f + idx * 31
          );
          drawMiniMonitor(ctx2d, lx + 2, ly + 12, leaderStatus, leader.accent, f + idx * 13);

          const rowStrideY = 62;
          if (hasQuickQa) {
            const runningQaByRow = new Map<number, number>();
            standingQas.forEach((qa, qIdx) => {
              if ((qa.status ?? 'done') === 'running' && qa.timer) {
                const qRow = Math.floor(qIdx / maxQaPerRow);
                runningQaByRow.set(qRow, (runningQaByRow.get(qRow) ?? 0) + 1);
              }
            });
            standingQas.forEach((qa, qIdx) => {
              const qRow = Math.floor(qIdx / maxQaPerRow);
              const qCol = qIdx % maxQaPerRow;
              const qx = lx + 24 + qCol * QA_STEP_X;
              const qy = ly + 8 + qRow * rowStrideY;
              const qaHitId = getQaHitId(leader.id, qa, qIdx);
              const qaSel =
                cur.activeTarget?.type === 'qa' &&
                cur.activeTarget.pmId === leader.id &&
                (cur.activeTarget.sessionId
                  ? cur.activeTarget.sessionId === qa.sessionId
                  : qIdx === standingQas.length - 1);
              const qaHover = hovered?.type === 'qa' && hovered.id === qaHitId;
              const matchedQaTask =
                qaTaskById.get(qaHitId) ?? (qa.sessionId ? qaTaskById.get(qa.sessionId) : undefined);
              const rawQaStatus = matchedQaTask?.status ?? qa.status ?? 'done';
              const isQaRead = matchedQaTask ? matchedQaTask.read === true : qa.read === true;
              const qaStatus =
                rawQaStatus === 'queued' || (rawQaStatus === 'done' && isQaRead) ? 'idle' : rawQaStatus;
              const qaElapsedMs =
                qaStatus === 'running' && qa.timer
                  ? computeTaskElapsedMs(qa.timer, cur.clockAnchor, now)
                  : null;
              if (qaHover && qaElapsedMs !== null) {
                hoveredRunningElapsedMs = qaElapsedMs;
                hoveredRunningPrefix = '已运行 ';
              }
              const showQaTimer =
                qaElapsedMs !== null &&
                (timerMode === 'always' || (timerMode === 'hover' && qaHover));
              drawStandingQuickQa(
                ctx2d,
                qx,
                qy,
                f + idx * 19 + qIdx * 11,
                qaSel,
                qaHover,
                qaStatus,
                showQaTimer
              );
              if (showQaTimer && qaElapsedMs !== null) {
                const hasMultiRunningInRow = (runningQaByRow.get(qRow) ?? 0) >= 2;
                const upperTier = hasMultiRunningInRow && qCol % 2 === 1;
                timerQueue.push({
                  kind: 'qa',
                  anchorX: qx + (qCol === 0 ? 5.5 : 4),
                  anchorBottomY: upperTier ? qy - 9.5 : qy - 1.5,
                  stemPx: upperTier ? 8 * scale : 0,
                  ultra: hasMultiRunningInRow,
                  text: formatWorkerTimerText(qaElapsedMs, hasMultiRunningInRow ? 'ultra' : 'pill', scale),
                  elapsedMs: qaElapsedMs
                });
              }
            });
          } else {
            px(ctx2d, lx + 25, ly + 20, 7, 4, 'rgba(255,255,255,0.03)');
          }

          if (rowSpan >= 2) {
            const py = by + POD_H + 14;
            px(ctx2d, lx + 1, py, 14, 16, '#363042');
            px(ctx2d, lx + 2, py + 2, 12, 5, '#463e54');
            px(ctx2d, lx + 6, py + 4, 4, 1, '#94a3b8');
            px(ctx2d, lx + 2, py + 9, 12, 5, '#463e54');
            px(ctx2d, lx + 6, py + 11, 4, 1, '#94a3b8');
            if (qaRows < 2) {
              px(ctx2d, lx + 22, py + 9, 7, 7, '#7c4d3a');
              px(ctx2d, lx + 21, py + 8, 9, 2, '#9a5f48');
              px(ctx2d, lx + 23, py + 3, 5, 5, '#22c55e');
              px(ctx2d, lx + 21, py + 5, 3, 3, '#16a34a');
              px(ctx2d, lx + 27, py + 4, 3, 4, '#4ade80');
            }
          }

          for (let dy = by + 14; dy < by + bh - 4; dy += 4) {
            px(ctx2d, dividerX, dy, 1, 2, '#342e3d');
          }

          const stepX = colSpan === 2 ? 27 : 26;
          for (let sIdx = 0; sIdx < totalDesks; sIdx++) {
            const rIdx = Math.floor(sIdx / desksPerRow);
            const cIdx = sIdx % desksPerRow;
            const dx = deskStartX + cIdx * stepX;
            const dy = by + 20 + rIdx * rowStrideY;
            const task = sortedTasks[sIdx];
            const tSel = Boolean(task && cur.activeTarget?.type === 'task' && cur.activeTarget.taskId === task.id);
            const tHover = Boolean(task && hovered?.type === 'task' && hovered.id === task.id);

            if (task && (tSel || tHover)) {
              const hlColor =
                task.status === 'error'
                  ? '#f87171'
                  : task.status === 'confirm'
                    ? '#facc15'
                    : isUnreadDoneTask(task)
                      ? '#34d399'
                      : leader.accent;
              px(ctx2d, dx - 2, dy - 5, 22, 32, `${hlColor}26`);
              ctx2d.strokeStyle = hlColor;
              ctx2d.lineWidth = 0.8;
              ctx2d.strokeRect(dx - 1.5, dy - 4.5, 21, 31);
            }
            drawDeskSurface(ctx2d, dx, dy, task, frameWorktreePalettes);

            const dismissEntry = task ? cur.dismissingReadTasks?.[task.id] : undefined;
            if (task && dismissEntry) {
              const vis = computeDismissingVisualState(dismissEntry, Date.now());
              if (vis.opacity < 1) {
                px(ctx2d, dx + 5, dy + 7, 7, 5, '#25222f');
                drawMiniMonitor(ctx2d, dx + 4, dy + 11, 'empty', leader.accent, f);
              }
              if (vis.opacity > 0.02) {
                ctx2d.save();
                ctx2d.globalAlpha = vis.opacity;
                drawSeatedChar(
                  ctx2d,
                  dx + 5,
                  dy + 1 - vis.offsetY,
                  {
                    isLeader: false,
                    skin: '#eec3a4',
                    hair: '#262b40',
                    shirt: '#394158',
                    accent: leader.accent,
                    status: 'idle',
                    isWorking: false,
                    raiseHand: false
                  },
                  f + sIdx * 17
                );
                drawMiniMonitor(ctx2d, dx + 4, dy + 11, 'empty', leader.accent, f + sIdx * 11);
                if (task.subagents > 0) {
                  drawSubagentPapers(ctx2d, dx + 12, dy + 16, task.subagents);
                }
                ctx2d.restore();
              }
            } else if (task) {
              const isTaskRunning = task.status === 'running' && task.read !== true;
              const taskElapsedMs =
                isTaskRunning && task.timer
                  ? computeTaskElapsedMs(task.timer, cur.clockAnchor, now)
                  : null;
              if (tHover && taskElapsedMs !== null) {
                hoveredRunningElapsedMs = taskElapsedMs;
                hoveredRunningPrefix = '已运行 ';
              }
              const showTaskTimer =
                taskElapsedMs !== null &&
                (timerMode === 'always' || (timerMode === 'hover' && tHover));
              drawSeatedChar(
                ctx2d,
                dx + 5,
                dy + 1,
                {
                  isLeader: false,
                  skin: '#eec3a4',
                  hair: '#262b40',
                  shirt: '#394158',
                  accent: leader.accent,
                  status: taskVisualStatus(task),
                  isWorking: task.status === 'running',
                  raiseHand: isUnreadDoneTask(task),
                  suppressRunningDot: showTaskTimer
                },
                f + sIdx * 17
              );
              drawMiniMonitor(
                ctx2d,
                dx + 4,
                dy + 11,
                taskVisualStatus(task),
                leader.accent,
                f + sIdx * 11
              );
              if (task.subagents > 0) {
                drawSubagentPapers(ctx2d, dx + 12, dy + 16, task.subagents);
              }
              if (showTaskTimer && taskElapsedMs !== null) {
                timerQueue.push({
                  kind: 'worker',
                  anchorX: dx + 8.5,
                  anchorBottomY: dy - 1,
                  stemPx: 0,
                  ultra: false,
                  text: formatWorkerTimerText(taskElapsedMs, 'pill', scale),
                  elapsedMs: taskElapsedMs
                });
              }
            } else {
              px(ctx2d, dx + 5, dy + 7, 7, 5, '#25222f');
              drawMiniMonitor(ctx2d, dx + 4, dy + 11, 'empty', leader.accent, f);
            }
          }
        }

        ctx2d.restore();
        drawTimerCapsulesOverlay(ctx2d, timerQueue, scale, dpr, f, lay.targetCssW);
        if (hoverTimerRef.current && hoveredRunningElapsedMs !== null) {
          const nextHoverText = `${hoveredRunningPrefix}${formatWorkerTimerText(hoveredRunningElapsedMs, 'full', scale)}`;
          if (hoverTimerRef.current.textContent !== nextHoverText) {
            hoverTimerRef.current.textContent = nextHoverText;
          }
        }
        const hasActiveDismissal = Boolean(
          cur.dismissingReadTasks && Object.keys(cur.dismissingReadTasks).length > 0
        );
        scheduleNextTick(hasActiveDismissal ? DISMISSING_FRAME_INTERVAL_MS : undefined);
      };

      requestRedrawRef.current = requestImmediateDraw;

      const handleVisibilityChange = () => {
        if (typeof document !== 'undefined' && document.hidden) {
          cancelScheduled();
        } else {
          requestImmediateDraw();
        }
      };

      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange);
      }

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => {
          requestImmediateDraw();
        });
      }

      if (typeof IntersectionObserver !== 'undefined') {
        intersectionObserver = new IntersectionObserver((entries) => {
          const entry = entries[entries.length - 1];
          if (!entry || entry.target !== scrollRef.current) return;
          isIntersecting = entry.isIntersecting;
          if (!isIntersecting) {
            cancelScheduled();
          } else {
            requestImmediateDraw();
          }
        });
      }

      syncObservedScroller();
      requestImmediateDraw();

      return () => {
        disposed = true;
        requestRedrawRef.current = null;
        cancelScheduled();
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handleVisibilityChange);
        }
        resizeObserver?.disconnect();
        intersectionObserver?.disconnect();
        if (observedScroller) {
          observedScroller.removeEventListener?.('scroll', handleScrollerScroll);
          observedScroller = null;
        }
        if (bgCache) {
          bgCache.canvas.width = 0;
          bgCache.canvas.height = 0;
          bgCache = null;
        }
      };
    }, [hasLeaders]);

    React.useEffect(() => {
      requestRedrawRef.current?.();
    }, [
      props.leaders,
      props.tasks,
      props.dismissingReadTasks,
      props.activeTarget,
      props.pixelScale,
      props.worktreePalettes,
      props.clockAnchor,
      props.timerDisplayMode
    ]);

    const hitTest = (clientX: number, clientY: number): Hitbox | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const lx = ((clientX - rect.left) / rect.width) * mapSizeRef.current.w;
      const ly = ((clientY - rect.top) / rect.height) * mapSizeRef.current.h;
      return (
        hitboxesRef.current.find(
          (hb) => lx >= hb.x && lx <= hb.x + hb.w && ly >= hb.y && ly <= hb.y + hb.h
        ) ?? null
      );
    };

    const computeHoverCardPos = (clientX: number, clientY: number) => ({
      left: `${Math.min(Math.max(12, clientX + 14), (typeof window !== 'undefined' ? window.innerWidth : 1200) - 324)}px`,
      top: `${Math.min(Math.max(44, clientY + 12), (typeof window !== 'undefined' ? window.innerHeight : 800) - 240)}px`
    });

    const handleMouseMove = (ev: MouseEvent) => {
      const prev = hoveredRef.current;
      const hit = hitTest(ev.clientX, ev.clientY);
      hoveredRef.current = hit;
      const hitChanged = prev?.type !== hit?.type || prev?.id !== hit?.id || prev?.pmId !== hit?.pmId;
      if (hitChanged) {
        requestRedrawRef.current?.();
      }
      if (canvasRef.current) {
        canvasRef.current.style.cursor = hit ? 'pointer' : 'default';
      }
      if (!hit || hit.type === 'pod') {
        setHoverState((cur) => (cur === null ? cur : null));
      } else if (!hitChanged && hoverCardRef.current) {
        const pos = computeHoverCardPos(ev.clientX, ev.clientY);
        hoverCardRef.current.style.left = pos.left;
        hoverCardRef.current.style.top = pos.top;
      } else {
        setHoverState({ hit, clientX: ev.clientX, clientY: ev.clientY });
      }
    };

    const handleClick = (ev: MouseEvent) => {
      const hit = hitTest(ev.clientX, ev.clientY);
      if (!hit) return;
      if (hit.type === 'leader' || hit.type === 'pod') {
        props.onSelectTarget({ type: 'leader', pmId: hit.pmId });
      } else if (hit.type === 'qa') {
        props.onSelectTarget({
          type: 'qa',
          pmId: hit.pmId,
          ...(hit.sessionId ? { sessionId: hit.sessionId } : {})
        });
      } else if (hit.type === 'task') {
        if (props.dismissingReadTasks?.[hit.id]) return;
        props.onSelectTarget({ type: 'task', taskId: hit.id, pmId: hit.pmId });
      }
    };

    const handleDoubleClick = (ev: MouseEvent) => {
      const hit = hitTest(ev.clientX, ev.clientY);
      if (hit?.type === 'task') {
        if (props.dismissingReadTasks?.[hit.id]) return;
        const task = props.tasks.find((t) => t.id === hit.id);
        if (task?.sessionId) {
          props.onOpenNativeSession(task.sessionId);
        }
      }
    };

    const renderHoverCard = (): ReactElementLike | null => {
      if (!hoverState) return null;
      const { hit, clientX, clientY } = hoverState;
      const leader = props.leaders.find((l) => l.id === hit.pmId);
      if (!leader) return null;

      const style: Record<string, unknown> = {
        left: `${Math.min(Math.max(12, clientX + 14), (typeof window !== 'undefined' ? window.innerWidth : 1200) - 324)}px`,
        top: `${Math.min(Math.max(44, clientY + 12), (typeof window !== 'undefined' ? window.innerHeight : 800) - 240)}px`
      };

      const statusMeta = (status: TaskStatus, read = false) => {
        if (read) return { icon: 'check' as const, color: '#9b9ba8', label: '已读' };
        if (status === 'error') return { icon: 'alert' as const, color: '#f87171', label: '报错' };
        if (status === 'confirm') return { icon: 'help' as const, color: '#facc15', label: '待确认' };
        if (status === 'done') return { icon: 'checkCircle' as const, color: '#34d399', label: '刚完成' };
        if (status === 'queued') return { icon: 'clock' as const, color: '#fb923c', label: '排队中' };
        return { icon: 'activity' as const, color: '#5b8def', label: '工作中' };
      };

      const renderWorktreeChip = (t: OfficeTask, detailed = false) => {
        if (!t.worktree) {
          return h(
            'span',
            { className: 'pm-studio-doc-chip' },
            detailed ? renderIcon(React, 'folder', 10) : null,
            detailed ? '主工作区（共享）' : '主工作区'
          );
        }
        const pal = resolveWorktreePalette(worktreePalettes, t.pmId, t.worktree.branch);
        const peers = props.tasks.filter(
          (x) => x.pmId === t.pmId && x.worktree?.branch === t.worktree?.branch
        ).length;
        const { className: cls, style: inlineStyle } = getWorktreeChipPresentation(pal, t.worktree);
        const mergePhase = resolveTaskMergeUiPhase(t, leader, props.globalPreferences);
        const mergeSuffix =
          mergePhase === 'auto_merging'
            ? ' · 自动合并中…'
            : mergePhase === 'manual_merge' && t.worktree.waitingMerge
              ? ' · 待合并'
              : '';
        const label = detailed
          ? `${t.worktree.branch}${peers > 1 ? ` · ${peers} 会话共享` : ''}${mergeSuffix}`
          : t.worktree.branch;
        return h(
          'span',
          { className: cls, style: inlineStyle },
          renderIcon(React, 'branch', detailed ? 10 : 9),
          h('span', null, label)
        );
      };

      const standingQas = getLeaderStandingQuickQas(leader);
      if (hit.type === 'qa' && standingQas.length > 0) {
        const matchedQa =
          standingQas.find((qa, qIdx) => getQaHitId(leader.id, qa, qIdx) === hit.id) ??
          standingQas[standingQas.length - 1]!;
        const last = matchedQa.logs[matchedQa.logs.length - 1];
        const preview = last?.text ?? '';
        const matchedQaTask = props.tasks.find(
          (t) =>
            t.kind === 'qa' &&
            t.pmId === leader.id &&
            (t.id === (matchedQa.sessionId ?? '') || (matchedQa.sessionId && t.sessionId === matchedQa.sessionId))
        );
        const qaStatus = matchedQaTask?.status ?? matchedQa.status ?? 'done';
        const isMatchedQaRead = matchedQaTask ? matchedQaTask.read === true : matchedQa.read === true;
        const qaTrunc = matchedQa.truncation?.truncated ? matchedQa.truncation : undefined;
        const qaChildSubagents = matchedQa.childActivity?.activeSubagents ?? matchedQa.subagents ?? 0;
        const qaChildJobs = matchedQa.childActivity?.activeJobs ?? 0;
        const qaStatusLabel =
          qaTrunc?.phase === 'continuing'
            ? `自动续写 ${qaTrunc.continuationCount}/${qaTrunc.maxContinuations}`
            : qaTrunc
              ? '输出截断'
              : qaStatus === 'running' && qaChildSubagents > 0
                ? `子 Agent 运行中 (${qaChildSubagents})`
                : qaStatus === 'running' && qaChildJobs > 0
                  ? `后台任务运行中 (${qaChildJobs})`
                  : qaStatus === 'running'
                    ? '调研中'
                    : qaStatus === 'confirm'
                      ? '待确认'
                      : qaStatus === 'error'
                        ? '异常'
                        : isMatchedQaRead
                          ? '已读'
                          : '已完成';
        const qaElapsed = computeTaskElapsedMs(
          matchedQa.timer,
          props.clockAnchor,
          getNowMs(),
          qaStatus !== 'running'
        );
        return h(
          'div',
          { ref: hoverCardRef, className: 'pm-studio-hover-card', style },
          h(
            'div',
            { className: 'pm-studio-hover-head' },
            h(
              'span',
              { style: { color: '#38bdf8', display: 'inline-flex', alignItems: 'center', gap: '5px' } },
              renderIcon(React, 'message', 13, '#38bdf8'),
              `简单问答 · ${qaStatusLabel}`
            ),
            qaElapsed !== null
              ? h(
                  'span',
                  {
                    ref: qaStatus === 'running' ? hoverTimerRef : undefined,
                    className: `pm-studio-timer-chip ${qaStatus === 'running' ? 'qa' : 'muted'}`
                  },
                  `${qaStatus === 'running' ? '已运行 ' : '耗时 '}${formatWorkerTimerText(qaElapsed, 'full', props.pixelScale)}`
                )
              : h('span', { style: { color: '#686876', fontSize: '10.5px' } }, leader.short)
          ),
          h('div', { style: { fontWeight: 500, marginBottom: '4px' } }, matchedQa.title),
          h(
            'div',
            { style: { color: '#9b9ba8', fontSize: '11.5px', lineHeight: 1.45, marginBottom: '6px' } },
            `${preview.slice(0, 72)}${preview.length > 72 ? '...' : ''}`
          ),
          h('div', { style: { fontSize: '10.5px', color: '#7dd3fc' } }, '点击打开该问答会话')
        );
      }

      if (hit.type === 'task') {
        if (props.dismissingReadTasks?.[hit.id]) return null;
        const task = props.tasks.find((t) => t.id === hit.id);
        if (!task) return null;
        const sm = statusMeta(task.status, task.read === true);
        const isRunningTask = task.status === 'running' && task.read !== true;
        const isPausedTask = task.status === 'confirm';
        const taskElapsed = computeTaskElapsedMs(
          task.timer,
          props.clockAnchor,
          getNowMs(),
          !isRunningTask
        );
        const timerPrefix = isRunningTask
          ? '已运行 '
          : isPausedTask
            ? '已暂停 '
            : task.read === true
              ? '上轮 '
              : task.status === 'done'
                ? '总耗时 '
                : '耗时 ';
        const timerToneClass = isRunningTask
          ? (() => {
              const tier = taskElapsed !== null ? resolveWorkerTimerTier(taskElapsed) : 'normal';
              return tier === 'hot' ? 'hot' : tier === 'warm' ? 'warm' : '';
            })()
          : isPausedTask
            ? 'paused'
            : 'muted';
        return h(
          'div',
          { ref: hoverCardRef, className: 'pm-studio-hover-card', style },
          h(
            'div',
            { className: 'pm-studio-hover-head' },
            h(
              'span',
              { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
              renderIcon(React, sm.icon, 14, sm.color),
              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, task.title)
            ),
            taskElapsed !== null
              ? h(
                  'span',
                  {
                    ref: isRunningTask ? hoverTimerRef : undefined,
                    className: `pm-studio-timer-chip${timerToneClass ? ` ${timerToneClass}` : ''}`
                  },
                  `${timerPrefix}${formatWorkerTimerText(taskElapsed, 'full', props.pixelScale)}`
                )
              : null
          ),
          h(
            'div',
            { className: 'pm-studio-hover-meta', style: { color: sm.color } },
            h(
              'span',
              null,
              task.truncation?.truncated
                ? task.truncation.phase === 'continuing'
                  ? `输出截断 · 自动续写 ${task.truncation.continuationCount}/${task.truncation.maxContinuations}`
                  : '输出截断 · 未完成'
                : task.status === 'running' && task.childActivity?.waitingForChildren
                  ? (task.childActivity.pausedSubagents ?? 0) > 0
                    ? '子 Agent 待确认'
                    : (task.childActivity.activeSubagents ?? 0) > 0
                      ? '子 Agent 运行中'
                      : (task.childActivity.activeJobs ?? 0) > 0
                        ? '后台任务运行中'
                        : '等待主会话汇总'
                  : (() => {
                      const taskMergePhase = resolveTaskMergeUiPhase(task, leader, props.globalPreferences);
                      if (taskMergePhase === 'auto_merging') return '自动合并中…';
                      if (taskMergePhase === 'manual_merge' && task.worktree?.waitingMerge) {
                        return '待 L3 预检合并';
                      }
                      return sm.label;
                    })()
            ),
            renderWorktreeChip(task, true),
            task.subagents > 0
              ? h(
                  'span',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: '3px', color: '#a5b4fc' } },
                  renderIcon(React, 'layers', 11, '#a5b4fc'),
                  `${task.subagents} 个子Agent`
                )
              : null
          ),
          h(
            'div',
            { style: { fontSize: '11.5px', color: '#9b9ba8' } },
            task.errorMsg || task.question || task.progress
          )
        );
      }

      const pmTasks = props.tasks
        .filter((t) => t.pmId === leader.id && t.kind !== 'qa' && !props.dismissingReadTasks?.[t.id])
        .sort((a, b) => compareTasksByStableSeatOrder(a, b));
      const pmQaTasks = props.tasks.filter(
        (t) => t.pmId === leader.id && t.kind === 'qa' && !props.dismissingReadTasks?.[t.id]
      );
      const qaTaskById = new Map(pmQaTasks.map((t) => [t.id, t]));
      const activePmTasks = pmTasks.filter((t) => t.read !== true);
      const activeStandingQas = standingQas.filter((qa, qIdx) =>
        isQuickQaActive(qa, qaTaskById, leader.id, qIdx)
      );
      const totalCount = activePmTasks.length + activeStandingQas.length;
      const pmSelfRunning = Boolean(leader.pmRunning);
      const urgentList = activePmTasks.filter((t) => t.status !== 'running');
      const runningList = activePmTasks.filter((t) => t.status === 'running');

      const renderHoverRow = (t: OfficeTask) => {
        const sm = statusMeta(t.status, t.read === true);
        const tag =
          t.read
            ? h('span', { className: 'pm-studio-ph-tag' }, '已读')
            : t.truncation?.truncated
              ? t.truncation.phase === 'continuing'
                ? h('span', { className: 'pm-studio-ph-tag warn' }, `续写 ${t.truncation.continuationCount}/${t.truncation.maxContinuations}`)
                : h('span', { className: 'pm-studio-ph-tag err' }, '输出截断')
            : t.status === 'error'
            ? h('span', { className: 'pm-studio-ph-tag err' }, '报错')
            : t.status === 'confirm'
              ? h('span', { className: 'pm-studio-ph-tag warn' }, '待确认')
              : (() => {
                  const rowMergePhase = resolveTaskMergeUiPhase(t, leader, props.globalPreferences);
                  if (rowMergePhase === 'auto_merging') {
                    return h('span', { className: 'pm-studio-ph-tag' }, '自动合并中');
                  }
                  if (rowMergePhase === 'manual_merge' && t.worktree?.waitingMerge) {
                    return h('span', { className: 'pm-studio-ph-tag ok' }, '待合并');
                  }
                  if (t.status === 'done') {
                    return h('span', { className: 'pm-studio-ph-tag ok' }, '刚完成');
                  }
                  const runEl = computeTaskElapsedMs(t.timer, props.clockAnchor, getNowMs());
                  return runEl !== null
                    ? h(
                        'span',
                        { className: 'pm-studio-timer-chip' },
                        formatWorkerTimerText(runEl, 'full', props.pixelScale)
                      )
                    : null;
                })();
        return h(
          'div',
          { key: t.id, className: `pm-studio-hover-row st-${t.status}` },
          h(
            'div',
            { className: 'pm-studio-hover-row-left' },
            renderIcon(React, sm.icon, 12, sm.color),
            h('span', { className: 'pm-studio-hover-row-title' }, t.title)
          ),
          h(
            'div',
            { className: 'pm-studio-hover-row-right' },
            renderWorktreeChip(t, false),
            t.subagents > 0
              ? h(
                  'span',
                  { className: 'pm-studio-ph-sub' },
                  renderIcon(React, 'layers', 9, '#a5b4fc'),
                  String(t.subagents)
                )
              : null,
            tag
          )
        );
      };

      return h(
        'div',
        { ref: hoverCardRef, className: 'pm-studio-hover-card', style },
        h(
          'div',
          { className: 'pm-studio-hover-head' },
          h(
            'span',
            { style: { color: leader.accent, display: 'inline-flex', alignItems: 'center', gap: '7px' } },
            h('span', { className: 'pm-studio-dot', style: { background: leader.accent, width: '7px', height: '7px' } }),
            h('span', null, leader.name)
          ),
          h(
            'span',
            { className: 'pm-studio-hover-count' },
            totalCount ? `${totalCount} 项` : pmSelfRunning ? '思考中' : '空闲'
          )
        ),
        totalCount === 0
          ? h(
              'div',
              { style: { fontSize: '11.5px', color: '#686876', padding: '4px 2px' } },
              pmSelfRunning ? 'PM 正在思考与输出中，点击查看对话' : '当前空闲，点击卡片开始对话'
            )
          : h(
              'div',
              { className: 'pm-studio-hover-groups' },
              urgentList.length > 0
                ? h(
                    'div',
                    { className: 'pm-studio-hover-group' },
                    h(
                      'div',
                      { className: 'pm-studio-hover-group-label' },
                      h('span', null, '需处理'),
                      h('span', null, String(urgentList.length))
                    ),
                    ...urgentList.map(renderHoverRow)
                  )
                : null,
              runningList.length > 0
                ? h(
                    'div',
                    { className: 'pm-studio-hover-group' },
                    h(
                      'div',
                      { className: 'pm-studio-hover-group-label' },
                      h('span', null, '进行中'),
                      h('span', null, String(runningList.length))
                    ),
                    ...runningList.map(renderHoverRow)
                  )
                : null,
              activeStandingQas.length > 0
                ? h(
                    'div',
                    { className: 'pm-studio-hover-group' },
                    h(
                      'div',
                      { className: 'pm-studio-hover-group-label' },
                      h('span', null, '简单问答'),
                      h('span', null, String(activeStandingQas.length))
                    ),
                    ...activeStandingQas.map((qa, qIdx) =>
                      h(
                        'div',
                        { key: getQaHitId(leader.id, qa, qIdx), className: 'pm-studio-hover-row st-qa' },
                        h(
                          'div',
                          { className: 'pm-studio-hover-row-left' },
                          renderIcon(React, 'message', 12, '#38bdf8'),
                          h('span', { className: 'pm-studio-hover-row-title' }, qa.title)
                        )
                      )
                    )
                  )
                : null
            )
      );
    };

    const zoomOptions: readonly { label: string; value: number }[] = [
      { label: '小', value: 1.45 },
      { label: '中', value: 1.75 },
      { label: '大', value: 2.15 }
    ];
    const currentTimerMode: WorkerTimerDisplayMode = props.timerDisplayMode ?? 'always';
    const nextTimerMode: WorkerTimerDisplayMode =
      currentTimerMode === 'always' ? 'hover' : currentTimerMode === 'hover' ? 'off' : 'always';
    const timerModeTitle =
      currentTimerMode === 'always'
        ? '头顶计时：常显（点击切换仅悬停）'
        : currentTimerMode === 'hover'
          ? '头顶计时：仅悬停（点击切换隐藏）'
          : '头顶计时：已隐藏（点击切换常显）';
    const timerIconColor =
      currentTimerMode === 'always' ? '#34d399' : currentTimerMode === 'hover' ? '#38bdf8' : 'currentColor';

    return h(
      React.Fragment,
      null,
      h(
        'div',
        { className: 'pm-studio-header' },
        h(
          'div',
          { className: 'pm-studio-title' },
          renderIcon(React, 'studio', 15, 'var(--dsw-alias-state-business-primary, #4e8ef7)'),
          h('span', null, '虚拟工作室')
        ),
        h(
          'div',
          { className: 'pm-studio-header-right' },
          props.onTimerDisplayModeChange
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-btn sm',
                  title: timerModeTitle,
                  'aria-label': timerModeTitle,
                  onClick: () => props.onTimerDisplayModeChange?.(nextTimerMode)
                },
                renderIcon(React, 'clock', 13, timerIconColor)
              )
            : null,
          h(
            'div',
            { className: 'pm-studio-seg', role: 'group', 'aria-label': '缩放比例' },
            ...zoomOptions.map((opt) =>
              h(
                'button',
                {
                  key: opt.label,
                  type: 'button',
                  className: `pm-studio-seg-btn${Math.abs(props.pixelScale - opt.value) < 0.05 ? ' active' : ''}`,
                  onClick: () => props.onScaleChange(opt.value)
                },
                opt.label
              )
            )
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'pm-studio-btn sm',
              title: props.showWorkbench ? '收起右侧工作台' : '展开右侧工作台',
              onClick: props.onToggleWorkbench
            },
            renderIcon(React, 'panelRight', 13)
          )
        )
      ),
      h(
        'div',
        {
          ref: scrollRef,
          className: 'pm-studio-canvas-scroll',
          onMouseLeave: () => {
            if (hoveredRef.current !== null) {
              hoveredRef.current = null;
              requestRedrawRef.current?.();
            }
            setHoverState((cur) => (cur === null ? cur : null));
          }
        },
        props.leaders.length === 0
          ? h(
              'div',
              { style: { padding: '48px 24px', textAlign: 'center', opacity: 0.7, fontSize: '13px' } },
              props.loading ? '正在载入虚拟工作室...' : '暂无已注册工作区，请在左侧边栏打开或添加项目工作区。'
            )
          : h('canvas', {
              ref: canvasRef,
              className: 'pm-studio-canvas',
              onMouseMove: handleMouseMove,
              onClick: handleClick,
              onDoubleClick: handleDoubleClick
            })
      ),
      renderHoverCard()
    );
  };
}
