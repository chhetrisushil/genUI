import { handleOfWidget } from "@genui/ui-sdk";
import type { HandleInventory } from "@loom-ui/hydration/client";
import type { Blueprint, GridCell, Layout, Widget } from "@loom/blueprint-runtime";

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

function walkGrid(cells: readonly GridCell[], ctx: Ctx): void {
  // Pass 1: explicit rows. Pass 2: flow cells, auto-placed in lines BELOW everything placed.
  let bottom = 0;
  const flow: { cell: GridCell; index: number }[] = [];
  cells.forEach((cell, index) => {
    if (!isWidget(cell.node)) return enter(ctx, cell.node, index);
    if (cell.row === undefined) return void flow.push({ cell, index });
    const box = {
      x: (cell.column ?? 1) - 1,
      y: cell.row - 1,
      w: cell.span ?? 1,
      h: cell.rowSpan ?? DEFAULT_H,
    };
    bottom = Math.max(bottom, box.y + box.h);
    push(ctx, cell.node, box, true);
  });
  let col = 0;
  let lineTop = bottom;
  let lineH = 0;
  for (const { cell } of flow) {
    const span = cell.span ?? 1;
    const h = cell.rowSpan ?? DEFAULT_H;
    const x = cell.column !== undefined ? cell.column - 1 : col;
    if (x + span > FIELD_COLUMNS && lineH > 0) {
      lineTop += lineH;
      lineH = 0;
      col = 0;
    }
    const startX = cell.column !== undefined ? cell.column - 1 : col;
    push(ctx, cell.node as Widget, { x: startX, y: lineTop, w: span, h }, true);
    col = startX + span;
    lineH = Math.max(lineH, h);
  }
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
