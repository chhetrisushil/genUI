import type {
  FilterValue,
  HydrateRequest,
  HydrationResponse,
  TimeRange,
  TimeRangePreset,
} from "@genui/shared";
// ONLY the browser-safe subpath (loom-ui gap G3): the package root reaches the sandbox and MCP
// plugins, so a bundle importing ui-sdk must never touch it.
import {
  type HandleInventory,
  type HandleLoadRequest,
  type HandleLoadResult,
  type HandleLoader,
  HydrationStore,
  SplitHydrationController,
} from "@loom-ui/hydration/client";
import type { Blueprint, Layout, Widget } from "@loom/blueprint-runtime";
import { InMemoryProjectionRuntime, type ProjectionRuntime } from "@loom/projection-runtime";

// genUI's HandleLoader: today's /api/hydrate body (Decision 9), loom-ui's scheduling. The split
// controller hands the loader groups of HandleLoadRequests, each with the params it filtered to
// that handle. The wire wants the window and the dashboard-level filters ONCE at the top level
// and a widget's own filters on its request entry, so this facade keeps those three copies
// itself, feeds the controller merged params only so it can key a QUESTION on them, and builds
// the wire body from its own copies (the synthetic from/to never reach the wire).

// `@loom-ui/core`'s `HYDRATION_VALUES_PREFIX`, restated: core is CommonJS, so a browser bundle
// cannot take a NAMED runtime import from it (rollup: "is not exported"), and this is the only
// value the facade needs. The test asserts it still equals core's constant.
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
  let loaded = false;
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
      return toResult(res.results[0] ?? noResult(request.handle));
    },
    async loadMany(requests) {
      const res = await opts.transport(body(requests));
      const byHandle = new Map(res.results.map((r) => [r.opaqueHandle, r]));
      return requests.map((r) => toResult(byHandle.get(r.handle) ?? noResult(r.handle)));
    },
  };
  const controller = new SplitHydrationController({ loader, store });

  const pushParams = (): void => {
    const global: Record<string, unknown> = { ...(params ?? {}) };
    if (timeRange?.from && timeRange.to) {
      global.from = timeRange.from;
      global.to = timeRange.to;
    } else if (timeRange?.preset) {
      global.from = `$now-${PRESET_DAYS[timeRange.preset] ?? 30}d`;
      global.to = "$now";
    }
    controller.setParams(global);
  };

  return {
    store,
    runtime,
    controller,
    load({ blueprint, inventory }) {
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
      // A widget the new blueprint no longer binds must not keep (or later resurrect) its params.
      for (const nodeId of [...widgetParams.keys()])
        if (!handleByNode.has(nodeId)) widgetParams.delete(nodeId);
      // The controller keys a question on scoped params: hand it each bound handle's own (or
      // clear a stale entry) before binding, so params set before `load` count.
      for (const [handle, nodeId] of nodeByHandle)
        controller.setParams(widgetParams.get(nodeId) ?? {}, { handle });
      loaded = true;
      controller.load(inventory);
    },
    setTimeRange(range) {
      timeRange = range;
      pushParams();
    },
    setParams(p) {
      params = p && Object.keys(p).length > 0 ? p : undefined;
      pushParams();
    },
    setWidgetParams(nodeId, p) {
      const handle = handleByNode.get(nodeId);
      // After a load, a node bound to nothing has no request to carry params: retaining them
      // would only leak. Before the first load the binding is not known yet, so keep them.
      if (handle === undefined && loaded) return;
      if (p !== undefined && Object.keys(p).length > 0) widgetParams.set(nodeId, p);
      else widgetParams.delete(nodeId);
      if (handle !== undefined) controller.setParams(p ?? {}, { handle });
    },
    widgetParamsFor: (nodeId) => widgetParams.get(nodeId) ?? {},
    markVisible(nodeId) {
      const h = handleByNode.get(nodeId);
      if (h !== undefined) controller.markVisible(h);
    },
    seed(data) {
      for (const [handle, value] of Object.entries(data))
        store.setValue(handle, value, { state: "ready" });
    },
    invalidateAll: () => {
      controller.invalidate();
    },
    handleOf: (nodeId) => handleByNode.get(nodeId),
    dispose: () => {
      controller.dispose();
      metaByHandle.clear();
      handleByNode.clear();
      nodeByHandle.clear();
      widgetParams.clear();
    },
  };
}

// genUI's real presets (`TimeRangePreset`), same table the server resolves with
// (`apps/server/app/compose/timeRange.ts`). Typed as a full Record so a preset added to the
// union fails the build here instead of silently defaulting.
const PRESET_DAYS: Record<TimeRangePreset, number> = {
  "24h": 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
  "12m": 365,
};
