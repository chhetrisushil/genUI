import type { ExperienceWire } from "@genui/shared";
import { createDashboardHydration } from "@genui/ui-sdk";
import { type Blueprint, blueprint$, cell, flex, grid } from "@loom/blueprint-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardCanvas } from "./dashboard-canvas.js";
import type { WidgetFrame } from "./widget-frame.js";
import "./dashboard-canvas.js";

// happy-dom has no IntersectionObserver: a recording stand-in a test can drive.
class FakeIO {
  static all: FakeIO[] = [];
  observed = new Set<Element>();
  constructor(readonly cb: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
    FakeIO.all.push(this);
  }
  observe(el: Element): void {
    this.observed.add(el);
  }
  disconnect(): void {
    this.observed.clear();
  }
  unobserve(el: Element): void {
    this.observed.delete(el);
  }
  fire(target: Element, isIntersecting: boolean): void {
    this.cb([{ target, isIntersecting }]);
  }
}
const liveIO = (): FakeIO => FakeIO.all[FakeIO.all.length - 1] as FakeIO;

const HYD = "loom-ui.hydration";
const widget = (id: string, kind = "Kpi", handle = `h-${id}`) =>
  ({
    _tag: "Widget",
    id,
    kind,
    title: id,
    props: {},
    binding: { projectionId: HYD, path: `values.${handle}`, status: { path: `status.${handle}` } },
  }) as never;
const note = (id: string) =>
  ({ _tag: "Widget", id, kind: "Note", title: id, props: { text: id } }) as never;

const gridBp = (cells: [string, { row: number; column: number }][]): Blueprint =>
  blueprint$({
    id: "d@1",
    title: "Dash",
    projections: [HYD],
    layout: grid({
      columns: 12,
      children: cells.map(([id, p]) => cell(4, widget(id), { ...p, rowSpan: 2 })),
    }),
  });
const wizardBp = (): Blueprint =>
  blueprint$({
    id: "w@1",
    title: "Wizard",
    projections: [HYD],
    layout: flex({
      direction: "column",
      role: "wizard",
      children: [widget("a"), widget("b"), note("c")],
    }),
  });

const wireOf = (blueprint: Blueprint): ExperienceWire => ({
  blueprint,
  inventory: {
    handles: [
      { handle: "h-a", priority: "P0" },
      { handle: "h-b", priority: "P2" },
    ],
  } as never,
  dashboard: { title: "Dash" },
});

const mountCanvas = async (wire: ExperienceWire) => {
  const hydration = createDashboardHydration({
    transport: async (req) => ({
      batchId: req.batchId,
      results: req.requests.map((r) => ({
        componentId: r.componentId,
        opaqueHandle: r.opaqueHandle,
        status: "SUCCESS" as const,
        data: { type: "metric", value: 1 },
      })),
    }),
    dashboardId: "d",
  });
  const canvas = document.createElement("dashboard-canvas") as DashboardCanvas;
  canvas.hydration = hydration;
  document.body.append(canvas);
  canvas.wire = wire;
  await canvas.updateComplete;
  return { canvas, hydration, root: canvas.shadowRoot as ShadowRoot };
};

