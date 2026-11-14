import type { HydrateRequest, HydrationResponse } from "@genui/shared";
import { HYDRATION_VALUES_PREFIX as CORE_PREFIX } from "@loomwork/ui-core";
import { HYDRATION_VALUES_PREFIX } from "@loomwork/ui-hydration/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDashboardHydration, handleOfWidget } from "./dashboardHydration.js";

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
// Deterministic: the controller batches behind a timer, so fake timers and drain them (and the
// microtasks between) instead of waiting out a wall-clock quiet period.
const settle = () => vi.runAllTimersAsync();
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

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
    // the window is carried at the top level only, never as params
    expect(rev?.body.params).not.toHaveProperty("from");
    expect(top?.params).not.toHaveProperty("from");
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

  it("a preset change re-asks handles whose time args are NOT named from/to (since/until)", async () => {
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({ transport: okTransport(bodies), dashboardId: "d" });
    const inv = {
      experienceId: "d",
      versionHash: "v1",
      handles: [
        { handle: "OPQ_001", priority: "P0", params: ["since", "until"], revision: "r0" },
        { handle: "OPQ_002", priority: "P1", params: ["region"], revision: "r1" },
      ],
    } as never;
    h.setTimeRange({ preset: "7d" });
    h.load({ blueprint, inventory: inv });
    await settle();
    bodies.length = 0;
    h.setTimeRange({ preset: "30d" });
    await settle();
    const asked = bodies.flatMap((b) => b.requests.map((r) => r.componentId)).sort();
    expect(asked).toEqual(["rev", "top"]);
    // the window still rides at the top level only
    expect(bodies.every((b) => b.timeRange?.preset === "30d")).toBe(true);
    expect(bodies.every((b) => b.params === undefined)).toBe(true);
    h.dispose();
  });

  it("an unchanged setTimeRange (compared structurally) does not re-ask", async () => {
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({ transport: okTransport(bodies), dashboardId: "d" });
    h.setTimeRange({ from: "2026-01-01", to: "2026-02-01" });
    h.load({ blueprint, inventory });
    await settle();
    bodies.length = 0;
    h.setTimeRange({ from: "2026-01-01", to: "2026-02-01" });
    await settle();
    expect(bodies).toEqual([]);
    h.dispose();
  });

  it("a dashboard param named from/to is an ordinary filter on the wire", async () => {
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({ transport: okTransport(bodies), dashboardId: "d" });
    h.setParams({ from: "x" });
    h.load({ blueprint, inventory });
    await settle();
    expect(bodies[0]?.params).toEqual({ from: "x" });
    h.dispose();
  });

  it("a recompose that re-binds a node to a DIFFERENT handle drops its old widget params", async () => {
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({ transport: okTransport(bodies), dashboardId: "d" });
    h.load({ blueprint, inventory });
    await settle();
    h.setWidgetParams("top", { limit: "5" });
    await settle();
    // same node id, same handle: retained
    h.load({ blueprint, inventory });
    await settle();
    expect(h.widgetParamsFor("top")).toEqual({ limit: "5" });
    // `top` now bound to OPQ_009
    bodies.length = 0;
    h.load({
      blueprint: makeBlueprint([bound("rev", "OPQ_001"), bound("top", "OPQ_009")]),
      inventory: makeInventory(["OPQ_001", "OPQ_009"]),
    });
    await settle();
    expect(h.widgetParamsFor("top")).toEqual({});
    const req = bodies.flatMap((b) => b.requests).find((r) => r.componentId === "top");
    expect(req?.opaqueHandle).toBe("OPQ_009");
    expect(req?.params).toBeUndefined();
    h.dispose();
  });

  it("a single load whose response carries another handle's result is a no-result error, not that result", async () => {
    const transport = async (req: HydrateRequest): Promise<HydrationResponse> => ({
      batchId: req.batchId,
      results: [
        {
          componentId: "x",
          opaqueHandle: "SOMEONE_ELSE",
          status: "SUCCESS" as const,
          data: { type: "metric" as const, value: 99 },
        },
      ],
    });
    const h = createDashboardHydration({ transport, dashboardId: "d" });
    h.load({
      blueprint: makeBlueprint([bound("rev", "OPQ_001")]),
      inventory: makeInventory(["OPQ_001"]),
    });
    await settle();
    expect(h.store.status("OPQ_001")).toMatchObject({ state: "error" });
    expect(h.store.value("OPQ_001")).toBeUndefined();
    h.dispose();
  });

  it("after dispose every mutating call is a no-op (seed writes nothing)", async () => {
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({ transport: okTransport(bodies), dashboardId: "d" });
    h.dispose();
    h.seed({ OPQ_001: { type: "metric", value: 1 } });
    h.setWidgetParams("top", { limit: "1" });
    h.setParams({ region: "x" });
    h.setTimeRange({ preset: "7d" });
    h.load({ blueprint, inventory });
    h.invalidateAll();
    await settle();
    expect(h.store.value("OPQ_001")).toBeUndefined();
    expect(h.widgetParamsFor("top")).toEqual({});
    expect(h.handleOf("rev")).toBeUndefined();
    expect(bodies).toEqual([]);
  });

  it("passes setTimer/batchWindowMs through: nothing is sent until the injected timer fires", async () => {
    const pending: { fn: () => void; ms: number }[] = [];
    const bodies: HydrateRequest[] = [];
    const h = createDashboardHydration({
      transport: okTransport(bodies),
      dashboardId: "d",
      setTimer: (fn, ms) => {
        pending.push({ fn, ms });
        return () => {};
      },
      batchWindowMs: 7,
    });
    h.load({
      blueprint,
      inventory: {
        experienceId: "d",
        versionHash: "v1",
        handles: [
          { handle: "OPQ_001", priority: "P1", params: [], revision: "r0" },
          { handle: "OPQ_002", priority: "P1", params: [], revision: "r1" },
        ],
      } as never,
    });
    await Promise.resolve();
    expect(bodies).toEqual([]);
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every((t) => t.ms === 7)).toBe(true);
    for (const t of pending) t.fn();
    await Promise.resolve();
    await Promise.resolve();
    expect(bodies.length).toBeGreaterThan(0);
    h.dispose();
  });

  describe("P2 (lazy) handles across a re-ask", () => {
    const p2bp = makeBlueprint([
      bound("rev", "OPQ_001"),
      bound("seen", "OPQ_002"),
      bound("unseen", "OPQ_003"),
    ]);
    const p2inv = {
      experienceId: "d",
      versionHash: "v1",
      handles: [
        { handle: "OPQ_001", priority: "P0", params: ["region"], revision: "r0" },
        { handle: "OPQ_002", priority: "P2", params: ["region"], revision: "r1" },
        { handle: "OPQ_003", priority: "P2", params: ["region"], revision: "r2" },
      ],
    } as never;
    const asked = (bodies: HydrateRequest[], from: number) =>
      bodies.slice(from).flatMap((b) => b.requests.map((r) => r.componentId));

    async function setup() {
      const bodies: HydrateRequest[] = [];
      const h = createDashboardHydration({ transport: okTransport(bodies), dashboardId: "d" });
      h.load({ blueprint: p2bp, inventory: p2inv });
      await settle();
      h.markVisible("seen");
      await settle();
      return { h, bodies, mark: bodies.length };
    }

    it("a window change re-asks a P2 widget already on screen, never one that was not", async () => {
      const { h, bodies, mark } = await setup();
      expect(asked(bodies, 0)).toContain("seen");
      expect(asked(bodies, 0)).not.toContain("unseen");
      h.setTimeRange({ preset: "7d" });
      await settle();
      const after = asked(bodies, mark);
      expect(after).toContain("seen");
      expect(after).not.toContain("unseen");
      h.dispose();
    });

    it("a dashboard params change re-asks a visible P2 widget, never an unseen one", async () => {
      const { h, bodies, mark } = await setup();
      h.setParams({ region: "EMEA" });
      await settle();
      const after = asked(bodies, mark);
      expect(after).toContain("seen");
      expect(after).not.toContain("unseen");
      h.dispose();
    });

    it("widget params on a visible P2 widget re-ask it", async () => {
      const { h, bodies, mark } = await setup();
      h.setWidgetParams("seen", { region: "APAC" });
      await settle();
      expect(asked(bodies, mark)).toContain("seen");
      h.dispose();
    });

    it("a widget-param change re-asks only THAT node, not an unrelated visible P2 that was re-lazied", async () => {
      const { h, bodies } = await setup();
      h.markVisible("unseen"); // now two visible P2 widgets
      await settle();
      h.controller.invalidate(); // re-lazies both without re-asking
      const m = bodies.length;
      h.setWidgetParams("seen", { region: "APAC" });
      await settle();
      const after = asked(bodies, m);
      expect(after).toContain("seen");
      expect(after).not.toContain("unseen");
      h.dispose();
    });

    it("a recompose re-asks a visible P2 whose fingerprint changed, never an unseen one", async () => {
      const { h, bodies, mark } = await setup();
      const bumped = {
        ...(p2inv as { handles: object[] }),
        versionHash: "v2",
        handles: [
          { handle: "OPQ_001", priority: "P0", params: ["region"], revision: "r0" },
          { handle: "OPQ_002", priority: "P2", params: ["region"], revision: "r1-changed" },
          { handle: "OPQ_003", priority: "P2", params: ["region"], revision: "r2-changed" },
        ],
      } as never;
      h.load({ blueprint: p2bp, inventory: bumped });
      await settle();
      const after = asked(bodies, mark);
      expect(after).toContain("seen");
      expect(after).not.toContain("unseen");
      h.dispose();
    });

    it("a node re-bound to a DIFFERENT handle is no longer visible: the new handle waits for its own report", async () => {
      const { h, bodies } = await setup();
      const rebound = makeBlueprint([
        bound("rev", "OPQ_001"),
        bound("seen", "OPQ_004"),
        bound("unseen", "OPQ_003"),
      ]);
      const inv = {
        experienceId: "d",
        versionHash: "v2",
        handles: [
          { handle: "OPQ_001", priority: "P0", params: ["region"], revision: "r0" },
          { handle: "OPQ_004", priority: "P2", params: ["region"], revision: "r4" },
          { handle: "OPQ_003", priority: "P2", params: ["region"], revision: "r2" },
        ],
      } as never;
      h.load({ blueprint: rebound, inventory: inv });
      await settle();
      const m = bodies.length;
      expect(bodies.flatMap((b) => b.requests.map((r) => r.opaqueHandle))).not.toContain("OPQ_004");
      h.setTimeRange({ preset: "30d" });
      await settle();
      expect(asked(bodies, m)).not.toContain("seen");
      h.dispose();
    });

    it("markHidden stops reloads on window/param changes; markVisible brings the node back", async () => {
      const { h, bodies, mark } = await setup();
      h.markHidden("seen");
      h.setTimeRange({ preset: "7d" });
      h.setParams({ region: "EMEA" });
      h.setWidgetParams("seen", { region: "APAC" });
      await settle();
      expect(asked(bodies, mark)).not.toContain("seen");
      h.markVisible("seen");
      await settle();
      expect(asked(bodies, mark)).toContain("seen");
      h.dispose();
    });

    it("forgets a node the new blueprint no longer binds", async () => {
      const { h, bodies, mark } = await setup();
      h.load({
        blueprint: makeBlueprint([bound("rev", "OPQ_001")]),
        inventory: makeInventory(["OPQ_001"]),
      });
      await settle();
      const m2 = bodies.length;
      h.load({ blueprint: p2bp, inventory: p2inv });
      await settle();
      h.setTimeRange({ preset: "30d" });
      await settle();
      expect(asked(bodies, m2)).not.toContain("seen");
      expect(mark).toBeGreaterThan(0);
      h.dispose();
    });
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
  it("uses the browser-safe client entry's prefix, which equals core's (gap G12)", () => {
    expect(HYDRATION_VALUES_PREFIX).toBe(CORE_PREFIX);
  });

  it("reads the handle out of a values.<handle> binding", () => {
    expect(handleOfWidget(bound("rev", "OPQ_001") as never)).toBe("OPQ_001");
    expect(handleOfWidget({ id: "x", kind: "Text", props: {} } as never)).toBeUndefined();
  });
});
