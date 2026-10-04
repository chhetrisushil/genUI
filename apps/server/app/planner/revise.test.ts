// apps/server/app/planner/revise.test.ts
import { type Experience, replay, validateExperience } from "@loom-ui/core";
import type { DriftRecord } from "@loom-ui/hydration";
import { terminalSteps } from "@loom-ui/hydration";
import {
  driftCapabilities,
  driftContext,
  driftRequest,
  observedSamples,
  reviseForDrift,
} from "@loom-ui/planner";
import { tainted, unwrapTainted } from "@loom/classify";
import type { LlmRequest, LlmResponse } from "@loom/llm";
import { InMemoryContentStore } from "@loom/plugin-content";
import { describe, expect, it } from "vitest";
import { DOMAIN_TOOL_RAW, offlineTools } from "../../test/fixtures";
import { registerUserWidget, unregisterUserWidget } from "../compose/catalogue";
import { catalogFor } from "../experience/catalog";
import { artifactsToExperience, blockingFindings } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { OfflineLlmProvider } from "../llm/offline";
import { ensureScript, scripts as wiringScripts } from "../wiring";
import { capabilitiesFromTools } from "./context";
import { GenuiPlanner } from "./genuiPlanner";
import { transientModel } from "./model";
import { failSandbox, namedError, offlinePlanner, recordingContext } from "./testing.test-support";

const INTENT = { objective: "sales & inventory overview", source: "user" as const };
const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" };
const NOW = "2026-01-15T00:00:00.000Z";

// `artifactsToExperience` never throws; `experience` is undefined iff the ops didn't replay or
// conversion failed outright. The fixture is known-good, so an undefined experience here is a
// fixture regression, not a case to branch around — fail loudly rather than seal(undefined).
async function head() {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
  const r = artifactsToExperience({
    dashboardId: "dash_1",
    ownerId: "alice",
    layout: fx.layout,
    manifest: fx.manifest,
    intent: INTENT,
    meta: META,
  });
  if (r.experience === undefined || blockingFindings(r.findings).length > 0)
    throw new Error(`fixture "offline-plan" did not convert: ${JSON.stringify(r.findings)}`);
  return { exp: r.experience, fields: r.fields, scripts: Object.fromEntries(r.scripts) };
}

/** The handle bound by the node with `nodeId`. */
function handleOf(exp: Experience, nodeId: string): string {
  let h: string | undefined;
  const visit = (n: {
    id: string;
    kind: string;
    binding?: { handle: string };
    children?: unknown[];
  }) => {
    if (n.id === nodeId && n.binding) h = n.binding.handle;
    for (const c of (n.children ?? []) as (typeof n)[]) visit(c);
  };
  visit(exp.root as never);
  if (h === undefined) throw new Error(`no binding on ${nodeId}`);
  return h;
}

/** A deep clone of `exp` with the node `nodeId`'s `type` swapped — for a test proving what
 * happens when a repair sees a widget type only one owner's catalogue recognizes. */
function withNodeType(exp: Experience, nodeId: string, type: string): Experience {
  const clone = JSON.parse(JSON.stringify(exp)) as Experience;
  const visit = (n: { id: string; type?: string; children?: unknown[] }) => {
    if (n.id === nodeId) n.type = type;
    for (const c of (n.children ?? []) as (typeof n)[]) visit(c);
  };
  visit(clone.root as never);
  return clone;
}

/** The offline model, with the drift-repair reply scripted and every request recorded. */
function scriptedRepair(reply: (tool: string, user: string) => string) {
  const inner = new OfflineLlmProvider();
  const requests: LlmRequest[] = [];
  const tools: string[] = [];
  return {
    requests,
    tools,
    complete: async (req: LlmRequest): Promise<LlmResponse> => {
      requests.push(req);
      if (/schema-drift repair agent/.test(req.system ?? "")) {
        const user = req.messages.map((m) => String(unwrapTainted(m.content))).join("\n");
        const tool = /(?:TARGET )?TOOL:\s*([^\n]+)/.exec(user)?.[1]?.trim() ?? "";
        tools.push(tool);
        return {
          content: JSON.stringify({ reshapeScript: reply(tool, user) }),
          stopReason: "end_turn",
        } as LlmResponse;
      }
      return inner.complete(req);
    },
  };
}

