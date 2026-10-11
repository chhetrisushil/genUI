import {
  type Experience,
  type ExperienceNode,
  findNode,
  replay,
  validateExperience,
  walk,
} from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import { catalogFor } from "./catalog";
import {
  artifactsToExperience,
  blockingFindings,
  diffArtifacts,
  experienceToArtifacts,
  fieldsOf,
} from "./convert";
import {
  FIXTURE_USER_OWNER,
  legacyFixtures,
  registerFixtureUserWidget,
} from "./fixtures.test-support";

// Part B final fix wave: node replacement (C1/I3), the blocking-findings rule (I2), grid order
// keys (M1), legacy's exact template grammar (M2), and `text` on every kind legacy draws it for (M4).

const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" };
const INTENT = { objective: "x", source: "user" as const };

function must<T>(v: T | undefined): T {
  expect(v).toBeDefined();
  return v as T;
}
async function offline() {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan");
  if (fx === undefined) throw new Error("no offline-plan fixture");
  const r = artifactsToExperience({
    dashboardId: "d",
    ownerId: "alice",
    layout: fx.layout,
    manifest: fx.manifest,
    intent: INTENT,
    meta: META,
  });
  return { fx, r, exp: must(r.experience) };
}
/** A node as it stands, minus its sibling order key (a replaced node keeps the base's). */
const unordered = (n: ExperienceNode | undefined) => {
  if (n === undefined) return undefined;
  const { order: _o, ...rest } = n;
  return rest;
};
const codes = (fs: { code: string }[]) => fs.map((f) => f.code);

describe("diffArtifacts — a node whose type changes, or that loses a prop, label or binding, is REPLACED under the same id", () => {
  it("the variant checkpoint shape (buildWidgetVariantCheckpoint: same id, new type, new node + script) replaces the node, and the reverse writes the new type", async () => {
    const { fx, r, exp } = await offline();
    const id = "revenue_trend";
    const c0 = must(fx.layout.components.find((c) => c.id === id));
    expect(c0.type).toBe("timeseries_chart");
    // What services/dashboards.ts buildWidgetVariantCheckpoint writes for a type change.
    const script = '(() => ({ type: "table", columns: ["Day"], rows: [] }))()';
    const layout = {
      ...fx.layout,
      components: fx.layout.components.map((c) =>
        c.id === id ? { ...c, type: "data_table" as const } : c
      ),
    };
    const manifest = {
      nodes: fx.manifest.nodes.map((n) =>
        n.componentId === id
          ? { ...n, componentType: "data_table", dependsOn: [], reshape: { script } }
          : n
      ),
    };
    const input = { dashboardId: "d", ownerId: "alice", layout, manifest };
    const d = diffArtifacts(exp, input);
    expect(blockingFindings(d.findings)).toEqual([]);
    const rm = d.ops.findIndex((o) => o.type === "removeNode" && o.nodeId === id);
    const ins = d.ops.findIndex((o) => o.type === "insertNode" && o.node.id === id);
    expect(rm).toBeGreaterThanOrEqual(0);
    expect(ins).toBeGreaterThan(rm);
    const after = replay(exp, d.ops);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    const fresh = must(artifactsToExperience({ ...input, intent: INTENT, meta: META }).experience);
    expect(unordered(findNode(after.value.root, id))).toEqual(unordered(findNode(fresh.root, id)));
    expect(findNode(after.value.root, id)?.order).toBe(findNode(exp.root, id)?.order);
    expect(validateExperience(after.value, catalogFor("alice"), "web").ok).toBe(true);
    const scripts = new Map([...r.scripts, ...d.scripts]);
    const back = experienceToArtifacts(after.value, fieldsOf(layout), (ref) => scripts.get(ref));
    expect(blockingFindings(back.findings)).toEqual([]);
    expect(back.layout.components.find((c) => c.id === id)?.type).toBe("data_table");
    expect(back.manifest.nodes.find((n) => n.componentId === id)?.componentType).toBe("data_table");
  });

  const base = {
    blueprintId: "d",
    title: "t",
    components: [
      {
        id: "rev",
        type: "metric_card" as const,
        title: "Revenue",
        role: "what" as const,
        position: { x: 0, y: 0, w: 4, h: 2 },
        priority: "P0" as const,
        opaqueHandle: "OPQ_001",
        config: { unit: "USD" },
      },
    ],
  };
  const node = {
    id: "rev",
    componentId: "rev",
    componentType: "metric_card",
    outputHandle: "OPQ_001",
    tool: "sales.summary",
    params: { from: "$now-30d", to: "$now" },
    dependsOn: [],
    expectedSchemaHash: "h",
    reshape: {},
    priority: "P0" as const,
  };
  const baseExp = (): Experience =>
    must(
      artifactsToExperience({
        dashboardId: "d",
        ownerId: "alice",
        layout: base,
        manifest: { nodes: [node] },
        intent: INTENT,
        meta: META,
      }).experience
    );
  const cases: [string, typeof base, { nodes: (typeof node)[] }][] = [
    [
      "a removed title",
      { ...base, components: [{ ...base.components[0], title: undefined as never }] },
      { nodes: [node] },
    ],
    [
      "a removed config key",
      { ...base, components: [{ ...base.components[0], config: {} as never }] },
      { nodes: [node] },
    ],
    [
      "a removed role",
      { ...base, components: [{ ...base.components[0], role: undefined as never }] },
      { nodes: [node] },
    ],
    [
      "a removed binding (the widget became a note)",
      {
        ...base,
        components: [
          {
            ...base.components[0],
            type: "note" as never,
            opaqueHandle: undefined as never,
            config: { text: "hi" } as never,
          },
        ],
      },
      { nodes: [] },
    ],
    [
      "a removed binding (same type)",
      { ...base, components: [{ ...base.components[0], opaqueHandle: undefined as never }] },
      { nodes: [] },
    ],
  ];
  for (const [name, layout, manifest] of cases)
    it(`clears ${name} by replacement — no leftover, no *-not-cleared warn`, () => {
      const b = baseExp();
      const d = diffArtifacts(b, { dashboardId: "d", ownerId: "alice", layout, manifest });
      for (const c of ["label-not-cleared", "props-not-removed", "binding-not-cleared"])
        expect(codes(d.findings), name).not.toContain(c);
      expect(
        d.ops.some((o) => o.type === "removeNode" && o.nodeId === "rev"),
        name
      ).toBe(true);
      const after = replay(b, d.ops);
      expect(after.ok, name).toBe(true);
      if (!after.ok) return;
      const fresh = artifactsToExperience({
        dashboardId: "d",
        ownerId: "alice",
        layout,
        manifest,
        intent: INTENT,
        meta: META,
      });
      expect(unordered(findNode(after.value.root, "rev")), name).toEqual(
        unordered(findNode(must(fresh.experience).root, "rev"))
      );
      expect(Object.keys(after.value.providers), name).toEqual(
        Object.keys(must(fresh.experience).providers)
      );
    });

  it("an unchanged node is not replaced (the diff is idempotent)", () => {
    const b = baseExp();
    expect(
      diffArtifacts(b, {
        dashboardId: "d",
        ownerId: "alice",
        layout: base,
        manifest: { nodes: [node] },
      }).ops
    ).toEqual([]);
  });
});

