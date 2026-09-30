import type { FilterValue, HydrateRequest, HydrationResponse, TimeRange } from "@genui/shared";
// ONLY the browser-safe subpath (loom-ui gap G3): the package root reaches the sandbox and MCP
// plugins, so a bundle importing ui-sdk must never touch it.
import {
  type HandleInventory,
  type HandleLoadRequest,
  type HandleLoadResult,
  type HandleLoader,
  HydrationStore,
  type SplitControllerOptions,
  SplitHydrationController,
} from "@loom-ui/hydration/client";
import type { Blueprint, Layout, Widget } from "@loom/blueprint-runtime";
import { InMemoryProjectionRuntime, type ProjectionRuntime } from "@loom/projection-runtime";

// genUI's HandleLoader: today's /api/hydrate body (Decision 9), loom-ui's scheduling. The split
// controller hands the loader groups of HandleLoadRequests, each with the params it filtered to
// that handle. The wire wants the window and the dashboard-level filters ONCE at the top level
// and a widget's own filters on its request entry, so this facade keeps those three copies
// itself, feeds the controller merged params only so it can key a QUESTION on them, and builds
// the wire body from its own copies. The controller is fed ONLY the dashboard filters and the
// per-handle widget params; the time window is never given to it as params (see `setTimeRange`).

// `@loom-ui/core`'s `HYDRATION_VALUES_PREFIX`, restated: core is CommonJS, so a browser bundle
// cannot take a NAMED runtime import from it (rollup: "is not exported"), and this is the only
// value the facade needs. The test asserts it still equals core's constant.
// TODO(loom-ui gap G12): replace this copy and `handleOfWidget` with the planned
// `@loom-ui/hydration/client` `handleOfPath` export once it ships.
export const HYDRATION_VALUES_PREFIX = "values";

interface Meta {
  componentId: string;
  priority: "P0" | "P1" | "P2";
}

/** The hydration handle a compiled widget is bound to (`values.<handle>`), if any. */
export function handleOfWidget(w: Widget): string | undefined {
  const path = w.binding?.path;
  return path?.startsWith(`${HYDRATION_VALUES_PREFIX}.`)
    ? path.slice(HYDRATION_VALUES_PREFIX.length + 1)
    : undefined;
}

function widgets(layout: Layout, out: Widget[] = []): Widget[] {
  for (const c of layout.children) {
    const node = "node" in c ? c.node : c;
    if ("kind" in node) out.push(node as Widget);
    else widgets(node as Layout, out);
  }
  return out;
}

export interface DashboardHydration {
  readonly store: HydrationStore;
  /** What `renderBlueprintDom` subscribes through (never `store`'s private runtime). */
  readonly runtime: ProjectionRuntime;
  readonly controller: SplitHydrationController;
  /** Bind, or rebind after a recompose. */
  load(wire: { blueprint: Blueprint; inventory: HandleInventory }): void;
  /** Wire: top-level `timeRange`. */
  setTimeRange(range: TimeRange | undefined): void;
  /** Dashboard-level filters. Wire: top-level `params`. */
  setParams(params: Record<string, FilterValue> | undefined): void;
  /** Wire: `requests[i].params`. Kept only for a widget the loaded blueprint binds. */
  setWidgetParams(nodeId: string, params: Record<string, FilterValue> | undefined): void;
  widgetParamsFor(nodeId: string): Record<string, FilterValue>;
  markVisible(nodeId: string): void;
  /**
   * The node left the screen: stop treating it as visible. A hidden node is not reloaded on a
   * window, filter or widget-param change; it reloads when it becomes visible again (the
   * scheduler's lazy map holds its job until the next `markVisible`).
   *
   * Contract: the renderer SHOULD call this when the node leaves the viewport. It is keyed by
   * `nodeId` (not by a handle); Part E wires it (the web canvas still uses the older
   * `HydrationController` and nothing calls this yet).
   *
   * A node whose handle changes on recompose is dropped from the visible set, so a consumer must
   * re-report visibility (`markVisible`) for it. An already-observed IntersectionObserver target
   * will not refire unless it is re-observed.
   */
  markHidden(nodeId: string): void;
  /** First paint: `store.setValue` before `load`. */
  seed(data: Record<string, unknown>): void;
  invalidateAll(): void;
  handleOf(nodeId: string): string | undefined;
  dispose(): void;
}

