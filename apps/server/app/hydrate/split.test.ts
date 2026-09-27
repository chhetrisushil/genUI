// apps/server/app/hydrate/split.test.ts
import type { Experience, Finding } from "@loom-ui/core";
import { HydrationController, HydrationStore } from "@loom-ui/hydration";
import { TypedFailure } from "@loom/core";
import { EffectRuntime, ToolEffect } from "@loom/effect-runtime";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { registerSandboxEval } from "@loom/plugin-sandbox";
import { InMemoryProjectionRuntime } from "@loom/projection-runtime";
import { describe, expect, it } from "vitest";
import { DOMAIN_TOOL_RAW } from "../../test/fixtures";
import { catalogFor } from "../experience/catalog";
import { artifactsToExperience, blockingFindings } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { namedReshapers } from "../experience/reshapers";
import { SANDBOX_LIMITS, scripts } from "../wiring";
import { genuiArgumentHook, requestsOf, serveDashboard, toHydrationResponse } from "./split";

const INTENT = { objective: "x", source: "user" as const };
const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" };

// `artifactsToExperience` never throws and is already sealed when `experience` is present; it's
// undefined iff the ops didn't replay or conversion failed. These fixtures/manifests are
// known-good, so treat an undefined result as a fixture regression, not a case to seal around.
function mustConvert(r: { experience: Experience | undefined; findings: Finding[] }): Experience {
  if (r.experience === undefined || blockingFindings(r.findings).length > 0)
    throw new Error(`fixture did not convert: ${JSON.stringify(r.findings)}`);
  return r.experience;
}

async function offlineExperience() {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
  const conv = artifactsToExperience({
    dashboardId: "dash_1",
    ownerId: "alice",
    layout: fx.layout,
    manifest: fx.manifest,
    intent: INTENT,
    meta: META,
  });
  for (const [, src] of conv.scripts) await scripts.put(new TextEncoder().encode(src));
  return { exp: mustConvert(conv), layout: fx.layout };
}

/** A runtime whose mcp.invoke records every call's args and answers canned raw output. */
function runtime(raw: Record<string, unknown> = DOMAIN_TOOL_RAW) {
  const calls: { toolName: string; args: Record<string, unknown> }[] = [];
  const fx = new EffectRuntime();
  fx.register(
    MCP_INVOKE_TOOL_ID,
    new ToolEffect(async (input: unknown) => {
      const { toolName, args } = input as { toolName: string; args: Record<string, unknown> };
      calls.push({ toolName, args });
      if (!(toolName in raw)) throw new TypedFailure("unknownTool", { name: toolName });
      return raw[toolName];
    })
  );
  registerSandboxEval(fx, scripts, { limits: SANDBOX_LIMITS });
  return { fx, calls };
}

const allRequests = (layout: {
  components: { id: string; opaqueHandle?: string; priority: "P0" | "P1" | "P2" }[];
}) =>
  layout.components
    .filter((c) => c.opaqueHandle !== undefined)
    .map((c) => ({
      componentId: c.id,
      opaqueHandle: c.opaqueHandle as string,
      priority: c.priority,
    }));