describe("blockingFindings — the one gate", () => {
  it("is every error except unresolved-template / provider-template-unknown-step (spec §3.8.6)", () => {
    const f = [
      { code: "unresolved-template", severity: "error" as const, message: "" },
      { code: "provider-template-unknown-step", severity: "error" as const, message: "" },
      { code: "schema-unpinned", severity: "error" as const, message: "" },
      { code: "dangling-depends-on", severity: "warn" as const, message: "" },
    ];
    expect(codes(blockingFindings(f))).toEqual(["schema-unpinned"]);
  });

  const dangling = (params: Record<string, unknown>) =>
    artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: {
        blueprintId: "d",
        title: "t",
        components: [
          {
            id: "stock",
            type: "status_card",
            title: "Stock",
            position: { x: 0, y: 0, w: 4, h: 2 },
            priority: "P1",
            opaqueHandle: "OPQ_001",
            config: {},
          },
        ],
      },
      manifest: {
        nodes: [
          {
            id: "stock",
            componentId: "stock",
            componentType: "status_card",
            outputHandle: "OPQ_001",
            tool: "inventory.levels",
            params,
            dependsOn: ["gone"],
            expectedSchemaHash: "h",
            reshape: { script: "(() => ({ type: 'status', level: 'ok', headline: 'x' }))()" },
            priority: "P1",
          },
        ],
      },
      intent: INTENT,
      meta: META,
    });

  it("a dependsOn naming a missing node with NO template is a dangling-depends-on warn (legacy's selectWaves ignores it)", () => {
    const r = dangling({ skus: ["A"] });
    expect(codes(r.findings)).toEqual(["dangling-depends-on"]);
    expect(r.findings[0].severity).toBe("warn");
    expect(blockingFindings(r.findings)).toEqual([]);
  });

  it("a template naming a missing node stays unresolved-template (an error blockingFindings exempts)", () => {
    const r = dangling({ skus: ["{{nodes.gone.output.rows[0].sku}}"] });
    expect(codes(r.findings)).toEqual(["unresolved-template"]);
    expect(r.findings[0].severity).toBe("error");
    expect(blockingFindings(r.findings)).toEqual([]);
  });
});