const STATUS_SCRIPT =
  '(() => ({ type: "status", level: input.items.length > 0 ? "ok" : "warning", headline: input.items.length + " position(s)" }))()';

/** A drift record the way hydration writes one: keyed on the TERMINAL step, the raw sample tainted. */
function outputDrift(exp: Experience, handle: string, raw: unknown): DriftRecord {
  const graph = exp.providers[handle]!.executionGraph;
  const [terminal] = terminalSteps(graph);
  return {
    kind: "output",
    handle,
    stepId: terminal!.stepId,
    toolName: terminal!.toolName,
    expected: "contract:status",
    observed: "sh-observed",
    observedSample: tainted(raw, "mcp:test"),
  };
}

function repairInput(exp: Experience, fields: unknown, drift: DriftRecord[]) {
  const caps = capabilitiesFromTools(offlineTools());
  return {
    experience: exp,
    request: driftRequest(exp, drift),
    catalog: catalogFor("alice"),
    capabilities: driftCapabilities(caps, exp, drift),
    context: {
      drift: driftContext(drift),
      caller: { dashboardId: "dash_1", ownerId: "alice", nowIso: NOW, fields },
    },
    // loom-ui G8's per-handle channel: each handle's OWN record's raw sample, as reviseForDrift passes it.
    observed: observedSamples(drift),
  };
}

const TABLE_SCRIPT =
  '(() => ({ type: "table", columns: ["SKU", "Qty"], rows: input.items.map(i => [i.sku, i.qty]) }))()';
/** Answer by the widget's contract: a status script for a status widget, a table script otherwise. */
const byContract = (_tool: string, user: string): string =>
  /"type": "status"/.test(user) ? STATUS_SCRIPT : TABLE_SCRIPT;
const item = (sku: string) => ({
  sku,
  name: sku,
  warehouse: "Reno",
  region: "NA",
  qty: 1,
  reorder_point: 5,
});

