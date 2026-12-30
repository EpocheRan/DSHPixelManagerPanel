export interface BentoGridConfig {
  podW: number;
  podH: number;
  gapX: number;
  gapY: number;
  padTop: number;
  gridStartX: number;
  gridCols: number;
}

export interface BentoLayoutRaw {
  leaderId: string;
  col: number;
  row: number;
  colSpan: 1 | 2;
  rowSpan: number;
  x: number;
  y: number;
  w: number;
  h: number;
  desksPerRow: number;
  deskRows: number;
  qaCols: number;
  qaRows: number;
  maxQaPerRow: number;
  dividerX: number;
  deskStartX: number;
}

export interface BentoGridCoreResult {
  layouts: BentoLayoutRaw[];
  totalRows: number;
}

const QA_STEP_X = 11;
const BASE_DIVIDER_OFFSET = 47;
const DIVIDER_TO_DESK_GAP = 5;
const MAX_QA_PER_ROW_COL1 = 5;
const MAX_QA_PER_ROW_COL2 = 7;

export function computeBentoPodLayoutsCore(
  leaders: readonly {
    readonly id: string;
    readonly quickQa?: unknown | null;
    readonly quickQas?: readonly unknown[];
  }[],
  tasks: readonly { readonly pmId: string }[],
  cfg: BentoGridConfig
): BentoGridCoreResult {
  const occupied: boolean[][] = [];
  const layouts: BentoLayoutRaw[] = [];

  const isFree = (r: number, c: number, rs: number, cs: number): boolean => {
    if (c + cs > cfg.gridCols) return false;
    for (let rr = r; rr < r + rs; rr++) {
      for (let cc = c; cc < c + cs; cc++) {
        if (occupied[rr]?.[cc]) return false;
      }
    }
    return true;
  };

  const mark = (r: number, c: number, rs: number, cs: number): void => {
    for (let rr = r; rr < r + rs; rr++) {
      const row = occupied[rr] ?? [];
      occupied[rr] = row;
      for (let cc = c; cc < c + cs; cc++) {
        row[cc] = true;
      }
    }
  };

  let maxRowEnd = 1;

  for (const leader of leaders) {
    const taskCount = tasks.filter((t) => t.pmId === leader.id).length;
    const qaCount = Array.isArray(leader.quickQas)
      ? leader.quickQas.length
      : leader.quickQa
        ? 1
        : 0;

    // Evaluate whether single-column width can comfortably hold both standing QAs and desks.
    const singleQaCols = Math.min(qaCount, MAX_QA_PER_ROW_COL1);
    const singleExtraW = Math.max(0, singleQaCols - 1) * QA_STEP_X;
    const singleDeskStartOffset = BASE_DIVIDER_OFFSET + singleExtraW + DIVIDER_TO_DESK_GAP;
    const singleDesksPerRow = Math.max(1, Math.floor((cfg.podW - singleDeskStartOffset - 2) / 26));

    const needsDoubleCol =
      taskCount >= 4 ||
      qaCount > MAX_QA_PER_ROW_COL1 ||
      (qaCount > 1 && taskCount > singleDesksPerRow);

    const colSpan: 1 | 2 = needsDoubleCol && cfg.gridCols >= 2 ? 2 : 1;
    const w = colSpan * cfg.podW + (colSpan - 1) * cfg.gapX;
    const maxQaPerRow = colSpan === 2 ? MAX_QA_PER_ROW_COL2 : MAX_QA_PER_ROW_COL1;
    const qaCols = Math.min(qaCount, maxQaPerRow);
    const qaRows = qaCount > 0 ? Math.ceil(qaCount / maxQaPerRow) : 0;
    const extraW = Math.max(0, qaCols - 1) * QA_STEP_X;
    const dividerOffset = BASE_DIVIDER_OFFSET + extraW;
    const deskStartOffset = dividerOffset + DIVIDER_TO_DESK_GAP;
    const stepX = colSpan === 2 ? 27 : 26;
    const padRight = colSpan === 2 ? 4 : 2;
    const desksPerRow = Math.max(1, Math.floor((w - deskStartOffset - padRight) / stepX));
    const deskRows = Math.max(1, Math.ceil(Math.max(1, taskCount) / desksPerRow));
    const rowSpan = Math.max(deskRows, qaRows || 1);

    let placed = false;
    for (let r = 0; !placed; r++) {
      for (let c = 0; c <= cfg.gridCols - colSpan; c++) {
        if (isFree(r, c, rowSpan, colSpan)) {
          mark(r, c, rowSpan, colSpan);
          const x = cfg.gridStartX + c * (cfg.podW + cfg.gapX);
          const y = cfg.padTop + r * (cfg.podH + cfg.gapY);
          layouts.push({
            leaderId: leader.id,
            col: c,
            row: r,
            colSpan,
            rowSpan,
            x,
            y,
            w,
            h: rowSpan * cfg.podH + (rowSpan - 1) * cfg.gapY,
            desksPerRow,
            deskRows: rowSpan,
            qaCols,
            qaRows,
            maxQaPerRow,
            dividerX: x + dividerOffset,
            deskStartX: x + deskStartOffset
          });
          maxRowEnd = Math.max(maxRowEnd, r + rowSpan);
          placed = true;
          break;
        }
      }
    }
  }

  return { layouts, totalRows: maxRowEnd };
}
