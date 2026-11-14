import { handleOfWidget } from "@genui/client";
import type { Blueprint, GridCell, Layout, Widget } from "@loomwork/blueprint-runtime";
import type { HandleInventory } from "@loomwork/ui-hydration/client";

// ── The served Blueprint, as the TUI's band/column grid reads it ─────────────
//
// `grid.ts` thinks in cells (a column, a row, a width, a height); a Blueprint says the same thing
// as a grid's `GridCell`s (§2.1 placement). This is the one place that translates, so the band
// algorithm and the hit-testing stay exactly as they were.

export type CellPriority = "P0" | "P1" | "P2";

export interface Cell {
  /** The widget's node id (the key hydration, focus and edits all use). */
  id: string;
  widget: Widget;
  /** 0-based grid column and row; `w` columns wide, `h` row-units tall (a unit is 2 terminal rows). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** The hydration handle the widget is bound to; absent on a static widget. */
  handle?: string;
  priority: CellPriority;
  /** The view (titled container) this cell belongs to; cells sharing it are laid out together. */
  viewId?: string;
  viewTitle?: string;
  /** True only inside a grid: a flex or stack container has no placement to edit. */
  placeable: boolean;
}

/** A view's worth of cells, in reading order of first appearance. */
export interface CellGroup {
  viewId?: string;
  viewTitle?: string;
  cells: Cell[];
}

/** Row-units a cell without a `rowSpan` occupies (the legacy default height). */
const DEFAULT_H = 2;
const FIELD_COLUMNS = 12;

interface Ctx {
  viewId?: string;
  viewTitle?: string;
  priorities: ReadonlyMap<string, CellPriority>;
  out: Cell[];
}

const isWidget = (n: Widget | Layout): n is Widget => "kind" in n;

function push(
  ctx: Ctx,
  w: Widget,
  box: { x: number; y: number; w: number; h: number },
  placeable: boolean
): void {
  const handle = handleOfWidget(w);
  ctx.out.push({
    id: w.id,
    widget: w,
    ...box,
    ...(handle !== undefined && { handle }),
    priority: (handle !== undefined && ctx.priorities.get(handle)) || "P1",
    ...(ctx.viewId !== undefined && { viewId: ctx.viewId }),
    ...(ctx.viewTitle !== undefined && { viewTitle: ctx.viewTitle }),
    placeable,
  });
}

/** A nested container is its own view: its own coordinate space, its own heading. */
function enter(ctx: Ctx, layout: Layout, index: number): void {
  const viewId = layout.id ?? `${ctx.viewId ?? "root"}/${index}`;
  walk(layout, { ...ctx, viewId, viewTitle: layout.title });
}

/**
 * A grid's cells, placed the way the web's CSS grid places them (the web renders this same
 * Blueprint, so the two must agree): explicit cells first, then the rest in order, sparse and
 * row-major — each takes the first spot that fits, scanning forward from where the previous
 * auto-placed cell landed. A cell with a `row` and no `column` takes the first free columns of
 * that row; one with a `column` and no `row` takes the first row from the cursor down where it
 * does not overlap, moving a row down when its column is left of the cursor.
 */
