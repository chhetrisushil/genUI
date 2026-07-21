import type { UIComponent } from "@genui/shared";

// ── 12-col grid → Ink row-bands ──────────────────────────────────────────────
//
// Ink is Yoga flexbox with no 2D grid, so we project the layout's (x,y,w,h)
// coordinates into horizontal BANDS. Each band becomes an Ink flex row; children
// keep their true column proportions via explicit widths. A new band starts at
// every clean horizontal cut in the layout — which is how generated dashboards
// mostly look (rows of widgets).

export type Band = UIComponent[];

/**
 * Group components into horizontal bands. Sort by y (tiebreak x); extend the
 * current band while a component vertically overlaps the band's occupied rows,
 * otherwise start a new band at the clean cut. Each band is sorted left→right.
 *
 * Limitation: nested stacking (a tall widget beside two stacked ones) collapses
 * into one band. Acceptable for v1's typically-clean layouts.
 */
export function computeBands(components: UIComponent[]): Band[] {
  const sorted = [...components].sort(
    (a, b) => a.position.y - b.position.y || a.position.x - b.position.x
  );
  const bands: Band[] = [];
  let current: Band = [];
  let bandBottom = -1;
  for (const c of sorted) {
    if (current.length === 0 || c.position.y < bandBottom) {
      current.push(c);
      bandBottom = Math.max(bandBottom, c.position.y + c.position.h);
    } else {
      bands.push(current.sort((a, b) => a.position.x - b.position.x));
      current = [c];
      bandBottom = c.position.y + c.position.h;
    }
  }
  if (current.length > 0) bands.push(current.sort((a, b) => a.position.x - b.position.x));
  return bands;
}

/**
 * Split a band into vertical columns grouped by x, each column's widgets stacked
 * top→bottom by y. This renders "a tall widget beside two stacked ones" correctly
 * (e.g. a chart next to a metric-over-status pair) instead of collapsing all three
 * into one over-wide row — the web's layout, in a terminal.
 */
export function bandColumns(band: Band): UIComponent[][] {
  const byX = new Map<number, UIComponent[]>();
  for (const c of band) {
    const col = byX.get(c.position.x) ?? [];
    col.push(c);
    byX.set(c.position.x, col);
  }
  return [...byX.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, cs]) => cs.sort((a, b) => a.position.y - b.position.y));
}

export interface GridMetrics {
  colUnit: number;
  gap: number;
  /** When true, the terminal is too narrow — render one widget per row. */
  singleColumn: boolean;
}

const COLS = 12;
const GAP = 1;
const PAD = 2; // canvas horizontal padding (1 each side)
const MIN_COL_UNIT = 4;
const MIN_COLS_WIDTH = 60;

/** Terminal width → per-column cell width and single-column fallback flag. */
export function gridMetrics(termCols: number): GridMetrics {
  const usable = termCols - PAD - GAP * (COLS - 1);
  const colUnit = Math.floor(usable / COLS);
  const singleColumn = termCols < MIN_COLS_WIDTH || colUnit < MIN_COL_UNIT;
  return { colUnit: Math.max(1, colUnit), gap: GAP, singleColumn };
}

/** The rendered inner width (in cells) of a widget spanning `w` columns. */
export function spanWidth(w: number, m: GridMetrics): number {
  const cols = Math.min(w, COLS);
  return cols * m.colUnit + (cols - 1) * m.gap;
}

const ROW_UNIT = 2;
const WIDGET_MIN_ROWS = 5;

/** Fixed on-screen height (rows) of a widget — deterministic so clicks map to it. */
export function widgetRows(c: UIComponent): number {
  return Math.max(WIDGET_MIN_ROWS, c.position.h * ROW_UNIT + 1);
}

/** Body content rows inside a widget = height minus its 2 borders + 1 title bar. */
export function widgetBodyRows(c: UIComponent): number {
  return Math.max(1, widgetRows(c) - 3);
}

