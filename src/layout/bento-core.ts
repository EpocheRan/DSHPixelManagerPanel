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
  desksPerRow: 3 | 8;
  deskRows: number;
}

export interface BentoGridCoreResult {
  layouts: BentoLayoutRaw[];
  totalRows: number;
}

export function computeBentoPodLayoutsCore(
  leaders: readonly { readonly id: string }[],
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
    let colSpan: 1 | 2 = 1;
    let rowSpan = 1;

    if (taskCount >= 4) {
      if (cfg.gridCols >= 2) {
        colSpan = 2;
        rowSpan = taskCount > 8 ? Math.ceil(taskCount / 8) : 1;
      } else {
        colSpan = 1;
        rowSpan = Math.ceil(taskCount / 3);
      }
    }

    let placed = false;
    for (let r = 0; !placed; r++) {
      for (let c = 0; c <= cfg.gridCols - colSpan; c++) {
        if (isFree(r, c, rowSpan, colSpan)) {
          mark(r, c, rowSpan, colSpan);
          layouts.push({
            leaderId: leader.id,
            col: c,
            row: r,
            colSpan,
            rowSpan,
            x: cfg.gridStartX + c * (cfg.podW + cfg.gapX),
            y: cfg.padTop + r * (cfg.podH + cfg.gapY),
            w: colSpan * cfg.podW + (colSpan - 1) * cfg.gapX,
            h: rowSpan * cfg.podH + (rowSpan - 1) * cfg.gapY,
            desksPerRow: colSpan === 2 ? 8 : 3,
            deskRows: rowSpan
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
