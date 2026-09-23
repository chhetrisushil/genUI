// apps/server/app/experience/convert.test.ts
import {
  type ExperienceNode,
  compile,
  findNode,
  genesis,
  isContainer,
  replay,
  validateExperience,
  walk,
} from "@loom-ui/core";
import { HYDRATION_PROJECTION_ID, HYDRATION_PROJECTION_VERSION } from "@loom-ui/hydration";
import { describe, expect, it } from "vitest";
import { catalogFor } from "./catalog";
import {
  WIZARD_ROLE,
  artifactsToExperience,
  diffArtifacts,
  rewriteTemplates,
  viewContainerId,
} from "./convert";
import { legacyFixtures } from "./fixtures.test-support";

const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" };
const INTENT = { objective: "sales & inventory overview", source: "user" as const };

async function fixture(name: string) {
  const fx = (await legacyFixtures()).find((f) => f.name === name);
  if (fx === undefined) throw new Error(`no fixture ${name}`);
  return fx;
}

/** Where every node sits, order-free: parent, direction and placement by id. */
function shape(root: ExperienceNode): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  walk(root, (n, p) => {
    out[n.id] = {
      parent: p?.id,
      ...(isContainer(n) && { direction: n.direction }),
      span: n.span,
      row: n.row,
      rowSpan: n.rowSpan,
      column: n.column,
    };
  });
  return out;
}

describe("artifactsToExperience", () => {
  it("rewrites node templates to step templates", () => {
    expect(
      rewriteTemplates({ skus: ["{{nodes.top_products.output.rows[0].sku}}"], from: "$now-7d" })
    ).toEqual({
      skus: ["{{steps.top_products.output.rows[0].sku}}"],
      from: "$now-7d",
    });
  });

  it("converts every fixture into a sealed Experience that validates and compiles on both surfaces", async () => {
    for (const fx of await legacyFixtures()) {
      const r = artifactsToExperience({
        dashboardId: fx.layout.blueprintId,
        ownerId: fx.ownerId,
        layout: fx.layout,
        manifest: fx.manifest,
        intent: INTENT,
        meta: META,
      });
      const codes = r.findings.map((f) => f.code);
      for (const c of fx.expectFindings ?? []) expect(codes, fx.name).toContain(c);
      if (fx.expectFindings === undefined)
        expect(
          r.findings.filter((f) => f.severity === "error"),
          fx.name
        ).toEqual([]);
      expect(r.experience.versionHash, fx.name).toMatch(/^sha256:[0-9a-f]{64}$/);
      const cat = catalogFor(fx.ownerId);
      expect(validateExperience(r.experience, cat, "web").ok, fx.name).toBe(true);
      for (const surface of ["web", "terminal"] as const) {
        const c = compile(r.experience, {
          surface,
          catalog: cat,
          hydrationProjectionId: HYDRATION_PROJECTION_ID,
          hydrationProjectionVersion: HYDRATION_PROJECTION_VERSION,
        });
        expect(
          c.findings.filter((f) => f.severity === "error"),
          `${fx.name}/${surface}`
        ).toEqual([]);
      }
      if (fx.expectFindings !== undefined) continue;
      // Node ids preserved; handles preserved.
      for (const comp of fx.layout.components) {
        const node = findNode(r.experience.root, comp.id);
        expect(node?.kind, `${fx.name}/${comp.id}`).toBe("semantic");
        if (comp.opaqueHandle !== undefined && node?.kind === "semantic")
          expect(node.binding?.handle).toBe(comp.opaqueHandle);
      }
      // The ops replay to the same artifact.
      const g = genesis({ experienceId: fx.layout.blueprintId, intent: INTENT, meta: META });
      const replayed = replay(g, r.ops);
      expect(replayed.ok).toBe(true);
      if (replayed.ok) expect(replayed.value.root).toEqual(r.experience.root);
    }
  });

  it("places a grid view's children where they are stored; a doc view is an unplaced column in array order; a wizard view carries the wizard role", async () => {
    const fx = await fixture("views-and-static");
    const r = artifactsToExperience({
      dashboardId: "dash_views",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    });
    const main = findNode(r.experience.root, viewContainerId("main"));
    const notes = findNode(r.experience.root, viewContainerId("notes"));
    const steps = findNode(r.experience.root, viewContainerId("steps"));
    expect(main).toMatchObject({
      kind: "container",
      direction: "grid",
      title: { key: "Overview", fallback: "Overview" },
    });
    expect(notes).toMatchObject({
      kind: "container",
      direction: "column",
      title: { key: "view.notes", fallback: "Notes" },
    });
    expect((notes as { role?: string }).role).toBeUndefined();
    expect(steps).toMatchObject({
      kind: "container",
      direction: "column",
      title: { key: "Setup", fallback: "Setup" },
      role: WIZARD_ROLE,
    });
    // No re-normalisation: tbl stays at row 1 even though n1 (another view) is also at y 0.
    expect(findNode(r.experience.root, "tbl")).toMatchObject({
      span: 8,
      column: 5,
      row: 1,
      rowSpan: 4,
      props: { role: "why", hiddenColumns: ["Category"] },
    });
    expect(findNode(r.experience.root, "n1")).toMatchObject({
      span: 12,
      props: { text: { key: "Excludes refunds.", fallback: "Excludes refunds." }, role: "why" },
    });
    expect((findNode(r.experience.root, "n1") as { row?: number }).row).toBeUndefined();
    expect(isContainer(notes!) && notes.children.map((c) => c.id)).toEqual(["f1", "n1"]);
    expect(r.fields).toEqual({
      title: fx.layout.title,
      timeRange: { preset: "30d" },
      views: fx.layout.views,
    });
  });

  it("carries a static user component's inline a2uiData as its data prop", async () => {
    const fx = await fixture("user-component-inline-data");
    const r = artifactsToExperience({
      dashboardId: "dash_user",
      ownerId: fx.ownerId,
      layout: fx.layout,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    });
    expect(r.findings).toEqual([]);
    expect(findNode(r.experience.root, "b1")).toMatchObject({
      props: { data: { label: "Uptime", value: "99.9%" } },
    });
  });

  it("refuses a row with no schema pin rather than invent one", async () => {
    const fx = await fixture("unpinned-tool");
    const r = artifactsToExperience({
      dashboardId: "dash_unpinned",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    });
    expect(r.findings.map((f) => f.code)).toContain("schema-unpinned");
    expect(r.findings.some((f) => f.severity === "error")).toBe(true);
    expect(r.experience.providers).toEqual({});
  });

  it("inlines a cross-handle dependency into the dependent provider's executionGraph", async () => {
    const fx = await fixture("offline-plan");
    const r = artifactsToExperience({
      dashboardId: "dash_offline",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    });
    const stock =
      r.experience.providers[fx.manifest.nodes.find((n) => n.id === "stock_status")!.outputHandle];
    expect(stock.executionGraph.map((s) => s.stepId)).toEqual(["top_products", "stock_status"]);
    const own = stock.executionGraph.find((s) => s.stepId === "stock_status")!;
    expect(own.dependsOn).toEqual(["top_products"]);
    expect(own.arguments).toEqual({
      skus: [
        "{{steps.top_products.output.rows[0].sku}}",
        "{{steps.top_products.output.rows[1].sku}}",
      ],
    });
    expect(own.overridable ?? []).not.toContain("skus");
    expect(stock.reshaping.engine).toBe("QuickJS");
    expect(stock.reshaping.scriptRef).toMatch(/^sha256:/);
    expect(r.scripts.get(stock.reshaping.scriptRef)).toContain("reorder_point");
    expect(stock.outputCheck).toBe("contract");
    const trend = r.experience.providers.OPQ_001;
    expect(trend.reshaping).toEqual({
      engine: "Named",
      scriptRef: "sales.revenue_timeseries|timeseries_chart",
    });
    expect(trend.executionGraph[0].overridable).toEqual(["from", "granularity", "to"]);
  });
});

