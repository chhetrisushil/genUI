import { useEffect, useRef } from "react";
import { type MouseEvent, subscribeMouse } from "../mouse.js";

// Subscribe to parsed mouse events for the lifetime of a component. The handler
// is kept in a ref so subscribing once survives handler identity changes.
export function useMouse(handler: (e: MouseEvent) => void): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => subscribeMouse((e) => ref.current(e)), []);
}
