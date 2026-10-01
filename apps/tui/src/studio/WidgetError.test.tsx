import { createDashboardHydration } from "@genui/ui-sdk";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";

// A widget's error is rendered from the server's PUBLIC code through the reader's catalogue —
// never loom-ui's English text with its opaque `handle "…": ` prefix.
vi.mock("../i18n.js", () => ({ locale: "de", t: (k: string) => `[de] ${k}` }));

const { CanvasGrid } = await import("./CanvasGrid.js");
const { testWire, transportOf } = await import("./wire.test-support.js");
const { cellsOf } = await import("./cells.js");

const wire = testWire([{ id: "c1", title: "Alpha", handle: "A", span: 6 }]);

describe("a widget error in the reader's language (de)", () => {
  it("renders the code's catalogue text, neutral while a repair is pending", async () => {
    const hydration = createDashboardHydration({
      transport: transportOf({
        A: {
          status: "ERROR",
          errorCode: "schema-drift",
          error: 'handle "A": input schema changed; waiting for a repair',
        },
      }),
      dashboardId: "dash",
    });
    hydration.load(wire);
    const { lastFrame } = render(
      <CanvasGrid
        cells={cellsOf(wire.blueprint, wire.inventory)}
        hydration={hydration}
        termCols={160}
        focusedId="c1"
        refineContextId={null}
      />
    );
    await new Promise((r) => setTimeout(r, 60));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("[de] This widget");
    expect(frame).not.toContain('handle "A"');
    expect(frame).not.toContain("schema changed");
  });
});
