import { useSyncExternalStore } from "react";
import type { Signal } from "@genui/ui-sdk";

// Bridge a framework-free `createSignal` value into React. The signal's get()
// returns a stable reference when unchanged (Object.is guard inside createSignal),
// which is exactly the contract useSyncExternalStore needs — so this never loops.
export function useSignal<T>(signal: Signal<T>): T {
  return useSyncExternalStore(signal.subscribe, signal.get, signal.get);
}