describe("serveDashboard", () => {
  it("answers the wire with one value per request; split load equals an in-process load (parity)", async () => {
    const { exp, layout } = await offlineExperience();
    const { fx } = runtime();
    const now = new Date("2026-01-15T00:00:00.000Z");
    const served = await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: allRequests(layout) },
      readOnly: false,
      invoker: fx,
      now,
    });
    expect(served.results.every((r) => r.state === "ready")).toBe(true);
    // In-process: the same experience through HydrationController with the same clock and hook.
    const store = new HydrationStore(new InMemoryProjectionRuntime(), {
      experienceId: "dash_1",
      principalId: "alice",
    });
    const ctrl = new HydrationController({
      invoker: fx,
      store,
      clock: () => now.getTime(),
      outputKinds: { catalog: catalogFor("alice"), surface: "web" },
      reshapers: namedReshapers,
      argumentHook: genuiArgumentHook("alice", undefined),
      batchWindowMs: 0,
    });
    ctrl.load(exp);
    for (const h of Object.keys(exp.providers)) ctrl.markVisible(h);
    await new Promise((r) => setTimeout(r, 50));
    const byHandle = new Map(
      allRequests(layout).map((r, i) => [r.opaqueHandle, served.results[i]])
    );
    for (const h of Object.keys(exp.providers)) {
      expect(store.status(h)?.state, h).toBe("ready");
      expect(store.value(h), h).toEqual((byHandle.get(h) as { value: unknown }).value);
    }
  });

  it("makes ONE upstream call for a step two providers share (in-pass memo)", async () => {
    const { exp, layout } = await offlineExperience();
    const { fx, calls } = runtime();
    await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: allRequests(layout) },
      readOnly: false,
      invoker: fx,
      now: new Date(),
    });
    // top_products is its own provider AND inlined into stock_status's graph.
    expect(calls.filter((c) => c.toolName === "sales.top_products")).toHaveLength(1);
  });

  it("injects __user on every call and adapts granularity only when the picker set a window", async () => {
    const { exp, layout } = await offlineExperience();
    const { fx, calls } = runtime();
    await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "bob",
      body: {
        requests: allRequests(layout),
        timeRange: { from: "2026-01-01T00:00:00.000Z", to: "2026-06-01T00:00:00.000Z" },
      },
      readOnly: false,
      invoker: fx,
      now: new Date("2026-06-01T00:00:00.000Z"),
    });
    for (const c of calls) expect(c.args.__user).toBe("bob");
    const trend = calls.find((c) => c.toolName === "sales.revenue_timeseries")!;
    expect(trend.args.from).toBe("2026-01-01T00:00:00.000Z");
    expect(trend.args.granularity).toBe("week"); // 151 days → week (the old rule)
    calls.length = 0;
    await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "bob",
      body: { requests: allRequests(layout) },
      readOnly: false,
      invoker: fx,
      now: new Date("2026-06-01T00:00:00.000Z"),
    });
    expect(calls.find((c) => c.toolName === "sales.revenue_timeseries")!.args.granularity).toBe(
      "day"
    ); // baked
  });

  it("maps dashboard params to every accepting handle and widget params to one", async () => {
    const { exp, layout } = await offlineExperience();
    const reqs = allRequests(layout);
    const { requests } = requestsOf(
      exp,
      {
        requests: reqs.map((r) =>
          r.opaqueHandle === "OPQ_001" ? { ...r, params: { limit: 5 } } : r
        ),
        params: { region: "EMEA" },
      },
      new Date()
    );
    for (const r of requests)
      if (exp.providers[r.handle].executionGraph.some((s) => s.overridable?.includes("region")))
        expect(r.params.region).toBe("EMEA");
    expect(requests.find((r) => r.handle === "OPQ_001")?.params.limit).toBe(5);
    expect(requests.find((r) => r.handle === "OPQ_002")?.params.limit).toBeUndefined();
    // The wire forwards a dashboard param to EVERY request; loom-ui applies it only where a step
    // declares it overridable (this fixture declares no `region` anywhere, so the loop above is a
    // shape check — the end-to-end mapping is asserted below with `limit`, which one tool takes).
    expect(requests.every((r) => r.params.region === "EMEA")).toBe(true);
  });

  it("a dashboard param reaches only the tools that declare it overridable (end to end)", async () => {
    const { exp, layout } = await offlineExperience();
    const { fx, calls } = runtime();
    await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: allRequests(layout), params: { limit: 3 } },
      readOnly: false,
      invoker: fx,
      now: new Date(),
    });
    expect(
      calls.filter((c) => c.toolName === "sales.top_products").every((c) => c.args.limit === 3)
    ).toBe(true);
    expect(calls.some((c) => c.toolName === "sales.top_products")).toBe(true);
    for (const c of calls.filter((c) => c.toolName !== "sales.top_products"))
      expect(c.args, c.toolName).not.toHaveProperty("limit");
  });

  it("the wire carries only PUBLIC findings; onFinding gets them in full", async () => {
    const { exp, layout } = await offlineExperience();
    const failing = runtime(
      Object.fromEntries(Object.entries(DOMAIN_TOOL_RAW).filter(([k]) => k !== "sales.summary"))
    );
    const full: { handle: string; finding: Finding }[] = [];
    const served = await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: allRequests(layout) },
      readOnly: false,
      invoker: failing.fx,
      now: new Date(),
      onFinding: (handle, finding) => full.push({ handle, finding }),
    });
    expect(
      full.some((f) => f.handle === "OPQ_002" && /sales\.summary/.test(f.finding.message))
    ).toBe(true);
    const wire = toHydrationResponse(
      { dashboardId: "dash_1", batchId: "b1", requests: allRequests(layout) },
      served,
      new Set()
    );
    const summary = wire.results.find((r) => r.opaqueHandle === "OPQ_002")!;
    expect(summary.status).toBe("ERROR");
    expect(JSON.stringify(wire)).not.toMatch(/sales\.summary|unknownTool|step /);
  });

  it("reports handles the experience does not provide, and answers them as errors", async () => {
    const { exp, layout } = await offlineExperience();
    const reqs = [
      ...allRequests(layout),
      { componentId: "ghost", opaqueHandle: "OPQ_999", priority: "P1" as const },
    ];
    expect(requestsOf(exp, { requests: reqs }, new Date()).unknown).toEqual(["OPQ_999"]);
    const { fx } = runtime();
    const served = await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: reqs },
      readOnly: false,
      invoker: fx,
      now: new Date(),
    });
    const wire = toHydrationResponse(
      { dashboardId: "dash_1", batchId: "b1", requests: reqs },
      served,
      new Set(["OPQ_001"])
    );
    expect(wire.results.at(-1)).toMatchObject({ componentId: "ghost", status: "ERROR" });
    expect(wire.results[0]).toMatchObject({ opaqueHandle: "OPQ_001", status: "REPAIRED" });
  });

  it("an empty result set is healthy (B2); a widget whose upstream row is absent is EMPTY and fires no repair", async () => {
    const { exp, layout } = await offlineExperience();
    const { fx } = runtime({
      ...DOMAIN_TOOL_RAW,
      "sales.top_products": { rows: [] },
      "sales.revenue_by_region": { rows: [] },
    });
    const served = await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: allRequests(layout) },
      readOnly: false,
      invoker: fx,
      now: new Date(),
    });
    // Nothing drifts and nothing is a reshape failure: the head's repair loop does not fire.
    expect(served.drifts).toEqual([]);
    expect(served.reshapeFailures).toEqual([]);
    const byComponent = new Map(
      allRequests(layout).map((r, i) => [r.componentId, served.results[i]])
    );
    for (const [id, r] of byComponent) if (id !== "stock_status") expect(r.state, id).toBe("ready");
    expect(byComponent.get("top_products")).toMatchObject({ state: "ready", value: { rows: [] } });
    // stock_status asks about top_products.rows[0]: with no top sellers the question has no
    // subject. Legacy called inventory.levels with `skus: [undefined, undefined]` and answered
    // about EVERY sku; the product rule now (user ruling on P11, gap G5) is an EMPTY widget —
    // never an error, never repair (PR body says so). No value crosses for it.
    const stock = byComponent.get("stock_status")!;
    expect(stock).toMatchObject({ state: "empty", finding: { code: "upstream-empty" } });
    expect("value" in stock).toBe(false);
    const wire = toHydrationResponse(
      { dashboardId: "dash_1", batchId: "b1", requests: allRequests(layout) },
      served,
      new Set()
    );
    expect(wire.results.find((r) => r.componentId === "stock_status")).toEqual({
      componentId: "stock_status",
      opaqueHandle: expect.any(String),
      status: "EMPTY",
    });
  });

  it("a template whose path is WRONG stays an error, even beside an out-of-range index (G5's rule)", async () => {
    const { exp, layout } = await offlineExperience();
    // A row exists but carries no `sku`: `rows[0].sku` is a BAD path (a missing key), which wins
    // over `rows[1].sku` being out of range in the same step — an error, not an empty widget.
    const { fx } = runtime({
      ...DOMAIN_TOOL_RAW,
      "sales.top_products": { rows: [{ name: "n", category: "c", units: 1, gross_cents: 1 }] },
    });
    const served = await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: allRequests(layout) },
      readOnly: false,
      invoker: fx,
      now: new Date(),
    });
    const byComponent = new Map(
      allRequests(layout).map((r, i) => [r.componentId, served.results[i]])
    );
    expect(byComponent.get("stock_status")).toMatchObject({
      state: "error",
      finding: { code: "provider-failed" },
    });
    expect(served.drifts).toEqual([]);
    expect(served.reshapeFailures).toEqual([]);
  });

  it("maps the picked window onto every relative-time argument, whatever it is called (resolveParams' rule)", async () => {
    const layout = {
      blueprintId: "d_win",
      title: "w",
      components: [
        {
          id: "k",
          type: "metric_card",
          position: { x: 0, y: 0, w: 4, h: 2 },
          priority: "P0" as const,
          opaqueHandle: "OPQ_001",
          config: {},
        },
      ],
    };
    const manifest = {
      nodes: [
        {
          id: "k",
          componentId: "k",
          componentType: "metric_card",
          outputHandle: "OPQ_001",
          tool: "sales.summary",
          params: { since: "$now-7d", until: "$now", limit: 3 },
          dependsOn: [],
          expectedSchemaHash: "h",
          reshape: {},
          priority: "P0" as const,
        },
      ],
    };
    const exp = mustConvert(
      artifactsToExperience({
        dashboardId: "d_win",
        ownerId: "alice",
        layout,
        manifest,
        intent: INTENT,
        meta: META,
      })
    );
    const req = [{ componentId: "k", opaqueHandle: "OPQ_001", priority: "P0" as const }];
    const picked = requestsOf(
      exp,
      {
        requests: req,
        timeRange: { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z" },
      },
      new Date()
    );
    expect(picked.requests[0].params).toEqual({
      since: "2026-01-01T00:00:00.000Z",
      until: "2026-02-01T00:00:00.000Z",
    });
    expect(requestsOf(exp, { requests: req }, new Date()).requests[0].params).toEqual({});
  });

  it("a blank widget filter clears the dashboard's value for that widget (the baked default applies)", async () => {
    const { exp, layout } = await offlineExperience();
    const reqs = allRequests(layout).map((r) =>
      r.opaqueHandle === "OPQ_002" ? { ...r, params: { region: "" } } : r
    );
    const { requests } = requestsOf(
      exp,
      { requests: reqs, params: { region: "EMEA" } },
      new Date()
    );
    expect(requests.find((r) => r.handle === "OPQ_002")?.params.region).toBeUndefined();
    expect(requests.find((r) => r.handle === "OPQ_001")?.params.region).toBe("EMEA");
  });

  it("a read-only viewer proceeds past an input drift; the head goes stale and reports it", async () => {
    const { exp, layout } = await offlineExperience();
    const drifting = new EffectRuntime();
    drifting.register(
      MCP_INVOKE_TOOL_ID,
      new ToolEffect(async (input: unknown) => {
        const { toolName, expectedSchemaHash } = input as {
          toolName: string;
          expectedSchemaHash: string;
        };
        if (expectedSchemaHash !== "moved")
          throw new TypedFailure("schemaDrift", { observedHash: "moved" });
        return DOMAIN_TOOL_RAW[toolName];
      })
    );
    registerSandboxEval(drifting, scripts, { limits: SANDBOX_LIMITS });
    const ro = await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: allRequests(layout) },
      readOnly: true,
      invoker: drifting,
      now: new Date(),
    });
    expect(ro.results.every((r) => r.state === "ready")).toBe(true);
    expect(ro.drifts.length).toBeGreaterThan(0);
    const head = await serveDashboard({
      experience: exp,
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: allRequests(layout) },
      readOnly: false,
      invoker: drifting,
      now: new Date(),
    });
    expect(head.results.every((r) => r.state === "stale")).toBe(true);
    const wire = toHydrationResponse(
      { dashboardId: "dash_1", batchId: "b1", requests: allRequests(layout) },
      head,
      new Set()
    );
    expect(
      wire.results.every((r) => r.status === "ERROR" && /schema changed/.test(r.error ?? ""))
    ).toBe(true);
  });
});