/** A widget's on-screen rectangle, relative to the canvas content origin. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Deterministic layout rectangles (relative to the canvas content origin) for
 * hit-testing mouse clicks. Mirrors exactly how CanvasGrid stacks bands (or a
 * single column), using the same metrics and fixed widget heights.
 */
export function computeRects(components: UIComponent[], m: GridMetrics): Map<string, Rect> {
  const rects = new Map<string, Rect>();
  if (m.singleColumn) {
    const width = Math.max(8, m.colUnit * 12); // full canvas width proxy
    let y = 0;
    for (const c of [...components].sort(
      (a, b) => a.position.y - b.position.y || a.position.x - b.position.x
    )) {
      const h = widgetRows(c);
      rects.set(c.id, { x: 0, y, w: width, h });
      y += h;
    }
    return rects;
  }
  let y = 0;
  for (const band of computeBands(components)) {
    let x = 0;
    let bandRows = 0;
    for (const col of bandColumns(band)) {
      const colW = Math.max(...col.map((c) => spanWidth(c.position.w, m)));
      let cy = y;
      for (const c of col) {
        const h = widgetRows(c);
        rects.set(c.id, { x, y: cy, w: colW, h });
        cy += h;
      }
      bandRows = Math.max(bandRows, cy - y);
      x += colW + m.gap;
    }
    y += bandRows;
  }
  return rects;
}

/** Hit-test a point (relative to canvas origin) against widget rects. */
export function hitTest(rects: Map<string, Rect>, x: number, y: number): string | null {
  for (const [id, r] of rects) {
    if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return id;
  }
  return null;
}

// ── Focus navigation ─────────────────────────────────────────────────────────

export type NavKey = "left" | "right" | "up" | "down" | "next" | "prev";

/** x-center of a component (in grid columns). */
function centerX(c: UIComponent): number {
  return c.position.x + c.position.w / 2;
}

/**
 * Pure focus reducer over the band structure. Left/Right move within a band;
 * Up/Down jump to the vertically-adjacent band, landing on the child whose
 * x-center is nearest; next/prev walk the flattened band-major reading order.
 * Returns the id to focus (or the current id at the edges).
 */
export function nextFocus(bands: Band[], currentId: string | null, key: NavKey): string | null {
  const flat = bands.flat();
  if (flat.length === 0) return null;
  if (currentId === null) return flat[0]!.id;

  let bi = -1;
  let ci = -1;
  for (let b = 0; b < bands.length; b++) {
    const idx = bands[b]!.findIndex((c) => c.id === currentId);
    if (idx !== -1) {
      bi = b;
      ci = idx;
      break;
    }
  }
  if (bi === -1) return flat[0]!.id;
  const band = bands[bi]!;
  const cur = band[ci]!;

  switch (key) {
    case "left":
      return ci > 0 ? band[ci - 1]!.id : cur.id;
    case "right":
      return ci < band.length - 1 ? band[ci + 1]!.id : cur.id;
    case "up":
    case "down": {
      const target = key === "up" ? bi - 1 : bi + 1;
      if (target < 0 || target >= bands.length) return cur.id;
      return nearestByCenter(bands[target]!, centerX(cur)).id;
    }
    case "next": {
      const i = flat.findIndex((c) => c.id === currentId);
      return flat[Math.min(flat.length - 1, i + 1)]!.id;
    }
    case "prev": {
      const i = flat.findIndex((c) => c.id === currentId);
      return flat[Math.max(0, i - 1)]!.id;
    }
  }
}

function nearestByCenter(band: Band, x: number): UIComponent {
  let best = band[0]!;
  let bestDist = Math.abs(centerX(best) - x);
  for (const c of band.slice(1)) {
    const d = Math.abs(centerX(c) - x);
    if (d < bestDist) {
      best = c;
      bestDist = d;
    }
  }
  return best;
}
