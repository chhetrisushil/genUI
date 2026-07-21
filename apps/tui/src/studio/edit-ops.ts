import type { HydrationPriority, LayoutOp, UIComponent } from "@genui/shared";

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export type MoveDir = "left" | "right" | "up" | "down";

/** A grid move op for the focused widget, clamped to the 12-col field (matches web startDrag). */
export function moveOp(c: UIComponent, dir: MoveDir): LayoutOp {
  const { x, y, w } = c.position;
  const nx = dir === "left" ? x - 1 : dir === "right" ? x + 1 : x;
  const ny = dir === "up" ? y - 1 : dir === "down" ? y + 1 : y;
  return {
    op: "move",
    componentId: c.id,
    x: clamp(nx, 0, 12 - w),
    y: Math.max(0, ny),
  };
}

/** A grid resize op, clamped to [2..] like the web SE-handle resize. */
export function resizeOp(c: UIComponent, dir: MoveDir): LayoutOp {
  const { x, y, w, h } = c.position;
  const nw = dir === "left" ? w - 1 : dir === "right" ? w + 1 : w;
  const nh = dir === "up" ? h - 1 : dir === "down" ? h + 1 : h;
  return {
    op: "resize",
    componentId: c.id,
    x,
    y,
    w: clamp(nw, 2, 12 - x),
    h: clamp(nh, 2, 12),
  };
}

const PRIORITIES: HydrationPriority[] = ["P0", "P1", "P2"];

/** Cycle a widget's hydration priority P0→P1→P2→P0. */
export function cyclePriorityOp(c: UIComponent): LayoutOp {
  const i = PRIORITIES.indexOf(c.priority);
  return {
    op: "configure",
    componentId: c.id,
    config: {},
    priority: PRIORITIES[(i + 1) % PRIORITIES.length]!,
  };
}

export const EDIT_LABEL: Record<LayoutOp["op"], string> = {
  move: "Moved a widget",
  resize: "Resized a widget",
  configure: "Configured a widget",
  remove: "Removed a widget",
};
