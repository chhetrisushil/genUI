// apps/server/app/hydrate/split.test.ts
import { hydrationErrorText } from "@genui/shared";
import type { Experience, Finding } from "@loom-ui/core";
import { HydrationController, HydrationStore } from "@loom-ui/hydration";
import { TypedFailure } from "@loom/core";
import { EffectRuntime, ToolEffect } from "@loom/effect-runtime";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { registerSandboxEval } from "@loom/plugin-sandbox";
import { InMemoryProjectionRuntime } from "@loom/projection-runtime";
import { describe, expect, it, vi } from "vitest";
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
      contentRefArgs: "none",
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
      contentRefArgs: "none",
    });
    ctrl.load(exp);
    for (const h of Object.keys(exp.providers)) ctrl.markVisible(h);
    await vi.waitFor(() => {
      for (const h of Object.keys(exp.providers)) expect(store.status(h)?.state, h).toBe("ready");
    });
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
      contentRefArgs: "none",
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
      contentRefArgs: "none",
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
      contentRefArgs: "none",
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
      contentRefArgs: "none",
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
      contentRefArgs: "none",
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
    // The public CODE crosses (clients render it through their catalogue); the text is genUI's
    // own catalogue key, never loom-ui's English with the opaque `handle "…": ` prefix.
    expect(summary.errorCode).toBe("provider-failed");
    expect(summary.error).toBe(hydrationErrorText(summary.errorCode));
    expect(JSON.stringify(wire)).not.toContain('handle \\"');
  });

  it("the wire carries no argument value and no scriptRef of a failed load", async () => {
    const { exp, layout } = await offlineExperience();
    // sales.summary fails at the tool; revenue_by_region answers a shape its reshape rejects.
    const raw = Object.fromEntries(
      Object.entries(DOMAIN_TOOL_RAW).filter(([k]) => k !== "sales.summary")
    );
    const failing = runtime({ ...raw, "sales.revenue_by_region": { rows: "zq-raw-sample-9" } });
    const now = new Date("2031-03-07T01:02:03.456Z");
    const full: Finding[] = [];
    const served = await serveDashboard({
      experience: exp,
      contentRefArgs: "none",
      ownerId: "alice",
      viewerId: "viewer-zq9",
      body: { requests: allRequests(layout), params: { limit: 7 } },
      readOnly: false,
      invoker: failing.fx,
      now,
      onFinding: (_h, f) => full.push(f),
    });
    const failed = ["OPQ_002", "OPQ_005"];
    for (const h of failed)
      expect(
        served.results[allRequests(layout).findIndex((r) => r.opaqueHandle === h)].state,
        h
      ).toBe("error");
    const wire = JSON.stringify(
      toHydrationResponse(
        { dashboardId: "dash_1", batchId: "b1", requests: allRequests(layout) },
        served,
        new Set()
      )
    );
    // Every argument value the failed loads sent upstream (the viewer, the resolved window).
    const sent = failing.calls
      .filter((c) => c.toolName === "sales.summary" || c.toolName === "sales.revenue_by_region")
      .flatMap((c) => Object.values(c.args))
      .filter((v): v is string => typeof v === "string");
    expect(sent).toContain("viewer-zq9");
    expect(sent.some((v) => v.startsWith("2031-"))).toBe(true);
    for (const v of sent) expect(wire, v).not.toContain(v);
    expect(wire).not.toContain("zq-raw-sample-9");
    for (const h of failed) {
      const ref = exp.providers[h].reshaping.scriptRef;
      expect(wire, ref).not.toContain(ref);
    }
    expect(wire).not.toMatch(/scriptRef|sha256:/);
    // The server's own log DOES name the reshaper — so the absences above are real, not vacuous.
    const reshaper = exp.providers.OPQ_005.reshaping.scriptRef;
    expect(full.some((f) => f.message.includes(reshaper))).toBe(true);
  });

  it("injects locale context only into the tools that asked for it", async () => {
    const { exp, layout } = await offlineExperience();
    const locale = {
      locale: "de-DE",
      language: "de",
      region: "DE",
      timezone: "Europe/Berlin",
      currency: "EUR",
      direction: "ltr" as const,
    };
    const asked = (tool: string) =>
      tool === "sales.summary" ? { locale: true, timezone: true, currency: true } : undefined;
    const { fx, calls } = runtime();
    const base = {
      contentRefArgs: "none" as const,
      experience: exp,
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: allRequests(layout) },
      readOnly: false,
      invoker: fx,
      now: new Date(),
    };
    await serveDashboard({ ...base, locale, toolContext: asked });
    const summary = calls.filter((c) => c.toolName === "sales.summary");
    expect(summary.length).toBeGreaterThan(0);
    for (const c of summary)
      expect(c.args).toMatchObject({
        __locale: "de-DE",
        __timezone: "Europe/Berlin",
        __currency: "EUR",
      });
    for (const c of calls.filter((c) => c.toolName !== "sales.summary"))
      expect(c.args, c.toolName).not.toHaveProperty("__locale");
    // No toolContext at all, or a locale with nobody asking: nothing is injected.
    for (const extra of [
      { locale },
      { locale, toolContext: () => undefined },
      { toolContext: asked },
    ]) {
      calls.length = 0;
      await serveDashboard({ ...base, ...extra });
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) {
        expect(c.args).not.toHaveProperty("__locale");
        expect(c.args).not.toHaveProperty("__timezone");
      }
    }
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
      contentRefArgs: "none",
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
      contentRefArgs: "none",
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
      contentRefArgs: "none",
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
      contentRefArgs: "none",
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
      contentRefArgs: "none",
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
      wire.results.every(
        (r) =>
          r.status === "ERROR" &&
          r.errorCode === "schema-drift" &&
          r.error === "This widget's data is temporarily unavailable" // neutral: awaiting a repair
      )
    ).toBe(true);
  });
  const oneNode = (params: Record<string, unknown>) => {
    const layout = {
      blueprintId: "d_p",
      title: "p",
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
          params,
          dependsOn: [],
          expectedSchemaHash: "h",
          reshape: {},
          priority: "P0" as const,
        },
      ],
    };
    return mustConvert(
      artifactsToExperience({
        dashboardId: "d_p",
        ownerId: "alice",
        layout,
        manifest,
        intent: INTENT,
        meta: META,
      })
    );
  };
  const one = [{ componentId: "k", opaqueHandle: "OPQ_001", priority: "P0" as const }];
  const WINDOW = { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z" };

  it("a dashboard or widget param of the same name beats the picked window (legacy precedence)", () => {
    const exp = oneNode({ since: "$now-7d", until: "$now" });
    const dash = requestsOf(
      exp,
      { requests: one, timeRange: WINDOW, params: { since: "2025-06-01T00:00:00.000Z" } },
      new Date()
    );
    expect(dash.requests[0].params).toEqual({
      since: "2025-06-01T00:00:00.000Z",
      until: WINDOW.to,
    });
    const widget = requestsOf(
      exp,
      {
        requests: [{ ...one[0], params: { until: "2025-07-01T00:00:00.000Z" } }],
        timeRange: WINDOW,
        params: { since: "2025-06-01T00:00:00.000Z" },
      },
      new Date()
    );
    expect(widget.requests[0].params).toEqual({
      since: "2025-06-01T00:00:00.000Z",
      until: "2025-07-01T00:00:00.000Z",
    });
    // A blank override is ignored: the window (not the baked token) still applies, as in legacy.
    const blank = requestsOf(
      exp,
      {
        requests: [{ ...one[0], params: { since: "" } }],
        timeRange: WINDOW,
        params: { since: "2025-06-01T00:00:00.000Z" },
      },
      new Date()
    );
    expect(blank.requests[0].params).toEqual({ since: WINDOW.from, until: WINDOW.to });
  });

  it("the window reaches relative-time tokens NESTED in an argument (legacy recursed)", async () => {
    const exp = oneNode({
      window: { start: "$now-7d", end: "$now", label: "w" },
      marks: ["$now-24h", "x", ["$now"]],
      limit: 3,
    });
    const picked = requestsOf(exp, { requests: one, timeRange: WINDOW }, new Date());
    expect(picked.requests[0].params).toEqual({
      window: { start: WINDOW.from, end: WINDOW.to, label: "w" },
      marks: [WINDOW.from, "x", [WINDOW.to]],
    });
    // End to end: the call carries the rewritten nested value.
    const { fx, calls } = runtime();
    await serveDashboard({
      experience: exp,
      contentRefArgs: "none",
      ownerId: "alice",
      viewerId: "alice",
      body: { requests: one, timeRange: WINDOW },
      readOnly: false,
      invoker: fx,
      now: new Date(),
    });
    expect(calls[0].args).toMatchObject({
      window: { start: WINDOW.from, end: WINDOW.to, label: "w" },
      marks: [WINDOW.from, "x", [WINDOW.to]],
      limit: 3,
    });
  });

  it("a handle named like a prototype key is an unknown handle, not a crash", () => {
    const exp = oneNode({ since: "$now-7d" });
    const r = requestsOf(
      exp,
      {
        requests: [{ componentId: "x", opaqueHandle: "__proto__", priority: "P0" }],
        timeRange: WINDOW,
      },
      new Date()
    );
    expect(r.unknown).toEqual(["__proto__"]);
    expect(r.requests[0].params).toEqual({});
  });
});
