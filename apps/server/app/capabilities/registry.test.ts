import { PlannerRuntime } from "@loom/planner";
import { describe, expect, it } from "vitest";
import { capabilityFlowId, catalog, producesOf } from "./registry";

// A heuristic-only planner (no provider) so dispatch is deterministic and never
// touches the network — this asserts the CATALOG's intents/tags route goals
// correctly, independent of whether a live model is configured.
const heuristicPlanner = new PlannerRuntime({ catalog });

describe("capability registry", () => {
  it("registers the dashboard capabilities", () => {
    expect(catalog.ids().sort()).toEqual([
      "build-dashboard",
      "refine-dashboard",
      "remap-component",
      "repair-experience",
      "repair-manifest",
    ]);
  });

  it("maps a capability to its underlying flow id (for awaitChild)", () => {
    expect(capabilityFlowId("build-dashboard")).toBe("generate-dashboard");
    expect(capabilityFlowId("refine-dashboard")).toBe("refine-dashboard");
    expect(capabilityFlowId("remap-component")).toBe("remap-component");
    expect(capabilityFlowId("nope")).toBeUndefined();
  });

  it("exposes each capability's output contract", () => {
    expect(producesOf("build-dashboard")).toBe("dashboard");
    expect(producesOf("refine-dashboard")).toBe("dashboard");
  });
});

describe("planner dispatch (heuristic)", () => {
  it("routes a build goal to build-dashboard", async () => {
    const plan = await heuristicPlanner.plan("build me a new analytics dashboard");
    expect(plan.steps[0]?.capabilityId).toBe("build-dashboard");
  });

  it("routes a modify goal to refine-dashboard", async () => {
    const plan = await heuristicPlanner.plan("modify the existing dashboard filters");
    expect(plan.steps[0]?.capabilityId).toBe("refine-dashboard");
  });
});