function walkGrid(cells: readonly GridCell[], ctx: Ctx): void {
  // y * KEY_STRIDE + x, one entry per occupied unit. The stride is wider than any column a cell
  // can reach (an explicit `column` + span may run past the 12-column field, where CSS would add
  // implicit columns), so an over-wide cell never aliases into the next row.
  const KEY_STRIDE = 4096;
  const taken = new Set<number>();
  const free = (x: number, y: number, w: number, h: number): boolean => {
    for (let dy = 0; dy < h; dy++)
      for (let dx = 0; dx < w; dx++) if (taken.has((y + dy) * KEY_STRIDE + x + dx)) return false;
    return true;
  };
  const claim = (x: number, y: number, w: number, h: number): void => {
    for (let dy = 0; dy < h; dy++)
      for (let dx = 0; dx < w; dx++) taken.add((y + dy) * KEY_STRIDE + x + dx);
  };
  // A span wider than the field would never fit; the web clamps the same way.
  const spanOf = (c: GridCell): number => Math.min(Math.max(1, c.span ?? 1), FIELD_COLUMNS);
  // NOTE: an unspanned cell is DEFAULT_H terminal rows tall, while the web's CSS grid defaults
  // `rowSpan` to 1 and an explicit `row` maps to y = row - 1 unscaled. So two explicit cells at
  // rows 1 and 2 with no `rowSpan` claim overlapping units here; the TUI's band layout
  // (`computeBands`) then stacks them rather than drawing them on top of each other.
  const heightOf = (c: GridCell): number => Math.max(1, c.rowSpan ?? DEFAULT_H);

  const placed = new Map<number, { x: number; y: number }>();
  // Pass 1: both coordinates given. Pass 2: a row, no column (first free columns in that row).
  cells.forEach((cell, index) => {
    if (!isWidget(cell.node) || cell.row === undefined || cell.column === undefined) return;
    const x = cell.column - 1;
    const y = cell.row - 1;
    claim(x, y, spanOf(cell), heightOf(cell));
    placed.set(index, { x, y });
  });
  cells.forEach((cell, index) => {
    if (!isWidget(cell.node) || cell.row === undefined || cell.column !== undefined) return;
    const w = spanOf(cell);
    const h = heightOf(cell);
    const y = cell.row - 1;
    let x = 0;
    while (x + w <= FIELD_COLUMNS && !free(x, y, w, h)) x++;
    claim(x, y, w, h);
    placed.set(index, { x, y });
  });
  // Pass 3: auto-placed, in order, from a cursor that only moves forward (sparse packing).
  let cx = 0;
  let cy = 0;
  cells.forEach((cell, index) => {
    if (!isWidget(cell.node) || cell.row !== undefined) return;
    const w = spanOf(cell);
    const h = heightOf(cell);
    if (cell.column !== undefined) {
      const x = cell.column - 1;
      if (x < cx) cy++;
      while (!free(x, cy, w, h)) cy++;
      cx = x;
      claim(x, cy, w, h);
      placed.set(index, { x, y: cy });
      return;
    }
    for (;;) {
      if (cx + w > FIELD_COLUMNS) {
        cx = 0;
        cy++;
      } else if (!free(cx, cy, w, h)) cx++;
      else break;
    }
    claim(cx, cy, w, h);
    placed.set(index, { x: cx, y: cy });
  });

  cells.forEach((cell, index) => {
    if (!isWidget(cell.node)) return enter(ctx, cell.node, index);
    const at = placed.get(index);
    if (at) push(ctx, cell.node, { ...at, w: spanOf(cell), h: heightOf(cell) }, true);
  });
}

function walkFlow(children: readonly (Widget | Layout)[], ctx: Ctx): void {
  // A terminal has no paging: a wizard's steps are listed in order, full width.
  let y = 0;
  children.forEach((node, index) => {
    if (!isWidget(node)) return enter(ctx, node, index);
    push(ctx, node, { x: 0, y, w: FIELD_COLUMNS, h: DEFAULT_H }, false);
    y += DEFAULT_H;
  });
}

function walk(layout: Layout, ctx: Ctx): void {
  if (layout.type === "grid") walkGrid(layout.children, ctx);
  else walkFlow(layout.children, ctx);
}

/**
 * Every widget of a served Blueprint as a cell. `inventory` supplies each handle's priority
 * (`P1` for a widget with none).
 */
export function cellsOf(blueprint: Blueprint, inventory?: HandleInventory): Cell[] {
  const priorities = new Map<string, CellPriority>(
    (inventory?.handles ?? []).map((h) => [h.handle, h.priority])
  );
  const out: Cell[] = [];
  walk(blueprint.layout, { priorities, out });
  return out;
}

/** The cells split by view, in order of first appearance. View-less cells form their own group. */
export function groupCells(cells: readonly Cell[]): CellGroup[] {
  const groups = new Map<string | undefined, CellGroup>();
  for (const c of cells) {
    let g = groups.get(c.viewId);
    if (!g) {
      g = {
        ...(c.viewId !== undefined && { viewId: c.viewId }),
        ...(c.viewTitle !== undefined && { viewTitle: c.viewTitle }),
        cells: [],
      };
      groups.set(c.viewId, g);
    }
    g.cells.push(c);
  }
  return [...groups.values()];
}