export function createDashboardHydration(opts: {
  transport: (req: HydrateRequest) => Promise<HydrationResponse>;
  dashboardId: string;
  principalId?: string;
  shareToken?: string;
  checkpointId?: string;
  runtime?: ProjectionRuntime;
  /** Passthrough to the split controller (tests drive its batch window deterministically). */
  setTimer?: SplitControllerOptions["setTimer"];
  batchWindowMs?: number;
}): DashboardHydration {
  const runtime = opts.runtime ?? new InMemoryProjectionRuntime();
  const store = new HydrationStore(runtime, {
    experienceId: opts.dashboardId,
    ...(opts.principalId !== undefined && { principalId: opts.principalId }),
  });
  const metaByHandle = new Map<string, Meta>();
  const handleByNode = new Map<string, string>();
  const nodeByHandle = new Map<string, string>();
  let timeRange: TimeRange | undefined;
  let params: Record<string, FilterValue> | undefined;
  const widgetParams = new Map<string, Record<string, FilterValue>>();
  // The handle a node's params were set against (undefined: set before the first load). A
  // recompose keeps a node's params only while it is bound to the SAME handle.
  const widgetParamHandle = new Map<string, string | undefined>();
  let loaded = false;
  let disposed = false;
  let seq = 0;

  const toResult = (r: HydrationResponse["results"][number]): HandleLoadResult => {
    if ((r.status === "SUCCESS" || r.status === "REPAIRED") && r.data !== undefined)
      return r.status === "REPAIRED"
        ? {
            state: "ready",
            value: r.data,
            finding: {
              code: "repaired",
              severity: "warn",
              message: "the data mapping was auto-repaired after a backend change",
            },
          }
        : { state: "ready", value: r.data };
    // No upstream rows (Decision 18, gap G5): a no-data widget, never an error.
    if (r.status === "EMPTY")
      return {
        state: "empty",
        finding: { code: "upstream-empty", severity: "warn", message: "no data for this view" },
      };
    return {
      state: "error",
      finding: {
        code: r.errorCode ?? "load-failed",
        severity: "error",
        message: r.error ?? "hydration failed",
      },
    };
  };

  const noResult = (handle: string): HydrationResponse["results"][number] => ({
    componentId: "",
    opaqueHandle: handle,
    status: "ERROR",
    error: "no result",
  });

  const body = (requests: readonly HandleLoadRequest[]): HydrateRequest => ({
    dashboardId: opts.dashboardId,
    ...(opts.shareToken !== undefined && { shareToken: opts.shareToken }),
    ...(opts.checkpointId !== undefined && { checkpointId: opts.checkpointId }),
    ...(timeRange !== undefined && { timeRange }),
    ...(params !== undefined && { params }),
    batchId: `b${++seq}_${Date.now()}`,
    requests: requests.map((r) => {
      const meta = metaByHandle.get(r.handle);
      const own = widgetParams.get(nodeByHandle.get(r.handle) ?? "");
      return {
        componentId: meta?.componentId ?? r.handle,
        opaqueHandle: r.handle,
        priority: meta?.priority ?? "P1",
        ...(own !== undefined && Object.keys(own).length > 0 && { params: own }),
      };
    }),
  });

  const loader: HandleLoader = {
    async load(request) {
      const res = await opts.transport(body([request]));
      // By handle, never by position: a response for another handle is not this load's answer.
      return toResult(
        res.results.find((r) => r.opaqueHandle === request.handle) ?? noResult(request.handle)
      );
    },
    async loadMany(requests) {
      const res = await opts.transport(body(requests));
      const byHandle = new Map(res.results.map((r) => [r.opaqueHandle, r]));
      return requests.map((r) => toResult(byHandle.get(r.handle) ?? noResult(r.handle)));
    },
  };
  const controller = new SplitHydrationController({
    loader,
    store,
    ...(opts.setTimer !== undefined && { setTimer: opts.setTimer }),
    ...(opts.batchWindowMs !== undefined && { batchWindowMs: opts.batchWindowMs }),
  });

  // Dashboard filters only. A dashboard param literally named `from`/`to` is now an ordinary
  // filter: nothing synthetic shares the controller's param namespace with it.
  // Nodes the surface reported on screen. loom-ui puts a changed/reloaded P2 job back in its lazy
  // map without loading it and the IntersectionObserver only fires on viewport ENTRY, so a P2
  // widget already on screen would keep old data. Re-reporting it is a no-op unless the handle is
  // back in the lazy map; a never-visible P2 is never in this set, so it is never force-loaded.
  const visibleNodes = new Map<string, string>(); // nodeId -> the handle that was seen on screen
  const reaskVisible = (): void => {
    for (const nodeId of visibleNodes.keys()) reaskNode(nodeId);
  };
  const reaskNode = (nodeId: string): void => {
    const h = handleByNode.get(nodeId);
    if (h !== undefined && visibleNodes.get(nodeId) === h) controller.markVisible(h);
  };

  const pushParams = (): void => {
    controller.setParams({ ...(params ?? {}) });
    reaskVisible();
  };

  const sameRange = (a: TimeRange | undefined, b: TimeRange | undefined): boolean =>
    a?.preset === b?.preset && a?.from === b?.from && a?.to === b?.to;

  return {
    store,
    runtime,
    controller,
    load({ blueprint, inventory }) {
      if (disposed) return;
      metaByHandle.clear();
      handleByNode.clear();
      nodeByHandle.clear();
      const priority = new Map(inventory.handles.map((h) => [h.handle, h.priority]));
      for (const w of widgets(blueprint.layout)) {
        const handle = handleOfWidget(w);
        if (handle === undefined) continue;
        handleByNode.set(w.id, handle);
        nodeByHandle.set(handle, w.id);
        metaByHandle.set(handle, { componentId: w.id, priority: priority.get(handle) ?? "P1" });
      }
      // A widget the new blueprint no longer binds, or now binds to a DIFFERENT handle, must not
      // keep (or later resurrect) its params: they were meant for another question.
      for (const nodeId of [...widgetParams.keys()]) {
        const now = handleByNode.get(nodeId);
        const was = widgetParamHandle.get(nodeId);
        if (now === undefined || (was !== undefined && was !== now)) {
          widgetParams.delete(nodeId);
          widgetParamHandle.delete(nodeId);
        } else widgetParamHandle.set(nodeId, now);
      }
      // The controller keys a question on scoped params: hand it each bound handle's own (or
      // clear a stale entry) before binding, so params set before `load` count.
      for (const [handle, nodeId] of nodeByHandle)
        controller.setParams(widgetParams.get(nodeId) ?? {}, { handle });
      // A node now bound to nothing or to a DIFFERENT handle is no longer a seen widget: the new
      // handle has not been on screen, so it must wait for its own visibility report.
      for (const [nodeId, seen] of [...visibleNodes])
        if (handleByNode.get(nodeId) !== seen) visibleNodes.delete(nodeId);
      loaded = true;
      controller.load(inventory);
      // The recompose may have re-lazied a visible P2 (changed fingerprint); the observer will not
      // fire again for a widget that never left the screen, so re-ask the still-seen ones.
      reaskVisible();
    },
    setTimeRange(range) {
      if (disposed || sameRange(timeRange, range)) return;
      timeRange = range;
      // Re-ask EVERY bound handle, not just ones keyed on a window param. The server rewrites any
      // overridable arg holding a `$now…` token whatever it is called (`since`, `start_date`, …)
      // and resolves the window itself from the top-level `timeRange`; the client cannot know
      // which args are time-bound. Over-asking a non-time handle on a window change is the price
      // of never missing one.
      controller.invalidate();
      reaskVisible();
    },
    setParams(p) {
      if (disposed) return;
      params = p && Object.keys(p).length > 0 ? p : undefined;
      pushParams();
    },
    setWidgetParams(nodeId, p) {
      if (disposed) return;
      const handle = handleByNode.get(nodeId);
      // After a load, a node bound to nothing has no request to carry params: retaining them
      // would only leak. Before the first load the binding is not known yet, so keep them.
      if (handle === undefined && loaded) return;
      if (p !== undefined && Object.keys(p).length > 0) {
        widgetParams.set(nodeId, p);
        widgetParamHandle.set(nodeId, handle);
      } else {
        widgetParams.delete(nodeId);
        widgetParamHandle.delete(nodeId);
      }
      if (handle !== undefined) {
        controller.setParams(p ?? {}, { handle });
        reaskNode(nodeId);
      }
    },
    widgetParamsFor: (nodeId) => widgetParams.get(nodeId) ?? {},
    markVisible(nodeId) {
      if (disposed) return;
      const h = handleByNode.get(nodeId);
      if (h === undefined) return;
      visibleNodes.set(nodeId, h);
      controller.markVisible(h);
    },
    markHidden(nodeId) {
      visibleNodes.delete(nodeId);
    },
    seed(data) {
      if (disposed) return;
      for (const [handle, value] of Object.entries(data))
        store.setValue(handle, value, { state: "ready" });
    },
    invalidateAll: () => {
      if (disposed) return;
      controller.invalidate();
      reaskVisible();
    },
    handleOf: (nodeId) => handleByNode.get(nodeId),
    dispose: () => {
      disposed = true;
      controller.dispose();
      metaByHandle.clear();
      handleByNode.clear();
      nodeByHandle.clear();
      visibleNodes.clear();
      widgetParams.clear();
      widgetParamHandle.clear();
    },
  };
}
