import { type SemanticCatalog, defineSemanticCatalog } from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import {
  type RendererCoverage,
  checkExperienceBindingCompleteness,
  checkExperienceCostLatency,
  checkExperiencePinFreshness,
  checkExperienceRbacFeasibility,
  checkExperienceSchemaDag,
  checkExperienceSensitiveExposure,
  checkRendererCoverage,
  runExperienceChecks,
} from "./experience-governance.js";
import { cont, experience, prov, sem, step, text } from "./experience.test-support.js";
import { type RegistrySnapshot, canonicalReportString, verdictOf } from "./governance.js";

// The governance.test.ts suite, case for case, over `Experience`. The vocabulary-floor cases
// became renderer-coverage cases (U7).

const catalog: SemanticCatalog = defineSemanticCatalog({
  id: "test",
  entries: [
    {
      name: "Metric",
      version: "1.0.0",
      props: [],
      binding: "optional",
      surfaces: { web: { kind: "MetricCard" } },
    },
    {
      name: "Chart",
      version: "1.0.0",
      props: [],
      binding: "optional",
      surfaces: { web: { kind: "BarChart" } },
    },
    { name: "Native", version: "1.0.0", props: [], binding: "optional", surfaces: {} },
  ],
});
const COVERAGE: RendererCoverage = { catalog, kinds: new Set(["MetricCard", "BarChart"]) };
const REGISTRY: RegistrySnapshot = { tools: [{ name: "get_sales", schemaHash: "h_sales" }] };

const one = (nodeOver: Parameters<typeof sem>[2] = { handle: "OPQ_1" }) =>
  cont("root", "U", [sem("a", "G", nodeOver)]);

describe("schema-dag integrity", () => {
  it("passes a consistent experience", () => {
    expect(checkExperienceSchemaDag(experience()).status).toBe("pass");
  });
  it("fails on a dangling handle", () => {
    expect(checkExperienceSchemaDag(experience({ providers: {} })).status).toBe("fail");
  });
  it("fails on a provider stored under a different handle", () => {
    const e = experience({ providers: { OPQ_1: prov("OTHER") } });
    expect(checkExperienceSchemaDag(e).status).toBe("fail");
  });
  it("fails on a cyclic execution graph", () => {
    const graph = [step("x", "t", "h", ["y"]), step("y", "t", "h", ["x"])];
    const r = checkExperienceSchemaDag(experience({ providers: { OPQ_1: prov("OPQ_1", graph) } }));
    expect(r.status).toBe("fail");
    expect(r.detail).toMatch(/cycle|never run/i);
  });
  it("fails on an unresolvable dependsOn (hydration tolerates it, the gate never did)", () => {
    const graph = [step("x", "t", "h", ["ghost"])];
    expect(
      checkExperienceSchemaDag(experience({ providers: { OPQ_1: prov("OPQ_1", graph) } })).status
    ).toBe("fail");
  });
  it("fails on a duplicated step id", () => {
    const graph = [step("x"), step("x")];
    expect(
      checkExperienceSchemaDag(experience({ providers: { OPQ_1: prov("OPQ_1", graph) } })).status
    ).toBe("fail");
  });
  it("only WARNS on a template naming a step that is not earlier (the old gate had no such rule)", () => {
    const graph = [step("x", "t", "h", [], { q: "{{steps.ghost.output}}" })];
    const r = checkExperienceSchemaDag(experience({ providers: { OPQ_1: prov("OPQ_1", graph) } }));
    expect(r.status).toBe("warn");
  });
  it("a finding and a warning together fail", () => {
    const graph = [step("x", "t", "h", ["ghost"], { q: "{{steps.ghost.output}}" })];
    const r = checkExperienceSchemaDag(experience({ providers: { OPQ_1: prov("OPQ_1", graph) } }));
    expect(r.status).toBe("fail");
  });
});

describe("binding completeness", () => {
  it("passes when every node is bound and every provider referenced", () => {
    const r = checkExperienceBindingCompleteness(experience());
    expect(r.status).toBe("pass");
    expect(r.detail).toBe("Every widget is bound and every provider is referenced.");
  });
  it("warns on unbound nodes and orphan providers", () => {
    const r = checkExperienceBindingCompleteness(
      experience({ root: one({}), providers: { OPQ_1: prov("OPQ_1") } })
    );
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("no data binding");
    expect(r.detail).toContain("orphan");
  });
  it("counts a projection-bound node as bound", () => {
    const node = {
      ...sem("a", "G"),
      projection: { id: "p", path: "x", version: "1" },
    };
    const r = checkExperienceBindingCompleteness(
      experience({ root: cont("root", "U", [node]), providers: {} })
    );
    expect(r.status).toBe("pass");
  });
});

