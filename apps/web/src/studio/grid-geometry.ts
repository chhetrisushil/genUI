import type { GridPosition } from "@genui/shared";

/** Grid geometry measured from the live grid element at drag start. */
export interface CellMetrics {
  colWidth: number;
  rowHeight: number;
  gap: number;
  columns: number;
}

/** A widget's grid cell as loom-ui wrote it onto the widget host (`<col> / span <n>`, `<row> / span <n>`). */
export function placementOf(host: HTMLElement | null): GridPosition | undefined {
  if (host === null) return undefined;
  const col = /^(\d+) \/ span (\d+)$/.exec(host.style.gridColumn);
  const row = /^(\d+) \/ span (\d+)$/.exec(host.style.gridRow);
  if (col === null || row === null) return undefined;
  return { x: Number(col[1]) - 1, w: Number(col[2]), y: Number(row[1]) - 1, h: Number(row[2]) };
}

export function measureGrid(grid: HTMLElement): CellMetrics {
  const cs = getComputedStyle(grid);
  const gap = Number.parseFloat(cs.columnGap) || 12;
  const columns = Math.max(1, cs.gridTemplateColumns.split(/\s+/).filter(Boolean).length);
  const rowHeight = Number.parseFloat(cs.gridAutoRows) || 72;
  const colWidth = (grid.getBoundingClientRect().width - gap * (columns - 1)) / columns;
  return { colWidth: colWidth > 0 ? colWidth : 80, rowHeight, gap, columns };
}