beforeEach(() => {
  FakeIO.all = [];
  vi.stubGlobal("IntersectionObserver", FakeIO);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("dashboard-canvas", () => {
  it("renders every widget in a frame, no <h1>, and keeps the SAME frame when a cell moves", async () => {
    const { canvas, root } = await mountCanvas(
      wireOf(
        gridBp([
          ["a", { row: 1, column: 1 }],
          ["b", { row: 1, column: 5 }],
        ])
      )
    );
    expect(root.querySelectorAll("[data-widget-id] > widget-frame")).toHaveLength(2);
    expect(root.querySelector("h1")).toBeNull();
    const before = root.querySelector('[data-widget-id="a"] > widget-frame');
    const host = root.querySelector('[data-widget-id="a"]') as HTMLElement;
    expect(host.style.gridColumn).toBe("1 / span 4");
    canvas.wire = wireOf(
      gridBp([
        ["a", { row: 3, column: 9 }],
        ["b", { row: 1, column: 5 }],
      ])
    );
    await canvas.updateComplete;
    expect(host.style.gridColumn).toBe("9 / span 4");
    expect(host.style.gridRow).toBe("3 / span 2");
    expect(root.querySelector('[data-widget-id="a"] > widget-frame')).toBe(before);
  });

  it("pages a wizard view through the container renderer and stays on its step across a value-only update and a recompose that keeps the container", async () => {
    const { canvas, hydration, root } = await mountCanvas(wireOf(wizardBp()));
    const wizard = root.querySelector('[data-container-role="wizard"]') as HTMLElement;
    expect(wizard).not.toBeNull();
    const shown = () =>
      [...wizard.querySelectorAll<HTMLElement>("[data-widget-id]")]
        .filter((e) => !e.hidden)
        .map((e) => e.dataset.widgetId);
    expect(shown()).toEqual(["a"]);
    (wizard.querySelector(".wizard-nav button:last-child") as HTMLButtonElement).click();
    expect(shown()).toEqual(["b"]);
    // A VALUE-only update: the hydrated data of the shown step changes; nothing remounts.
    const frameB = wizard.querySelector('[data-widget-id="b"] > widget-frame') as WidgetFrame;
    hydration.seed({ "h-b": { type: "metric", value: 99 } });
    await vi.waitFor(() => expect(frameB.value).toEqual({ type: "metric", value: 99 }));
    expect(wizard.querySelector('[data-widget-id="b"] > widget-frame')).toBe(frameB);
    expect(shown()).toEqual(["b"]);
    // A recompose that renames the shown step's title keeps the container and the step.
    const renamed = blueprint$({
      id: "w@2",
      title: "Wizard",
      projections: [HYD],
      layout: flex({
        direction: "column",
        role: "wizard",
        children: [widget("a"), { ...(widget("b") as object), title: "B2" } as never, note("c")],
      }),
    });
    canvas.wire = wireOf(renamed);
    await canvas.updateComplete;
    expect(shown()).toEqual(["b"]);
    expect(wizard.querySelector('[data-widget-id="b"] > widget-frame')).toBe(frameB);
  });

  it("reports visibility keyed by NODE id, and re-observes after a recompose", async () => {
    const wire = wireOf(
      gridBp([
        ["a", { row: 1, column: 1 }],
        ["b", { row: 1, column: 5 }],
      ])
    );
    const { canvas, hydration, root } = await mountCanvas(wire);
    const visible = vi.spyOn(hydration, "markVisible");
    const hidden = vi.spyOn(hydration, "markHidden");
    const hostB = root.querySelector('[data-widget-id="b"]') as HTMLElement;
    liveIO().fire(hostB, true);
    expect(visible).toHaveBeenCalledWith("b");
    liveIO().fire(hostB, false);
    expect(hidden).toHaveBeenCalledWith("b");
    expect(visible).not.toHaveBeenCalledWith("h-b");
    const first = liveIO();
    canvas.wire = wireOf(
      gridBp([
        ["a", { row: 3, column: 1 }],
        ["b", { row: 1, column: 5 }],
      ])
    );
    await canvas.updateComplete;
    const second = liveIO();
    expect(second).not.toBe(first);
    expect(second.observed.size).toBe(2); // every host re-observed: visibility is re-reported
  });

  it("seeds a frozen snapshot instead of loading, and marks an absent handle as an error", async () => {
    const hydration = createDashboardHydration({
      transport: async () => {
        throw new Error("a frozen canvas must not touch the network");
      },
      dashboardId: "d",
    });
    const canvas = document.createElement("dashboard-canvas") as DashboardCanvas;
    canvas.hydration = hydration;
    canvas.frozenData = { "h-a": { type: "metric", value: 7 } };
    document.body.append(canvas);
    canvas.wire = wireOf(
      gridBp([
        ["a", { row: 1, column: 1 }],
        ["b", { row: 1, column: 5 }],
      ])
    );
    await canvas.updateComplete;
    expect(hydration.store.value("h-a")).toEqual({ type: "metric", value: 7 });
    expect(hydration.store.status("h-b")?.state).toBe("error");
    expect(FakeIO.all).toHaveLength(0);
  });
  it("sizes a chart frame OUTSIDE a grid by a stylesheet rule (not a style read), and leaves a grid cell its full box", async () => {
    const { DashboardCanvas: Canvas } = await import("./dashboard-canvas.js");
    const css = String((Canvas.styles as { cssText?: string }).cssText ?? Canvas.styles);
    expect(css).toMatch(/\[data-widget-id\] > widget-frame\[data-chart\]\s*\{\s*height: 260px/);
    expect(css).toMatch(
      /\[data-layout="grid"\] > \[data-widget-id\] > widget-frame\[data-chart\]\s*\{\s*height: 100%/
    );
    // The grid rule comes LATER: at equal specificity the later rule wins inside a grid.
    expect(
      css.indexOf('[data-layout="grid"] > [data-widget-id] > widget-frame[data-chart]')
    ).toBeGreaterThan(css.indexOf("[data-widget-id] > widget-frame[data-chart]"));
  });

  describe("wire-derived frame context (every surface, no page wiring)", () => {
    const spec = (name: string, appliesTo: string[], scope: "dashboard" | "widget") =>
      ({
        name,
        label: name,
        kind: "string",
        control: "param",
        required: false,
        appliesTo,
        scope,
      }) as never;
    const filteredWire = (): ExperienceWire => ({
      ...wireOf(
        gridBp([
          ["a", { row: 1, column: 1 }],
          ["b", { row: 1, column: 5 }],
        ])
      ),
      dashboard: {
        title: "Dash",
        filters: {
          dashboard: [spec("region", ["a", "b"], "dashboard")],
          byComponent: {
            a: [spec("region", ["a", "b"], "dashboard"), spec("tier", ["a"], "widget")],
          },
        },
      } as never,
    });

    it("fills the widgets' own filters and the inventory priorities from the wire alone", async () => {
      const { root } = await mountCanvas(filteredWire());
      const frameA = root.querySelector('[data-widget-id="a"] > widget-frame') as WidgetFrame;
      const frameB = root.querySelector('[data-widget-id="b"] > widget-frame') as WidgetFrame;
      await frameA.updateComplete;
      await frameB.updateComplete;
      // The widget's OWN dimension (not the dashboard-scope one the bar owns) gets a filter pin.
      expect(frameA.shadowRoot?.querySelector('button[title="Filter this widget"]')).not.toBeNull();
      expect(frameB.shadowRoot?.querySelector('button[title="Filter this widget"]')).toBeNull();
    });

    it("gives a frozen snapshot no widget filters (no live tool behind them)", async () => {
      const hydration = createDashboardHydration({
        transport: async () => {
          throw new Error("frozen");
        },
        dashboardId: "d",
      });
      const canvas = document.createElement("dashboard-canvas") as DashboardCanvas;
      canvas.hydration = hydration;
      canvas.frozenData = { "h-a": { type: "metric", value: 1 } };
      document.body.append(canvas);
      canvas.wire = filteredWire();
      await canvas.updateComplete;
      expect(canvas.frame.filters.size).toBe(0);
      const frameA = canvas.shadowRoot?.querySelector(
        '[data-widget-id="a"] > widget-frame'
      ) as WidgetFrame;
      await frameA.updateComplete;
      expect(frameA.shadowRoot?.querySelector('button[title="Filter this widget"]')).toBeNull();
    });

    it("re-derives when the wire is replaced", async () => {
      const { canvas } = await mountCanvas(filteredWire());
      expect([...canvas.frame.filters.keys()]).toEqual(["a"]);
      expect(canvas.frame.priorities.get("a")).toBe("P0");
      canvas.wire = wireOf(gridBp([["b", { row: 1, column: 1 }]]));
      await canvas.updateComplete;
      expect(canvas.frame.filters.size).toBe(0);
      expect(canvas.frame.priorities.get("b")).toBe("P2");
    });
  });
});
