import type { Operation } from "@loomwork/ui-core";
import type { Cell } from "./cells.js";

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export type MoveDir = "left" | "right" | "up" | "down";

/** An edit as the server takes it: loom-ui operations plus the checkpoint label they land under. */
export interface Edit {
  ops: Operation[];
  label: string;
}

// Placement is a grid's own: a flex or stack container (a wizard's steps) has no cell to move,
// and the server refuses a placement nothing would honour — so the TUI never sends one.

/** A grid move for the focused cell, clamped to the 12-col field. Cells are 0-based, lines 1-based. */
export function moveEdit(c: Cell, dir: MoveDir): Edit | undefined {
  if (!c.placeable) return undefined;
  const nx = dir === "left" ? c.x - 1 : dir === "right" ? c.x + 1 : c.x;
  const ny = dir === "up" ? c.y - 1 : dir === "down" ? c.y + 1 : c.y;
  return {
    label: "Moved a widget",
    ops: [
      {
        type: "setPlacement",
        nodeId: c.id,
        column: clamp(nx, 0, 12 - c.w) + 1,
        row: Math.max(0, ny) + 1,
      },
    ],
  };
}

/** A grid resize, clamped to [2..] like the web SE-handle resize; the cell's position is pinned. */
export function resizeEdit(c: Cell, dir: MoveDir): Edit | undefined {
  if (!c.placeable) return undefined;
  const nw = dir === "left" ? c.w - 1 : dir === "right" ? c.w + 1 : c.w;
  const nh = dir === "up" ? c.h - 1 : dir === "down" ? c.h + 1 : c.h;
  return {
    label: "Resized a widget",
    ops: [
      {
        type: "setPlacement",
        nodeId: c.id,
        column: c.x + 1,
        row: c.y + 1,
        span: clamp(nw, 2, 12 - c.x),
        rowSpan: clamp(nh, 2, 12),
      },
    ],
  };
}

export function removeEdit(c: Cell): Edit {
  return { label: "Removed a widget", ops: [{ type: "removeNode", nodeId: c.id }] };
}

const PRIORITIES = ["P0", "P1", "P2"] as const;

/** Cycle a bound widget's hydration priority P0→P1→P2→P0 (a static widget has none). */
export function cyclePriorityEdit(c: Cell): Edit | undefined {
  if (c.handle === undefined) return undefined;
  const i = PRIORITIES.indexOf(c.priority);
  return {
    label: "Configured a widget",
    ops: [
      {
        type: "bindProvider",
        nodeId: c.id,
        handle: c.handle,
        priority: PRIORITIES[(i + 1) % PRIORITIES.length] as (typeof PRIORITIES)[number],
      },
    ],
  };
}
