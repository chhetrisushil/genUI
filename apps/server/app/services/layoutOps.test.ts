import type { FilterSpec } from "@genui/shared";
// apps/server/app/services/layoutOps.test.ts
import { type Experience, type Finding, type Operation, findNode } from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import { artifactsToExperience, blockingFindings } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { applyOperations, prunedFields } from "./experience";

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

describe("loom-ui operations on a dashboard head", () => {
  it("placement/props/label/priority/remove apply, and orphaned providers are retired", async () => {
    const exp = await offline();
    const lowStock = findNode(exp.root, "low_stock");
    if (lowStock?.kind !== "semantic" || lowStock.binding === undefined) throw new Error("fixture");
    const ops: Operation[] = [
      { type: "setPlacement", nodeId: "revenue_summary", row: 9, column: 1 },
      { type: "setPlacement", nodeId: "revenue_trend", span: 12, row: 1, rowSpan: 5, column: 1 },
      { type: "setProps", nodeId: "low_stock", patch: { hiddenColumns: ["Region"] } },
      { type: "setLabel", nodeId: "low_stock", label: { key: "Low stock", fallback: "Low stock" } },
      {
        type: "bindProvider",
        nodeId: "low_stock",
        handle: lowStock.binding.handle,
        priority: "P0",
      },
      { type: "removeNode", nodeId: "by_region" },
    ];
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

  it("an op on a node the head does not have is refused, not skipped", async () => {
    const exp = await offline();
    const r = applyOperations(exp, [{ type: "setPlacement", nodeId: "nope", row: 1, column: 1 }]);
    expect(r.ok).toBe(false);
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

describe("the filter catalogue follows the widgets (legacy pruneFilterCatalogue)", () => {
  const spec = (name: string, appliesTo: string[]): FilterSpec => ({
    name,
    label: name,
    kind: "enum",
    control: "param",
    options: ["A", "B"],
    required: false,
    appliesTo,
    scope: appliesTo.length > 1 ? "dashboard" : "widget",
  });

  it("removing the only widget a filter applies to removes the filter; a shared one narrows", async () => {
    const exp = await offline();
    const only = spec("only_region", ["by_region"]);
    const shared = spec("region", ["by_region", "low_stock"]);
    const fields = {
      title: "t",
      filters: {
        dashboard: [shared],
        byComponent: { by_region: [only, shared], low_stock: [shared] },
      },
    };
    const applied = applyOperations(exp, [{ type: "removeNode", nodeId: "by_region" }]);
    if (!applied.ok) throw new Error(applied.finding.message);
    const next = prunedFields(fields, applied.experience);
    expect(next.filters?.byComponent).not.toHaveProperty("by_region");
    const names = Object.values(next.filters?.byComponent ?? {})
      .flat()
      .map((f) => f.name);
    expect(names).not.toContain("only_region");
    expect(next.filters?.byComponent.low_stock?.[0]).toMatchObject({
      name: "region",
      appliesTo: ["low_stock"],
      scope: "widget",
    });
    // Nothing removed: the catalogue is untouched.
    expect(prunedFields(fields, exp).filters).toEqual(fields.filters);
  });
});