describe("diffArtifacts", () => {
  it("from genesis: declares every provider, then inserts every node (absent providers and titles compare as absent)", async () => {
    const fx = await fixture("offline-plan");
    const g = genesis({ experienceId: "d", intent: INTENT, meta: META });
    const d = diffArtifacts(g, {
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
    });
    expect(d.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(d.ops.slice(0, 6).every((o) => o.type === "remapProvider")).toBe(true);
    expect(d.ops.slice(6).map((o) => o.type)).toEqual(Array(6).fill("insertNode"));
    expect(replay(g, d.ops).ok).toBe(true);
  });

  it("a moved widget is one setPlacement; a removed one is removeNode + removeProvider", async () => {
    const fx = await fixture("offline-plan");
    const base = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    }).experience;
    // (0,12) is free: top_products occupies rows 8–11.
    const moved = {
      ...fx.layout,
      components: fx.layout.components.map((c) =>
        c.id === "revenue_summary" ? { ...c, position: { ...c.position, x: 0, y: 12 } } : c
      ),
    };
    const d1 = diffArtifacts(base, {
      dashboardId: "d",
      ownerId: "alice",
      layout: moved,
      manifest: fx.manifest,
    });
    expect(d1.ops).toEqual([
      { type: "setPlacement", nodeId: "revenue_summary", row: 13, column: 1 },
    ]);
    const removed = {
      ...fx.layout,
      components: fx.layout.components.filter((c) => c.id !== "by_region"),
    };
    const removedManifest = {
      nodes: fx.manifest.nodes.filter((n) => n.componentId !== "by_region"),
    };
    const d2 = diffArtifacts(base, {
      dashboardId: "d",
      ownerId: "alice",
      layout: removed,
      manifest: removedManifest,
    });
    expect(d2.ops).toEqual([
      { type: "removeNode", nodeId: "by_region" },
      {
        type: "removeProvider",
        handle: fx.manifest.nodes.find((n) => n.componentId === "by_region")!.outputHandle,
      },
    ]);
    expect(replay(base, d2.ops).ok).toBe(true);
  });

  it("a view that changes kind is re-created, and a placed widget entering a flow view is unplaced before it moves", async () => {
    const fx = await fixture("views-and-static");
    const base = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    }).experience;
    // main: grid → stack (its placed children must be unplaced), and rev moves into "notes".
    const layout = {
      ...fx.layout,
      views: fx.layout.views!.map((v) => (v.id === "main" ? { ...v, kind: "stack" as const } : v)),
      components: fx.layout.components.map((c) => (c.id === "rev" ? { ...c, viewId: "notes" } : c)),
    };
    const d = diffArtifacts(base, {
      dashboardId: "d",
      ownerId: "alice",
      layout,
      manifest: fx.manifest,
    });
    expect(d.findings.filter((f) => f.severity === "error")).toEqual([]);
    const after = replay(base, d.ops);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    const fresh = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    }).experience;
    expect(shape(after.value.root)).toEqual(shape(fresh.root));
    const unplace = d.ops.findIndex((o) => o.type === "setPlacement" && o.nodeId === "rev");
    const move = d.ops.findIndex(
      (o) =>
        o.type === "moveNode" && o.nodeId === "rev" && o.newParentId === viewContainerId("notes")
    );
    expect(unplace).toBeGreaterThanOrEqual(0);
    expect(unplace).toBeLessThan(move);
  });
});
