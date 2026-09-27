import type {
  CanonicalDataShape,
  FilterValue,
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
  /** `errorCode`: the server's PUBLIC finding code — render it with `hydrationErrorFor`. */
  | { status: "error"; error: string; errorCode?: string }
  /** The server answered EMPTY: the widget's question has no subject — draw "No data", never an error. */
  | { status: "empty" };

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
  /** Control-panel filter overrides (param → value); sent with every request. */
  private params?: Record<string, FilterValue>;
  /** Widget-scoped filter overrides (componentId → param → value); sent only on
   * that component's own request entry. */
  private componentParams = new Map<string, Record<string, FilterValue>>();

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
    this.params = undefined;
    this.componentParams.clear();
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

  /** Set the dashboard's control-panel filters (param → value) and re-hydrate every
   * widget for them. Each override reaches only the widgets whose dataPlan declares
   * that param (server-side); an empty map clears all filters. Same in-place data
   * refresh as the time-range picker. */
  setParams(params: Record<string, FilterValue> | undefined): void {
    this.params = params && Object.keys(params).length > 0 ? params : undefined;
    this.invalidateAll();
  }

  /** Set ONE widget's own filters and re-hydrate just that widget. A widget-scoped
   * filter is one no other widget on the page accepts, so invalidating the whole
   * canvas would refetch every sibling to produce identical data — this drops a
   * single handle to idle and the canvas re-requests it alone. Clearing (an empty
   * map) drops the entry entirely, so nothing is sent for that component. */
  setComponentParams(
    componentId: string,
    opaqueHandle: string,
    params: Record<string, FilterValue> | undefined
  ): void {
    if (params !== undefined && Object.keys(params).length > 0) {
      this.componentParams.set(componentId, params);
    } else if (!this.componentParams.delete(componentId)) {
      return; // nothing was set and nothing is being set — no refetch
    }
    this.projection.set(opaqueHandle, { status: "idle" });
  }

  /** This widget's own filter values, so its control can re-open showing them. */
  componentParamsFor(componentId: string): Record<string, FilterValue> {
    return this.componentParams.get(componentId) ?? {};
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
    // `empty` is an answer like `ready`: re-requesting it would ask the same question again.
    if (state.status === "loading" || state.status === "ready" || state.status === "empty") return;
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

  /** Silent whole-dashboard refresh, for when ANOTHER surface edited the
   * dashboard (a cross-surface `checkpoint_created`). Opaque handles are
   * positional (OPQ_001…), so the same handle can now map to different data —
   * we must re-fetch — but unlike invalidateAll we do NOT drop each handle to
   * idle first. Existing data stays on screen through the fetch, then only
   * handles whose data actually changed repaint (same diff as `seed`). That
   * avoids the whole-canvas skeleton flash, which flickers the terminal. A
   * newly-added widget (idle handle) still shows its own loading state, driven
   * by its frame's request(); a transient fetch failure keeps the stale data
   * rather than flashing an error over a widget that already has good data. */
  async refresh(requests: PendingRequest[]): Promise<void> {
    if (requests.length === 0) return;
    let res: HydrationResponse;
    try {
      res = await this.transport(this.manifest(`r${++this.batchSeq}_${Date.now()}`, requests));
    } catch {
      return; // transient — keep showing current data
    }
    for (const result of res.results) {
      if (result.status === "EMPTY") {
        this.projection.set(result.opaqueHandle, { status: "empty" });
        continue;
      }
      const cur = this.projection.get(result.opaqueHandle);
      if ((result.status === "SUCCESS" || result.status === "REPAIRED") && result.data) {
        const repaired = result.status === "REPAIRED";
        if (cur.status === "ready" && !repaired && sameData(cur.data, result.data)) continue;
        this.projection.set(result.opaqueHandle, { status: "ready", data: result.data, repaired });
      } else if (cur.status !== "ready" && cur.status !== "empty") {
        // Only surface an error if there's no answer already on screen to keep — good data, or
        // an answered "No data" (a transient failure must not flash an error over either).
        this.projection.set(result.opaqueHandle, {
          status: "error",
          error: result.error ?? "hydration failed",
          ...(result.errorCode !== undefined && { errorCode: result.errorCode }),
        });
      }
    }
  }

  /** Build the HydrationManifest POST body shared by flush() and refresh(). */
  private manifest(batchId: string, requests: PendingRequest[]): HydrateRequest {
    return {
      dashboardId: this.dashboardId,
      ...(this.shareToken !== undefined && { shareToken: this.shareToken }),
      ...(this.checkpointId !== undefined && { checkpointId: this.checkpointId }),
      ...(this.timeRange !== undefined && { timeRange: this.timeRange }),
      ...(this.params !== undefined && { params: this.params }),
      batchId,
      requests: requests.map((r) => {
        const own = this.componentParams.get(r.componentId);
        return {
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          priority: r.priority,
          ...(own !== undefined && { params: own }),
        };
      }),
    };
  }

  private async flush(batch: PendingRequest[]): Promise<void> {
    if (batch.length === 0) return;
    try {
      const res = await this.transport(this.manifest(`b${++this.batchSeq}_${Date.now()}`, batch));
      for (const result of res.results) {
        if (result.status === "EMPTY") {
          this.projection.set(result.opaqueHandle, { status: "empty" });
          continue;
        }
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
            ...(result.errorCode !== undefined && { errorCode: result.errorCode }),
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
