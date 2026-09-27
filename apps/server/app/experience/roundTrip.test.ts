// apps/server/app/experience/roundTrip.test.ts
import type { PublicLayoutSchema, UIComponent } from "@genui/shared";
import {
  type ContainerNode,
  type Experience,
  type SemanticNode,
  findNode,
  isContainer,
} from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import type { ManifestNode, PrivateExecutionManifest } from "../compose/manifest";
import {
  type DashboardFields,
  artifactsToExperience,
  experienceToArtifacts,
  viewContainerId,
} from "./convert";
import { legacyFixtures } from "./fixtures.test-support";

const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" };
const INTENT = { objective: "x", source: "user" as const };

const NODE_TEMPLATE = /^\{\{nodes\.([^.}]+)\.output(\.[^}]*)?\}\}$/;
function templated(v: unknown, out: Set<string>): void {
  if (typeof v === "string") {
    const m = NODE_TEMPLATE.exec(v);
    if (m) out.add(m[1]);
  } else if (Array.isArray(v)) for (const x of v) templated(x, out);
  else if (v !== null && typeof v === "object") for (const x of Object.values(v)) templated(x, out);
}

/**
 * A manifest node as the bridge writes it back — each change named, each idempotent:
 * - `filterable` WIDENS to the step's overridable names: the stored names plus every baked,
 *   non-templated param, never `__user`, never a param fed by a template. Behaviour-neutral for
 *   legacy, whose override rule already accepts `key in params || filterable.includes(key)`.
 * - `dependsOn` is the step's dependency list: sorted, and naming every node a template reads.
 */
function asBridged(n: ManifestNode): ManifestNode {
  const fed = new Set<string>();
  for (const [k, v] of Object.entries(n.params)) {
    const t = new Set<string>();
    templated(v, t);
    if (t.size > 0) fed.add(k);
  }
  const names = new Set<string>();
  for (const k of Object.keys(n.params)) if (k !== "__user" && !fed.has(k)) names.add(k);
  for (const k of n.filterable ?? []) if (k !== "__user" && !fed.has(k)) names.add(k);
  const deps = new Set(n.dependsOn);
  templated(n.params, deps);
  const { filterable: _f, ...rest } = n;
  return {
    ...rest,
    dependsOn: [...deps].sort(),
    ...(names.size > 0 && { filterable: [...names].sort() }),
  };
}

/**
 * What the round trip may change — each item is a documented loss of the 6.1 bridge
 * (`experienceToArtifacts`' header):
 * - array order is free EXCEPT inside a flow view, where it is the rendered document order;
 * - a component in a NON-grid view has no placement in the Experience, so its x/y/h are not
 *   compared: the bridge writes `{x: 0, y: <running>, h: 2}`. The web (renderStack) and TUI draw
 *   it full-width in document order and never read them; codegen (`codegen/generate.ts`
 *   `grid-row`) and the MCP payload (`mcp/payload.ts` `readingOrder`) DO, so a flow cell is 2
 *   rows tall in generated code and MCP lists a flow view in document order — an accepted 6.1
 *   loss (ruling, B4 review I3). Its `w` IS compared, and so is its document order (`flowOrder`);
 * - manifest nodes come back `asBridged` (filterable widened, dependsOn normalised).
 */
function comparable(layout: PublicLayoutSchema, manifest: PrivateExecutionManifest): unknown {
  const firstView = layout.views?.[0]?.id;
  const kindOf = new Map((layout.views ?? []).map((v) => [v.id, v.kind]));
  const flow = (c: UIComponent) => (kindOf.get(c.viewId ?? firstView ?? "") ?? "grid") !== "grid";
  const byId = <T extends { id: string }>(xs: T[]) =>
    [...xs].sort((a, b) => a.id.localeCompare(b.id));
  const flowOrder: Record<string, string[]> = {};
  for (const c of layout.components) if (flow(c)) (flowOrder[c.viewId ?? ""] ??= []).push(c.id);
  return {
    layout: {
      ...layout,
      components: byId(layout.components).map((c) =>
        flow(c) ? { ...c, position: { w: c.position.w } } : c
      ),
    },
    flowOrder,
    manifest: { nodes: byId(manifest.nodes).map(asBridged) },
  };
}