describe("diffArtifacts — grid inserts mint order keys after the base siblings", () => {
  it("a note inserted into a populated grid gets an order key no base sibling has", async () => {
    const { fx, exp } = await offline();
    const note = {
      id: "newnote",
      type: "note" as const,
      title: "N",
      position: { x: 0, y: 0, w: 12, h: 1 },
      priority: "P2" as const,
      config: { text: "hello" },
    };
    const layout = {
      ...fx.layout,
      components: [
        note,
        ...fx.layout.components.map((c) => ({
          ...c,
          position: { ...c.position, y: c.position.y + 1 },
        })),
      ],
    };
    const d = diffArtifacts(exp, {
      dashboardId: "d",
      ownerId: "alice",
      layout,
      manifest: fx.manifest,
    });
    const after = replay(exp, d.ops);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    const orders: string[] = [];
    walk(after.value.root, (n, p) => {
      if (p?.id === after.value.root.id) orders.push(n.order);
    });
    expect(new Set(orders).size).toBe(orders.length);
  });
});

describe("templates follow legacy's DEP_TEMPLATE exactly", () => {
  it("a bare {{nodes.a.output}} is a literal (no dependency, not rewritten) with a bare-node-template warn", async () => {
    const { fx } = await offline();
    const depNode = must(fx.manifest.nodes.find((n) => n.dependsOn.length > 0));
    const up = depNode.dependsOn[0] as string;
    const manifest = {
      nodes: fx.manifest.nodes.map((n) =>
        n.id === depNode.id ? { ...n, params: { ...n.params, extra: `{{nodes.${up}.output}}` } } : n
      ),
    };
    const r = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest,
      intent: INTENT,
      meta: META,
    });
    expect(codes(r.findings)).toEqual(["bare-node-template"]);
    expect(r.findings[0].severity).toBe("warn");
    const step = must(
      Object.values(must(r.experience).providers)
        .flatMap((p) => p.executionGraph)
        .find((s) => s.stepId === depNode.id)
    );
    expect(step.arguments.extra).toBe(`{{nodes.${up}.output}}`);
  });
});

describe("text on every kind legacy draws it for (a handle-less component's config.text)", () => {
  it("a form, a control panel and a static user component keep config.text as a text prop, and the reverse writes it back", () => {
    registerFixtureUserWidget();
    const comps = [
      {
        id: "f",
        type: "form",
        title: "F",
        position: { x: 0, y: 0, w: 6, h: 4 },
        priority: "P2" as const,
        config: {
          text: "Fill this in",
          form: { fields: [{ name: "m", label: "M", kind: "text" }] },
          submit: { promptTemplate: "{{m}}" },
        },
      },
      {
        id: "k",
        type: "controls",
        title: "K",
        position: { x: 6, y: 0, w: 6, h: 2 },
        priority: "P2" as const,
        config: { text: "Pick", controls: [] },
      },
      {
        id: "u",
        type: "kpi_badge",
        title: "U",
        position: { x: 0, y: 4, w: 3, h: 2 },
        priority: "P2" as const,
        config: { text: "Badge", a2uiData: { v: 1 } },
      },
    ];
    const layout = { blueprintId: "d", title: "t", components: comps };
    const r = artifactsToExperience({
      dashboardId: "d",
      ownerId: FIXTURE_USER_OWNER,
      layout: layout as never,
      manifest: { nodes: [] },
      intent: INTENT,
      meta: META,
    });
    expect(codes(r.findings)).not.toContain("undeclared-prop");
    const exp = must(r.experience);
    expect(findNode(exp.root, "f")).toMatchObject({
      props: { text: { key: "Fill this in", fallback: "Fill this in" } },
    });
    expect(findNode(exp.root, "k")).toMatchObject({ props: { text: { key: "Pick" } } });
    expect(findNode(exp.root, "u")).toMatchObject({ props: { text: { key: "Badge" } } });
    expect(validateExperience(exp, catalogFor(FIXTURE_USER_OWNER), "web").ok).toBe(true);
    const back = experienceToArtifacts(exp, fieldsOf(layout as never), () => undefined);
    for (const [id, text] of [
      ["f", "Fill this in"],
      ["k", "Pick"],
      ["u", "Badge"],
    ])
      expect(back.layout.components.find((c) => c.id === id)?.config?.text).toBe(text);
  });
});

