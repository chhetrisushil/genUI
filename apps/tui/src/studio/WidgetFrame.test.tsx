import { createDashboardHydration } from "@genui/client";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { WidgetFrame, bodyLinesOf } from "./WidgetFrame.js";
import { type Cell, cellsOf } from "./cells.js";
import { type WidgetSpec, testWire, tick, transportOf } from "./wire.test-support.js";

type Answers = Parameters<typeof transportOf>[0];

async function frameOf(spec: WidgetSpec, answers: Answers): Promise<string> {
  const wire = testWire([spec]);
  const hydration = createDashboardHydration({
    transport: transportOf(answers),
    dashboardId: "d",
  });
  hydration.load(wire);
  const cell = cellsOf(wire.blueprint, wire.inventory)[0];
  if (!cell) throw new Error("no cell");
  const { lastFrame } = render(
    <WidgetFrame
      cell={cell}
      hydration={hydration}
      width={50}
      height={10}
      bodyRows={7}
      focused={false}
      inChat={false}
    />
  );
  await tick(60);
  return lastFrame() ?? "";
}

describe("WidgetFrame bodies come from loom-ui's terminal renderers", () => {
  it("a Kpi cell shows the value formatted as loom-ui prints it", async () => {
    const frame = await frameOf(
      { id: "k", title: "Revenue", handle: "H", kind: "Kpi" },
      {
        H: {
          status: "SUCCESS",
          data: {
            type: "metric",
            value: 1234567.891,
            format: { semanticType: "currency", currency: "EUR" },
          },
        },
      }
    );
    expect(frame).toContain("Revenue");
    expect(frame).toContain("€1,234,567.89");
    // The frame's title bar names the widget once; the renderer's own lead is not printed again.
    expect(frame.match(/Revenue/g)).toHaveLength(1);
  });

  it("a Kpi's label is kept beside its value when the title is the frame's", async () => {
    const frame = await frameOf(
      { id: "k", title: "Revenue (30d)", handle: "H", kind: "Kpi" },
      { H: { status: "SUCCESS", data: { type: "metric", value: 7, label: "Gross revenue" } } }
    );
    expect(frame).toContain("7  (Gross revenue)");
    expect(frame.match(/Revenue \(30d\)/g)).toHaveLength(1);
  });

  it("a Table cell with hiddenColumns omits that column", async () => {
    const frame = await frameOf(
      {
        id: "t",
        title: "Orders",
        handle: "H",
        kind: "Table",
        props: { hiddenColumns: ["Secret"] },
      },
      {
        H: {
          status: "SUCCESS",
          data: {
            type: "table",
            columns: ["Region", "Secret", "Total"],
            rows: [
              ["EMEA", "classified", 10],
              ["APAC", "hidden-cell", 20],
            ],
          },
        },
      }
    );
    expect(frame).toContain("Region");
    expect(frame).toContain("Total");
    expect(frame).toContain("EMEA");
    expect(frame).not.toContain("Secret");
    expect(frame).not.toContain("classified");
  });

  it("an empty-status cell prints '○ no data' and never the error row", async () => {
    const frame = await frameOf(
      { id: "k", title: "Revenue", handle: "H" },
      { H: { status: "EMPTY" } }
    );
    expect(frame).toContain("○ no data");
    expect(frame).not.toContain("⚠");
  });

  it("an error cell prints the error row", async () => {
    const frame = await frameOf(
      { id: "k", title: "Revenue", handle: "H" },
      { H: { status: "ERROR", errorCode: "tool-timeout", error: "x" } }
    );
    expect(frame).toContain("⚠");
    expect(frame).not.toContain("no data");
  });

  it("a repaired value carries ~repaired", async () => {
    const frame = await frameOf(
      { id: "k", title: "Revenue", handle: "H" },
      { H: { status: "REPAIRED", data: { type: "metric", value: 5 } } }
    );
    expect(frame).toContain("~repaired");
    expect(frame).toContain("5");
  });

  it("a Note renders its text prop; a form its field labels", async () => {
    const note = await frameOf(
      { id: "n", title: "About", kind: "Note", props: { text: "Read me first" } },
      {}
    );
    expect(note).toContain("Read me first");
    const form = await frameOf(
      {
        id: "f",
        title: "Filters",
        kind: "GenuiForm",
        props: { form: { fields: [{ label: "Region" }, { label: "Since" }] } },
      },
      {}
    );
    expect(form).toContain("Region");
    expect(form).toContain("Since");
  });

  it("a P2 widget hydrates because the frame reports it visible (no scroll viewport)", async () => {
    const frame = await frameOf(
      { id: "k", title: "Revenue", handle: "H", priority: "P2" },
      { H: { status: "SUCCESS", data: { type: "metric", value: 42 } } }
    );
    expect(frame).toContain("42");
  });
});

