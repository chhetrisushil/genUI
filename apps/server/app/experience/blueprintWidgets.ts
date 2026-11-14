import type { Blueprint, GridCell, Layout, Widget } from "@loomwork/blueprint-runtime";
// apps/server/app/experience/blueprintWidgets.ts
import { HYDRATION_VALUES_PREFIX } from "@loomwork/ui-core";

// ── Reading a compiled Blueprint ─────────────────────────────────────────────
// The slice-6.2 readers (MCP App payloads, A2UI egress, codegen) project what a VIEWER sees — the
// Blueprint `experienceWire` compiled for them — rather than the legacy `layout`/`manifest`
// columns. Everything here reads the compiled Blueprint only: titles are already in the viewer's
// locale, a restricted node is already a placeholder, and no provider, tool or script exists in
// it (a binding names a hydration PATH, never a tool).

/** One widget of a compiled Blueprint, with where its cell sits. */
export interface FlatWidget {
  widget: Widget;
  /** Columns the cell occupies (a flow child of a flex/stack container spans the full row). */
  span: number;
  /** 1-based grid lines, when the cell is explicitly placed. */
  row?: number;
  rowSpan?: number;
  column?: number;
  /** Document order across the whole Blueprint. */
  seq: number;
  /** Index of the top-level section (a view) the widget sits in; 0 for a bare root. */
  section: number;
}

const GRID_COLUMNS = 12;

/** Every widget of `blueprint`, in document order. Containers nest and order; they draw nothing. */
export function flattenWidgets(blueprint: Blueprint): FlatWidget[] {
  const out: FlatWidget[] = [];
  const emit = (child: GridCell | Widget | Layout, section: number): boolean => {
    const cell: Partial<GridCell> = "node" in child ? child : {};
    const node = "node" in child ? child.node : child;
    if (!("_tag" in node && node._tag === "Widget")) return false;
    out.push({
      widget: node,
      span: Math.max(1, Math.min(GRID_COLUMNS, cell.span ?? GRID_COLUMNS)),
      ...(cell.row !== undefined && { row: cell.row }),
      ...(cell.rowSpan !== undefined && { rowSpan: cell.rowSpan }),
      ...(cell.column !== undefined && { column: cell.column }),
      seq: out.length,
      section,
    });
    return true;
  };
  const visit = (layout: Layout, section: number): void => {
    for (const child of layout.children) {
      if (emit(child, section)) continue;
      visit(("node" in child ? child.node : child) as Layout, section);
    }
  };
  // A section is a direct child container of the root (a view); the root's own widgets are section 0.
  let section = 0;
  for (const child of blueprint.layout.children) {
    if (emit(child, 0)) continue;
    visit(("node" in child ? child.node : child) as Layout, section);
    section++;
  }
  return out;
}

/** The widgets in reading order: top section first, then row, then column, then document order. */
export function inReadingOrder(widgets: readonly FlatWidget[]): FlatWidget[] {
  return [...widgets].sort(
    (a, b) =>
      a.section - b.section ||
      (a.row ?? 0) - (b.row ?? 0) ||
      (a.column ?? 0) - (b.column ?? 0) ||
      a.seq - b.seq
  );
}

/**
 * A widget WITHHELD for the surface's audience (Blueprint IR 2.5.0 `source.redacted`): every
 * reader here draws a placeholder and carries no value, title, text or handle for it. Written
 * against the shape (`{ type: "redacted", version: "1", redacted: true }`), not the IR type, so it
 * holds on a pin that predates the field.
 */
export function isRedacted(widget: Widget): boolean {
  return (widget.source as { redacted?: unknown } | undefined)?.redacted === true;
}

/** The hydration handle a widget's binding reads (`values.<handle>`), or undefined if unbound. */
export function handleOf(widget: Widget): string | undefined {
  if (isRedacted(widget)) return undefined; // a withheld widget binds no value
  const path = widget.binding?.path;
  const prefix = `${HYDRATION_VALUES_PREFIX}.`;
  return path?.startsWith(prefix) ? path.slice(prefix.length) : undefined;
}

/** The genUI component type a widget stands for (the semantic type, else the rendered kind). */
export function typeOf(widget: Widget): string {
  return widget.source?.type ?? widget.kind;
}

/** A widget's text prop, when it is a non-empty string (compile resolves a text prop to a string). */
export function textProp(widget: Widget, key: string): string | undefined {
  const v = widget.props[key];
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}
