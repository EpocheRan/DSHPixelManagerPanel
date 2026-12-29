import type {
  OfficeTask,
  PmLeader,
  TaskStatus
} from '../../contracts/office-panel.schema.js';
import { computeBentoPodLayoutsCore, type BentoLayoutRaw } from '../../layout/bento-core.js';
import { renderIcon } from '../icons.js';
import type { ActiveTarget, ReactElementLike, ReactRuntime } from '../types.js';

const WALL_H = 30;
const POD_W = 132;
const POD_H = 58;
const POD_GAP_X = 8;
const POD_GAP_Y = 8;
const PAD_X = 10;
const PAD_TOP = 38;

const STATUS_RANK: Record<TaskStatus, number> = {
  error: 0,
  confirm: 1,
  done: 2,
  running: 3
};

const WT_PALETTES: readonly { body: string; top: string; badge: string }[] = [
  { body: '#24414f', top: '#366175', badge: '#38bdf8' },
  { body: '#352b4f', top: '#4e4073', badge: '#a78bfa' },
  { body: '#1e4037', top: '#2d6153', badge: '#34d399' },
  { body: '#4a3a22', top: '#6e5633', badge: '#fbbf24' }
];

function getWorktreePalette(branch: string): { body: string; top: string; badge: string } {
  let h = 0;
  for (let i = 0; i < branch.length; i++) {
    h = (h * 33 + branch.charCodeAt(i)) >>> 0;
  }
  return WT_PALETTES[h % WT_PALETTES.length] ?? WT_PALETTES[0]!;
}

