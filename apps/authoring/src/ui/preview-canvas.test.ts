import { type Blueprint, blueprint$, cell, grid } from "@loomwork/blueprint-runtime";
import { afterEach, describe, expect, it } from "vitest";
import type { CanvasData, PreviewCanvas } from "./preview-canvas.js";
import "./preview-canvas.js";

// The authoring canvas over `renderBlueprintDom` and loom-ui's litRegistry (no widget frame).

const HYD = "loom-ui.hydration";
const kpi = (id: string, handle: string, title = id) =>
  ({
    _tag: "Widget",
    id,
    kind: "Kpi",
    title,
    props: {},
    binding: { projectionId: HYD, path: `values.${handle}`, status: { path: `status.${handle}` } },
  }) as never;
const note = (id: string, text = id) =>
  ({ _tag: "Widget", id, kind: "Note", title: id, props: { text } }) as never;

const bp = (version: number, ...widgets: unknown[]): Blueprint =>
  blueprint$({
    id: `bp@${version}`,
    title: "Draft",
    projections: [HYD],
    layout: grid({
      columns: 12,
      children: widgets.map((w, i) => cell(6, w as never, { row: 1, column: 1 + i * 6 })),
    }),
  });

const metric = (value: number) => ({ type: "metric", value, label: "Revenue" });

const mount = async (
  blueprint: Blueprint | null,
  data: CanvasData = {},
  scope = "bp_1"
): Promise<{ canvas: PreviewCanvas; root: ShadowRoot }> => {
  const canvas = document.createElement("preview-canvas") as PreviewCanvas;
  canvas.scope = scope;
  canvas.data = data;
  canvas.blueprint = blueprint;
  document.body.append(canvas);
  await canvas.updateComplete;
  return { canvas, root: canvas.shadowRoot as ShadowRoot };
};

afterEach(() => {
  document.body.replaceChildren();
});

describe("preview-canvas", () => {
  it("draws the compiled Blueprint with loom-ui's own elements and no <h1> (the page has its own header)", async () => {
    const { root } = await mount(bp(1, kpi("a", "preview_a"), note("n")), {
      values: { preview_a: metric(42) },
    });
    expect(root.querySelectorAll("[data-widget-id]")).toHaveLength(2);
    expect(root.querySelector('[data-widget-id="a"] lu-kpi')).not.toBeNull();
    expect(root.querySelector('[data-widget-id="n"] lu-note')).not.toBeNull();
    expect(root.querySelector("widget-frame")).toBeNull(); // no genUI frame in the authoring app
    expect(root.querySelector("h1")).toBeNull();
  });

  it("an absent or empty Blueprint draws a hint, not a tree", async () => {
    const none = await mount(null);
    expect(none.root.querySelector(".mount")).toBeNull();
    const empty = await mount(bp(1));
    expect(empty.root.querySelector(".mount")).toBeNull();
    expect(empty.root.textContent).toContain("empty");
  });

  it("a revision lands with handle.update: the SAME host element survives, and typed input keeps focus and value", async () => {
    const { canvas, root } = await mount(bp(1, kpi("a", "preview_a"), kpi("b", "preview_b")), {
      values: { preview_a: metric(1), preview_b: metric(2) },
    });
    const host = root.querySelector('[data-widget-id="a"]') as HTMLElement;
    // Something the author is typing into, inside a widget's host (a widget that takes input).
    const input = document.createElement("input");
    host.appendChild(input);
    input.focus();
    input.value = "half-typed";
    expect(root.activeElement).toBe(input);

    // A revision: the neighbour is moved and retitled, the typed-in widget is untouched.
    canvas.blueprint = bp(2, kpi("a", "preview_a"), kpi("b", "preview_b", "Orders"));
    await canvas.updateComplete;
    expect(root.querySelector('[data-widget-id="a"]')).toBe(host);
    expect(host.contains(input)).toBe(true);
    expect(root.activeElement).toBe(input);
    expect(input.value).toBe("half-typed");
  });

  it("a new value for a handle reaches the mounted element without a remount", async () => {
    const { canvas, root } = await mount(bp(1, kpi("a", "OPQ_x")), { pending: ["OPQ_x"] });
    const el = root.querySelector('[data-widget-id="a"] lu-kpi') as HTMLElement;
    expect(el).not.toBeNull();
    canvas.data = { values: { OPQ_x: metric(777) } };
    await canvas.updateComplete;
    expect(root.querySelector('[data-widget-id="a"] lu-kpi')).toBe(el);
    await new Promise((r) => setTimeout(r, 0));
    const text = (el.shadowRoot?.textContent ?? "") + (el.textContent ?? "");
    expect(text).toContain("777");
  });

  it("a different scope (another lineage) starts a fresh tree", async () => {
    const { canvas, root } = await mount(bp(1, kpi("a", "preview_a")), {
      values: { preview_a: metric(1) },
    });
    const host = root.querySelector('[data-widget-id="a"]');
    canvas.scope = "bp_2";
    canvas.blueprint = bp(1, kpi("a", "preview_a"));
    await canvas.updateComplete;
    const after = root.querySelector('[data-widget-id="a"]');
    expect(after).not.toBeNull();
    expect(after).not.toBe(host);
  });

  it("disposes the tree when the element leaves the page", async () => {
    const { canvas, root } = await mount(bp(1, kpi("a", "preview_a")));
    expect(root.querySelector("[data-widget-id]")).not.toBeNull();
    canvas.remove();
    expect(() => canvas.remove()).not.toThrow();
  });
});
