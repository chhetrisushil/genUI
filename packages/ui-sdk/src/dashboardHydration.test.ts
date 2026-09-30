import type { HydrateRequest, HydrationResponse } from "@genui/shared";
import { HYDRATION_VALUES_PREFIX as CORE_PREFIX } from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import {
  HYDRATION_VALUES_PREFIX,
  createDashboardHydration,
  handleOfWidget,
} from "./dashboardHydration.js";

const bound = (id: string, n: string) => ({
  id,
  kind: id === "top" ? "Table" : "Kpi",
  props: {},
  binding: {
    projectionId: "loom-ui.hydration",
    path: `values.${n}`,
    status: { path: `status.${n}` },
  },
});
const makeBlueprint = (widgets: ReturnType<typeof bound>[]) =>
  ({
    id: "d@v1",
    title: "p",
    projections: ["loom-ui.hydration"],
    projectionVersions: { "loom-ui.hydration": "1.0.0" },
    layout: {
      type: "grid",
      columns: 12,
      children: widgets.map((node) => ({ span: 4, node })),
    },
  }) as never;
const makeInventory = (handles: string[]) =>
  ({
    experienceId: "d",
    versionHash: "v1",
    handles: handles.map((handle, i) => ({
      handle,
      priority: i === 0 ? "P0" : "P1",
      params: ["from", "to", "region", "limit"],
      revision: `r${i}`,
    })),
  }) as never;

const blueprint = makeBlueprint([bound("rev", "OPQ_001"), bound("top", "OPQ_002")]);
const inventory = makeInventory(["OPQ_001", "OPQ_002"]);
const settle = () => new Promise((r) => setTimeout(r, 80));

const okTransport =
  (bodies: HydrateRequest[]) =>
  async (req: HydrateRequest): Promise<HydrationResponse> => {
    bodies.push(req);
    return {
      batchId: req.batchId,
      results: req.requests.map((r) => ({
        componentId: r.componentId,
        opaqueHandle: r.opaqueHandle,
        status: "SUCCESS" as const,
        data: { type: "metric" as const, value: 1 },
      })),
    };
  };

