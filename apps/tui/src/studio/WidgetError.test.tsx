import type { PublicLayoutSchema } from "@genui/shared";
import { HydrationController } from "@genui/ui-sdk";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";

// A widget's error is rendered from the server's PUBLIC code through the reader's catalogue —
// never loom-ui's English text with its opaque `handle "…": ` prefix.
vi.mock("../i18n.js", () => ({ locale: "de", t: (k: string) => `[de] ${k}` }));

const { CanvasGrid } = await import("./CanvasGrid.js");

const layout: PublicLayoutSchema = {
  blueprintId: "bp",
  title: "Ops",
  components: [
    {
      id: "c1",
      type: "metric_card",
      title: "Alpha",
      position: { x: 0, y: 0, w: 6, h: 2 },
      opaqueHandle: "A",
      priority: "P0",
    },
  ],
};

describe("a widget error in the reader's language (de)", () => {
  it("renders the code's catalogue text, neutral while a repair is pending", async () => {
    const hydration = new HydrationController(
      async (req) => ({
        batchId: req.batchId,
        results: req.requests.map((r) => ({
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          status: "ERROR" as const,
          errorCode: "schema-drift",
          error: 'handle "A": input schema changed; waiting for a repair',
        })),
      }),
      "dash"
    );
    const { lastFrame } = render(
      <CanvasGrid
        layout={layout}
        hydration={hydration}
        termCols={160}
        focusedId="c1"
        refineContextId={null}
      />
    );
    await new Promise((r) => setTimeout(r, 20));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("[de] This widget");
    expect(frame).not.toContain('handle "A"');
    expect(frame).not.toContain("schema changed");
  });
});
