import { createDashboardHydration } from "@genui/ui-sdk";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { CanvasGrid } from "./CanvasGrid.js";
import { cellsOf } from "./cells.js";
import { testWire, tick, transportOf } from "./wire.test-support.js";

const wire = testWire([
  { id: "c1", title: "Alpha", handle: "A", span: 4, column: 1 },
  { id: "c2", title: "Beta", handle: "B", span: 4, column: 5, row: 1 },
]);

const cells = cellsOf(wire.blueprint, wire.inventory);

const metric = (value: number) => ({
  status: "SUCCESS" as const,
  data: { type: "metric" as const, value },
});
const transport = transportOf({ A: metric(11), B: metric(22) });
const mount = (t: ReturnType<typeof transportOf>) => {
  const hydration = createDashboardHydration({ transport: t, dashboardId: "dash" });
  hydration.load(wire);
  return hydration;
};

describe("CanvasGrid (Ink bridge over the loom hydration projection)", () => {
  it("each widget hydrates via its own slice and renders its value", async () => {
    const hydration = mount(transport);
    const { lastFrame } = render(
      <CanvasGrid
        cells={cells}
        hydration={hydration}
        termCols={120}
        focusedId="c1"
        refineContextId={null}
      />
    );
    await tick(60);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Alpha");
    expect(frame).toContain("Beta");
    expect(frame).toContain("11");
    expect(frame).toContain("22");
  });

  it("updating one handle updates only its widget's value; the other survives", async () => {
    const hydration = mount(transport);
    const { lastFrame } = render(
      <CanvasGrid
        cells={cells}
        hydration={hydration}
        termCols={120}
        focusedId="c1"
        refineContextId={null}
      />
    );
    await tick(60);
    hydration.seed({ A: { type: "metric", value: 999 } });
    await tick(60);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("999"); // A changed
    expect(frame).toContain("22"); // B untouched
    expect(frame).not.toContain("11");
  });
  it("draws an EMPTY answer as the localized no-data text, never an error", async () => {
    const hydration = mount(transportOf({ A: { status: "EMPTY" }, B: metric(22) }));
    const { lastFrame } = render(
      <CanvasGrid
        cells={cells}
        hydration={hydration}
        termCols={120}
        focusedId="c1"
        refineContextId={null}
      />
    );
    await tick(60);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("○ no data");
    expect(frame).not.toContain("⚠");
    expect(frame).toContain("22");
  });
});
