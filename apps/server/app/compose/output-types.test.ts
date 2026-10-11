import { describe, expect, it } from "vitest";
import {
  type PlanComponent,
  type PlanIr,
  type PlanLayout,
  irToPlan,
  planToIr,
} from "../planner/plan";
import {
  SHAPE_FOR_TYPE,
  defaultSizeFor,
  isKnownWidget,
  knownWidgetTypes,
  registerWidget,
} from "./catalogue";
import { ComposePlanSchema, type PlannedComponent } from "./validate";

const comp = (id: string, over: Partial<PlanComponent> = {}): PlanComponent => ({
  id,
  type: "metric_card",
  position: { x: 0, y: 0, w: 3, h: 2 },
  priority: "P1",
  ...over,
});

const layout = (over: Partial<PlanLayout>): PlanLayout => ({
  blueprintId: "d",
  title: "t",
  components: [],
  ...over,
});

// ── The widget registry (open component types) ───────────────────────────────
describe("widget registry", () => {
  it("knows the built-ins and maps them to canonical shapes", () => {
    expect(isKnownWidget("timeseries_chart")).toBe(true);
    expect(isKnownWidget("nope")).toBe(false);
    expect(SHAPE_FOR_TYPE.data_table).toBe("table");
    expect(defaultSizeFor("metric_card")).toEqual({ w: 3, h: 2 });
    expect(knownWidgetTypes()).toContain("status_card");
  });

  it("accepts a newly registered widget type end-to-end (open set)", () => {
    registerWidget({
      type: "kpi_callout",
      canonicalShape: "status",
      shape: `{ "type": "status", ... }`,
      goodFor: "a highlighted callout",
      defaultSize: { w: 4, h: 2 },
    });
    expect(isKnownWidget("kpi_callout")).toBe(true);
    expect(SHAPE_FOR_TYPE.kpi_callout).toBe("status");
    // The plan schema (registry-gated) now accepts it — no schema change needed.
    const plan = ComposePlanSchema.parse({
      summary: "s",
      components: [dataComp("c1", "kpi_callout")],
    });
    expect(plan.components[0].type).toBe("kpi_callout");
  });
});

// ── The plan schema (open type + optional views) ─────────────────────────────
function dataComp(id: string, type: string, viewId?: string) {
  return {
    id,
    type,
    title: "T",
    role: "what",
    position: { x: 0, y: 0, w: 3, h: 2 },
    priority: "P1",
    ...(viewId !== undefined && { viewId }),
    dataPlan: { tool: "sales.summary", params: {} },
  };
}

describe("ComposePlanSchema — open type + views", () => {
  it("rejects an unregistered widget type", () => {
    expect(() =>
      ComposePlanSchema.parse({ summary: "s", components: [dataComp("c", "totally_unknown")] })
    ).toThrow();
  });

  it("accepts optional views + per-component viewId", () => {
    const plan = ComposePlanSchema.parse({
      summary: "s",
      components: [dataComp("c", "metric_card", "sec")],
      views: [{ id: "sec", kind: "doc", title: "Overview" }],
    });
    expect(plan.views?.[0].kind).toBe("doc");
    expect(plan.components[0].viewId).toBe("sec");
  });
});

// ── planToIr / irToPlan ─────────────────────────────────────
const pins = new Map([["sales.summary", "hash1"]]);
const plannedComp = (id: string, viewId?: string): PlannedComponent => ({
  id,
  type: "metric_card",
  title: "T",
  role: "what",
  position: { x: 0, y: 0, w: 3, h: 2 },
  ...(viewId !== undefined && { viewId }),
  priority: "P1",
  config: {},
  dataPlan: { tool: "sales.summary", params: {}, dependsOn: [] },
});

describe("planToIr", () => {
  it("does NOT emit views for a plain dashboard (byte-identical legacy shape)", () => {
    const { layout: out } = planToIr(
      { summary: "s", components: [plannedComp("a")] },
      "dash",
      "Title",
      pins
    );
    expect(out.views).toBeUndefined();
    expect(out.components[0].viewId).toBeUndefined();
    expect(out.components[0].opaqueHandle).toBe("OPQ_001");
  });

  it("emits views and carries viewId when the plan declares them", () => {
    const { layout: out } = planToIr(
      {
        summary: "s",
        components: [plannedComp("a", "sec")],
        views: [{ id: "sec", kind: "doc", title: "Overview" }],
      },
      "dash",
      "Title",
      pins
    );
    expect(out.views).toEqual([{ id: "sec", kind: "doc", title: "Overview" }]);
    expect(out.components[0].viewId).toBe("sec");
  });
});

