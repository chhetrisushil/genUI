import { registerSandboxEval } from "@loom/plugin-sandbox";
import { describe, expect, it } from "vitest";
import { buildHarness, fakeMcpInvoke, runFlow } from "../../../test/loomHarness";
import type { ManifestNode } from "../../compose/manifest";
import { OUTPUT_CEILING_MESSAGE, SANDBOX_LIMITS, scripts } from "../../wiring";
import { HydrateBlueprintFlow } from "./flow";
import type { HydrateOutput } from "./flow";

// Integration test for the LLM-free hydrate interpreter, driven through loom's
// real in-memory orchestration: manifest DAG → mcp.invoke (faked) → built-in
// reshape → canonical-shape gate. Exercises the fetch→reshape→gate path and drift
// reporting without a DB, a live model, or the sandbox (built-in reshapers only).

// Raw shape sales.summary returns (cents, snake_case — backend-native, as the
// real tool does); the built-in reshaper turns it into a canonical metric.
const SUMMARY_RAW = {
  gross_cents: 4_200_000,
  orders: 12_432,
  aov_cents: 33_787,
  delta_pct_vs_prev: -14.9,
};

function node(over: Partial<ManifestNode> & Pick<ManifestNode, "id">): ManifestNode {
  return {
    componentId: `c_${over.id}`,
    componentType: "metric_card",
    outputHandle: `OPQ_${over.id}`,
    tool: "sales.summary",
    params: { from: "$now-30d", to: "$now" },
    dependsOn: [],
    expectedSchemaHash: "hash-ignored-by-fake",
    reshape: {},
    priority: "P0",
    ...over,
  };
}

function harness() {
  return buildHarness({
    flows: [HydrateBlueprintFlow],
    registerEffects: fakeMcpInvoke({ "sales.summary": SUMMARY_RAW }),
  });
}

const INPUT = (nodes: ManifestNode[]) => ({
  userId: "alice",
  nowIso: "2026-01-15T00:00:00.000Z",
  nodes,
});

