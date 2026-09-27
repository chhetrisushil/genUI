// apps/server/app/services/layoutOps.test.ts
import { type Experience, type Finding, findNode } from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import { artifactsToExperience, blockingFindings } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { applyOperations, layoutOpsToOperations } from "./experience";

// `artifactsToExperience` never throws and is already sealed when `experience` is present; it's
// undefined iff the ops didn't replay or conversion failed. This fixture is known-good.
function mustConvert(r: { experience: Experience | undefined; findings: Finding[] }): Experience {
  if (r.experience === undefined || blockingFindings(r.findings).length > 0)
    throw new Error(`fixture did not convert: ${JSON.stringify(r.findings)}`);
  return r.experience;
}

async function offline(): Promise<Experience> {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
  return mustConvert(
    artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: { objective: "x", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
    })
  );
}

describe("legacy LayoutOps → loom-ui operations", () => {
  it("move/resize/configure/remove map to setPlacement/setProps/setLabel/bindProvider/removeNode and orphaned providers are retired", async () => {
    const exp = await offline();
    const { ops, findings } = layoutOpsToOperations(exp, [
      { op: "move", componentId: "revenue_summary", x: 0, y: 8 },
      { op: "resize", componentId: "revenue_trend", x: 0, y: 0, w: 12, h: 5 },
      {
        op: "configure",
        componentId: "low_stock",
        config: { hiddenColumns: ["Region"] },
        title: "Low stock",
        priority: "P0",
      },
      { op: "remove", componentId: "by_region" },
    ]);
    expect(findings).toEqual([]);
    expect(ops).toEqual([
      { type: "setPlacement", nodeId: "revenue_summary", row: 9, column: 1 },
      { type: "setPlacement", nodeId: "revenue_trend", span: 12, row: 1, rowSpan: 5, column: 1 },
      { type: "setProps", nodeId: "low_stock", patch: { hiddenColumns: ["Region"] } },
      { type: "setLabel", nodeId: "low_stock", label: { key: "Low stock", fallback: "Low stock" } },
      { type: "bindProvider", nodeId: "low_stock", handle: expect.any(String), priority: "P0" },
      { type: "removeNode", nodeId: "by_region" },
    ]);
    const applied = applyOperations(exp, ops);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(findNode(applied.experience.root, "by_region")).toBeUndefined();
    expect(Object.keys(applied.experience.providers)).toHaveLength(5); // by_region's provider retired
    expect(findNode(applied.experience.root, "revenue_trend")).toMatchObject({
      span: 12,
      rowSpan: 5,
    });
  });

  it("reports a component that is not in the Experience instead of mapping it", async () => {
    const exp = await offline();
    const { ops, findings } = layoutOpsToOperations(exp, [
      { op: "move", componentId: "nope", x: 0, y: 0 },
    ]);
    expect(ops).toEqual([]);
    expect(findings.map((f) => f.code)).toEqual(["missing-node"]);
  });

  it("refuses what a widget may not do (prompt, provider ops, the root)", async () => {
    const exp = await offline();
    expect(applyOperations(exp, [{ type: "removeProvider", handle: "OPQ_001" }])).toMatchObject({
      ok: false,
      finding: { code: "provider-op-not-interactive" },
    });
    expect(applyOperations(exp, [{ type: "removeNode", nodeId: "root" }])).toMatchObject({
      ok: false,
      finding: { code: "root-immutable" },
    });
  });
});

describe("a malformed wire op", () => {
  it("is a finding, never a throw", async () => {
    const exp = await offline();
    const { ops, findings } = layoutOpsToOperations(exp, [
      { op: "explode", componentId: "low_stock" } as never,
      { op: "configure", componentId: "low_stock" } as never,
    ]);
    expect(ops).toEqual([]);
    expect(findings.map((f) => f.code)).toEqual(["not-an-operation"]);
  });
});
