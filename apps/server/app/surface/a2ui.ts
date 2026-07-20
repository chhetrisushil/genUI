import {
  type A2UIEmitter,
  type A2UIPatch,
  type A2UISurfaceState,
  applyA2UIPatches,
  createA2UIEmitter,
} from "@loom/a2ui";

// ── Shared A2UI durable-surface mechanics ────────────────────────────────────
// Both the chat and the notifications feed are modeled as A2UI surfaces: an
// ordered log of A2UI patches (persisted per surface key in Postgres) folded
// with the protocol's applyA2UIPatches. This module holds the pure A2UI half;
// each surface owns its own patch table + keying.

/** Run an emitter build and capture the A2UI patches it produces (synchronous). */
export function capturePatches(surface: string, build: (ui: A2UIEmitter) => void): A2UIPatch[] {
  const patches: A2UIPatch[] = [];
  const ui = createA2UIEmitter((_type, payload) => {
    patches.push(...(payload as { patches: A2UIPatch[] }).patches);
  }, surface);
  build(ui);
  return patches;
}

/** Fold an ordered patch list into surface state. */
export function foldSurface(patches: A2UIPatch[]): A2UISurfaceState {
  return applyA2UIPatches({}, patches);
}

export type { A2UIPatch };