describe("hydrate-blueprint — LLM-free interpreter", () => {
  it("fetches, reshapes (built-in), and gates a node to a canonical metric", async () => {
    const { output } = await runFlow<HydrateOutput>(
      harness(),
      HydrateBlueprintFlow,
      INPUT([node({ id: "n1" })])
    );

    expect(output.inputDrift).toEqual([]);
    expect(output.reshapeDrift).toEqual([]);
    expect(output.results).toHaveLength(1);
    const r = output.results[0];
    expect(r.status).toBe("SUCCESS");
    expect(r.handle).toBe("OPQ_n1");
    expect(r.data).toEqual({
      type: "metric",
      value: 42_000, // gross_cents / 100
      unit: "USD",
      label: "Gross revenue",
      deltaPct: -14.9,
    });
  });

  it("reports reshapeDrift when no built-in reshaper fits (tool → componentType)", async () => {
    // sales.summary has no built-in mapping to a data_table → drift candidate.
    const { output } = await runFlow<HydrateOutput>(
      harness(),
      HydrateBlueprintFlow,
      INPUT([node({ id: "bad", componentType: "data_table" })])
    );

    expect(output.results.some((r) => r.status === "SUCCESS")).toBe(false);
    expect(output.reshapeDrift).toHaveLength(1);
    expect(output.reshapeDrift[0].nodeId).toBe("bad");
    expect(output.reshapeDrift[0].rawSample).toEqual(SUMMARY_RAW);
  });

  it("reports an output-ceiling overrun as a node ERROR, never as drift", async () => {
    // The repair agent is never told about the ceiling, so routing this to drift
    // would re-author the same correct script — an LLM round-trip per dashboard
    // open that lands right back here. A ceiling is a ceiling; say so.
    const tightHarness = buildHarness({
      flows: [HydrateBlueprintFlow],
      registerEffects: (fx) => {
        fakeMcpInvoke({ "sales.summary": SUMMARY_RAW })(fx);
        registerSandboxEval(fx, scripts, { limits: { ...SANDBOX_LIMITS, maxOutputBytes: 512 } });
      },
    });
    // A correct script whose result is simply larger than the cap.
    const fat = `(() => ({ type: "table", columns: ["a"], rows: Array.from({ length: 400 }, (_, i) => ["row-" + i]) }))()`;

    const { output } = await runFlow<HydrateOutput>(
      tightHarness,
      HydrateBlueprintFlow,
      INPUT([node({ id: "big", componentType: "data_table", reshape: { script: fat } })])
    );

    expect(output.reshapeDrift).toEqual([]);
    const r = output.results.find((x) => x.nodeId === "big");
    expect(r?.status).toBe("ERROR");
    expect(r?.error).toBe(OUTPUT_CEILING_MESSAGE);
  });

  it("costs ONE widget when a script crashes with an ordinary JS error", async () => {
    // The regression this exists for. A reshape script is LLM-authored, so a
    // ReferenceError is an expected failure mode — and the sandbox reports it as a
    // plain, UNTYPED Error (ADR 0064). The old `instanceof TypedFailure` guard
    // re-threw that and failed the whole durable execution, so one bad script took
    // every other widget's data with it and replay reproduced the outcome.
    const sandboxHarness = buildHarness({
      flows: [HydrateBlueprintFlow],
      registerEffects: (fx) => {
        fakeMcpInvoke({ "sales.summary": SUMMARY_RAW })(fx);
        registerSandboxEval(fx, scripts, { limits: SANDBOX_LIMITS });
      },
    });
    const broken = "(() => nope.missing)()"; // ReferenceError inside the VM

    const { output } = await runFlow<HydrateOutput>(
      sandboxHarness,
      HydrateBlueprintFlow,
      INPUT([
        node({ id: "ok" }), // built-in reshaper, must survive its neighbour
        node({ id: "boom", reshape: { script: broken } }),
      ])
    );

    // The healthy widget still has its data — the point of the fix.
    const ok = output.results.find((r) => r.nodeId === "ok");
    expect(ok?.status).toBe("SUCCESS");
    expect(ok?.data).toMatchObject({ type: "metric" });

    // The broken one degrades to drift, so repair can rewrite the script.
    expect(output.reshapeDrift.map((d) => d.nodeId)).toEqual(["boom"]);
    expect(output.reshapeDrift[0].error).toMatch(/nope/);
    expect(output.reshapeDrift[0].oldScript).toBe(broken);
  });

  it("still routes the OTHER limitExceeded kinds to drift-repair", async () => {
    // The discrimination is on `kind`, not on `limitExceeded` broadly. A script
    // burning CPU is doing too much work and an LLM can plausibly rewrite it
    // cheaper — that is a legitimate repair, and must keep reaching the agent.
    const cpuBound = buildHarness({
      flows: [HydrateBlueprintFlow],
      registerEffects: (fx) => {
        fakeMcpInvoke({ "sales.summary": SUMMARY_RAW })(fx);
        registerSandboxEval(fx, scripts, { limits: { ...SANDBOX_LIMITS, interruptBudget: 200 } });
      },
    });
    const spin = "(() => { let n = 0; while (true) { n++; } })()";

    const { output } = await runFlow<HydrateOutput>(
      cpuBound,
      HydrateBlueprintFlow,
      INPUT([node({ id: "spin", reshape: { script: spin } })])
    );

    expect(output.reshapeDrift.map((d) => d.nodeId)).toEqual(["spin"]);
    expect(output.reshapeDrift[0].error).toContain("limitExceeded");
    expect(output.results.find((x) => x.nodeId === "spin")).toBeUndefined();
  });

  it("hydrates independent nodes and surfaces one drift alongside one success", async () => {
    const { output } = await runFlow<HydrateOutput>(
      harness(),
      HydrateBlueprintFlow,
      INPUT([node({ id: "ok" }), node({ id: "bad", componentType: "data_table" })])
    );
    expect(output.results.filter((r) => r.status === "SUCCESS").map((r) => r.nodeId)).toEqual([
      "ok",
    ]);
    expect(output.reshapeDrift.map((d) => d.nodeId)).toEqual(["bad"]);
  });

  it("is deterministic: identical input → byte-identical output across runs", async () => {
    const input = INPUT([node({ id: "n1" }), node({ id: "bad", componentType: "data_table" })]);
    const a = await runFlow<HydrateOutput>(harness(), HydrateBlueprintFlow, input);
    const b = await runFlow<HydrateOutput>(harness(), HydrateBlueprintFlow, input);
    expect(JSON.stringify(b.output)).toEqual(JSON.stringify(a.output));
  });
});
