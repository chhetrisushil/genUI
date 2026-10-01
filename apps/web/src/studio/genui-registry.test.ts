import { describe, expect, it } from "vitest";
import { type FrameContext, emptyFrameContext, genuiRegistry } from "./genui-registry.js";
import type { WidgetFrame } from "./widget-frame.js";

const ctx = (): FrameContext => ({
  ...emptyFrameContext(),
  priorities: new Map([["rev", "P0"]]),
});

const widget = (over: Record<string, unknown> = {}) =>
  ({
    id: "rev",
    kind: "Kpi",
    title: "Revenue",
    props: { role: "what" },
    binding: {
      projectionId: "loom-ui.hydration",
      path: "values.OPQ_001",
      status: { path: "status.OPQ_001" },
    },
    ...over,
  }) as never;

// A Lit element updates only while connected, as it is under loom-ui's adapter.
const mounted = (): HTMLElement => {
  const host = document.createElement("div");
  document.body.append(host);
  return host;
};
const frameOf = (host: HTMLElement) => host.querySelector("widget-frame") as WidgetFrame;

describe("genuiRegistry", () => {
  it("wraps a Kpi in widget-frame and delegates the body to lu-kpi", async () => {
    const host = mounted();
    const handle = genuiRegistry(ctx()).get("Kpi")!(host, {
      widget: widget(),
      value: { type: "metric", value: 42 },
      status: { state: "ready" } as never,
    });
    const frame = frameOf(host);
    expect(frame).not.toBeNull();
    await frame.updateComplete;
    expect(frame.getAttribute("aria-label")).toBe("Revenue");
    expect(frame.shadowRoot?.querySelector("lu-kpi")).not.toBeNull();
    expect(frame.shadowRoot?.querySelector(".tag.what")).not.toBeNull();
    handle.update({ type: "metric", value: 43 }, { state: "ready" } as never);
    await frame.updateComplete;
    expect(
      (frame.shadowRoot?.querySelector("lu-kpi") as unknown as { value: unknown }).value
    ).toEqual({
      type: "metric",
      value: 43,
    });
    handle.dispose();
    expect(host.querySelector("widget-frame")).toBeNull();
  });

  it('draws an EMPTY handle as "No data" — no error chrome, no lu-* body (Decision 18, gap G5)', async () => {
    const host = mounted();
    genuiRegistry(ctx()).get("StatusCard")!(host, {
      widget: widget({ id: "stock", kind: "StatusCard", title: "Stock", props: {} }),
      value: undefined,
      status: {
        state: "empty",
        finding: { code: "upstream-empty", message: "no data for this view" },
      } as never,
    });
    const frame = frameOf(host);
    await frame.updateComplete;
    expect(frame.shadowRoot?.querySelector(".empty")?.textContent).toContain("No data");
    expect(frame.shadowRoot?.querySelector(".error, [role=alert], lu-status-card")).toBeNull();
  });

  it("draws an error with the localized detail and a stale handle with nothing to show as a skeleton", async () => {
    const host = mounted();
    const handle = genuiRegistry(ctx()).get("Kpi")!(host, {
      widget: widget(),
      value: undefined,
      status: { state: "error", finding: { code: "tool-timeout", message: "x" } } as never,
    });
    const frame = frameOf(host);
    await frame.updateComplete;
    expect(frame.shadowRoot?.querySelector(".error[role=alert]")).not.toBeNull();
    handle.update(undefined, { state: "stale" } as never);
    await frame.updateComplete;
    expect(frame.shadowRoot?.querySelector(".error")).toBeNull();
    expect(frame.shadowRoot?.querySelector(".skeleton")).not.toBeNull();
    handle.update(undefined, undefined);
    await frame.updateComplete;
    expect(frame.shadowRoot?.querySelector(".skeleton[aria-label]")).not.toBeNull();
  });

  it("projects hiddenColumns before delegating, and hands a static user component its inline data", async () => {
    const host = mounted();
    genuiRegistry(ctx()).get("Table")!(host, {
      widget: widget({ id: "t", kind: "Table", props: { hiddenColumns: ["b"] } }),
      value: { type: "table", columns: ["a", "b"], rows: [[1, 2]] },
    });
    const t = frameOf(host);
    await t.updateComplete;
    const table = t.shadowRoot?.querySelector("lu-table") as unknown as {
      value: { columns: string[]; rows: unknown[][] };
    };
    expect(table.value.columns).toEqual(["a"]);
    expect(table.value.rows).toEqual([[1]]);

    const host2 = mounted();
    genuiRegistry(ctx()).get("A2UIView")!(host2, {
      widget: widget({
        id: "u",
        kind: "A2UIView",
        binding: undefined,
        props: { view: { nodes: [] }, data: { n: 1 } },
      }),
      value: undefined,
    });
    const u = frameOf(host2);
    await u.updateComplete;
    expect(
      (u.shadowRoot?.querySelector("lu-a2ui-widget") as unknown as { value: unknown }).value
    ).toEqual({ n: 1 });
  });

  it("emits Experience operations from the frame's edit controls", async () => {
    const host = mounted();
    const c = ctx();
    c.editMode = true;
    genuiRegistry(c).get("Kpi")!(host, { widget: widget(), value: { type: "metric", value: 1 } });
    const frame = frameOf(host);
    await frame.updateComplete;
    const ops: unknown[] = [];
    frame.addEventListener("layout-op", (e) => ops.push((e as CustomEvent).detail));
    (frame.shadowRoot?.querySelector('button[title="Remove"]') as HTMLButtonElement).click();
    expect(ops).toEqual([{ type: "removeNode", nodeId: "rev" }]);
  });

  it("shows a comment pin with its count in comments mode, and opens the thread for this node", async () => {
    const host = mounted();
    const c = ctx();
    c.commentsMode = true;
    c.commentCounts = new Map([["rev", 3]]);
    genuiRegistry(c).get("Kpi")!(host, { widget: widget(), value: { type: "metric", value: 1 } });
    const frame = frameOf(host);
    await frame.updateComplete;
    const pin = frame.shadowRoot?.querySelector(
      'button[title="Comment on this widget"]'
    ) as HTMLElement;
    expect(pin.textContent).toContain("3");
    const opened: unknown[] = [];
    frame.addEventListener("open-comments", (e) => opened.push((e as CustomEvent).detail));
    pin.click();
    expect(opened).toEqual(["rev"]);
    // Neither comments mode nor comments: no pin.
    const host2 = mounted();
    genuiRegistry(ctx()).get("Kpi")!(host2, {
      widget: widget(),
      value: { type: "metric", value: 1 },
    });
    const quiet = frameOf(host2);
    await quiet.updateComplete;
    expect(quiet.shadowRoot?.querySelector('button[title="Comment on this widget"]')).toBeNull();
  });

  it("offers the widget's OWN filters (preview mode too) and emits them scoped to this node", async () => {
    const host = mounted();
    const c = ctx();
    c.filters = new Map([
      [
        "rev",
        [
          {
            name: "tier",
            label: "Tier",
            kind: "string",
            control: "param",
            required: false,
            appliesTo: ["rev"],
            scope: "widget",
          } as never,
        ],
      ],
    ]);
    genuiRegistry(c).get("Kpi")!(host, { widget: widget(), value: { type: "metric", value: 1 } });
    const frame = frameOf(host);
    await frame.updateComplete;
    (frame.shadowRoot?.querySelector('button[title="Filter this widget"]') as HTMLElement).click();
    await frame.updateComplete;
    const input = frame.shadowRoot?.querySelector(
      ".popover.filters [name=tier]"
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    input.value = "gold";
    const changes: { componentId: string; params: unknown }[] = [];
    frame.addEventListener("widget-filter-change", (e) => changes.push((e as CustomEvent).detail));
    const apply = [...(frame.shadowRoot?.querySelectorAll(".popover.filters button") ?? [])].find(
      (b) => b.textContent?.trim() === "Apply"
    ) as HTMLButtonElement;
    apply.click();
    expect(changes).toEqual([
      expect.objectContaining({ componentId: "rev", params: { tier: "gold" } }),
    ]);
    await frame.updateComplete;
    expect(frame.shadowRoot?.querySelector(".popover.filters")).toBeNull(); // closed after applying
  });

  describe("drag and resize (edit mode)", () => {
    /** A 12-column grid of 80px columns / 12px gaps with the widget's cell at column 1, row 1. */
    const placed = () => {
      const grid = document.createElement("div");
      grid.style.display = "grid";
      grid.style.gridTemplateColumns = Array.from({ length: 12 }, () => "80px").join(" ");
      grid.style.gridAutoRows = "72px";
      grid.style.columnGap = "12px";
      grid.getBoundingClientRect = () => ({ width: 12 * 80 + 11 * 12 }) as DOMRect;
      const cellHost = document.createElement("div");
      cellHost.style.gridColumn = "1 / span 4";
      cellHost.style.gridRow = "1 / span 2";
      grid.append(cellHost);
      document.body.append(grid);
      return cellHost;
    };
    const editCtx = () => ({ ...ctx(), editMode: true });
    const press = (el: Element, x: number, y: number) =>
      el.dispatchEvent(
        new MouseEvent("pointerdown", {
          button: 0,
          clientX: x,
          clientY: y,
          bubbles: true,
          composed: true,
        })
      );
    const move = (x: number, y: number) =>
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: x, clientY: y }));
    const release = () => window.dispatchEvent(new MouseEvent("pointerup"));

    it("moving a cell snaps to the grid and emits a setPlacement with 1-based coordinates", async () => {
      const host = placed();
      genuiRegistry(editCtx()).get("Kpi")!(host, {
        widget: widget(),
        value: { type: "metric", value: 1 },
      });
      const frame = frameOf(host);
      await frame.updateComplete;
      const ops: unknown[] = [];
      const previews: unknown[] = [];
      frame.addEventListener("layout-op", (e) => ops.push((e as CustomEvent).detail));
      frame.addEventListener("drag-preview", (e) => previews.push((e as CustomEvent).detail));
      press(frame.shadowRoot?.querySelector(".bar") as Element, 0, 0);
      expect(frame.hasAttribute("data-dragging")).toBe(true);
      move(2 * 92 + 10, 1 * 84 + 5); // two columns right, one row down (snapped)
      release();
      expect(frame.hasAttribute("data-dragging")).toBe(false);
      expect(ops).toEqual([{ type: "setPlacement", nodeId: "rev", column: 3, row: 2 }]);
      expect(previews.at(-1)).toBeNull(); // the ghost is cleared
      expect(previews.length).toBeGreaterThan(1);
    });

    it("a drag that ends where it began emits nothing", async () => {
      const host = placed();
      genuiRegistry(editCtx()).get("Kpi")!(host, {
        widget: widget(),
        value: { type: "metric", value: 1 },
      });
      const frame = frameOf(host);
      await frame.updateComplete;
      const ops: unknown[] = [];
      frame.addEventListener("layout-op", (e) => ops.push((e as CustomEvent).detail));
      press(frame.shadowRoot?.querySelector(".bar") as Element, 0, 0);
      move(3, 3);
      release();
      expect(ops).toEqual([]);
    });

    it("the corner handle resizes (span and rowSpan, min 2) and keeps the origin", async () => {
      const host = placed();
      genuiRegistry(editCtx()).get("Kpi")!(host, {
        widget: widget(),
        value: { type: "metric", value: 1 },
      });
      const frame = frameOf(host);
      await frame.updateComplete;
      const ops: unknown[] = [];
      frame.addEventListener("layout-op", (e) => ops.push((e as CustomEvent).detail));
      press(frame.shadowRoot?.querySelector(".handle.se") as Element, 0, 0);
      move(2 * 92, 2 * 84);
      release();
      expect(ops).toEqual([
        { type: "setPlacement", nodeId: "rev", column: 1, span: 6, row: 1, rowSpan: 4 },
      ]);
    });

    it("an UNPLACED flow/wizard child shows no grab cursor, no resize handle, and takes no drag", async () => {
      const host = mounted(); // no grid-column/grid-row: a flow child
      genuiRegistry(editCtx()).get("Kpi")!(host, {
        widget: widget(),
        value: { type: "metric", value: 1 },
      });
      const frame = frameOf(host);
      await frame.updateComplete;
      const bar = frame.shadowRoot?.querySelector(".bar") as HTMLElement;
      expect(bar.classList.contains("editable")).toBe(false);
      expect(frame.shadowRoot?.querySelector(".handle.se")).toBeNull();
      press(bar, 0, 0);
      expect(frame.hasAttribute("data-dragging")).toBe(false);
    });

    it("preview mode never drags even on a placed cell", async () => {
      const host = placed();
      genuiRegistry(ctx()).get("Kpi")!(host, {
        widget: widget(),
        value: { type: "metric", value: 1 },
      });
      const frame = frameOf(host);
      await frame.updateComplete;
      expect(frame.shadowRoot?.querySelector(".bar.editable")).toBeNull();
      expect(frame.shadowRoot?.querySelector(".handle.se")).toBeNull();
    });
  });

  it("marks a chart frame (data-chart) so the canvas can size it outside a grid, with no style read", async () => {
    const host = mounted();
    genuiRegistry(ctx()).get("TimeSeries")!(host, {
      widget: widget({ id: "ts", kind: "TimeSeries" }),
      value: undefined,
    });
    const frame = frameOf(host);
    await frame.updateComplete;
    expect(frame.hasAttribute("data-chart")).toBe(true);
    expect(frame.style.height).toBe("");
    const host2 = mounted();
    genuiRegistry(ctx()).get("Kpi")!(host2, { widget: widget(), value: undefined });
    const kpi = frameOf(host2);
    await kpi.updateComplete;
    expect(kpi.hasAttribute("data-chart")).toBe(false);
  });

  it("registers every framework kind plus GenuiForm and GenuiControls", () => {
    expect(genuiRegistry(ctx()).kinds().sort()).toEqual([
      "A2UIView",
      "BarChart",
      "GenuiControls",
      "GenuiForm",
      "Kpi",
      "Note",
      "SandboxView",
      "StatusCard",
      "Table",
      "TimeSeries",
    ]);
  });
});
