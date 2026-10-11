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
  blockingFindings,
  diffArtifacts,
  rewriteTemplates,
  viewContainerId,
} from "./convert";
import { legacyFixtures } from "./fixtures.test-support";

const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" };
const INTENT = { objective: "sales & inventory overview", source: "user" as const };

/** The experience a conversion that must succeed produced. */
function must<T>(v: T | undefined): T {
  expect(v).toBeDefined();
  return v as T;
}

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
      const errors = r.findings.filter((f) => f.severity === "error");
      for (const c of fx.expectFindings ?? []) expect(codes, fx.name).toContain(c);
      if (fx.expectFindings === undefined) expect(errors, fx.name).toEqual([]);
      // No experience ⇔ the ops did not replay, reported as exactly one error; a clean row
      // must always yield one (never a vacuous pass over an empty artifact).
      if (r.experience === undefined) {
        expect(fx.expectFindings, fx.name).toBeDefined();
        expect(errors, fx.name).toHaveLength(1);
        continue;
      }
      const exp = r.experience;
      expect(exp.versionHash, fx.name).toMatch(/^sha256:[0-9a-f]{64}$/);
      const cat = catalogFor(fx.ownerId);
      expect(
        blockingFindings(
          validateExperience(exp, cat, "web").findings.filter((f) => f.severity === "error")
        ),
        fx.name
      ).toEqual([]);
      for (const surface of ["web", "terminal"] as const) {
        const c = compile(exp, {
          surface,
          catalog: cat,
          hydrationProjectionId: HYDRATION_PROJECTION_ID,
          hydrationProjectionVersion: HYDRATION_PROJECTION_VERSION,
        });
        expect(
          blockingFindings(c.findings.filter((f) => f.severity === "error")),
          `${fx.name}/${surface}`
        ).toEqual([]);
      }
      // Node ids preserved; handles preserved — on EVERY row that yields an experience.
      for (const comp of fx.layout.components) {
        const node = findNode(exp.root, comp.id);
        expect(node?.kind, `${fx.name}/${comp.id}`).toBe("semantic");
        if (comp.opaqueHandle !== undefined && node?.kind === "semantic")
          expect(node.binding?.handle).toBe(comp.opaqueHandle);
      }
      // The ops replay to the same artifact.
      const g = genesis({ experienceId: fx.layout.blueprintId, intent: INTENT, meta: META });
      const replayed = replay(g, r.ops);
      expect(replayed.ok).toBe(true);
      if (replayed.ok) expect(replayed.value.root).toEqual(exp.root);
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
    const main = findNode(must(r.experience).root, viewContainerId("main"));
    const notes = findNode(must(r.experience).root, viewContainerId("notes"));
    const steps = findNode(must(r.experience).root, viewContainerId("steps"));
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
    expect(findNode(must(r.experience).root, "tbl")).toMatchObject({
      span: 8,
      column: 5,
      row: 1,
      rowSpan: 4,
      props: { role: "why", hiddenColumns: ["Category"] },
    });
    expect(findNode(must(r.experience).root, "n1")).toMatchObject({
      span: 12,
      props: { text: { key: "Excludes refunds.", fallback: "Excludes refunds." }, role: "why" },
    });
    expect((findNode(must(r.experience).root, "n1") as { row?: number }).row).toBeUndefined();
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
    expect(findNode(must(r.experience).root, "b1")).toMatchObject({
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
    expect(must(r.experience).providers).toEqual({});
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
    const stock = must(r.experience).providers[
      fx.manifest.nodes.find((n) => n.id === "stock_status")!.outputHandle
    ];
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
    const trend = must(r.experience).providers.OPQ_001;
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
    const base = must(
      artifactsToExperience({
        dashboardId: "d",
        ownerId: "alice",
        layout: fx.layout,
        manifest: fx.manifest,
        intent: INTENT,
        meta: META,
      }).experience
    );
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
    const base = must(
      artifactsToExperience({
        dashboardId: "d",
        ownerId: "alice",
        layout: fx.layout,
        manifest: fx.manifest,
        intent: INTENT,
        meta: META,
      }).experience
    );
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
    const fresh = must(
      artifactsToExperience({
        dashboardId: "d",
        ownerId: "alice",
        layout,
        manifest: fx.manifest,
        intent: INTENT,
        meta: META,
      }).experience
    );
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

// ── Fix round 1: rows the migration will meet that no generator writes ─────────
// The converter feeds a batch migration: it must report every malformed row as findings and
// NEVER throw (one bad row would abort the whole batch).

type AnyLayout = Record<string, unknown>;
type AnyManifest = { nodes: unknown[] };
const comp = (o: Record<string, unknown> = {}) => ({
  id: "rev",
  type: "metric_card",
  title: "Revenue",
  position: { x: 0, y: 0, w: 4, h: 2 },
  priority: "P0",
  opaqueHandle: "OPQ_001",
  config: {},
  ...o,
});
const mnode = (o: Record<string, unknown> = {}) => ({
  id: "rev",
  componentId: "rev",
  componentType: "metric_card",
  outputHandle: "OPQ_001",
  tool: "sales.summary",
  params: { from: "$now-30d", to: "$now" },
  dependsOn: [],
  expectedSchemaHash: "h",
  reshape: {},
  priority: "P0",
  ...o,
});
function conv(layout: AnyLayout, manifest: AnyManifest) {
  return artifactsToExperience({
    dashboardId: "d",
    ownerId: "alice",
    layout: { blueprintId: "d", title: "t", ...layout } as never,
    manifest: manifest as never,
    intent: INTENT,
    meta: META,
  });
}
const codesOf = (r: { findings: { code: string }[] }) => r.findings.map((f) => f.code);
const errorsOf = (r: { findings: { code: string; severity: string }[] }) =>
  r.findings.filter((f) => f.severity === "error");

describe("artifactsToExperience — malformed and adversarial rows", () => {
  it("C1: a dependency cycle (A↔B, and a self-dependency) is ONE dependency-cycle finding naming the nodes, never a throw", () => {
    const r = conv(
      { components: [comp(), comp({ id: "b", opaqueHandle: "OPQ_002" })] },
      {
        nodes: [
          mnode({ dependsOn: ["b"] }),
          mnode({ id: "b", componentId: "b", outputHandle: "OPQ_002", dependsOn: ["rev"] }),
        ],
      }
    );
    const cyc = r.findings.filter((f) => f.code === "dependency-cycle");
    expect(cyc).toHaveLength(1);
    expect(cyc[0].severity).toBe("error");
    expect(cyc[0].message).toContain('"b"');
    expect(cyc[0].message).toContain('"rev"');
    const self = conv({ components: [comp()] }, { nodes: [mnode({ dependsOn: ["rev"] })] });
    expect(codesOf(self)).toEqual(["dependency-cycle"]);
  });

  it("C2: a component whose viewId names no declared view is kept — appended unplaced to the first view — with a warn", () => {
    const r = conv(
      {
        views: [{ id: "main", kind: "grid" }],
        components: [
          comp({
            id: "a",
            opaqueHandle: undefined,
            type: "note",
            viewId: "main",
            config: { text: "x" },
          }),
          comp({ viewId: "gone" }),
        ],
      },
      { nodes: [mnode()] }
    );
    expect(errorsOf(r)).toEqual([]);
    expect(codesOf(r)).toContain("orphan-view-component");
    const main = findNode(must(r.experience).root, viewContainerId("main"));
    expect(main && isContainer(main) && main.children.map((c) => c.id)).toEqual(["a", "rev"]);
    expect(findNode(must(r.experience).root, "rev")).not.toHaveProperty("row");
  });

  it("I3: malformed manifest nodes and components are per-row error findings, never a throw", () => {
    const cases: [string, AnyLayout, AnyManifest, string][] = [
      [
        "no params",
        { components: [comp()] },
        { nodes: [mnode({ params: undefined })] },
        "malformed-node",
      ],
      [
        "no reshape",
        { components: [comp()] },
        { nodes: [mnode({ reshape: undefined })] },
        "malformed-node",
      ],
      [
        "no dependsOn",
        { components: [comp()] },
        { nodes: [mnode({ dependsOn: undefined })] },
        "malformed-node",
      ],
      [
        "no position",
        { components: [comp({ position: undefined })] },
        { nodes: [mnode()] },
        "malformed-component",
      ],
      [
        "config a string",
        { components: [comp({ config: "x" })] },
        { nodes: [mnode()] },
        "malformed-component",
      ],
      ["no components", { components: undefined }, { nodes: [] }, "malformed-layout"],
      ["no nodes", { components: [] }, { nodes: undefined as never }, "malformed-manifest"],
      [
        "reserved id root",
        { components: [comp({ id: "root" })] },
        { nodes: [] },
        "malformed-component",
      ],
      [
        "reserved view: id",
        { components: [comp({ id: "view:x" })] },
        { nodes: [] },
        "malformed-component",
      ],
    ];
    for (const [name, layout, manifest, code] of cases) {
      const r = conv(layout, manifest);
      expect(codesOf(r), name).toContain(code);
      expect(errorsOf(r).length, name).toBeGreaterThan(0);
    }
  });

  it("I3: anything else that throws becomes one convert-failed error and no experience", () => {
    const boom = new Proxy([], {
      get() {
        throw new Error("boom");
      },
    });
    const r = conv({ components: boom }, { nodes: [] });
    expect(r.experience).toBeUndefined();
    expect(codesOf(r)).toEqual(["convert-failed"]);
    const d = diffArtifacts(genesis({ experienceId: "d", intent: INTENT, meta: META }), {
      dashboardId: "d",
      ownerId: "alice",
      layout: { blueprintId: "d", title: "t", components: boom } as never,
      manifest: { nodes: [] },
    });
    expect(codesOf(d)).toEqual(["convert-failed"]);
    expect(d.ops).toEqual([]);
  });

  it("I4: a bound component with no manifest node is an unbound-handle error", () => {
    const r = conv({ components: [comp()] }, { nodes: [] });
    expect(errorsOf(r).map((f) => f.code)).toEqual(["unbound-handle"]);
    // A node that exists but is malformed is ONE finding (malformed-node), not also unbound-handle.
    const m = conv({ components: [comp()] }, { nodes: [mnode({ params: undefined })] });
    expect(errorsOf(m).map((f) => f.code)).toEqual(["malformed-node"]);
  });

  it("I5: ops that do not replay yield NO experience and exactly one finding", () => {
    const r = conv(
      { components: [comp(), comp({ position: { x: 4, y: 0, w: 4, h: 2 } })] },
      { nodes: [mnode()] }
    );
    expect(r.experience).toBeUndefined();
    expect(errorsOf(r)).toHaveLength(1);
    expect(errorsOf(r)[0].code).toBe("duplicate-node-id");
  });

  it("I6: a duplicate outputHandle keeps the FIRST node (legacy nodeByHandle) and warns", () => {
    const r = conv(
      { components: [comp(), comp({ id: "b", position: { x: 4, y: 0, w: 4, h: 2 } })] },
      {
        nodes: [mnode(), mnode({ id: "b", componentId: "b", tool: "sales.revenue_by_region" })],
      }
    );
    expect(codesOf(r)).toContain("duplicate-output-handle");
    expect(errorsOf(r)).toEqual([]);
    expect(must(r.experience).providers.OPQ_001.executionGraph.at(-1)?.toolName).toBe(
      "sales.summary"
    );
  });

  it("schema-unpinned is reported once per tool, not once per provider that inlines it", () => {
    const r = conv(
      {
        components: [
          comp({ id: "c1", opaqueHandle: "OPQ_002" }),
          comp({ id: "c2", opaqueHandle: "OPQ_003", position: { x: 4, y: 0, w: 4, h: 2 } }),
        ],
      },
      {
        nodes: [
          mnode({ id: "a", componentId: "a", outputHandle: "OPQ_001", expectedSchemaHash: "" }),
          mnode({ id: "c1", componentId: "c1", outputHandle: "OPQ_002", dependsOn: ["a"] }),
          mnode({ id: "c2", componentId: "c2", outputHandle: "OPQ_003", dependsOn: ["a"] }),
        ],
      }
    );
    expect(codesOf(r).filter((c) => c === "schema-unpinned")).toHaveLength(1);
  });

  it("geometry outside the 12-column grid is clamped with a geometry-clamped warn", () => {
    for (const position of [
      { x: 13, y: 0, w: 4, h: 2 },
      { x: 0, y: -1, w: 4, h: 2 },
      { x: 0.5, y: 0, w: 4, h: 2 },
      { x: 10, y: 0, w: 4, h: 0 },
    ]) {
      const r = conv({ components: [comp({ position })] }, { nodes: [mnode()] });
      expect(errorsOf(r), JSON.stringify(position)).toEqual([]);
      expect(codesOf(r), JSON.stringify(position)).toContain("geometry-clamped");
      const exp = must(r.experience);
      expect(validateExperience(exp, catalogFor("alice"), "web").ok).toBe(true);
    }
  });

  it("a filterable key fed by a template is not overridable (legacy excludes templated nodes at capture)", () => {
    const r = conv(
      { components: [comp({ id: "c", opaqueHandle: "OPQ_002" })] },
      {
        nodes: [
          mnode({ id: "a", componentId: "a", outputHandle: "OPQ_001" }),
          mnode({
            id: "c",
            componentId: "c",
            outputHandle: "OPQ_002",
            params: { region: "{{nodes.a.output.region}}", from: "$now" },
            filterable: ["region", "limit"],
          }),
        ],
      }
    );
    const own = must(r.experience).providers.OPQ_002.executionGraph.at(-1);
    expect(own?.overridable).toEqual(["from", "limit"]);
  });

  it("note text: a localized value converts; any other non-string is an error finding", () => {
    const note = (text: unknown) =>
      conv(
        {
          components: [comp({ id: "n", type: "note", opaqueHandle: undefined, config: { text } })],
        },
        { nodes: [] }
      );
    const ok = note({ kind: "localized", key: "note.k", defaultMessage: "Hi" });
    expect(errorsOf(ok)).toEqual([]);
    expect(findNode(must(ok.experience).root, "n")).toMatchObject({
      props: { text: { key: "note.k", fallback: "Hi" } },
    });
    const bad = note(42);
    expect(codesOf(bad)).toContain("invalid-text");
    expect(errorsOf(bad).length).toBeGreaterThan(0);
  });
});

describe("artifactsToExperience — localized params", () => {
  it("a localized value's params do not survive (LocalizedText has none): a localized-params-dropped warn per title, view title and text", () => {
    const withParams = (key: string) => ({
      kind: "localized" as const,
      key,
      defaultMessage: "Hi {n}",
      params: { n: 3 },
    });
    const r = conv(
      {
        views: [{ id: "main", kind: "grid", title: withParams("view.t") }],
        components: [
          comp({ title: withParams("rev.t") }),
          comp({
            id: "n",
            type: "note",
            opaqueHandle: undefined,
            config: { text: withParams("note.t") },
          }),
        ],
      },
      { nodes: [mnode()] }
    );
    expect(errorsOf(r)).toEqual([]);
    const dropped = r.findings.filter((f) => f.code === "localized-params-dropped");
    expect(dropped.map((f) => [f.severity, f.nodeId])).toEqual([
      ["warn", "rev"],
      ["warn", "n"],
      ["warn", "view:main"],
    ]);
    // Empty params and plain strings are no loss.
    const none = conv(
      { components: [comp({ title: { ...withParams("rev.t"), params: {} } })] },
      { nodes: [mnode()] }
    );
    expect(codesOf(none)).not.toContain("localized-params-dropped");
  });
});

describe("diffArtifacts — what loom-ui cannot clear in place", () => {
  it("a vanished label and binding are cleared by replacing the node (no warn, nothing left over)", () => {
    const base = must(conv({ components: [comp()] }, { nodes: [mnode()] }).experience);
    const d = diffArtifacts(base, {
      dashboardId: "d",
      ownerId: "alice",
      layout: {
        blueprintId: "d",
        title: "t",
        components: [comp({ title: undefined, opaqueHandle: undefined })],
      } as never,
      manifest: { nodes: [] },
    });
    expect(d.findings).toEqual([]);
    expect(d.ops.map((o) => o.type)).toEqual(["removeNode", "insertNode", "removeProvider"]);
    const after = replay(base, d.ops);
    expect(after.ok).toBe(true);
    if (after.ok) {
      const n = findNode(after.value.root, "rev");
      expect(n).not.toHaveProperty("label");
      expect(n).not.toHaveProperty("binding");
    }
  });
});

describe("artifactsToExperience — manifest nodes no component binds", () => {
  it("an unbound node is not declared as a provider: a warn names it", () => {
    const r = conv(
      { components: [comp()] },
      { nodes: [mnode(), mnode({ id: "lone", componentId: "lone", outputHandle: "OPQ_009" })] }
    );
    expect(Object.keys(must(r.experience).providers)).toEqual(["OPQ_001"]);
    const f = r.findings.filter((x) => x.code === "unbound-node");
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("warn");
    expect(f[0].message).toContain('"lone"');
  });

  it("an unbound node another provider inlines stays only as that inlined step, with no finding", () => {
    const r = conv(
      { components: [comp({ id: "c", opaqueHandle: "OPQ_002" })] },
      {
        nodes: [
          mnode({ id: "a", componentId: "a", outputHandle: "OPQ_001" }),
          mnode({ id: "c", componentId: "c", outputHandle: "OPQ_002", dependsOn: ["a"] }),
        ],
      }
    );
    expect(r.findings).toEqual([]);
    const exp = must(r.experience);
    expect(Object.keys(exp.providers)).toEqual(["OPQ_002"]);
    expect(exp.providers.OPQ_002.executionGraph.map((s) => s.stepId)).toEqual(["a", "c"]);
  });
});

describe("artifactsToExperience — review round 2", () => {
  it("unbound-node counts reachability from BOUND nodes, so a refused provider's upstreams are not called unbound", () => {
    const depUnpinned = conv(
      { components: [comp({ id: "c", opaqueHandle: "OPQ_003" })] },
      {
        nodes: [
          mnode({ id: "a", componentId: "a", outputHandle: "OPQ_001", expectedSchemaHash: "" }),
          mnode({ id: "c", componentId: "c", outputHandle: "OPQ_003", dependsOn: ["a"] }),
        ],
      }
    );
    expect(codesOf(depUnpinned)).toEqual(["schema-unpinned"]);
    const longCycle = conv(
      { components: [comp({ opaqueHandle: "H_a" })] },
      {
        nodes: [
          mnode({ id: "a", outputHandle: "H_a", dependsOn: ["b"] }),
          mnode({ id: "b", outputHandle: "H_b", dependsOn: ["c"] }),
          mnode({ id: "c", outputHandle: "H_c", dependsOn: ["a"] }),
        ],
      }
    );
    expect(codesOf(longCycle)).toEqual(["dependency-cycle"]);
  });

  it("a bad priority is a row warn normalised to P1 (what legacy's controller did: not P0, not P2 ⇒ batched) — the dashboard still converts", () => {
    const r = conv({ components: [comp({ priority: 7 })] }, { nodes: [mnode()] });
    expect(errorsOf(r)).toEqual([]);
    expect(codesOf(r)).toContain("invalid-priority");
    const node = findNode(must(r.experience).root, "rev");
    expect(node).toMatchObject({ binding: { handle: "OPQ_001", priority: "P1" } });
  });

  it("a role other than what/why is a row warn and the role prop is dropped", () => {
    const r = conv({ components: [comp({ role: { x: 1 } })] }, { nodes: [mnode()] });
    expect(errorsOf(r)).toEqual([]);
    expect(codesOf(r)).toContain("invalid-role");
    expect(findNode(must(r.experience).root, "rev")).not.toHaveProperty("props.role");
  });
});
