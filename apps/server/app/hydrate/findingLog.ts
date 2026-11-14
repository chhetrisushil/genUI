import type { Finding } from "@loomwork/ui-core";
import { BoundedMap } from "../boundedMap";

/**
 * Server-side log of hydration findings, rate-limited: a broken provider fails on EVERY load,
 * and a dashboard refreshes on every filter change, so logging each one floods the log with the
 * same line. One line per (dashboard, handle, code) per window; warnings are not logged. Bounded
 * (least-recently-written evicted), so a long-lived process's memory does not grow with traffic.
 * Findings stay server-side — they name tools and steps, never for the client.
 */
export class FindingLog {
  private readonly last: BoundedMap<string, number>;
  private readonly windowMs: number;
  private readonly clock: () => number;
  private readonly sink: (line: string) => void;

  constructor(
    opts: {
      windowMs?: number;
      clock?: () => number;
      sink?: (line: string) => void;
      max?: number;
    } = {}
  ) {
    this.windowMs = opts.windowMs ?? 5 * 60_000;
    this.clock = opts.clock ?? Date.now;
    this.sink = opts.sink ?? ((line) => console.warn(line));
    this.last = new BoundedMap(opts.max ?? 10_000);
  }

  get size(): number {
    return this.last.size;
  }

  report(dashboardId: string, handle: string, f: Finding): void {
    if (f.severity !== "error") return;
    const key = `${dashboardId}\u0000${handle}\u0000${f.code}`;
    const now = this.clock();
    const at = this.last.get(key);
    if (at !== undefined && now - at < this.windowMs) return;
    this.last.set(key, now);
    this.sink(`[hydrate] ${dashboardId} ${handle}: ${f.code}: ${f.message}`);
  }
}