// ── Static (data-less) widgets ───────────────────────────────────────────────
describe("static widgets (note)", () => {
  const noteComp = (id: string, text: string, viewId?: string) => ({
    id,
    type: "note",
    title: "T",
    role: "why",
    position: { x: 0, y: 0, w: 12, h: 2 },
    priority: "P2",
    config: { text },
    ...(viewId !== undefined && { viewId }),
  });

  it("accepts a note with config.text and no dataPlan", () => {
    const plan = ComposePlanSchema.parse({
      summary: "s",
      components: [noteComp("intro", "Hello.")],
    });
    expect(plan.components[0].dataPlan).toBeUndefined();
    expect(plan.components[0].config.text).toBe("Hello.");
  });

  it("rejects a note with empty config.text", () => {
    expect(() =>
      ComposePlanSchema.parse({ summary: "s", components: [noteComp("intro", "  ")] })
    ).toThrow();
  });

  it("rejects a data widget with no dataPlan", () => {
    expect(() =>
      ComposePlanSchema.parse({
        summary: "s",
        components: [
          {
            id: "m",
            type: "metric_card",
            title: "T",
            role: "what",
            position: { x: 0, y: 0, w: 3, h: 2 },
            priority: "P1",
            config: {},
          },
        ],
      })
    ).toThrow();
  });

  it("planToIr: a note gets NO handle and NO manifest node; handles stay contiguous", () => {
    const plan = ComposePlanSchema.parse({
      summary: "s",
      components: [noteComp("intro", "Overview."), dataComp("rev", "metric_card")],
    });
    const { layout: out, manifest } = planToIr(plan, "d", "T", pins);
    const note = out.components.find((c) => c.id === "intro");
    const metric = out.components.find((c) => c.id === "rev");
    expect(note?.opaqueHandle).toBeUndefined();
    expect(note?.config?.text).toBe("Overview.");
    expect(metric?.opaqueHandle).toBe("OPQ_001"); // numbering skips the static note
    expect(manifest.nodes).toHaveLength(1); // only the data component
    expect(manifest.nodes[0].componentId).toBe("rev");
  });
});

// ── Form widgets (interactive form-as-output) ────────────────────────────────
describe("form widgets", () => {
  const formComp = (config: unknown) => ({
    id: "f",
    type: "form",
    title: "Form",
    role: "what",
    position: { x: 0, y: 0, w: 12, h: 6 },
    priority: "P0",
    config,
  });
  const goodForm = {
    form: { fields: [{ name: "metric", label: "Metric", kind: "select", options: ["revenue"] }] },
    submit: { promptTemplate: "A {{metric}} dashboard" },
  };

  it("accepts a well-formed form component (config.form + config.submit)", () => {
    const plan = ComposePlanSchema.parse({ summary: "s", components: [formComp(goodForm)] });
    expect(plan.components[0].dataPlan).toBeUndefined();
    expect((plan.components[0].config as any).submit.promptTemplate).toContain("{{metric}}");
  });

  it("rejects a form with no fields", () => {
    expect(() =>
      ComposePlanSchema.parse({
        summary: "s",
        components: [formComp({ form: { fields: [] }, submit: { promptTemplate: "x" } })],
      })
    ).toThrow();
  });

  it("rejects a form missing submit.promptTemplate", () => {
    expect(() =>
      ComposePlanSchema.parse({ summary: "s", components: [formComp({ form: goodForm.form })] })
    ).toThrow();
  });
});

describe("irToPlan round-trips views + viewId", () => {
  it("reconstructs views and viewId from the plan IR", () => {
    const ir = {
      layout: layout({
        components: [comp("a", { viewId: "sec", type: "metric_card" })],
        views: [{ id: "sec", kind: "doc" }],
      }),
      manifest: {
        nodes: [
          {
            id: "a",
            componentId: "a",
            componentType: "metric_card",
            outputHandle: "OPQ_001",
            tool: "sales.summary",
            params: {},
            dependsOn: [],
            expectedSchemaHash: "h",
            reshape: {},
            priority: "P1" as const,
          },
        ],
      },
    } satisfies PlanIr;
    const plan = irToPlan(ir);
    expect(plan.summary).toBe(""); // the structure only: no prior instruction reaches the refine prompt
    expect(plan.views).toEqual([{ id: "sec", kind: "doc" }]);
    expect(plan.components[0].viewId).toBe("sec");
  });
});