describe("experienceToArtifacts — a step reference legacy cannot resolve is never written", () => {
  it("a bare {{steps.a.output}} argument (no path; what a planner can write) is an unprojectable-template error naming the node and argument, and the node is not written", async () => {
    const { fx, exp } = await offline();
    const depNode = must(fx.manifest.nodes.find((n) => n.dependsOn.length > 0));
    const up = depNode.dependsOn[0] as string;
    const spec = must(exp.providers[depNode.outputHandle]);
    const graph = spec.executionGraph.map((s) =>
      s.stepId === depNode.id
        ? { ...s, arguments: { ...s.arguments, whole: `{{steps.${up}.output}}` } }
        : s
    );
    const edited = {
      ...exp,
      providers: { ...exp.providers, [depNode.outputHandle]: { ...spec, executionGraph: graph } },
    };
    const back = experienceToArtifacts(edited, fieldsOf(fx.layout), () => "(() => ({}))()");
    const f = back.findings.filter((x) => x.code === "unprojectable-template");
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("error");
    expect(f[0].message).toContain(`"${depNode.id}"`);
    expect(f[0].message).toContain('"whole"');
    expect(blockingFindings(back.findings).map((x) => x.code)).toContain("unprojectable-template");
    expect(back.manifest.nodes.find((n) => n.id === depNode.id)).toBeUndefined();
    expect(JSON.stringify(back.manifest)).not.toContain(`{{nodes.${up}.output}}`);
  });

  it("a full-path step reference still projects to legacy's node template", async () => {
    const { fx, exp, r } = await offline();
    const back = experienceToArtifacts(exp, fieldsOf(fx.layout), (ref) => r.scripts.get(ref));
    expect(back.findings.filter((x) => x.code === "unprojectable-template")).toEqual([]);
    const dep = must(back.manifest.nodes.find((n) => n.dependsOn.length > 0));
    expect(JSON.stringify(dep.params)).toMatch(/\{\{nodes\.[^.}]+\.output\.[^}]+\}\}/);
  });
});

describe("provider-template-unknown-step exemption is safe only because templates fold into dependsOn", () => {
  it("a template reading another data node, NOT listed in dependsOn, still orders that node first and validates clean", () => {
    const comp = (id: string, handle: string) => ({
      id,
      type: "status_card" as const,
      title: id,
      position: { x: 0, y: 0, w: 4, h: 2 },
      priority: "P1" as const,
      opaqueHandle: handle,
      config: {},
    });
    const dataNode = (id: string, handle: string, params: Record<string, unknown>) => ({
      id,
      componentId: id,
      componentType: "status_card",
      outputHandle: handle,
      tool: "inventory.levels",
      params,
      dependsOn: [] as string[],
      expectedSchemaHash: "h",
      reshape: { script: "(() => ({ type: 'status', level: 'ok', headline: 'x' }))()" },
      priority: "P1" as const,
    });
    const r = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: {
        blueprintId: "d",
        title: "t",
        components: [comp("first", "OPQ_001"), comp("second", "OPQ_002")],
      },
      manifest: {
        nodes: [
          dataNode("first", "OPQ_001", {}),
          dataNode("second", "OPQ_002", { skus: ["{{nodes.first.output.rows[0].sku}}"] }),
        ],
      },
      intent: INTENT,
      meta: META,
    });
    const exp = must(r.experience);
    const steps = exp.providers.OPQ_002?.executionGraph ?? [];
    const second = must(steps.find((s) => s.stepId === "second"));
    // the folded dependency is what makes loom-ui's "does not run before it" variant unreachable
    expect(second.dependsOn).toContain("first");
    expect(steps.map((s) => s.stepId).indexOf("first")).toBeLessThan(
      steps.map((s) => s.stepId).indexOf("second")
    );
    const bad = validateExperience(exp, catalogFor("alice"), "web").findings.filter(
      (f) => f.code === "provider-template-unknown-step"
    );
    expect(bad).toEqual([]);
  });
});
