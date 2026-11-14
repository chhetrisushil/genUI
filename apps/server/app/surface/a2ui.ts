import {
  type SurfaceEmitter as A2UIEmitter,
  type SurfacePatch as A2UIPatch,
  type SurfaceState as A2UISurfaceState,
  applySurfacePatches,
  createSurfaceEmitter,
} from "@loomwork/agent-surface";

// ── Shared A2UI durable-surface mechanics ────────────────────────────────────
// Both the chat and the notifications feed are modeled as A2UI surfaces: an
// ordered log of A2UI patches (persisted per surface key in Postgres) folded
// with the protocol's applyA2UIPatches. This module holds the pure A2UI half;
// each surface owns its own patch table + keying.

/** Run an emitter build and capture the A2UI patches it produces (synchronous). */
export function capturePatches(surface: string, build: (ui: A2UIEmitter) => void): A2UIPatch[] {
  const patches: A2UIPatch[] = [];
  const ui = createSurfaceEmitter((_type, payload) => {
    patches.push(...(payload as { patches: A2UIPatch[] }).patches);
  }, surface);
  build(ui);
  return patches;
}

/** Fold an ordered patch list into surface state. */
export function foldSurface(patches: A2UIPatch[]): A2UISurfaceState {
  return applySurfacePatches({}, patches);
}

export type { A2UIPatch };
