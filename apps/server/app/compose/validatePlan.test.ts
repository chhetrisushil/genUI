import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { loadCorpus } from "../llm/corpus";
import type { ToolInfo } from "../wiring";
import type { PlanExecutor } from "./executor";
import { generatePlanSchema } from "./validate";
import { validatePlan } from "./validatePlan";

// ── The cheap static gate ────────────────────────────────────────────────────
// validatePlan runs a pure, tool-free pass over the plan before it spends a
// single MCP call, and returns early when that pass finds anything. This suite
// covers exactly that pass, which is why it needs no executor: the one passed
// here throws, and is not touched on any path the static gate reaches, and a plan that got past it would be
// exercising the live-tool machinery instead.
//
// Everything is driven off the golden corpus, so a recorded plan cannot be added
// with a `staticGate` claim that nothing checks.

const corpus = loadCorpus(path.resolve(__dirname, "../../test/corpus/plans"));
const schema = generatePlanSchema();

const TOOLS: ToolInfo[] = [
  "sales.revenue_timeseries",
  "sales.summary",
  "sales.top_products",
  "sales.revenue_by_region",
  "inventory.levels",
  "inventory.timeseries",
  "products.list",
  "regions.list",
  "sales.forecast",
].map((name) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {} },
  schemaHash: `sha-${name}`,
}));

// Never called on the static-gate path — see the note above. A plan that gets
// past the gate reaches it and rejects, which is what "lets past" asserts.
const pastTheGate = (): never => {
  throw new Error("static-gate suite: no tool executor");
};
const exec: PlanExecutor = {
  mcpMany: async () => pastTheGate(),
  sandboxMany: async () => pastTheGate(),
  sandboxOne: async () => pastTheGate(),
};

const gate = (plan: unknown) =>
  validatePlan(
    exec,
    schema.parse(plan),
    TOOLS,
    "bp_test",
    "Test",
    "u_test",
    "2026-01-15T12:00:00.000Z",
    "@a0"
  );

describe("validatePlan static gate", () => {
  const gated = corpus.filter((e) => e.staticGate);

  it("has corpus entries claiming static-gate coverage", () => {
    expect(gated.length).toBeGreaterThan(0);
  });

  it.each(gated)("rejects $name before calling any tool", async (entry) => {
    const { failures, data } = await gate(entry.plan);
    expect(failures.length, entry.note).toBeGreaterThan(0);
    // The early return is the whole point: it must not have run anything.
    expect(data).toEqual({});
  });

  // The other half of the claim. A `repairable` plan that is NOT marked for the
  // static gate has to get PAST it — that is what makes the later, expensive
  // gates load-bearing rather than redundant.
  it.each(corpus.filter((e) => e.label === "repairable" && !e.staticGate))(
    "lets $name past the static gate",
    async (entry) => {
      // Reaching a tool call means the static pass found nothing, which is what
      // is under test; the call lands in the throwing executor above — asserted by
      // its message, so an unrelated crash before the tool call cannot pass.
      await expect(gate(entry.plan)).rejects.toThrow("no tool executor");
    }
  );

  it("names a hallucinated tool in its failure message", async () => {
    const entry = corpus.find((e) => e.name === "unknown-tool");
    const { failures } = await gate(entry?.plan);
    expect(failures.join("\n")).toContain("sales.churn_rate");
  });

  // These strings are appended to the retry prompt, so they are instructions to
  // the model, not just diagnostics. "unknown component" would send it looking
  // for a typo when the id is right there in the plan and merely static.
  it("tells a dependency on a static widget apart from a dangling one", async () => {
    const onStatic = await gate(corpus.find((e) => e.name === "depends-on-static")?.plan);
    expect(onStatic.failures.join("\n")).toMatch(/static widget and produces no data/);
    expect(onStatic.failures.join("\n")).not.toMatch(/unknown component/);

    const dangling = await gate(corpus.find((e) => e.name === "dangling-dependency")?.plan);
    expect(dangling.failures.join("\n")).toMatch(/unknown component "best_sellers"/);
  });

  // The strings are a PROMPT (appended to the retry request) and the diagnostics
  // are a METRIC. Keeping them parallel is what lets the wording change for the
  // model's benefit without silently reclassifying anything downstream.
  it("classifies every failure it reports, one for one", async () => {
    for (const entry of gated) {
      const { failures, diagnostics } = await gate(entry.plan);
      expect(diagnostics.length, entry.name).toBe(failures.length);
    }
  });

  it("names the kind for each static-gate failure", async () => {
    const hallucinated = await gate(corpus.find((e) => e.name === "unknown-tool")?.plan);
    expect(hallucinated.diagnostics.map((d) => d.kind)).toEqual(["unknownTool"]);

    const onStatic = await gate(corpus.find((e) => e.name === "depends-on-static")?.plan);
    expect(onStatic.diagnostics).toEqual([
      { kind: "dependsOnStatic", componentId: "callout_stock" },
    ]);

    const dangling = await gate(corpus.find((e) => e.name === "dangling-dependency")?.plan);
    expect(dangling.diagnostics.map((d) => d.kind)).toEqual(["unknownDependency"]);
  });

  it("reports every failure in one pass, not just the first", async () => {
    const { failures } = await gate({
      title: "Broken",
      summary: "Two independent mistakes.",
      components: [
        {
          id: "a",
          type: "metric_card",
          title: "A",
          role: "what",
          position: { x: 0, y: 0, w: 4, h: 2 },
          priority: "P0",
          config: {},
          dataPlan: { tool: "sales.nope", params: {}, dependsOn: [] },
        },
        {
          id: "b",
          type: "metric_card",
          title: "B",
          role: "what",
          position: { x: 4, y: 0, w: 4, h: 2 },
          priority: "P0",
          config: {},
          dataPlan: { tool: "sales.summary", params: {}, dependsOn: ["ghost"] },
        },
      ],
    });
    // One retry costs a full generation, so it has to carry everything wrong.
    expect(failures.length).toBe(2);
  });
});