function must<T>(v: T | undefined): T {
  expect(v).toBeDefined();
  return v as T;
}

function roundTrip(
  layout: PublicLayoutSchema,
  manifest: PrivateExecutionManifest,
  ownerId = "alice"
) {
  const fwd = artifactsToExperience({
    dashboardId: layout.blueprintId,
    ownerId,
    layout,
    manifest,
    intent: INTENT,
    meta: META,
  });
  expect(fwd.findings.filter((f) => f.severity === "error")).toEqual([]);
  const back = experienceToArtifacts(must(fwd.experience), fwd.fields, (ref) =>
    fwd.scripts.get(ref)
  );
  return { fwd, back };
}

describe("legacy artifacts → Experience → legacy artifacts", () => {
  it("is the identity on every fixture, modulo the documented losses", async () => {
    const fixtures = (await legacyFixtures()).filter((f) => f.expectFindings === undefined);
    expect(fixtures.length).toBeGreaterThan(3);
    let templateDeps = 0;
    for (const fx of fixtures) {
      const fwd = artifactsToExperience({
        dashboardId: fx.layout.blueprintId,
        ownerId: fx.ownerId,
        layout: fx.layout,
        manifest: fx.manifest,
        intent: INTENT,
        meta: META,
      });
      const back = experienceToArtifacts(must(fwd.experience), fwd.fields, (ref) =>
        fwd.scripts.get(ref)
      );
      expect(back.findings, fx.name).toEqual([]);
      // `asBridged` normalises dependsOn on BOTH sides, so it cannot see a reverse that drops a
      // template dependency: assert that on the raw output.
      for (const n of back.manifest.nodes) {
        const reads = new Set<string>();
        templated(n.params, reads);
        for (const id of reads) {
          templateDeps += 1;
          expect(n.dependsOn, `${fx.name}/${n.id}`).toContain(id);
        }
      }
      expect(comparable(back.layout, back.manifest), fx.name).toEqual(
        comparable(fx.layout, fx.manifest)
      );
    }
    // Not vacuous: the fixtures carry template dependencies.
    expect(templateDeps).toBeGreaterThan(0);
  });

  it("the forward converter's warn-level normalisations come back as exactly those changes, nothing else", () => {
    const rev = {
      id: "rev",
      type: "metric_card",
      title: "Revenue",
      role: "what" as const,
      position: { x: 0, y: 0, w: 4, h: 2 },
      viewId: "main",
      priority: "P0" as const,
      opaqueHandle: "OPQ_001",
      config: {},
    };
    const node = (o: Partial<ManifestNode> = {}): ManifestNode => ({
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
    const layout = {
      blueprintId: "d",
      title: "t",
      views: [{ id: "main", kind: "grid" as const }],
      components: [
        rev,
        // orphan-view-component: names an undeclared view.
        {
          ...rev,
          id: "orph",
          viewId: "gone",
          opaqueHandle: "OPQ_002",
          position: { x: 4, y: 0, w: 4, h: 3 },
        },
        // invalid-priority, invalid-role, geometry-clamped, undeclared-prop.
        {
          ...rev,
          id: "odd",
          opaqueHandle: "OPQ_003",
          priority: 7 as never,
          role: "how" as never,
          position: { x: 10, y: 2, w: 5, h: 2 },
          config: { notAProp: 1 },
        },
      ],
    } satisfies PublicLayoutSchema;
    const manifest = {
      nodes: [
        node(),
        node({ id: "orph", componentId: "orph", outputHandle: "OPQ_002" }),
        node({ id: "odd", componentId: "odd", outputHandle: "OPQ_003", priority: 7 as never }),
        // duplicate-output-handle: legacy's nodeByHandle never served it.
        node({ id: "dup", componentId: "dup", outputHandle: "OPQ_001" }),
        // unbound-node: no component binds it, no provider inlines it.
        node({ id: "lone", componentId: "lone", outputHandle: "OPQ_009" }),
      ],
    };
    const { fwd, back } = roundTrip(layout, manifest);
    expect(fwd.findings.map((f) => f.code).sort()).toEqual([
      "duplicate-output-handle",
      "geometry-clamped",
      "invalid-priority",
      "invalid-role",
      "orphan-view-component",
      "unbound-node",
      "undeclared-prop",
    ]);
    expect(back.findings).toEqual([]);
    const expected = {
      ...layout,
      components: [
        rev,
        // Appended, UNPLACED, to the first view: drawn below its placed content, full row start.
        {
          ...rev,
          id: "orph",
          viewId: "main",
          opaqueHandle: "OPQ_002",
          position: { x: 0, y: 4, w: 4, h: 2 },
        },
        {
          ...rev,
          id: "odd",
          opaqueHandle: "OPQ_003",
          priority: "P1" as const,
          role: undefined,
          position: { x: 10, y: 2, w: 2, h: 2 },
          config: {},
        },
      ],
    };
    expect(comparable(back.layout, back.manifest)).toEqual(
      comparable(expected, {
        nodes: [
          node(),
          node({ id: "orph", componentId: "orph", outputHandle: "OPQ_002" }),
          node({ id: "odd", componentId: "odd", outputHandle: "OPQ_003", priority: "P1" }),
        ],
      })
    );
  });
});

// ── The reverse projection on Experiences the forward converter never makes ─────────────────

function base(): { exp: Experience; fields: DashboardFields; scripts: Map<string, string> } {
  const layout: PublicLayoutSchema = {
    blueprintId: "d",
    title: "t",
    views: [
      { id: "main", kind: "grid" },
      { id: "steps", kind: "wizard", title: "Setup" },
    ],
    components: [
      {
        id: "rev",
        type: "metric_card",
        position: { x: 0, y: 0, w: 4, h: 2 },
        viewId: "main",
        priority: "P0",
        opaqueHandle: "OPQ_001",
        config: {},
      },
      {
        id: "s1",
        type: "note",
        position: { x: 0, y: 0, w: 12, h: 2 },
        viewId: "steps",
        priority: "P2",
        config: { text: "Go." },
      },
    ],
  };
  const manifest: PrivateExecutionManifest = {
    nodes: [
      {
        id: "rev",
        componentId: "rev",
        componentType: "metric_card",
        outputHandle: "OPQ_001",
        tool: "sales.summary",
        params: { from: "$now-30d", to: "$now" },
        dependsOn: [],
        expectedSchemaHash: "h",
        reshape: { script: "(() => ({ type: 'metric', value: 1 }))()" },
        priority: "P0",
      },
    ],
  };
  const fwd = artifactsToExperience({
    dashboardId: "d",
    ownerId: "alice",
    layout,
    manifest,
    intent: INTENT,
    meta: META,
  });
  expect(fwd.findings).toEqual([]);
  return { exp: must(fwd.experience), fields: fwd.fields, scripts: fwd.scripts };
}

const codes = (r: { findings: { code: string }[] }) => r.findings.map((f) => f.code);
const clone = <T>(v: T): T => structuredClone(v);
function semantic(exp: Experience, id: string): SemanticNode {
  const n = findNode(exp.root, id);
  if (n === undefined || n.kind !== "semantic") throw new Error(`no semantic node ${id}`);
  return n;
}

describe("experienceToArtifacts — what the bridge refuses or reports", () => {
  it("a wizard-roled column is a wizard view, a plain column a stack, when the stored views are silent", () => {
    const { exp, scripts } = base();
    const r = experienceToArtifacts(exp, { title: "t" }, (ref) => scripts.get(ref));
    expect(r.findings).toEqual([]);
    expect(r.layout.views).toEqual([
      { id: "main", kind: "grid" },
      { id: "steps", kind: "wizard", title: "Setup" },
    ]);
    const plain = clone(exp);
    const steps = findNode(plain.root, viewContainerId("steps"));
    if (steps === undefined || !isContainer(steps)) throw new Error("no steps view");
    steps.role = undefined;
    expect(
      experienceToArtifacts(plain, { title: "t" }, (ref) => scripts.get(ref)).layout.views?.[1]
    ).toEqual({
      id: "steps",
      kind: "stack",
      title: "Setup",
    });
  });

  it("a stored view kind the container contradicts yields to the container, with a warn", () => {
    const { exp, fields, scripts } = base();
    const lying: DashboardFields = {
      ...fields,
      views: [
        { id: "main", kind: "doc" },
        { id: "steps", kind: "wizard" },
      ],
    };
    const r = experienceToArtifacts(exp, lying, (ref) => scripts.get(ref));
    expect(codes(r)).toEqual(["view-kind-mismatch"]);
    expect(r.findings[0]?.severity).toBe("warn");
    expect(r.layout.views?.[0]?.kind).toBe("grid");
    // A flow kind the container agrees with (a doc is a plain column) is kept as stored.
    const doc: DashboardFields = {
      ...fields,
      views: [
        { id: "main", kind: "grid" },
        { id: "steps", kind: "doc" },
      ],
    };
    const plain = clone(exp);
    const steps = findNode(plain.root, viewContainerId("steps"));
    if (steps === undefined || !isContainer(steps)) throw new Error("no steps view");
    steps.role = undefined;
    const d = experienceToArtifacts(plain, doc, (ref) => scripts.get(ref));
    expect(d.findings).toEqual([]);
    expect(d.layout.views?.[1]?.kind).toBe("doc");
  });

  it("a binding with no provider, a QuickJS script with no source, and a reshaper legacy cannot run are errors", () => {
    const { exp, fields, scripts } = base();
    expect(codes(experienceToArtifacts(exp, fields, () => undefined))).toEqual(["script-missing"]);

    const noProvider = clone(exp);
    noProvider.providers = {};
    expect(codes(experienceToArtifacts(noProvider, fields, (ref) => scripts.get(ref)))).toEqual([
      "unknown-handle",
    ]);

    const jsonPath = clone(exp);
    jsonPath.providers.OPQ_001.reshaping = { engine: "JSONPath", scriptRef: "rows[0]" };
    expect(codes(experienceToArtifacts(jsonPath, fields, (ref) => scripts.get(ref)))).toEqual([
      "unprojectable-reshaper",
    ]);

    // Legacy picks its built-in by (tool, componentType); a Named ref naming another pair would
    // silently run a different reshaper.
    const named = clone(exp);
    named.providers.OPQ_001.reshaping = { engine: "Named", scriptRef: "sales.summary|bar_chart" };
    expect(codes(experienceToArtifacts(named, fields, (ref) => scripts.get(ref)))).toEqual([
      "unprojectable-reshaper",
    ]);
    named.providers.OPQ_001.reshaping = { engine: "Named", scriptRef: "sales.summary|metric_card" };
    const ok = experienceToArtifacts(named, fields, (ref) => scripts.get(ref));
    expect(ok.findings).toEqual([]);
    expect(ok.manifest.nodes[0]?.reshape).toEqual({});
  });

  it("two components binding one handle write ONE manifest node (legacy's nodeByHandle serves the first) — a warn, since legacy's per-component lookups by componentId miss the second", () => {
    const { exp, fields, scripts } = base();
    const twin = clone(exp);
    const main = findNode(twin.root, viewContainerId("main"));
    if (main === undefined || !isContainer(main)) throw new Error("no main view");
    main.children.push({ ...semantic(twin, "rev"), id: "rev2", order: "z", row: 3, column: 1 });
    const r = experienceToArtifacts(twin, fields, (ref) => scripts.get(ref));
    expect(codes(r)).toEqual(["shared-handle"]);
    expect(r.findings[0]?.severity).toBe("warn");
    expect(r.findings[0]?.nodeId).toBe("rev2");
    expect(r.manifest.nodes.map((n) => [n.id, n.componentId, n.outputHandle])).toEqual([
      ["rev", "rev", "OPQ_001"],
    ]);
    expect(
      r.layout.components.filter((c) => c.opaqueHandle === "OPQ_001").map((c) => c.id)
    ).toEqual(["rev", "rev2"]);
  });

  it("binders of one handle with DIFFERENT widget types are an error: legacy's one node would reshape for the first type only", () => {
    const { exp, fields, scripts } = base();
    const twin = clone(exp);
    const main = findNode(twin.root, viewContainerId("main"));
    if (main === undefined || !isContainer(main)) throw new Error("no main view");
    main.children.push({
      ...semantic(twin, "rev"),
      id: "chart",
      type: "bar_chart",
      order: "z",
      row: 3,
      column: 1,
    });
    const r = experienceToArtifacts(twin, fields, (ref) => scripts.get(ref));
    expect(codes(r)).toEqual(["shared-handle-type-mismatch"]);
    expect(r.findings[0]?.severity).toBe("error");
    expect(r.findings[0]?.nodeId).toBe("chart");
  });

  it("a role prop outside what/why is dropped with an invalid-role warn (the forward rule, mirrored)", () => {
    const { exp, fields, scripts } = base();
    const odd = clone(exp);
    semantic(odd, "rev").props.role = "how";
    const r = experienceToArtifacts(odd, fields, (ref) => scripts.get(ref));
    expect(codes(r)).toEqual(["invalid-role"]);
    expect(r.findings[0]?.severity).toBe("warn");
    const rev = r.layout.components.find((c) => c.id === "rev");
    expect(rev).toBeDefined();
    expect(rev).not.toHaveProperty("role");
    expect(rev?.config).not.toHaveProperty("role");
    semantic(odd, "rev").props.role = "why";
    const ok = experienceToArtifacts(odd, fields, (ref) => scripts.get(ref));
    expect(ok.findings).toEqual([]);
    expect(ok.layout.components.find((c) => c.id === "rev")?.role).toBe("why");
  });

  it("a node on the root beside views is drawn below the first view's placed content, not over it", () => {
    const { exp, fields, scripts } = base();
    const loose = clone(exp);
    if (!isContainer(loose.root)) throw new Error("root is not a container");
    const main = findNode(loose.root, viewContainerId("main"));
    if (main === undefined || !isContainer(main)) throw new Error("no main view");
    main.children.push({
      ...semantic(loose, "s1"),
      id: "tall",
      order: "z",
      row: 2,
      rowSpan: 3,
      column: 5,
      span: 4,
    });
    loose.root.children.push({ ...semantic(loose, "s1"), id: "stray", order: "0" });
    const r = experienceToArtifacts(loose, fields, (ref) => scripts.get(ref));
    expect(codes(r)).toEqual(["root-node-in-first-view"]);
    const stray = r.layout.components.find((c) => c.id === "stray");
    expect(stray?.viewId).toBeUndefined();
    // main holds rev at y 0..2 and tall at y 1..4: the stray starts at 4.
    expect(stray?.position).toEqual({ x: 0, y: 4, w: 12, h: 2 });
  });

  // A pre-6.1 row after removing a widget another widget reads from: legacy's `stillNeeded`
  // kept node "a" with no component (applyOpsToArtifacts).
  const keptDependency = (): Parameters<typeof artifactsToExperience>[0] => ({
    dashboardId: "d",
    ownerId: "alice",
    layout: {
      blueprintId: "d",
      title: "t",
      components: [
        {
          id: "c",
          type: "metric_card",
          position: { x: 0, y: 0, w: 4, h: 2 },
          priority: "P1",
          opaqueHandle: "OPQ_002",
          config: {},
        },
      ],
    },
    manifest: {
      nodes: [
        {
          id: "a",
          componentId: "a",
          componentType: "data_table",
          outputHandle: "OPQ_001",
          tool: "sales.top_products",
          params: { limit: 5 },
          dependsOn: [],
          expectedSchemaHash: "h",
          reshape: {},
          priority: "P1",
        },
        {
          id: "c",
          componentId: "c",
          componentType: "metric_card",
          outputHandle: "OPQ_002",
          tool: "sales.summary",
          params: { sku: "{{nodes.a.output.rows[0].sku}}" },
          dependsOn: ["a"],
          expectedSchemaHash: "h",
          reshape: {},
          priority: "P1",
        },
      ],
    },
    intent: INTENT,
    meta: META,
  });

  it("a step another provider inlines, whose own component is gone, is written back as a component-less node (legacy's stillNeeded shape)", () => {
    const fwd = artifactsToExperience(keptDependency());
    expect(fwd.findings).toEqual([]);
    const r = experienceToArtifacts(must(fwd.experience), fwd.fields, (ref) =>
      fwd.scripts.get(ref)
    );
    expect(codes(r)).toEqual([]);
    expect(r.layout.components.map((c) => c.id)).toEqual(["c"]);
    expect(r.manifest.nodes.map((n) => n.id).sort()).toEqual(["a", "c"]);
    const kept = r.manifest.nodes.find((n) => n.id === "a");
    // What legacy runs a dependency by: its id, tool, arguments and pin.
    expect(kept).toMatchObject({
      id: "a",
      // Reserved: `:` is outside the component-id alphabet, so no live widget can share it.
      componentId: "dep:a",
      tool: "sales.top_products",
      params: { limit: 5 },
      dependsOn: [],
      expectedSchemaHash: "h",
    });
    // No component requests it, so its handle is its own and never a bound one.
    expect(r.layout.components.some((c) => c.opaqueHandle === kept?.outputHandle)).toBe(false);
    expect(r.manifest.nodes.find((n) => n.id === "c")?.params).toEqual({
      sku: "{{nodes.a.output.rows[0].sku}}",
    });
    // And it round-trips: the written row converts to the same tree and providers.
    const back = artifactsToExperience({
      ...keptDependency(),
      layout: r.layout,
      manifest: r.manifest,
    });
    expect(back.findings).toEqual([]);
    expect(must(back.experience).root).toEqual(must(fwd.experience).root);
    expect(must(back.experience).providers).toEqual(must(fwd.experience).providers);
  });

  it("a kept node never shadows a live widget whose id equals its step id (readers index nodes by componentId)", () => {
    const exp = must(artifactsToExperience(keptDependency()).experience);
    // A live widget "a" whose own step is "s_a" — a planner's step ids need not be node ids.
    const c = exp.providers.OPQ_002 as Experience["providers"][string];
    const own = c.executionGraph.at(-1) as (typeof c.executionGraph)[number];
    const live: Experience = {
      ...exp,
      root: {
        ...(exp.root as ContainerNode),
        children: [
          ...(exp.root as ContainerNode).children,
          {
            ...((exp.root as ContainerNode).children[0] as SemanticNode),
            id: "a",
            order: "z",
            column: 5,
            binding: { handle: "OPQ_009", priority: "P1" },
          },
        ],
      },
      providers: {
        ...exp.providers,
        OPQ_009: {
          ...c,
          handle: "OPQ_009",
          executionGraph: [{ ...own, stepId: "s_a", dependsOn: [], arguments: {} }],
        },
      },
    };
    const r = experienceToArtifacts(live, { title: "t" }, () => undefined);
    expect(codes(r)).toEqual([]);
    const byComponent = new Map(r.manifest.nodes.map((n) => [n.componentId, n]));
    expect(byComponent.get("a")?.id).toBe("s_a");
    expect(byComponent.get("dep:a")?.id).toBe("a");
  });

  it("an inlined step with no node of its own whose arguments legacy cannot express is still an error", () => {
    const exp = must(artifactsToExperience(keptDependency()).experience);
    const spec = exp.providers.OPQ_002 as Experience["providers"][string];
    const [dep, own] = spec.executionGraph;
    const broken: Experience = {
      ...exp,
      providers: {
        OPQ_002: {
          ...spec,
          executionGraph: [
            {
              ...(dep as (typeof spec.executionGraph)[number]),
              arguments: { x: "{{steps.z.output}}" },
            },
            own as (typeof spec.executionGraph)[number],
          ],
        },
      },
    };
    const r = experienceToArtifacts(broken, { title: "t" }, () => undefined);
    expect(codes(r)).toEqual(["dependency-not-projected"]);
    expect(r.findings[0]?.severity).toBe("error");
    expect(r.manifest.nodes.map((n) => n.id)).toEqual(["c"]);
  });

  it("an inlined step that differs from its own provider's step is a warn (legacy runs the node once, as its own)", () => {
    const fwd = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: {
        blueprintId: "d",
        title: "t",
        components: ["a", "c"].map((id, i) => ({
          id,
          type: "metric_card",
          position: { x: i * 4, y: 0, w: 4, h: 2 },
          priority: "P1" as const,
          opaqueHandle: `OPQ_${id}`,
          config: {},
        })),
      },
      manifest: {
        nodes: [
          {
            id: "a",
            componentId: "a",
            componentType: "metric_card",
            outputHandle: "OPQ_a",
            tool: "sales.summary",
            params: {},
            dependsOn: [],
            expectedSchemaHash: "h",
            reshape: {},
            priority: "P1",
          },
          {
            id: "c",
            componentId: "c",
            componentType: "metric_card",
            outputHandle: "OPQ_c",
            tool: "sales.summary",
            params: { x: "{{nodes.a.output.v}}" },
            dependsOn: ["a"],
            expectedSchemaHash: "h",
            reshape: {},
            priority: "P1",
          },
        ],
      },
      intent: INTENT,
      meta: META,
    });
    expect(fwd.findings).toEqual([]);
    const exp = clone(must(fwd.experience));
    const own = exp.providers.OPQ_a.executionGraph[0];
    if (own === undefined) throw new Error("no step");
    own.arguments = { region: "EU" };
    const r = experienceToArtifacts(exp, fwd.fields, (ref) => fwd.scripts.get(ref));
    expect(codes(r)).toEqual(["inlined-step-diverged"]);
    expect(r.findings[0]?.severity).toBe("warn");
  });

  it("a container nested inside a view is flattened into it, below the view's placed content, with a warn", () => {
    const { exp, fields, scripts } = base();
    const nested = clone(exp);
    const main = findNode(nested.root, viewContainerId("main"));
    if (main === undefined || !isContainer(main)) throw new Error("no main view");
    main.children.push({
      id: "box",
      order: "z",
      kind: "container",
      direction: "column",
      span: 12,
      children: [
        {
          id: "inner",
          order: "V",
          kind: "semantic",
          type: "note",
          typeVersion: "1.0.0",
          span: 6,
          props: { text: { key: "hi", fallback: "hi" } },
        },
      ],
    });
    const r = experienceToArtifacts(nested, fields, (ref) => scripts.get(ref));
    expect(codes(r)).toEqual(["nested-container"]);
    const inner = r.layout.components.find((c) => c.id === "inner");
    expect(inner).toMatchObject({
      viewId: "main",
      position: { x: 0, y: 2, w: 6, h: 2 },
      config: { text: "hi" },
    });
  });

  it("never throws: anything unforeseen is one convert-failed error", () => {
    const r = experienceToArtifacts({ root: null } as never, { title: "t" }, () => undefined);
    expect(codes(r)).toEqual(["convert-failed"]);
    expect(r.layout.components).toEqual([]);
    expect(r.manifest.nodes).toEqual([]);
  });
});
