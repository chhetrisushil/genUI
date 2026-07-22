import type { Signal } from "@genui/ui-sdk";
import type { ReactiveController, ReactiveControllerHost } from "lit";

/** Bridge ui-sdk signals into Lit's reactive update cycle. */
export class SignalWatcher implements ReactiveController {
  private unsubs: (() => void)[] = [];

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly signals: Signal<unknown>[]
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    this.unsubs = this.signals.map((s) => s.subscribe(() => this.host.requestUpdate()));
  }

  hostDisconnected(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
  }
}

// biome-ignore lint: variance — accepts any signal type read-only
export function watch(host: ReactiveControllerHost, ...signals: ReadonlyArray<Signal<any>>): void {
  new SignalWatcher(host, signals as Signal<unknown>[]);
}
