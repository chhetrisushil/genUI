import { useCallback, useSyncExternalStore } from "react";
import type { HydrationController, HydrationState } from "@genui/ui-sdk";

// ── The loom showcase, in three lines ────────────────────────────────────────
//
// Each WidgetFrame calls this with ITS OWN opaque handle. The subscription runs
// through HydrationController.stateFor(handle) → HydrationProjection.subscribe →
// loom's ProjectionRuntime.subscribeSelector, which is slice-scoped: a set to
// handle A wakes only handle A's subscriber. So when one widget's data resolves,
// only that widget's useSyncExternalStore fires → React re-renders only that
// subtree. The CanvasGrid never subscribes to hydration, so it never re-renders
// on data — the exact fine-grained reactivity the Lit canvas gets, in a terminal.
//
// getSnapshot returns the projection slice, whose reference is stable when
// unchanged (identity guard + shared IDLE constant in hydrationProjection.ts) —
// precisely the invariant useSyncExternalStore needs to avoid render loops.
export function useHydrationState(
  hydration: HydrationController,
  handle: string
): HydrationState {
  const subscribe = useCallback(
    (onChange: () => void) => hydration.stateFor(handle).subscribe(onChange),
    [hydration, handle]
  );
  const getSnapshot = useCallback(
    () => hydration.stateFor(handle).get(),
    [hydration, handle]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
