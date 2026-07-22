import type {
  CanonicalDataShape,
  HydrateRequest,
  HydrationPriority,
  HydrationResponse,
  TimeRange,
} from "@genui/shared";
import { HydrationProjection, type ReadableHydration } from "./hydrationProjection.js";

// Priority batching (vision §6): a "Debounce & Collect" window groups
// concurrent hydration requests into one HydrationManifest POST.
//   P0 — immediate bypass (single-flight, no window)
//   P1 — collected for BATCH_WINDOW_MS, sent as one batch
//   P2 — registered but deferred until markVisible() (lazy; the canvas wires
//        an IntersectionObserver and calls it when the widget scrolls in)

export const BATCH_WINDOW_MS = 50;

export type HydrationState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; data: CanonicalDataShape; repaired?: boolean }
  | { status: "error"; error: string };

export type HydrateTransport = (req: HydrateRequest) => Promise<HydrationResponse>;

interface PendingRequest {
  componentId: string;
  opaqueHandle: string;
  priority: HydrationPriority;
}

export class HydrationController {
  // Per-handle hydration state lives as slices of ONE loom projection; per-handle
  // subscribers use subscribeSelector so a set to handle A never wakes handle B.
  private readonly projection: HydrationProjection;
  private pending: PendingRequest[] = [];
  private lazy = new Map<string, PendingRequest>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private batchSeq = 0;
  /** Picker-driven window override; sent with every hydrate request when set. */
  private timeRange?: TimeRange;

  constructor(
    private readonly transport: HydrateTransport,
    private dashboardId: string,
    private shareToken?: string,
    /** When set, hydrate this specific (historical) checkpoint, not the head. */
    private checkpointId?: string
  ) {
    this.projection = new HydrationProjection(dashboardId);
  }

  /** Reset for a different dashboard/share context. */
  retarget(dashboardId: string, shareToken?: string): void {
    this.dashboardId = dashboardId;
    this.shareToken = shareToken;
    this.pending = [];
    this.lazy.clear();
    this.projection.retarget(dashboardId);
    this.timeRange = undefined;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Set the dashboard time window and re-hydrate every widget for it. Pure data
   * refresh — the canvas re-requests each idle handle, and each request now
   * carries this window as the token override. */
  setTimeRange(range: TimeRange | undefined): void {
    this.timeRange = range;
    this.invalidateAll();
  }

  /** Per-handle reactive state — widgets subscribe to exactly their handle
   * (slice-scoped via ProjectionRuntime.subscribeSelector). */
  stateFor(handle: string): ReadableHydration {
    return this.projection.view(handle);
  }

  /** Seed data already delivered out-of-band (generation first paint, or a
   * refine's fresh data). A handle whose data is unchanged is skipped, so its
   * widget doesn't re-render/re-animate — a refine that touches one widget only
   * updates that widget, not the whole dashboard. */
  seed(data: Record<string, CanonicalDataShape>): void {
    for (const [handle, shape] of Object.entries(data)) {
      const cur = this.projection.get(handle);
      if (cur.status === "ready" && sameData(cur.data, shape)) continue;
      this.projection.set(handle, { status: "ready", data: shape });
    }
  }

  request(componentId: string, opaqueHandle: string, priority: HydrationPriority): void {
    const state = this.projection.get(opaqueHandle);
    if (state.status === "loading" || state.status === "ready") return;
    const req: PendingRequest = { componentId, opaqueHandle, priority };

    if (priority === "P2") {
      this.lazy.set(opaqueHandle, req);
      return;
    }
    this.projection.set(opaqueHandle, { status: "loading" });
    if (priority === "P0") {
      void this.flush([req]);
      return;
    }
    this.pending.push(req);
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      const batch = this.pending;
      this.pending = [];
      void this.flush(batch);
    }, BATCH_WINDOW_MS);
  }

  /** P2 gate: the surface reports a lazy widget entered the viewport. */
  markVisible(opaqueHandle: string): void {
    const req = this.lazy.get(opaqueHandle);
    if (!req) return;
    this.lazy.delete(opaqueHandle);
    this.request(req.componentId, req.opaqueHandle, "P1");
  }

  /** Force-refresh every known handle (e.g. after a refine). */
  invalidateAll(): void {
    for (const handle of this.projection.handles()) {
      this.projection.set(handle, { status: "idle" });
    }
  }

  private async flush(batch: PendingRequest[]): Promise<void> {
    if (batch.length === 0) return;
    const batchId = `b${++this.batchSeq}_${Date.now()}`;
    try {
      const res = await this.transport({
        dashboardId: this.dashboardId,
        ...(this.shareToken !== undefined && { shareToken: this.shareToken }),
        ...(this.checkpointId !== undefined && { checkpointId: this.checkpointId }),
        ...(this.timeRange !== undefined && { timeRange: this.timeRange }),
        batchId,
        requests: batch.map((r) => ({
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          priority: r.priority,
        })),
      });
      for (const result of res.results) {
        if ((result.status === "SUCCESS" || result.status === "REPAIRED") && result.data) {
          this.projection.set(result.opaqueHandle, {
            status: "ready",
            data: result.data,
            repaired: result.status === "REPAIRED",
          });
        } else {
          this.projection.set(result.opaqueHandle, {
            status: "error",
            error: result.error ?? "hydration failed",
          });
        }
      }
    } catch (err) {
      for (const r of batch) {
        this.projection.set(r.opaqueHandle, {
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

/** Structural equality of two canonical shapes — cheap enough (shapes are small)
 * and lets `seed` skip a handle whose data didn't actually change. */
function sameData(a: CanonicalDataShape, b: CanonicalDataShape): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}