describe("pin freshness", () => {
  const withGraph = (hash: string, tool = "get_sales") =>
    experience({ providers: { OPQ_1: prov("OPQ_1", [step("s", tool, hash)]) } });
  it("passes when pins match the registry", () => {
    expect(checkExperiencePinFreshness(withGraph("h_sales"), REGISTRY).status).toBe("pass");
  });
  it("passes when there is nothing pinned", () => {
    const r = checkExperiencePinFreshness(experience(), REGISTRY);
    expect(r).toMatchObject({ status: "pass", detail: "No pinned tools in this blueprint." });
  });
  it("fails on a drifted schema hash", () => {
    const r = checkExperiencePinFreshness(withGraph("h_OLD"), REGISTRY);
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("drifted");
  });
  it("fails on a removed tool", () => {
    expect(checkExperiencePinFreshness(withGraph("h", "gone"), REGISTRY).status).toBe("fail");
  });
  it("does not check a non-MCP step against the MCP registry", () => {
    const eff = { ...step("s", "some.effect", "pin"), kind: "effect" };
    const e = experience({ providers: { OPQ_1: prov("OPQ_1", [eff]) } });
    expect(checkExperiencePinFreshness(e, REGISTRY).detail).toBe(
      "No pinned tools in this blueprint. 1 non-MCP step(s) not checked (pin/rbac cover MCP tools only)."
    );
  });
  it("says so on a pass that covered only part of the graph", () => {
    const eff = { ...step("e", "some.effect", "pin"), kind: "effect" };
    const e = experience({ providers: { OPQ_1: prov("OPQ_1", [step("s"), eff]) } });
    expect(checkExperiencePinFreshness(e, REGISTRY).detail).toBe(
      "1 tool pin(s) match the registry. 1 non-MCP step(s) not checked (pin/rbac cover MCP tools only)."
    );
  });
});

describe("rbac feasibility", () => {
  const e = experience({ providers: { OPQ_1: prov("OPQ_1", [step("s")]) } });
  it("fails when a referenced tool is invisible to the least-privilege principal", () => {
    const reg: RegistrySnapshot = { ...REGISTRY, leastPrivilegeToolNames: [] };
    expect(checkExperienceRbacFeasibility(e, reg).status).toBe("fail");
  });
  it("passes when the least-privilege principal can see the tool", () => {
    const reg: RegistrySnapshot = { ...REGISTRY, leastPrivilegeToolNames: ["get_sales"] };
    expect(checkExperienceRbacFeasibility(e, reg).status).toBe("pass");
  });
  it("does not check a non-MCP step, and says so on the pass", () => {
    const eff = { ...step("e", "some.effect", "pin"), kind: "effect" };
    const mixed = experience({ providers: { OPQ_1: prov("OPQ_1", [step("s"), eff]) } });
    const reg: RegistrySnapshot = { ...REGISTRY, leastPrivilegeToolNames: ["get_sales"] };
    const r = checkExperienceRbacFeasibility(mixed, reg);
    expect(r.status).toBe("pass");
    expect(r.detail).toContain("1 non-MCP step(s) not checked (pin/rbac cover MCP tools only)");
    const only = experience({ providers: { OPQ_1: prov("OPQ_1", [eff]) } });
    expect(checkExperienceRbacFeasibility(only, reg).detail).toBe(
      "No tool calls to authorize. 1 non-MCP step(s) not checked (pin/rbac cover MCP tools only)."
    );
  });
  it("defaults the least-privilege view to the full registry", () => {
    expect(checkExperienceRbacFeasibility(e, REGISTRY).status).toBe("pass");
  });
});

