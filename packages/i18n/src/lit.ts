import { i18n } from "./browser.js";

// Lit glue, structurally typed so this package takes no dependency on lit — the
// server and the TUI import @genui/i18n too, and neither should pull in a renderer.

/** The slice of Lit's `ReactiveControllerHost` a locale subscription needs. */
export interface UpdatingHost {
  addController(controller: { hostConnected?(): void; hostDisconnected?(): void }): void;
  requestUpdate(): void;
}

/**
 * Re-render `host` whenever the locale changes.
 *
 * Call in the constructor of any component that renders `t(...)`:
 *
 *   constructor() { super(); localized(this); }
 *
 * Without it a component keeps its English text until something else happens to
 * invalidate it — locale switching would look half-applied.
 */
export function localized(host: UpdatingHost): void {
  let unsubscribe: (() => void) | undefined;
  host.addController({
    hostConnected() {
      unsubscribe = i18n.subscribe(() => host.requestUpdate());
    },
    hostDisconnected() {
      unsubscribe?.();
      unsubscribe = undefined;
    },
  });
}