interface Hitbox {
  readonly type: 'leader' | 'qa' | 'task' | 'pod';
  readonly id: string;
  readonly pmId: string;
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

export interface PixelStudioCanvasProps {
  readonly leaders: readonly PmLeader[];
  readonly tasks: readonly OfficeTask[];
  readonly activeTarget: ActiveTarget | null;
  readonly loading?: boolean;
  readonly pixelScale: number;
  readonly showWorkbench: boolean;
  readonly onScaleChange: (scale: number) => void;
  readonly onToggleWorkbench: () => void;
  readonly onSelectTarget: (target: ActiveTarget) => void;
  readonly onOpenNativeSession: (sessionId: string) => void;
}

export function createPixelStudioCanvas(React: ReactRuntime) {
  const h = React.createElement;

  return function PixelStudioCanvas(props: PixelStudioCanvasProps): ReactElementLike {
    const scrollRef = React.useRef<HTMLDivElement>(null);
    const canvasRef = React.useRef<HTMLCanvasElement>(null);
    const hitboxesRef = React.useRef<Hitbox[]>([]);
    const hoveredRef = React.useRef<Hitbox | null>(null);
    const mapSizeRef = React.useRef<{ w: number; h: number }>({ w: 480, h: 320 });
    const layoutsRef = React.useRef<Map<string, BentoLayoutRaw>>(new Map());
    const tickRef = React.useRef<number>(0);

    const [hoverState, setHoverState] = React.useState<HoverState | null>(null);

    const propsRef = React.useRef<PixelStudioCanvasProps>(props);
    propsRef.current = props;
    const hasLeaders = props.leaders.length > 0;

    React.useEffect(() => {
      if (!hasLeaders) return;
      let rafId = 0;

      const render = () => {
        const canvas = canvasRef.current;
        if (!canvas) {
          rafId = requestAnimationFrame(render);
          return;
        }
        const ctx2d = canvas.getContext('2d');
        if (!ctx2d) return;

        const px = (x: number, y: number, w: number, hgt: number, color: string) => {
          ctx2d.fillStyle = color;
          ctx2d.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(hgt));
        };

        const drawWoodFloor = (mapW: number, mapH: number) => {
        const fullW = Math.ceil(mapW) + 2;
        px(0, WALL_H, fullW, mapH - WALL_H + 2, '#241e22');
        const plankColors = ['#262024', '#231d21', '#282226', '#251f23'];
        for (let y = WALL_H; y < mapH + 6; y += 6) {
          const r = Math.floor((y - WALL_H) / 6);
          px(0, y, fullW, 5, plankColors[r % plankColors.length]!);
          px(0, y + 5, fullW, 1, '#1c171b');
          const offset = (r % 3) * 18;
          for (let x = offset; x < fullW; x += 48) {
            px(x, y, 1, 5, '#1c171b');
            px(x + 1, y, 1, 5, 'rgba(255,235,215,0.025)');
          }
        }
      };

      const drawBackWall = (mapW: number, f: number) => {
        const fullW = Math.ceil(mapW) + 2;
        px(0, 0, fullW, WALL_H - 2, '#2a2634');
        px(0, WALL_H - 4, fullW, 4, '#38303b');
        px(0, WALL_H - 1, fullW, 1, '#1a151b');

        const usableW = Math.max(0, mapW - 58);
        let b = 0;
        for (let wx = 12; wx + 44 < usableW; wx += 58) {
          if (b === 2 && usableW > 190) {
            px(wx, 6, 36, 15, '#4a3a35');
            px(wx + 2, 8, 32, 11, '#e2e8f0');
            px(wx + 5, 10, 10, 2, '#5b8def');
            px(wx + 5, 14, 14, 2, '#34d399');
            px(wx + 21, 10, 8, 2, '#f59e0b');
            px(wx + 21, 14, 10, 2, '#a78bfa');
          } else {
            px(wx, 5, 36, 16, '#3f3848');
            px(wx + 2, 7, 32, 12, '#121a2e');
            px(wx + 17, 7, 2, 12, '#3f3848');
            px(wx + 6, 10, 1, 1, '#fef08a');
            px(wx + 27, 9, 1, 1, '#93c5fd');
            px(wx + 4, 14, 6, 5, '#1a2642');
            px(wx + 11, 13, 5, 6, '#223052');
            px(wx + 21, 14, 6, 5, '#19243d');
            px(wx + 28, 12, 5, 7, '#202e4d');
            px(wx + 13, 15, 1, 1, '#fbbf24');
            px(wx + 24, 16, 1, 1, '#60a5fa');
            px(wx + 2, WALL_H, 32, 5, 'rgba(147, 197, 253, 0.035)');
          }
          const lx = wx + 44;
          if (lx + 6 < usableW) {
            px(lx, 10, 4, 5, '#fbbf24');
            px(lx + 1, 11, 2, 3, '#fef3c7');
            px(lx - 4, 7, 12, 13, 'rgba(251, 191, 36, 0.06)');
          }
          b++;
        }

        if (mapW >= 95) {
          const cx = mapW - 54;
          px(cx, 16, 24, 13, '#4b3832');
          px(cx, 16, 24, 2, '#694e45');
          px(cx + 3, 10, 8, 7, '#3c4358');
          px(cx + 5, 12, 4, 3, '#171a24');
          px(cx + 8, 11, 2, 1, Math.floor(f / 30) % 2 ? '#34d399' : '#065f46');
          px(cx + 15, 13, 4, 3, '#f8fafc');

          const sx = mapW - 24;
          px(sx, 6, 18, 23, '#24293a');
          px(sx + 2, 8, 14, 19, '#141724');
          for (let r = 0; r < 5; r++) {
            px(sx + 4, 10 + r * 3.5, 10, 2, '#282f46');
            const on = (Math.floor(f / 20) + r) % 3 !== 0;
            px(sx + 12, 10 + r * 3.5, 2, 2, on ? '#34d399' : '#18362f');
          }
        }
      };

      const drawSubagentPapers = (x: number, y: number, count: number) => {
        const stacks = Math.min(3, count);
        for (let i = 0; i < stacks; i++) {
          const sy = y - i * 2;
          px(x, sy, 5, 3, '#cbd5e1');
          px(x + 1, sy, 4, 2, '#f8fafc');
          px(x + 1, sy + 1, 3, 1, i % 2 === 0 ? '#5b8def' : '#34d399');
        }
      };

      const drawMiniMonitor = (x: number, y: number, status: string, accent: string, f: number) => {
        px(x + 3, y + 6, 3, 1, '#42475e');
        px(x, y, 9, 6, '#2e3347');
        px(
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
          px(x + 2, y + 2, 3 + s, 1, accent);
          px(x + 2, y + 4, 5 - (s % 2), 1, '#34d399');
        } else if (status === 'confirm') {
          px(x + 2, y + 2, 5, 1, '#facc15');
          px(x + 2, y + 4, 4, 1, '#a16207');
        } else if (status === 'error') {
          px(x + 2, y + 2, 5, 1, '#f87171');
          px(x + 2, y + 4, 5, 1, '#ef4444');
        } else if (status === 'done') {
          px(x + 2, y + 2, 5, 1, '#34d399');
          px(x + 2, y + 4, 3, 1, '#6ee7b7');
        } else if (status === 'idle') {
          px(x + 2, y + 3, 4, 1, '#3f475c');
        }
      };

      const drawGreenDoneBubble = (bx: number, by: number) => {
        px(bx, by, 7, 7, '#16a34a');
        px(bx + 1, by, 5, 1, '#4ade80');
        px(bx + 1, by + 4, 1, 1, '#ffffff');
        px(bx + 2, by + 5, 1, 1, '#ffffff');
        px(bx + 3, by + 4, 1, 1, '#ffffff');
        px(bx + 4, by + 3, 1, 1, '#ffffff');
        px(bx + 5, by + 2, 1, 1, '#ffffff');
      };

      const drawDeskSurface = (dx: number, dy: number, task: OfficeTask | undefined) => {
        if (!task) {
          px(dx, dy + 13, 18, 7, '#3a3442');
          px(dx, dy + 13, 18, 2, '#4e4659');
          return;
        }
        if (task.worktree) {
          const pal = getWorktreePalette(task.worktree.branch);
          px(dx, dy + 13, 18, 7, pal.body);
          px(dx, dy + 13, 18, 2, pal.top);
          px(dx + 1, dy + 19, 16, 1, pal.badge);
          px(dx + 14, dy + 15, 1, 3, pal.badge);
          px(dx + 16, dy + 15, 1, 2, pal.badge);
          px(dx + 15, dy + 17, 1, 1, pal.badge);
        } else {
          px(dx, dy + 13, 18, 7, '#523f2e');
          px(dx, dy + 13, 18, 2, '#735a43');
          px(dx + 1, dy + 19, 16, 1, '#9c7c5c');
          px(dx + 1, dy + 15, 4, 3, '#efe6d5');
          px(dx + 2, dy + 16, 2, 1, '#9c7c5c');
        }
      };

      const drawSeatedChar = (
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
          raiseHand: boolean;
        },
        f: number
      ) => {
        const bob = opts.isWorking ? Math.floor(f / 12) % 2 : 0;
        const cy = y + bob;
        px(x - 1, y + 5, 9, 6, '#2a2d3d');
        px(x, cy + 7, 7, 5, opts.shirt);
        px(x + 1, cy + 7, 5, 1, opts.accent);

        if (opts.raiseHand) {
          px(x - 1, cy + 8, 1, 3, opts.skin);
          px(x + 7, cy + 3, 1, 5, opts.shirt);
          px(x + 7, cy + 1, 2, 2, opts.skin);
        } else if (opts.isWorking) {
          const a = Math.floor(f / 10) % 2;
          px(x - 1, cy + 8 + a, 1, 2, opts.skin);
          px(x + 7, cy + 9 - a, 1, 2, opts.skin);
        } else {
          px(x - 1, cy + 9, 1, 2, opts.skin);
          px(x + 7, cy + 9, 1, 2, opts.skin);
        }

        px(x + 1, cy + 2, 5, 5, opts.skin);
        px(x, cy + 1, 7, 2, opts.hair);
        const blink = f % 340 > 334;
        px(x + 2, cy + (blink ? 5 : 4), 1, 1, '#12131d');
        px(x + 4, cy + (blink ? 5 : 4), 1, 1, '#12131d');

        if (opts.isLeader) {
          px(x + 1, cy - 1, 5, 1, '#facc15');
          px(x + 1, cy - 2, 1, 1, '#fef08a');
          px(x + 3, cy - 2, 1, 1, '#fef08a');
          px(x + 5, cy - 2, 1, 1, '#fef08a');
        } else {
          px(x, cy + 3, 1, 2, opts.accent);
          px(x + 6, cy + 3, 1, 2, opts.accent);
        }

        if (opts.status === 'error') {
          px(x + 7, cy - 5, 7, 7, '#dc2626');
          px(x + 8, cy - 5, 5, 1, '#f87171');
          px(x + 10, cy - 4, 1, 3, '#ffffff');
          px(x + 10, cy + 0, 1, 1, '#ffffff');
        } else if (opts.status === 'confirm') {
          px(x + 7, cy - 5, 7, 7, '#facc15');
          px(x + 8, cy - 5, 5, 1, '#fef08a');
          px(x + 9, cy - 4, 3, 1, '#1a1608');
          px(x + 11, cy - 3, 1, 1, '#1a1608');
          px(x + 10, cy - 2, 1, 1, '#1a1608');
          px(x + 10, cy + 0, 1, 1, '#1a1608');
        } else if (opts.raiseHand || opts.status === 'done') {
          drawGreenDoneBubble(x + 7, cy - 5);
        } else if (opts.status === 'running') {
          const on = Math.floor(f / 22) % 2 === 0;
          px(x + 8, cy - 1, 2, 2, on ? '#34d399' : '#1b7a58');
        }
      };

      const drawStandingQuickQa = (
        x: number,
        y: number,
        f: number,
        isSelected: boolean,
        isHover: boolean,
        qaStatus: 'running' | 'done' | 'error'
      ) => {
        if (isSelected || isHover) {
          px(x - 2, y - 6, 12, 24, 'rgba(56, 189, 248, 0.2)');
          ctx2d.strokeStyle = '#38bdf8';
          ctx2d.lineWidth = 0.75;
          ctx2d.strokeRect(x - 1.5, y - 5.5, 11, 23);
        }
        px(x + 1, y + 15, 6, 2, 'rgba(0,0,0,0.4)');
        px(x + 1, y + 12, 2, 4, '#334155');
        px(x + 5, y + 12, 2, 4, '#334155');
        px(x + 1, y + 7, 6, 5, '#cbd5e1');
        px(x + 2, y + 8, 4, 2, '#38bdf8');
        px(x, y + 8, 1, 3, '#f3c6a5');
        px(x + 7, y + 8, 1, 3, '#f3c6a5');
        px(x + 1, y + 2, 6, 5, '#f3c6a5');
        px(x + 1, y + 1, 6, 2, '#1e293b');
        px(x + 2, y + 4, 1, 1, '#0f172a');
        if (qaStatus === 'done') {
          px(x + 1, y - 6, 7, 7, '#10b981');
          px(x + 2, y - 3, 1, 1, '#ffffff');
          px(x + 3, y - 2, 1, 1, '#ffffff');
          px(x + 4, y - 3, 1, 1, '#ffffff');
          px(x + 5, y - 4, 1, 1, '#ffffff');
          px(x + 6, y - 5, 1, 1, '#ffffff');
        } else if (qaStatus === 'error') {
          px(x + 1, y - 6, 7, 7, '#ef4444');
          px(x + 4, y - 5, 1, 3, '#ffffff');
          px(x + 4, y - 1, 1, 1, '#ffffff');
        } else {
          px(x - 1, y - 4, 8, 4, '#e0f2fe');
          const d = Math.floor(f / 26) % 3;
          px(x, y - 2, 1, 1, d === 0 ? '#0284c7' : '#7dd3fc');
          px(x + 2, y - 2, 1, 1, d === 1 ? '#0284c7' : '#7dd3fc');
          px(x + 4, y - 2, 1, 1, d === 2 ? '#0284c7' : '#7dd3fc');
        }
      };

        tickRef.current += 1;
        const f = tickRef.current;
        const cur = propsRef.current;
        const scale = cur.pixelScale;
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;

        const scroller = scrollRef.current;
        const clientW = scroller?.clientWidth ?? 0;
        const clientH = scroller?.clientHeight ?? 0;
        if (clientW <= 0 || clientH <= 0) {
          rafId = requestAnimationFrame(render);
          return;
        }

        const minContentLogicalW = PAD_X * 2 + POD_W;
        const minContentCssW = Math.ceil(minContentLogicalW * scale);
        const needsHScroll = clientW < minContentCssW;
        const targetCssW = needsHScroll ? minContentCssW : clientW;
        const logicalW = targetCssW / scale;

        const gridCols = Math.max(1, Math.floor((logicalW - PAD_X * 2 + POD_GAP_X) / (POD_W + POD_GAP_X)));
        const gridW = gridCols * POD_W + (gridCols - 1) * POD_GAP_X;
        const gridStartX = Math.max(PAD_X, Math.floor((logicalW - gridW) / 2));

        const bento = computeBentoPodLayoutsCore(cur.leaders, cur.tasks, {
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
        mapSizeRef.current = { w: mapW, h: mapH };

        const targetBufW = Math.max(1, Math.round(targetCssW * dpr));
        const targetBufH = Math.max(1, Math.round(targetCssH * dpr));
        const nextStyleW = needsHScroll ? `${targetCssW}px` : '100%';
        const nextStyleH = needsVScroll ? `${targetCssH}px` : '100%';

        if (canvas.style.width !== nextStyleW) {
          canvas.style.width = nextStyleW;
        }
        if (canvas.style.height !== nextStyleH) {
          canvas.style.height = nextStyleH;
        }
        if (canvas.width !== targetBufW || canvas.height !== targetBufH) {
          canvas.width = targetBufW;
          canvas.height = targetBufH;
        }

        const layMap = new Map<string, BentoLayoutRaw>();
        for (const lay of bento.layouts) {
          layMap.set(lay.leaderId, lay);
        }
        layoutsRef.current = layMap;

        const nextHitboxes: Hitbox[] = [];

        ctx2d.save();
        ctx2d.imageSmoothingEnabled = false;
        ctx2d.scale(scale * dpr, scale * dpr);

        drawWoodFloor(mapW, mapH);
        drawBackWall(mapW, f);

        const hovered = hoveredRef.current;

        cur.leaders.forEach((leader, idx) => {
          const lay = layMap.get(leader.id);
          if (!lay) return;
          const { x: bx, y: by, w: bw, h: bh, colSpan, rowSpan, desksPerRow, deskRows } = lay;
          const pmTasks = cur.tasks.filter((t) => t.pmId === leader.id);
          const sortedTasks = [...pmTasks].sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status]);
          const totalDesks = desksPerRow * deskRows;

          const hasError = pmTasks.some((t) => t.status === 'error');
          const hasConfirm = pmTasks.some((t) => t.status === 'confirm');
          const hasDone = pmTasks.some((t) => t.status === 'done');
          const hasRunning = pmTasks.some((t) => t.status === 'running');
          const leaderStatus = hasError
            ? 'error'
            : hasConfirm
              ? 'confirm'
              : hasDone
                ? 'done'
                : hasRunning
                  ? 'running'
                  : 'idle';

          const isPodSelected = cur.activeTarget?.pmId === leader.id;
          const isPodHovered = hovered?.type === 'pod' && hovered.id === leader.id;
          const hasQuickQa = Boolean(leader.quickQa);

          px(bx, by, bw, bh, isPodSelected ? '#211f2c' : isPodHovered ? '#1f1d29' : '#1c1a24');
          px(bx, by, bw, 2, isPodSelected || isPodHovered ? leader.accent : '#463a39');
          px(bx, by + 2, 1, bh - 2, '#352c2e');
          px(bx + bw - 1, by + 2, 1, bh - 2, '#352c2e');
          px(bx, by + bh - 1, bw, 1, '#2b242a');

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
          ctx2d.fillText(`${pmTasks.length}`, bx + bw - (pmTasks.length >= 10 ? 14 : 10), by + 9.5);

          const lx = bx + 6;
          const ly = by + 19;
          const lHover = hovered?.type === 'leader' && hovered.id === leader.id;
          const qaSel = hasQuickQa && cur.activeTarget?.type === 'qa' && cur.activeTarget.pmId === leader.id;
          const qaHover = hasQuickQa && hovered?.type === 'qa' && hovered.id === leader.id;
          if (lHover || (cur.activeTarget?.type === 'leader' && cur.activeTarget.pmId === leader.id)) {
            px(lx - 2, ly - 5, hasQuickQa ? 24 : 38, 35, `${leader.accent}1e`);
          }

          px(lx, ly + 14, 21, 8, '#574138');
          px(lx, ly + 14, 21, 2, '#73574b');
          px(lx, ly + 22, 2, 3, '#3b2c26');
          px(lx + 19, ly + 22, 2, 3, '#3b2c26');

          drawSeatedChar(
            lx + 7,
            ly + 2,
            {
              isLeader: true,
              skin: leader.skin ?? '#f3c6a5',
              hair: leader.hair ?? '#2a2232',
              shirt: leader.shirt ?? '#3a66c4',
              accent: leader.accent,
              status: leaderStatus,
              isWorking: hasRunning,
              raiseHand: hasDone
            },
            f + idx * 31
          );
          drawMiniMonitor(lx + 2, ly + 12, leaderStatus, leader.accent, f + idx * 13);

          if (hasQuickQa) {
            drawStandingQuickQa(
              lx + 24,
              ly + 8,
              f + idx * 19,
              qaSel,
              qaHover,
              leader.quickQa?.status ?? 'done'
            );
            nextHitboxes.push({
              type: 'leader',
              id: leader.id,
              pmId: leader.id,
              x: bx + 2,
              y: by + 2,
              w: 26,
              h: Math.min(bh - 4, 54)
            });
            nextHitboxes.push({
              type: 'qa',
              id: leader.id,
              pmId: leader.id,
              x: lx + 22,
              y: ly - 4,
              w: 15,
              h: 32
            });
          } else {
            px(lx + 25, ly + 20, 7, 4, 'rgba(255,255,255,0.03)');
            nextHitboxes.push({
              type: 'leader',
              id: leader.id,
              pmId: leader.id,
              x: bx + 2,
              y: by + 2,
              w: 44,
              h: Math.min(bh - 4, 54)
            });
          }

          if (rowSpan >= 2) {
            const py = by + POD_H + 14;
            px(lx + 1, py, 14, 16, '#363042');
            px(lx + 2, py + 2, 12, 5, '#463e54');
            px(lx + 6, py + 4, 4, 1, '#94a3b8');
            px(lx + 2, py + 9, 12, 5, '#463e54');
            px(lx + 6, py + 11, 4, 1, '#94a3b8');
            px(lx + 22, py + 9, 7, 7, '#7c4d3a');
            px(lx + 21, py + 8, 9, 2, '#9a5f48');
            px(lx + 23, py + 3, 5, 5, '#22c55e');
            px(lx + 21, py + 5, 3, 3, '#16a34a');
            px(lx + 27, py + 4, 3, 4, '#4ade80');
          }

          for (let dy = by + 14; dy < by + bh - 4; dy += 4) {
            px(bx + 47, dy, 1, 2, '#342e3d');
          }

          const stepX = colSpan === 2 ? 27 : 26;
          const rowStrideY = 62;
          for (let sIdx = 0; sIdx < totalDesks; sIdx++) {
            const rIdx = Math.floor(sIdx / desksPerRow);
            const cIdx = sIdx % desksPerRow;
            const dx = bx + 52 + cIdx * stepX;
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
                    : task.status === 'done'
                      ? '#34d399'
                      : leader.accent;
              px(dx - 2, dy - 5, 22, 32, `${hlColor}26`);
              ctx2d.strokeStyle = hlColor;
              ctx2d.lineWidth = 0.8;
              ctx2d.strokeRect(dx - 1.5, dy - 4.5, 21, 31);
            }
            drawDeskSurface(dx, dy, task);

            if (task) {
              drawSeatedChar(
                dx + 5,
                dy + 1,
                {
                  isLeader: false,
                  skin: '#eec3a4',
                  hair: '#262b40',
                  shirt: '#394158',
                  accent: leader.accent,
                  status: task.status,
                  isWorking: task.status === 'running',
                  raiseHand: task.status === 'done'
                },
                f + sIdx * 17
              );
              drawMiniMonitor(dx + 4, dy + 11, task.status, leader.accent, f + sIdx * 11);
              if (task.subagents > 0) {
                drawSubagentPapers(dx + 12, dy + 16, task.subagents);
              }
              nextHitboxes.push({
                type: 'task',
                id: task.id,
                pmId: leader.id,
                x: dx - 2,
                y: dy - 5,
                w: 22,
                h: 32
              });
            } else {
              px(dx + 5, dy + 7, 7, 5, '#25222f');
              drawMiniMonitor(dx + 4, dy + 11, 'empty', leader.accent, f);
            }
          }

          nextHitboxes.push({ type: 'pod', id: leader.id, pmId: leader.id, x: bx, y: by, w: bw, h: bh });
        });

        ctx2d.restore();
        hitboxesRef.current = nextHitboxes;
        rafId = requestAnimationFrame(render);
      };

      rafId = requestAnimationFrame(render);
      return () => cancelAnimationFrame(rafId);
    }, [hasLeaders]);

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

    const handleMouseMove = (ev: MouseEvent) => {
      const hit = hitTest(ev.clientX, ev.clientY);
      hoveredRef.current = hit;
      if (canvasRef.current) {
        canvasRef.current.style.cursor = hit ? 'pointer' : 'default';
      }
      if (!hit || hit.type === 'pod') {
        setHoverState(null);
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
        props.onSelectTarget({ type: 'qa', pmId: hit.pmId });
      } else if (hit.type === 'task') {
        props.onSelectTarget({ type: 'task', taskId: hit.id, pmId: hit.pmId });
      }
    };

    const handleDoubleClick = (ev: MouseEvent) => {
      const hit = hitTest(ev.clientX, ev.clientY);
      if (hit?.type === 'task') {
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

      const statusMeta = (status: TaskStatus) => {
        if (status === 'error') return { icon: 'alert' as const, color: '#f87171', label: '报错' };
        if (status === 'confirm') return { icon: 'help' as const, color: '#facc15', label: '待确认' };
        if (status === 'done') return { icon: 'checkCircle' as const, color: '#34d399', label: '刚完成' };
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
        const pal = getWorktreePalette(t.worktree.branch);
        const peers = props.tasks.filter(
          (x) => x.pmId === t.pmId && x.worktree?.branch === t.worktree?.branch
        ).length;
        const cls = `pm-studio-drawer-wt-chip${
          t.worktree.conflicts ? ' conflict' : t.worktree.waitingMerge ? ' merge' : ''
        }`;
        const inlineStyle =
          !t.worktree.conflicts && !t.worktree.waitingMerge
            ? { borderColor: `${pal.badge}55`, color: pal.badge, background: `${pal.body}88` }
            : undefined;
        const label = detailed
          ? `${t.worktree.branch}${peers > 1 ? ` · ${peers} 会话共享` : ''}${t.worktree.waitingMerge ? ' · 待合并' : ''}`
          : t.worktree.branch;
        return h(
          'span',
          { className: cls, style: inlineStyle },
          renderIcon(React, 'branch', detailed ? 10 : 9),
          h('span', null, label)
        );
      };

      if (hit.type === 'qa' && leader.quickQa) {
        const last = leader.quickQa.logs[leader.quickQa.logs.length - 1];
        const preview = last?.text ?? '';
        return h(
          'div',
          { className: 'pm-studio-hover-card', style },
          h(
            'div',
            { className: 'pm-studio-hover-head' },
            h(
              'span',
              { style: { color: '#38bdf8', display: 'inline-flex', alignItems: 'center', gap: '5px' } },
              renderIcon(React, 'message', 13, '#38bdf8'),
              '简单问答'
            ),
            h('span', { style: { color: '#686876', fontSize: '10.5px' } }, leader.short)
          ),
          h('div', { style: { fontWeight: 500, marginBottom: '4px' } }, leader.quickQa.title),
          h(
            'div',
            { style: { color: '#9b9ba8', fontSize: '11.5px', lineHeight: 1.45, marginBottom: '6px' } },
            `${preview.slice(0, 72)}${preview.length > 72 ? '...' : ''}`
          ),
          h('div', { style: { fontSize: '10.5px', color: '#7dd3fc' } }, '点击打开问答会话')
        );
      }

      if (hit.type === 'task') {
        const task = props.tasks.find((t) => t.id === hit.id);
        if (!task) return null;
        const sm = statusMeta(task.status);
        return h(
          'div',
          { className: 'pm-studio-hover-card', style },
          h(
            'div',
            { className: 'pm-studio-hover-head' },
            h(
              'span',
              { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
              renderIcon(React, sm.icon, 14, sm.color),
              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, task.title)
            )
          ),
          h(
            'div',
            { className: 'pm-studio-hover-meta', style: { color: sm.color } },
            h('span', null, task.status === 'done' && task.worktree?.waitingMerge ? '待 L3 预检合并' : sm.label),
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
        .filter((t) => t.pmId === leader.id)
        .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status]);
      const totalCount = pmTasks.length + (leader.quickQa ? 1 : 0);
      const urgentList = pmTasks.filter((t) => t.status !== 'running');
      const runningList = pmTasks.filter((t) => t.status === 'running');

      const renderHoverRow = (t: OfficeTask) => {
        const sm = statusMeta(t.status);
        const tag =
          t.status === 'error'
            ? h('span', { className: 'pm-studio-ph-tag err' }, '报错')
            : t.status === 'confirm'
              ? h('span', { className: 'pm-studio-ph-tag warn' }, '待确认')
              : t.status === 'done' && t.worktree?.waitingMerge
                ? h('span', { className: 'pm-studio-ph-tag ok' }, '待合并')
                : t.status === 'done'
                  ? h('span', { className: 'pm-studio-ph-tag ok' }, '刚完成')
                  : null;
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
        { className: 'pm-studio-hover-card', style },
        h(
          'div',
          { className: 'pm-studio-hover-head' },
          h(
            'span',
            { style: { color: leader.accent, display: 'inline-flex', alignItems: 'center', gap: '7px' } },
            h('span', { className: 'pm-studio-dot', style: { background: leader.accent, width: '7px', height: '7px' } }),
            h('span', null, leader.name)
          ),
          h('span', { className: 'pm-studio-hover-count' }, totalCount ? `${totalCount} 项` : '空闲')
        ),
        totalCount === 0
          ? h('div', { style: { fontSize: '11.5px', color: '#686876', padding: '4px 2px' } }, '当前空闲，点击卡片开始对话')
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
              leader.quickQa
                ? h(
                    'div',
                    { className: 'pm-studio-hover-group' },
                    h(
                      'div',
                      { className: 'pm-studio-hover-group-label' },
                      h('span', null, '简单问答'),
                      h('span', null, '1')
                    ),
                    h(
                      'div',
                      { className: 'pm-studio-hover-row st-qa' },
                      h(
                        'div',
                        { className: 'pm-studio-hover-row-left' },
                        renderIcon(React, 'message', 12, '#38bdf8'),
                        h('span', { className: 'pm-studio-hover-row-title' }, leader.quickQa.title)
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
            hoveredRef.current = null;
            setHoverState(null);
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
