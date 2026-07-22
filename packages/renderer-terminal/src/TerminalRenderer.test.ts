import type {
  HydrateRequest,
  HydrationResponse,
  PublicLayoutSchema,
  UIComponent,
} from "@genui/shared";
import { HydrationController } from "@genui/ui-sdk";
import { describe, expect, it } from "vitest";
import { TerminalRenderer } from "./TerminalRenderer.js";

function widget(id: string, handle: string, title: string): UIComponent {
  return {
    id,
    type: "metric_card",
    title,
    position: { x: 0, y: 0, w: 4, h: 2 },
    opaqueHandle: handle,
    priority: "P0",
  };
}

const layout: PublicLayoutSchema = {
  blueprintId: "bp1",
  title: "Ops",
  components: [widget("c1", "A", "Alpha"), widget("c2", "B", "Beta")],
};

// Transport returns a metric whose value encodes the handle: A→11, B→22.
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

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("TerminalRenderer", () => {
  it("hydrates every widget and renders their values into the frame", async () => {
    const frames: string[] = [];
    const hydration = new HydrationController(transport, "dash");
    const renderer = new TerminalRenderer({ layout, hydration, write: (c) => frames.push(c) });

    renderer.start();
    await tick();

    const frame = frames[frames.length - 1]!;
    expect(frame).toContain("Ops"); // title
    expect(frame).toContain("Alpha");
    expect(frame).toContain("Beta");
    expect(frame).toContain("11"); // A's value
    expect(frame).toContain("22"); // B's value
    renderer.stop();
  });

  it("a plain single-grid dashboard renders NO view heading (unchanged)", () => {
    const hydration = new HydrationController(transport, "dash");
    const renderer = new TerminalRenderer({ layout, hydration, write: () => {} });
    expect(renderer.frame()).not.toContain("──"); // no per-view heading
  });

  it("renders a static (handle-less) note's inline text", () => {
    const doc: PublicLayoutSchema = {
      blueprintId: "bp3",
      title: "Doc",
      components: [
        {
          id: "intro",
          type: "note",
          title: "Intro",
          position: { x: 0, y: 0, w: 12, h: 2 },
          priority: "P2",
          config: { text: "The quick brown fox." },
        },
        widget("c1", "A", "Alpha"),
      ],
    };
    const hydration = new HydrationController(transport, "dash");
    const frame = new TerminalRenderer({ layout: doc, hydration, write: () => {} }).frame();
    expect(frame).toContain("The quick brown fox."); // static text rendered without hydration
  });

  it("groups blocks under a heading per view for a multi-view layout", () => {
    const multi: PublicLayoutSchema = {
      blueprintId: "bp2",
      title: "Report",
      views: [
        { id: "ov", kind: "doc", title: "Overview" },
        { id: "dt", kind: "grid", title: "Detail" },
      ],
      components: [
        { ...widget("c1", "A", "Alpha"), viewId: "ov" },
        { ...widget("c2", "B", "Beta"), viewId: "dt" },
      ],
    };
    const hydration = new HydrationController(transport, "dash");
    const frame = new TerminalRenderer({ layout: multi, hydration, write: () => {} }).frame();
    expect(frame).toContain("── Overview ──");
    expect(frame).toContain("── Detail ──");
    // Views render in declared order.
    expect(frame.indexOf("Overview")).toBeLessThan(frame.indexOf("Detail"));
  });

  it("re-renders ONLY the changed widget's block (slice-scoped via subscribeSelector)", async () => {
    const frames: string[] = [];
    const hydration = new HydrationController(transport, "dash");
    const renderer = new TerminalRenderer({ layout, hydration, write: (c) => frames.push(c) });

    renderer.start();
    await tick();
    const paintsAfterSettle = frames.length;

    // Update handle A only. B's slice is untouched, so only A's subscriber fires
    // → exactly one additional paint, and B's rendered value survives unchanged.
    hydration.seed({ A: { type: "metric", value: 999 } });

    expect(frames.length).toBe(paintsAfterSettle + 1); // one paint, not two
    const frame = frames[frames.length - 1]!;
    expect(frame).toContain("999"); // A changed
    expect(frame).toContain("22"); // B untouched
    renderer.stop();
  });
});
