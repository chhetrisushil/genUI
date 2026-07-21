import { describe, expect, it } from "vitest";
import {
  WorkflowSpecSchema,
  resolveStepInputs,
  singleStepDashboardSpec,
} from "./workflow";

describe("WorkflowSpecSchema", () => {
  it("defaults inputs/dependsOn and accepts a valid spec", () => {
    const spec = WorkflowSpecSchema.parse({
      goal: "build a dashboard",
      steps: [{ id: "s1", kind: "capability", ref: "build-dashboard" }],
    });
    expect(spec.steps[0].inputs).toEqual({});
    expect(spec.steps[0].dependsOn).toEqual([]);
  });

  it("rejects an unknown step kind", () => {
    expect(() =>
      WorkflowSpecSchema.parse({
        goal: "x",
        steps: [{ id: "s1", kind: "sorcery", ref: "r" }],
      })
    ).toThrow();
  });

  it("rejects an empty steps array", () => {
    expect(() => WorkflowSpecSchema.parse({ goal: "x", steps: [] })).toThrow();
  });
});

describe("resolveStepInputs", () => {
  it("substitutes {{steps.<id>.output.<path>}} from prior outputs", () => {
    const outputs = new Map<string, unknown>([
      ["a", { rows: [{ sku: "SKU-1" }, { sku: "SKU-2" }] }],
    ]);
    const resolved = resolveStepInputs(
      { top: "{{steps.a.output.rows[0].sku}}", nested: { keep: "literal" } },
      outputs
    );
    expect(resolved).toEqual({ top: "SKU-1", nested: { keep: "literal" } });
  });

  it("leaves non-template strings untouched", () => {
    const resolved = resolveStepInputs({ prompt: "$now-7d", plain: "hi" }, new Map());
    expect(resolved).toEqual({ prompt: "$now-7d", plain: "hi" });
  });
});

describe("singleStepDashboardSpec", () => {
  it("produces one build-dashboard capability step carrying the prompt", () => {
    const spec = singleStepDashboardSpec({ prompt: "sales overview", blueprintId: "dash_1" });
    expect(spec.steps).toHaveLength(1);
    expect(spec.steps[0]).toMatchObject({
      kind: "capability",
      ref: "build-dashboard",
      inputs: { prompt: "sales overview", blueprintId: "dash_1" },
    });
    expect(spec.steps[0].inputs.document).toBeUndefined();
  });

  it("includes a PRD document when provided", () => {
    const spec = singleStepDashboardSpec({ prompt: "p", blueprintId: "d", document: "PRD..." });
    expect(spec.steps[0].inputs.document).toBe("PRD...");
  });
});