describe("GenuiPlanner.revise — refine", () => {
  it("returns ONE prompt op whose primitives replay to the revised artifact, ids preserved", async () => {
    const { planner } = offlinePlanner();
    const { exp, fields, scripts } = await head();
    const res = await planner.reviseDashboard(
      {
        experience: exp,
        request: { text: "filter everything to EMEA" }, // the offline refiner sets params.region on 5 tools
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: { dashboardId: "dash_1", ownerId: "alice", nowIso: NOW, fields, scripts },
      },
      recordingContext()
    );
    expect(blockingFindings(res.findings)).toEqual([]);
    expect(res.ops).toHaveLength(1);
    expect(res.ops[0].type).toBe("prompt");
    const prompt = res.ops[0] as { type: "prompt"; materialized: unknown[] };
    expect(prompt.materialized.every((o) => (o as { type: string }).type === "remapProvider")).toBe(
      true
    );
    expect(prompt.materialized.length).toBeGreaterThan(0);
    const via = replay(exp, res.ops);
    expect(via.ok).toBe(true);
    if (!via.ok) return;
    expect(validateExperience(via.value, catalogFor("alice"), "web").ok).toBe(true);
    expect(Object.keys(via.value.providers).sort()).toEqual(Object.keys(exp.providers).sort());
    expect(JSON.stringify(via.value.providers)).toContain('"region":"EMEA"');
    expect(res.summary).toMatch(/EMEA/);
    expect(res.data.OPQ_001).toBeDefined(); // the sample pass re-hydrated the changed handles
    expect(res.report.attempts).toHaveLength(1);
    expect(res.report.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
  });

  it("is per owner: alice's user component reaches alice's refine prompt/ops, never bob's", async () => {
    registerUserWidget("alice", {
      type: "alice_banner",
      canonicalShape: "",
      shape: "",
      goodFor: "alice's own banner",
      defaultSize: { w: 12, h: 2 },
      static: true,
      render: { kind: "declarative", view: { nodes: [] } } as never,
    });
    try {
      const run = async (ownerId: string) => {
        const { fx } = offlinePlanner();
        const inner = transientModel(fx);
        const prompts: string[] = [];
        // A model that uses what it is offered: it appends the banner iff the catalogue names it.
        const model = {
          ...inner,
          refine: async (i: Parameters<typeof inner.refine>[0]) => {
            prompts.push(i.catalogue);
            const r = await inner.refine(i);
            if (!r.ok || !i.catalogue.includes("alice_banner")) return r;
            const banner = {
              id: "alice_banner_node",
              type: "alice_banner",
              title: "Banner",
              role: "what",
              position: { x: 0, y: 40, w: 12, h: 2 },
              priority: "P2",
              config: {},
            };
            return {
              ...r,
              value: {
                ...r.value,
                components: [...r.value.components, banner as (typeof r.value.components)[number]],
              },
            };
          },
        };
        const planner = new GenuiPlanner({
          model,
          invoker: fx,
          scripts: wiringScripts,
          modelId: "offline",
        });
        const { exp, fields, scripts } = await head();
        const res = await planner.reviseDashboard(
          {
            experience: exp,
            request: { text: "no change needed" },
            catalog: catalogFor(ownerId),
            capabilities: capabilitiesFromTools(offlineTools()),
            context: { dashboardId: "dash_1", ownerId, nowIso: NOW, fields, scripts },
          },
          recordingContext()
        );
        const prompt = res.ops[0] as
          | { materialized: { type: string; node?: { type: string } }[] }
          | undefined;
        const types = (prompt?.materialized ?? []).flatMap((o) =>
          o.type === "insertNode" && o.node ? [o.node.type] : []
        );
        return { prompts, res, types };
      };
      const alice = await run("alice");
      expect(alice.prompts.length).toBeGreaterThan(0);
      expect(alice.prompts.every((t) => t.includes("alice_banner"))).toBe(true);
      expect(blockingFindings(alice.res.findings)).toEqual([]);
      expect(alice.types).toContain("alice_banner");
      const bob = await run("bob");
      expect(bob.prompts.length).toBeGreaterThan(0);
      expect(bob.prompts.some((t) => t.includes("alice_banner"))).toBe(false);
      expect(bob.types).not.toContain("alice_banner");
    } finally {
      unregisterUserWidget("alice", "alice_banner");
    }
  });

  it("refuses an unsealed base with a finding, not a throw", async () => {
    const { planner } = offlinePlanner();
    const { exp, fields } = await head();
    const res = await planner.revise(
      {
        experience: { ...exp, versionHash: "" },
        request: { text: "x" },
        catalog: catalogFor("alice"),
        capabilities: [],
        context: { dashboardId: "d", ownerId: "alice", nowIso: NOW, fields, scripts: {} },
      },
      recordingContext()
    );
    expect(res.ops).toEqual([]);
    expect(res.findings.map((f) => f.code)).toContain("unsealed-base");
  });

  it("is ONE decision: a replay serves the same revision without a model or tool call", async () => {
    const { planner, provider } = offlinePlanner();
    const { exp, fields, scripts } = await head();
    const ctx = recordingContext();
    const input = {
      experience: exp,
      request: { text: "filter everything to EMEA" },
      catalog: catalogFor("alice"),
      capabilities: capabilitiesFromTools(offlineTools()),
      context: { dashboardId: "dash_1", ownerId: "alice", nowIso: NOW, fields, scripts },
    };
    const first = await planner.reviseDashboard(input, ctx);
    const calls = provider.calls;
    const second = await planner.reviseDashboard(input, ctx);
    expect(provider.calls).toBe(calls);
    expect(ctx.decisions.size).toBe(1);
    expect(second).toEqual(JSON.parse(JSON.stringify(first)));
  });

  it("reads a QuickJS source the caller did not pass from opts.scripts (the sandbox's store)", async () => {
    const { planner } = offlinePlanner();
    const { exp, fields, scripts } = await head();
    for (const src of Object.values(scripts)) await ensureScript(src);
    const res = await planner.reviseDashboard(
      {
        experience: exp,
        request: { text: "filter everything to EMEA" },
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: { dashboardId: "dash_1", ownerId: "alice", nowIso: NOW, fields, scripts: {} },
      },
      recordingContext()
    );
    expect(blockingFindings(res.findings)).toEqual([]);
    expect(res.ops).toHaveLength(1);
  });

  it("a source neither the caller nor the store has is a finding, and no model is called", async () => {
    const empty = new InMemoryContentStore();
    const { fx, provider } = offlinePlanner();
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: empty,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const res = await planner.reviseDashboard(
      {
        experience: exp,
        request: { text: "filter everything to EMEA" },
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: { dashboardId: "dash_1", ownerId: "alice", nowIso: NOW, fields, scripts: {} },
      },
      recordingContext()
    );
    expect(res.ops).toEqual([]);
    expect(res.findings.map((f) => f.code)).toContain("script-missing");
    expect(provider.calls).toBe(0);
  });

  it("an instruction the model leaves unchanged is one prompt op with nothing materialised, and a warning", async () => {
    const { planner } = offlinePlanner();
    const { exp, fields, scripts } = await head();
    const res = await planner.reviseDashboard(
      {
        experience: exp,
        request: { text: "make it nicer" },
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: { dashboardId: "dash_1", ownerId: "alice", nowIso: NOW, fields, scripts },
      },
      recordingContext()
    );
    expect(res.ops).toHaveLength(1);
    expect((res.ops[0] as { materialized: unknown[] }).materialized).toEqual([]);
    expect(res.findings.map((f) => f.code)).toContain("no-change");
    expect(blockingFindings(res.findings)).toEqual([]);
  });

  it("an invalid context is a finding, not a throw", async () => {
    const { planner } = offlinePlanner();
    const { exp } = await head();
    const res = await planner.revise(
      {
        experience: exp,
        request: { text: "x" },
        catalog: catalogFor("alice"),
        capabilities: [],
        context: { dashboardId: "" },
      },
      recordingContext()
    );
    expect(res.ops).toEqual([]);
    expect(res.findings.map((f) => f.code)).toContain("context-invalid");
    expect(res.report.attempts.length).toBeGreaterThan(0);
  });
});

describe("GenuiPlanner.revise — drift repair", () => {
  it("is per owner: a widget type only alice's catalogue knows is refused for bob before any model call, repaired for alice", async () => {
    registerUserWidget("alice", {
      type: "alice_status_widget",
      canonicalShape: "status",
      shape: 'a CanonicalDataShape with "type": "status"',
      goodFor: "alice's own status widget",
      defaultSize: { w: 4, h: 2 },
    });
    try {
      const provider = scriptedRepair(() => STATUS_SCRIPT);
      const { fx } = offlinePlanner(provider);
      const planner = new GenuiPlanner({
        model: transientModel(fx),
        invoker: fx,
        scripts: wiringScripts,
        modelId: "offline",
      });
      const { exp: base, fields } = await head();
      const handle = handleOf(base, "stock_status");
      // Retype the SAME node to alice's own widget — only her catalogue can resolve it.
      const exp = withNodeType(base, "stock_status", "alice_status_widget");
      const d = outputDrift(exp, handle, DOMAIN_TOOL_RAW["inventory.levels"]);
      const runFor = (ownerId: string) =>
        planner.reviseDashboard(
          {
            experience: exp,
            request: driftRequest(exp, [d]),
            catalog: catalogFor(ownerId),
            capabilities: driftCapabilities(capabilitiesFromTools(offlineTools()), exp, [d]),
            context: {
              drift: driftContext([d]),
              caller: { dashboardId: "dash_1", ownerId, nowIso: NOW, fields },
            },
            observed: observedSamples([d]),
          },
          recordingContext()
        );
      const bob = await runFor("bob");
      expect(provider.tools).toEqual([]); // bob's catalogue never even names the widget's kind
      expect(bob.ops).toEqual([]);
      expect(bob.findings.map((f) => f.code)).toContain("repair-unsupported");
      const alice = await runFor("alice");
      expect(provider.tools).toEqual(["inventory.levels"]); // alice's own repair proceeds normally
      expect(blockingFindings(alice.findings)).toEqual([]);
      expect(alice.ops).toHaveLength(1);
    } finally {
      unregisterUserWidget("alice", "alice_status_widget");
    }
  });

  it("repairs a DEPENDENT widget from the sample of its TERMINAL step, the script put before it is proved", async () => {
    const provider = scriptedRepair(() => STATUS_SCRIPT);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const handle = handleOf(exp, "stock_status");
    // stock_status depends on top_products: two steps, sales.top_products first.
    expect(exp.providers[handle]!.executionGraph.length).toBeGreaterThan(1);
    const raw = DOMAIN_TOOL_RAW["inventory.levels"];
    const res = await planner.reviseDashboard(
      repairInput(exp, fields, [outputDrift(exp, handle, raw)]),
      recordingContext()
    );
    expect(provider.tools).toEqual(["inventory.levels"]); // never the first step's tool
    expect(blockingFindings(res.findings)).toEqual([]);
    expect(res.ops).toHaveLength(1);
    const prompt = res.ops[0] as {
      type: string;
      scopeNodeIds?: string[];
      materialized: {
        type: string;
        handle: string;
        spec: { reshaping: { engine: string; scriptRef: string } };
      }[];
    };
    expect(prompt.type).toBe("prompt");
    expect(prompt.scopeNodeIds).toContain("stock_status");
    expect(prompt.materialized).toHaveLength(1);
    const [remap] = prompt.materialized;
    expect(remap.type).toBe("remapProvider");
    expect(remap.handle).toBe(handle);
    expect(remap.spec.reshaping.engine).toBe("QuickJS");
    expect(res.scripts[remap.spec.reshaping.scriptRef]).toBe(STATUS_SCRIPT);
    const stored = await wiringScripts.get({ __loomContent: remap.spec.reshaping.scriptRef });
    expect(new TextDecoder().decode(stored!)).toBe(STATUS_SCRIPT);
    expect(res.data[handle]).toMatchObject({ type: "status", level: "ok" });
    const via = replay(exp, res.ops);
    expect(via.ok).toBe(true);
    if (!via.ok) return;
    expect(validateExperience(via.value, catalogFor("alice"), "web").ok).toBe(true);
    expect(via.value.providers[handle]!.executionGraph).toEqual(
      exp.providers[handle]!.executionGraph
    );
  });

  it("a script whose output misses the widget's shape is retried, then reported; nothing is materialised", async () => {
    const provider = scriptedRepair(() => '(() => ({ type: "metric", value: 1 }))()');
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const handle = handleOf(exp, "stock_status");
    const res = await planner.reviseDashboard(
      repairInput(exp, fields, [outputDrift(exp, handle, DOMAIN_TOOL_RAW["inventory.levels"])]),
      recordingContext()
    );
    expect(provider.tools).toHaveLength(2);
    expect(res.ops).toEqual([]);
    expect(res.findings.map((f) => f.code)).toContain("repair-failed");
    expect(res.report.attempts).toHaveLength(2);
  });

  it("a sandbox crash's message is fenced on the retry, never folded into the plain instruction (ADR 0085)", async () => {
    // The script's OWN thrown message echoes the sample it crashed on — exactly what a
    // reshape script can do (it runs against the real raw sample), and exactly what must
    // never reach the model as plain interpolated text.
    const CRASH_MARKER = "sh-crash-marker-9f2";
    let call = 0;
    const provider = scriptedRepair(() => {
      call += 1;
      return call === 1
        ? `(() => { throw new Error("${CRASH_MARKER} " + JSON.stringify(input)); })()`
        : STATUS_SCRIPT;
    });
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const handle = handleOf(exp, "stock_status");
    const raw = { items: [item("crash-item-marker")] };
    const res = await planner.reviseDashboard(
      repairInput(exp, fields, [outputDrift(exp, handle, raw)]),
      recordingContext()
    );
    expect(provider.requests).toHaveLength(2); // the crash, then the retry that succeeds
    expect(blockingFindings(res.findings)).toEqual([]);
    expect(res.ops).toHaveLength(1);

    const retryReq = provider.requests[1];
    const fenced = retryReq.messages.filter(
      (m) => typeof m.content === "string" && m.content.includes("<untrusted-input")
    );
    const fencedText = fenced.map((m) => String(m.content)).join("\n");
    expect(fencedText).toContain(CRASH_MARKER);
    expect(fencedText).toContain("crash-item-marker");
    const instructionText = retryReq.messages
      .filter((m) => !fenced.includes(m))
      .map((m) => String(m.content))
      .join("\n");
    expect(instructionText).not.toContain(CRASH_MARKER);
    expect(instructionText).not.toContain("crash-item-marker");
    // The safe, fixed-vocabulary placeholder IS what reaches the instruction.
    expect(instructionText).toContain(
      "script crashed in the sandbox; see the flagged detail above for why"
    );
  });

  it.each([["CapabilityDeniedError"], ["ExecutionCancelledError"]])(
    "a %s from the sandbox proof rejects the repair and records no decision (control plane, not a script crash)",
    async (name) => {
      const provider = scriptedRepair(() => STATUS_SCRIPT);
      const { fx } = offlinePlanner(provider);
      failSandbox(fx, () => namedError(name));
      const planner = new GenuiPlanner({
        model: transientModel(fx),
        invoker: fx,
        scripts: wiringScripts,
        modelId: "offline",
      });
      const { exp, fields } = await head();
      const handle = handleOf(exp, "stock_status");
      const ctx = recordingContext();
      const drift = [outputDrift(exp, handle, DOMAIN_TOOL_RAW["inventory.levels"])];
      const input = repairInput(exp, fields, drift);
      await expect(planner.reviseDashboard(input, ctx)).rejects.toMatchObject({ name });
      expect(ctx.decisions.size).toBe(0);
      // no retry: one model call, not maxAttempts
      expect(provider.tools).toHaveLength(1);
      // reviseForDrift hands the same input through the same decider
      const ctx2 = recordingContext();
      await expect(
        reviseForDrift(
          planner,
          {
            experience: exp,
            drift,
            catalog: input.catalog,
            capabilities: capabilitiesFromTools(offlineTools()),
            context: input.context.caller,
          },
          ctx2
        )
      ).rejects.toMatchObject({ name });
      expect(ctx2.decisions.size).toBe(0);
    }
  );

  it("a partial repair ships the repaired handle; the unrepaired one is a warning, not a block", async () => {
    // Both drifted handles end in inventory.levels; the scripted model answers a status script
    // for both — right for stock_status (status), wrong for low_stock (a table).
    const provider = scriptedRepair(() => STATUS_SCRIPT);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const good = handleOf(exp, "stock_status");
    const bad = handleOf(exp, "low_stock");
    const raw = DOMAIN_TOOL_RAW["inventory.levels"];
    const res = await planner.reviseDashboard(
      repairInput(exp, fields, [outputDrift(exp, good, raw), outputDrift(exp, bad, raw)]),
      recordingContext()
    );
    expect(blockingFindings(res.findings)).toEqual([]);
    const prompt = res.ops[0] as { materialized: { handle: string }[] };
    expect(prompt.materialized.map((o) => o.handle)).toEqual([good]);
    expect(res.findings).toContainEqual(
      expect.objectContaining({ code: "repair-failed", severity: "warn", nodeId: "low_stock" })
    );
    expect(replay(exp, res.ops).ok).toBe(true);
  });

  it("repairs a handle ONLY from its own record's sample: a sibling on the same tool without one is not repaired", async () => {
    const provider = scriptedRepair(byContract);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const a = handleOf(exp, "stock_status");
    const b = handleOf(exp, "low_stock"); // same terminal tool (inventory.levels), different args
    const { observedSample: _s, ...unsampledB } = outputDrift(exp, b, null);
    const res = await planner.reviseDashboard(
      repairInput(exp, fields, [outputDrift(exp, a, { items: [item("A-1")] }), unsampledB]),
      recordingContext()
    );
    expect(provider.tools).toEqual(["inventory.levels"]); // one model call: A's
    const prompt = res.ops[0] as { materialized: { handle: string }[] };
    expect(prompt.materialized.map((o) => o.handle)).toEqual([a]);
    expect(res.data[a]).toMatchObject({ headline: "1 position(s)" });
    expect(res.data[b]).toBeUndefined();
    expect(res.findings).toContainEqual(
      expect.objectContaining({ code: "repair-unsampled", severity: "warn", nodeId: "low_stock" })
    );
    expect(res.summary).toMatch(/1 of 2/);
    expect(res.summary).toContain(b);
  });

  it("disagreeing samples on one tool: each handle is repaired and proven against its OWN sample", async () => {
    const provider = scriptedRepair(byContract);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const a = handleOf(exp, "stock_status");
    const b = handleOf(exp, "low_stock");
    const res = await planner.reviseDashboard(
      repairInput(exp, fields, [
        outputDrift(exp, a, { items: [item("A-1")] }),
        outputDrift(exp, b, { items: [item("B-1"), item("B-2"), item("B-3")] }),
      ]),
      recordingContext()
    );
    expect(blockingFindings(res.findings)).toEqual([]);
    const prompt = res.ops[0] as { materialized: { handle: string }[] };
    expect(prompt.materialized.map((o) => o.handle).sort()).toEqual([a, b].sort());
    expect(res.data[a]).toMatchObject({ type: "status", headline: "1 position(s)" });
    expect(res.data[b]).toMatchObject({
      type: "table",
      rows: [
        ["B-1", 1],
        ["B-2", 1],
        ["B-3", 1],
      ],
    });
    const sent = provider.requests.map((r) =>
      r.messages.map((m) => String(unwrapTainted(m.content))).join("\n")
    );
    expect(sent.some((u) => u.includes("A-1") && !u.includes("B-1"))).toBe(true);
    expect(sent.some((u) => u.includes("B-1") && !u.includes("A-1"))).toBe(true);
    expect(res.summary).toMatch(/2 of 2/);
  });

  it("the decision id keys on WHICH handles have an observed sample: a later report with one is not replayed from an earlier report without one", async () => {
    const provider = scriptedRepair(byContract);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const handle = handleOf(exp, "stock_status");
    const raw = { items: [item("A-1")] };
    // Same stepId/expected/observed either way (driftRequest/driftContext never carry the
    // sample itself), so `request`, `context` and the capability KEYS are byte-identical
    // between the two calls below — only `ReviseInput.observed` differs.
    const { observedSample: _s, ...unsampled } = outputDrift(exp, handle, raw);
    const sampled = outputDrift(exp, handle, raw);
    const ctx = recordingContext();
    const first = await planner.reviseDashboard(repairInput(exp, fields, [unsampled]), ctx);
    expect(first.ops).toEqual([]);
    expect(first.findings.map((f) => f.code)).toContain("repair-unsampled");
    const second = await planner.reviseDashboard(repairInput(exp, fields, [sampled]), ctx);
    expect(provider.tools).toEqual(["inventory.levels"]); // the model WAS called for the 2nd report
    expect(second.ops).toHaveLength(1);
    expect(blockingFindings(second.findings)).toEqual([]);
  });

  it("an old script neither the caller nor the store has refuses the repair before any model call", async () => {
    const provider = scriptedRepair(byContract);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: new InMemoryContentStore(),
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const a = handleOf(exp, "stock_status"); // reshaped by a QuickJS script
    const res = await planner.reviseDashboard(
      repairInput(exp, fields, [outputDrift(exp, a, DOMAIN_TOOL_RAW["inventory.levels"])]),
      recordingContext()
    );
    expect(provider.tools).toEqual([]);
    expect(res.ops).toEqual([]);
    expect(res.findings.map((f) => f.code)).toContain("script-missing");
  });

  it("a sample passed in the caller's context (the retired interim channel) is not a sample", async () => {
    const provider = scriptedRepair(() => STATUS_SCRIPT);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const handle = handleOf(exp, "stock_status");
    const d = outputDrift(exp, handle, DOMAIN_TOOL_RAW["inventory.levels"]);
    const { observed: _o, ...input } = repairInput(exp, fields, [d]);
    const res = await planner.reviseDashboard(
      {
        ...input,
        context: {
          ...input.context,
          caller: { ...input.context.caller, observedSamples: { [handle]: d.observedSample } },
        },
      },
      recordingContext()
    );
    expect(provider.tools).toEqual([]);
    expect(res.ops).toEqual([]);
    expect(res.findings.map((f) => f.code)).toContain("repair-unsampled");
  });

  it("the drift record's stepId names the drifted step: one absent from the graph is reported, not recomputed", async () => {
    const provider = scriptedRepair(() => STATUS_SCRIPT);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const handle = handleOf(exp, "stock_status");
    const d = {
      ...outputDrift(exp, handle, DOMAIN_TOOL_RAW["inventory.levels"]),
      stepId: "no-such-step",
    };
    const res = await planner.reviseDashboard(repairInput(exp, fields, [d]), recordingContext());
    expect(provider.tools).toEqual([]);
    expect(res.ops).toEqual([]);
    expect(res.findings.map((f) => f.code)).toContain("repair-unsampled");
  });

  it("one handle whose drift records name DIFFERENT stepIds is reported as repair-unsampled, no model call", async () => {
    const provider = scriptedRepair(() => STATUS_SCRIPT);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const handle = handleOf(exp, "stock_status");
    const raw = DOMAIN_TOOL_RAW["inventory.levels"];
    // Same handle, same (agreeing) sample, but the two records name DIFFERENT steps — an
    // impossible drift-report, so the terminal step cannot be resolved even though a sample
    // exists: not guessed, reported.
    const a = outputDrift(exp, handle, raw);
    const b = { ...outputDrift(exp, handle, raw), stepId: "some-other-step" };
    const res = await planner.reviseDashboard(repairInput(exp, fields, [a, b]), recordingContext());
    expect(provider.tools).toEqual([]);
    expect(res.ops).toEqual([]);
    expect(res.findings.map((f) => f.code)).toContain("repair-unsampled");
  });

  it("a record without a stepId falls back to the provider's single terminal step", async () => {
    const provider = scriptedRepair(() => STATUS_SCRIPT);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const handle = handleOf(exp, "stock_status");
    const { stepId: _id, ...noStep } = outputDrift(
      exp,
      handle,
      DOMAIN_TOOL_RAW["inventory.levels"]
    );
    const res = await planner.reviseDashboard(
      repairInput(exp, fields, [noStep]),
      recordingContext()
    );
    expect(provider.tools).toEqual(["inventory.levels"]);
    expect(blockingFindings(res.findings)).toEqual([]);
    expect(res.ops).toHaveLength(1);
  });

  it("a drifted handle with no raw sample is reported without a model call", async () => {
    const provider = scriptedRepair(() => STATUS_SCRIPT);
    const { fx } = offlinePlanner(provider);
    const planner = new GenuiPlanner({
      model: transientModel(fx),
      invoker: fx,
      scripts: wiringScripts,
      modelId: "offline",
    });
    const { exp, fields } = await head();
    const handle = handleOf(exp, "stock_status");
    const { observedSample: _s, ...unsampled } = outputDrift(exp, handle, null);
    const res = await planner.reviseDashboard(
      repairInput(exp, fields, [unsampled]),
      recordingContext()
    );
    expect(provider.tools).toEqual([]);
    expect(res.ops).toEqual([]);
    expect(res.findings.map((f) => f.code)).toContain("repair-unsampled");
  });
});
