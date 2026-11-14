import { type ContainerNode, type Experience, genesis, walk } from "@loomwork/ui-core";
import { seal } from "@loomwork/ui-core/log";
import { describe, expect, it } from "vitest";
import { authoringPreviewWire } from "../services/experience";
import { previewHandleOf, withPreviewBindings } from "./preview";

const widget = (
  id: string,
  type: string,
  label: string,
  binding?: { handle: string; priority: "P1" }
) => ({
  id,
  order: id,
  kind: "semantic" as const,
  span: 6,
  type,
  typeVersion: "1.0.0",
  label: { key: label, fallback: label },
  props: {},
  ...(binding !== undefined && { binding }),
});

const root = (children: ContainerNode["children"]): ContainerNode => ({
  id: "root",
  order: "a",
  kind: "container",
  direction: "grid",
  span: 12,
  children,
});

const exp = (children: ContainerNode["children"]): Experience =>
  seal(
    genesis({
      experienceId: "bp_prev",
      intent: { objective: "Sales", source: "user" },
      meta: { author: "alice", createdAt: "2026-10-11T00:00:00Z", sourceKind: "prompt" },
      root: root(children),
    })
  );

describe("withPreviewBindings (the authoring preview's samples)", () => {
  const e = exp([
    widget("kpi", "metric_card", "Revenue"),
    widget("ts", "timeseries_chart", "Trend"),
    widget("bound", "bar_chart", "Bars", { handle: "OPQ_real", priority: "P1" }),
    widget("note", "note", "About"),
    widget("mystery", "no_such_type", "Mystery"),
  ]);

  it("binds every UNBOUND DATA node to a synthetic handle with a sample of the shape it draws", () => {
    const { experience, samples } = withPreviewBindings(e, "alice");
    expect(Object.keys(samples).sort()).toEqual(
      [previewHandleOf("kpi"), previewHandleOf("ts")].sort()
    );
    expect(samples[previewHandleOf("kpi")]?.type).toBe("metric");
    expect(samples[previewHandleOf("ts")]?.type).toBe("timeseries");
    const bindings: Record<string, string | undefined> = {};
    walk(experience.root, (n) => {
      if (n.kind === "semantic") bindings[n.id] = n.binding?.handle;
    });
    expect(bindings).toEqual({
      kpi: previewHandleOf("kpi"),
      ts: previewHandleOf("ts"),
      bound: "OPQ_real", // left alone: live data comes from hydrate
      note: undefined, // a static widget takes no data
      mystery: undefined, // an unknown type cannot be sampled
    });
  });

  it("never touches its input and is deterministic (a sample is a pure function of type and label)", () => {
    const before = JSON.stringify(e);
    const a = withPreviewBindings(e, "alice");
    expect(JSON.stringify(e)).toBe(before);
    expect(withPreviewBindings(e, "alice").samples).toEqual(a.samples);
  });

  it("never collides with a real handle: a declared provider or a binding named preview_<id> keeps it, the sample takes a free one", () => {
    const real = previewHandleOf("kpi");
    const clash = exp([
      widget("kpi", "metric_card", "Revenue"),
      widget("other", "bar_chart", "Bars", { handle: real, priority: "P1" }),
    ]);
    const { experience, samples } = withPreviewBindings(clash, "alice");
    const bound: Record<string, string | undefined> = {};
    walk(experience.root, (n) => {
      if (n.kind === "semantic") bound[n.id] = n.binding?.handle;
    });
    expect(bound.other).toBe(real);
    expect(bound.kpi).not.toBe(real);
    expect(Object.keys(samples)).toEqual([bound.kpi]);
    expect(samples[real]).toBeUndefined();
    // a declared provider counts too, even with no node bound to it
    const spec = { id: "x" } as unknown as Experience["providers"][string];
    const withProvider = {
      ...exp([widget("kpi", "metric_card", "Revenue")]),
      providers: { [real]: spec },
    };
    expect(Object.keys(withPreviewBindings(withProvider, "alice").samples)).not.toContain(real);
  });

  it("a synthetic handle has no dot (a binding path is `values.<handle>`)", () => {
    expect(previewHandleOf("n_ab12")).not.toContain(".");
  });
});

describe("authoringPreviewWire", () => {
  const e = exp([
    widget("kpi", "metric_card", "Revenue"),
    widget("bound", "bar_chart", "Bars", { handle: "OPQ_real", priority: "P1" }),
  ]);

  it("compiles the preview copy: samples ride beside it, the inventory is the version's own, the title is the lineage's", () => {
    const wire = authoringPreviewWire(e, "alice", "en", "My board");
    expect(wire.title).toBe("My board");
    expect(Object.keys(wire.samples)).toEqual([previewHandleOf("kpi")]);
    expect(wire.inventory.handles.map((h) => h.handle)).toEqual(["OPQ_real"]);
    const text = JSON.stringify(wire.blueprint);
    expect(text).toContain(`values.${previewHandleOf("kpi")}`);
    expect(text).toContain("values.OPQ_real");
    // the intent (the prompt that composed it) is never the title
    expect(text).not.toContain("Sales");
  });
});