describe("createDashboardHydration", () => {
  it("posts today's body: timeRange and dashboard params at the top level, widget params on the one request", async () => {
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({
      transport: okTransport(bodies),
      dashboardId: "d",
      principalId: "alice",
    });
    h.setTimeRange({ preset: "7d" });
    h.setParams({ region: "EMEA" });
    h.setWidgetParams("top", { limit: "5" });
    h.load({ blueprint, inventory });
    await settle();
    const all = bodies.flatMap((b) => b.requests.map((r) => ({ ...r, body: b })));
    const rev = all.find((r) => r.componentId === "rev");
    const top = all.find((r) => r.componentId === "top");
    expect(rev?.body.timeRange).toEqual({ preset: "7d" });
    expect(rev?.body.params).toEqual({ region: "EMEA" });
    expect(rev?.params).toBeUndefined();
    expect(top?.params).toEqual({ limit: "5" });
    expect(rev?.opaqueHandle).toBe("OPQ_001");
    // the synthetic from/to the controller keys on never reach the wire
    expect(rev?.body.params).not.toHaveProperty("from");
    expect(h.store.status("OPQ_001")?.state).toBe("ready");
    expect(h.store.value("OPQ_002")).toEqual({ type: "metric", value: 1 });
    h.dispose();
  });

  it("maps ERROR to an error status with the server's message and REPAIRED to ready + a repaired finding", async () => {
    const transport = async (req: HydrateRequest): Promise<HydrationResponse> => ({
      batchId: req.batchId,
      results: req.requests.map((r) =>
        r.opaqueHandle === "OPQ_001"
          ? {
              componentId: r.componentId,
              opaqueHandle: r.opaqueHandle,
              status: "ERROR" as const,
              error: 'handle "OPQ_001": input schema changed; waiting for a repair',
            }
          : {
              componentId: r.componentId,
              opaqueHandle: r.opaqueHandle,
              status: "REPAIRED" as const,
              data: { type: "table" as const, columns: [], rows: [] },
            }
      ),
    });
    const h = createDashboardHydration({ transport, dashboardId: "d" });
    h.load({ blueprint, inventory });
    await settle();
    expect(h.store.status("OPQ_001")).toMatchObject({
      state: "error",
      finding: { message: expect.stringContaining("waiting for a repair") },
    });
    expect(h.store.status("OPQ_002")).toMatchObject({
      state: "ready",
      finding: { code: "repaired" },
    });
    h.dispose();
  });

  it("maps EMPTY to an empty status with no value, never an error (Decision 18, gap G5)", async () => {
    const transport = async (req: HydrateRequest): Promise<HydrationResponse> => ({
      batchId: req.batchId,
      results: req.requests.map((r) => ({
        componentId: r.componentId,
        opaqueHandle: r.opaqueHandle,
        status: "EMPTY" as const,
      })),
    });
    const h = createDashboardHydration({ transport, dashboardId: "d" });
    h.load({ blueprint, inventory });
    await settle();
    expect(h.store.status("OPQ_001")).toMatchObject({
      state: "empty",
      finding: { code: "upstream-empty" },
    });
    expect(h.store.value("OPQ_001")).toBeUndefined();
    h.dispose();
  });

  it("re-asks only the handle whose widget params changed", async () => {
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({ transport: okTransport(bodies), dashboardId: "d" });
    h.load({ blueprint, inventory });
    await settle();
    bodies.length = 0;
    h.setWidgetParams("top", { limit: "9" });
    await settle();
    const asked = bodies.flatMap((b) => b.requests.map((r) => r.componentId));
    expect(asked).toEqual(["top"]);
    expect(h.widgetParamsFor("top")).toEqual({ limit: "9" });
    h.dispose();
  });

  it("widget params set BEFORE load key the question too (the controller gets them at bind)", async () => {
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({ transport: okTransport(bodies), dashboardId: "d" });
    h.setWidgetParams("top", { limit: "5" });
    h.load({ blueprint, inventory });
    await settle();
    bodies.length = 0;
    // clearing the preset-load params changes the question for `top` only if it was keyed on limit
    h.setWidgetParams("top", undefined);
    await settle();
    expect(bodies.flatMap((b) => b.requests.map((r) => r.componentId))).toEqual(["top"]);
    h.dispose();
  });

  it("a recompose drops widget params and handle maps of widgets that left the blueprint", async () => {
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({ transport: okTransport(bodies), dashboardId: "d" });
    h.setWidgetParams("top", { limit: "5" });
    h.load({ blueprint, inventory });
    await settle();
    expect(h.handleOf("top")).toBe("OPQ_002");
    // recompose: `top` is gone, a new widget `new` is bound to a new handle
    h.load({
      blueprint: makeBlueprint([bound("rev", "OPQ_001"), bound("new", "OPQ_003")]),
      inventory: makeInventory(["OPQ_001", "OPQ_003"]),
    });
    await settle();
    expect(h.handleOf("top")).toBeUndefined();
    expect(h.handleOf("new")).toBe("OPQ_003");
    expect(h.widgetParamsFor("top")).toEqual({});
    // a widget that returns does not resurrect the old params
    h.load({ blueprint, inventory });
    await settle();
    expect(h.widgetParamsFor("top")).toEqual({});
    const last = bodies.at(-1);
    expect(last?.requests.find((r) => r.componentId === "top")?.params).toBeUndefined();
    h.dispose();
  });

  it("setWidgetParams for a node that is bound to nothing after load is not retained", async () => {
    const h = createDashboardHydration({ transport: okTransport([]), dashboardId: "d" });
    h.load({ blueprint, inventory });
    h.setWidgetParams("ghost", { limit: "1" });
    expect(h.widgetParamsFor("ghost")).toEqual({});
    h.dispose();
  });

  it("uses only genUI's real time presets (none invented)", async () => {
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({ transport: okTransport(bodies), dashboardId: "d" });
    h.setTimeRange({ preset: "12m" });
    h.load({ blueprint, inventory });
    await settle();
    expect(bodies[0]?.timeRange).toEqual({ preset: "12m" });
    h.dispose();
  });
});

describe("handleOfWidget", () => {
  it("restates loom-ui core's values prefix (core is CJS, so the browser cannot import it)", () => {
    expect(HYDRATION_VALUES_PREFIX).toBe(CORE_PREFIX);
  });

  it("reads the handle out of a values.<handle> binding", () => {
    expect(handleOfWidget(bound("rev", "OPQ_001") as never)).toBe("OPQ_001");
    expect(handleOfWidget({ id: "x", kind: "Text", props: {} } as never)).toBeUndefined();
  });
});
