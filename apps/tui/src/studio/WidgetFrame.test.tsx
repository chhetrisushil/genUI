import { createDashboardHydration } from "@genui/ui-sdk";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { WidgetFrame } from "./WidgetFrame.js";
import { cellsOf } from "./cells.js";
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

  it("a Kpi's label survives the title being dropped", async () => {
    const frame = await frameOf(
      { id: "k", title: "Revenue (30d)", handle: "H", kind: "Kpi" },
      { H: { status: "SUCCESS", data: { type: "metric", value: 7, label: "Gross revenue" } } }
    );
    expect(frame).toContain("(Gross revenue): 7");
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
