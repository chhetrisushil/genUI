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
