import type { HydrateRequest, HydrationResponse, PublicLayoutSchema } from "@genui/shared";
import { HydrationController } from "@genui/ui-sdk";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { CanvasGrid } from "./CanvasGrid.js";

const layout: PublicLayoutSchema = {
  blueprintId: "bp",
  title: "Ops",
  components: [
    {
      id: "c1",
      type: "metric_card",
      title: "Alpha",
      position: { x: 0, y: 0, w: 4, h: 2 },
      opaqueHandle: "A",
      priority: "P0",
    },
    {
      id: "c2",
      type: "metric_card",
      title: "Beta",
      position: { x: 4, y: 0, w: 4, h: 2 },
      opaqueHandle: "B",
      priority: "P0",
    },
  ],
};

const valueFor: Record<string, number> = { A: 11, B: 22 };
async function transport(req: HydrateRequest): Promise<HydrationResponse> {
  return {
    batchId: req.batchId,
    results: req.requests.map((r) => ({
      componentId: r.componentId,
      opaqueHandle: r.opaqueHandle,
      status: "SUCCESS" as const,
      data: { type: "metric" as const, value: valueFor[r.opaqueHandle] ?? 0 },
    })),
  };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

describe("CanvasGrid (Ink bridge over the loom hydration projection)", () => {
  it("each widget hydrates via its own slice and renders its value", async () => {
    const hydration = new HydrationController(transport, "dash");
    const { lastFrame } = render(
      <CanvasGrid
        layout={layout}
        hydration={hydration}
        termCols={120}
        focusedId="c1"
        refineContextId={null}
      />
    );
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Alpha");
    expect(frame).toContain("Beta");
    expect(frame).toContain("11");
    expect(frame).toContain("22");
  });

  it("updating one handle updates only its widget's value; the other survives", async () => {
    const hydration = new HydrationController(transport, "dash");
    const { lastFrame } = render(
      <CanvasGrid
        layout={layout}
        hydration={hydration}
        termCols={120}
        focusedId="c1"
        refineContextId={null}
      />
    );
    await tick();
    hydration.seed({ A: { type: "metric", value: 999 } });
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("999"); // A changed
    expect(frame).toContain("22"); // B untouched
    expect(frame).not.toContain("11");
  });
  it("draws an EMPTY answer as the localized no-data text, never an error", async () => {
    const hydration = new HydrationController(
      async (req) => ({
        batchId: req.batchId,
        results: req.requests.map((r) =>
          r.opaqueHandle === "A"
            ? { componentId: r.componentId, opaqueHandle: r.opaqueHandle, status: "EMPTY" as const }
            : {
                componentId: r.componentId,
                opaqueHandle: r.opaqueHandle,
                status: "SUCCESS" as const,
                data: { type: "metric" as const, value: 22 },
              }
        ),
      }),
      "dash"
    );
    const { lastFrame } = render(
      <CanvasGrid
        layout={layout}
        hydration={hydration}
        termCols={120}
        focusedId="c1"
        refineContextId={null}
      />
    );
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("○ no data");
    expect(frame).not.toContain("⚠");
    expect(frame).toContain("22");
  });
});