// The frame draws the title in its bar; the registry runs with `chrome: "host"`, so the body is
// printed without it (loom-ui gap G13) and needs no stripping.
describe("bodyLinesOf — host-owned title", () => {
  const linesOf = (spec: WidgetSpec, value: unknown): string[] => {
    const wire = testWire([spec]);
    const cell = cellsOf(wire.blueprint, wire.inventory)[0];
    if (!cell) throw new Error("no cell");
    return bodyLinesOf(cell, value);
  };

  it("a non-string title never prints [object Object]", () => {
    const title = { key: "k", fallback: "Revenue" } as unknown as string;
    const lines = linesOf({ id: "k", title, kind: "Kpi" }, { type: "metric", value: 7 });
    expect(lines).toEqual(["7"]);
    const note = linesOf({ id: "n", title, kind: "Note", props: { text: "hello" } }, undefined);
    expect(note).toEqual(["hello"]);
    expect([...lines, ...note].join("\n")).not.toContain("[object Object]");
  });

  it("keeps a Note's text and a Table's rows exactly as the renderer prints them", () => {
    const note = linesOf(
      { id: "n", title: "About", kind: "Note", props: { text: "    code\n    more" } },
      undefined
    );
    expect(note).toEqual(["    code", "    more"]);
    const bare = linesOf({ id: "n", kind: "Note", props: { text: "    code" } }, undefined);
    expect(bare).toEqual(["    code"]);
    const table = linesOf(
      { id: "t", title: "Orders", kind: "Table" },
      { type: "table", columns: ["Region", "Total"], rows: [["EMEA", 10]] }
    );
    // Under `chrome: "host"` loom-ui prints a table's rows from column 0 (G18: no hanging
    // indent once the title is the host's), and they stay exactly as printed.
    expect(table).toEqual(["Region  Total", "EMEA    10"]);
  });

  it("a Kpi's label follows its value, with or without a title", () => {
    const withTitle = linesOf(
      { id: "k", title: "Revenue", kind: "Kpi" },
      { type: "metric", value: 7, label: "Gross" }
    );
    expect(withTitle).toEqual(["7  (Gross)"]);
    expect(linesOf({ id: "k", kind: "Kpi" }, { type: "metric", value: 7, label: "Gross" })).toEqual(
      withTitle
    );
    expect(
      linesOf({ id: "k", title: "Revenue", kind: "Kpi" }, { type: "metric", value: 7 })
    ).toEqual(["7"]);
  });
});

describe("WidgetFrame reports its visibility to the facade", () => {
  const frameFor = (hydration: ReturnType<typeof createDashboardHydration>, cell: Cell) => (
    <WidgetFrame
      cell={cell}
      hydration={hydration}
      width={50}
      height={10}
      bodyRows={7}
      focused={false}
      inChat={false}
    />
  );

  it("re-reports visible when the cell's handle changes, and reports hidden on unmount", async () => {
    const wire = testWire([{ id: "k", title: "Revenue", handle: "H1" }]);
    const hydration = createDashboardHydration({ transport: transportOf({}), dashboardId: "d" });
    hydration.load(wire);
    const visible = vi.spyOn(hydration, "markVisible");
    const hidden = vi.spyOn(hydration, "markHidden");
    const cell = cellsOf(wire.blueprint, wire.inventory)[0] as Cell;
    const { rerender, unmount } = render(frameFor(hydration, cell));
    await tick(30);
    expect(visible.mock.calls).toEqual([["k"]]);

    // A recompose rebinds the same node to another handle: the facade dropped it from its visible
    // set, so the frame must say again that it is on screen.
    const rebound = { ...cell, handle: "H2" };
    rerender(frameFor(hydration, rebound));
    await tick(30);
    expect(visible.mock.calls).toEqual([["k"], ["k"]]);
    expect(hidden.mock.calls).toEqual([["k"]]); // the old registration was released first

    unmount();
    expect(hidden.mock.calls).toEqual([["k"], ["k"]]);
  });

  it("a static widget (no handle) reports nothing", async () => {
    const wire = testWire([{ id: "n", title: "About", kind: "Note", props: { text: "x" } }]);
    const hydration = createDashboardHydration({ transport: transportOf({}), dashboardId: "d" });
    hydration.load(wire);
    const visible = vi.spyOn(hydration, "markVisible");
    const hidden = vi.spyOn(hydration, "markHidden");
    const { unmount } = render(
      frameFor(hydration, cellsOf(wire.blueprint, wire.inventory)[0] as Cell)
    );
    await tick(30);
    unmount();
    expect(visible).not.toHaveBeenCalled();
    expect(hidden).not.toHaveBeenCalled();
  });
});