describe("renderer coverage (replaces the vocabulary floor)", () => {
  const tree = (type: string, typeVersion = "1.0.0") =>
    experience({ root: cont("root", "U", [sem("z", "G", { type, typeVersion })]), providers: {} });
  it("fails on a type the catalogue does not know", () => {
    const r = checkRendererCoverage(tree("FancyMap", "2.0.0"), COVERAGE);
    expect(r.status).toBe("fail");
    expect(r.id).toBe("renderer-coverage");
    expect(r.detail).toContain("FancyMap@2.0.0");
  });
  it("fails on a version the catalogue does not know", () => {
    expect(checkRendererCoverage(tree("Metric", "2.0.0"), COVERAGE).status).toBe("fail");
  });
  it("fails on a type with no resolution on the surface", () => {
    expect(checkRendererCoverage(tree("Native"), COVERAGE).status).toBe("fail");
  });
  it("fails when the deployed registry lacks the kind", () => {
    const r = checkRendererCoverage(tree("Chart"), { ...COVERAGE, kinds: new Set(["MetricCard"]) });
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("BarChart");
  });
  it("passes for covered components", () => {
    expect(checkRendererCoverage(experience(), COVERAGE).status).toBe("pass");
  });
  it("names each uncovered type once, however many nodes use it", () => {
    const e = experience({
      root: cont("root", "U", [sem("a", "A", { type: "Nope" }), sem("b", "B", { type: "Nope" })]),
      providers: {},
    });
    expect(checkRendererCoverage(e, COVERAGE).detail.split("; ")).toHaveLength(1);
  });
  it("checks the surface it is told to", () => {
    const e = tree("Metric");
    const noTerminal = checkRendererCoverage(e, { ...COVERAGE, surface: "terminal" });
    expect(noTerminal.status).toBe("fail");
  });
});

describe("cost/latency + sensitive", () => {
  it("passes a small fan-out and says the numbers", () => {
    const r = checkExperienceCostLatency(experience());
    expect(r).toMatchObject({
      status: "pass",
      detail: "within budget — 0 tool call(s), critical-path depth 0",
    });
  });
  it("warns as fan-out grows", () => {
    const many = Array.from({ length: 45 }, (_, i) => step(`s${i}`, "t", "h"));
    expect(
      checkExperienceCostLatency(experience({ providers: { OPQ_1: prov("OPQ_1", many) } })).status
    ).toBe("warn");
  });
  it("fails past the hard budget", () => {
    const many = Array.from({ length: 81 }, (_, i) => step(`s${i}`, "t", "h"));
    expect(
      checkExperienceCostLatency(experience({ providers: { OPQ_1: prov("OPQ_1", many) } })).status
    ).toBe("fail");
  });
  it("warns on a deep dependency chain", () => {
    const chain = Array.from({ length: 6 }, (_, i) =>
      step(`s${i}`, "t", "h", i === 0 ? [] : [`s${i - 1}`])
    );
    const r = checkExperienceCostLatency(
      experience({ providers: { OPQ_1: prov("OPQ_1", chain) } })
    );
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("depth 6");
  });
  it("flags sensitive field names in props", () => {
    const e = experience({ root: one({ handle: "OPQ_1", props: { ssn: "x" } }) });
    expect(checkExperienceSensitiveExposure(e).status).toBe("warn");
  });
  it("flags a sensitive word in a title (the old props.title)", () => {
    const e = experience({ root: one({ handle: "OPQ_1", label: text("t", "Password reset") }) });
    expect(checkExperienceSensitiveExposure(e).detail).toContain("widget a.props.title");
  });
  it("flags sensitive tool arguments", () => {
    const g = [step("s", "t", "h", [], { api_key: "x" })];
    const e = experience({ providers: { OPQ_1: prov("OPQ_1", g) } });
    expect(checkExperienceSensitiveExposure(e).detail).toContain("OPQ_1.s.args.api_key");
  });
  it("passes an ordinary experience", () => {
    expect(checkExperienceSensitiveExposure(experience()).status).toBe("pass");
  });
});

describe("report", () => {
  it("runs the whole set in a stable order, with the check ids the old report carried", () => {
    const checks = runExperienceChecks(experience(), REGISTRY, COVERAGE);
    expect(checks.map((c) => c.id)).toEqual([
      "schema-dag-integrity",
      "binding-completeness",
      "pin-freshness",
      "rbac-feasibility",
      "renderer-coverage",
      "cost-latency-budget",
      "sensitive-field-exposure",
      "localization",
    ]);
    expect(verdictOf(checks)).toBe("pass");
  });
  it("verdict fails if any check fails; hash is stable & content-only", () => {
    const checks = runExperienceChecks(experience({ providers: {} }), REGISTRY, COVERAGE);
    expect(verdictOf(checks)).toBe("fail");
    const r1 = {
      versionHash: "v1",
      checks,
      verdict: verdictOf(checks),
      warnings: 0,
      createdAt: "2026-01-01T00:00:00Z",
    };
    const r2 = { ...r1, createdAt: "2027-02-02T00:00:00Z" };
    expect(canonicalReportString(r1)).toBe(canonicalReportString(r2));
  });
});
