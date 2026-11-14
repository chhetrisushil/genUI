import type { HandleSlice, HydrationStore } from "@loomwork/ui-hydration/client";
import { useCallback, useRef, useSyncExternalStore } from "react";

// One widget's slice of the hydration store, as React state. `HydrationStore.subscribe` is
// slice-scoped (loom's `subscribeSelector`): a set to handle A wakes only A's subscriber, so one
// widget resolving re-renders one frame, and the grid never subscribes to data at all.
//
// `useSyncExternalStore` needs a stable snapshot, and the store hands out a fresh `{value,
// status}` pair on every read. The fold keeps `status` and `value` by identity until they change,
// so the last slice is reused while neither moved.
const NONE: HandleSlice = { value: undefined, status: undefined };

export function useHandleSlice(store: HydrationStore, handle: string | undefined): HandleSlice {
  const last = useRef<HandleSlice>(NONE);
  const subscribe = useCallback(
    (onChange: () => void) =>
      handle === undefined ? () => {} : store.subscribe(handle, () => onChange()),
    [store, handle]
  );
  const getSnapshot = useCallback((): HandleSlice => {
    if (handle === undefined) return NONE;
    const status = store.status(handle);
    const value = store.value(handle);
    if (last.current.status !== status || last.current.value !== value)
      last.current = { value, status };
    return last.current;
  }, [store, handle]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
