import { describe, expect, it } from "vitest";
import type { CanonicalDataShape } from "./data.js";
import type { PublicLayoutSchema } from "./layout.js";
import {
  applyDataText,
  applyLayoutText,
  collectDataText,
  collectLayoutText,
  mergeTranslatable,
  walkConfig,
} from "./translatable.js";

const layout: PublicLayoutSchema = {
  blueprintId: "bp_1",
  title: "Regional sales",
  views: [{ id: "main", kind: "grid", title: "Overview" }],
  components: [
    {
      id: "c1",
      type: "metric_card",
      title: "Gross revenue",
      position: { x: 0, y: 0, w: 4, h: 2 },
      priority: "P0",
      opaqueHandle: "OPQ_1",
      config: { hiddenColumns: ["Revenue"] },
    },
    {
      id: "c2",
      type: "note",
      title: "Callout",
      position: { x: 0, y: 2, w: 12, h: 1 },
      priority: "P2",
      config: { text: "EMEA is down 12% week over week." },
    },
    {
      id: "c3",
      type: "form",
      title: "Request a report",
      position: { x: 0, y: 3, w: 6, h: 4 },
      priority: "P2",
      config: {
        form: {
          fields: [
            {
              name: "region",
              kind: "select",
              label: "Region",
              placeholder: "Pick a region",
              options: ["EMEA", "APAC"],
            },
          ],
          submitLabel: "Build it",
        },
        submit: { label: "Generate", promptTemplate: "Report for {{region}}" },
      },
    },
  ],
  filters: {
    dashboard: [
      {
        name: "region",
        label: "Region",
        kind: "enum",
        control: "param",
        description: "Sales region",
        options: ["EMEA", "APAC"],
        required: false,
        appliesTo: ["c1"],
        scope: "dashboard",
      },
    ],
    byComponent: {
      c1: [
        {
          name: "region",
          label: "Region",
          kind: "enum",
          control: "param",
          required: false,
          appliesTo: ["c1"],
          scope: "dashboard",
        },
      ],
    },
  },
};

const texts = (layout: PublicLayoutSchema): string[] =>
  collectLayoutText(layout).map((t) => t.text);

describe("collectLayoutText", () => {
  it("collects the composer's own writing", () => {
    expect(texts(layout)).toEqual(
      expect.arrayContaining([
        "Regional sales",
        "Overview",
        "Gross revenue",
        "EMEA is down 12% week over week.",
        "Request a report",
        "Pick a region",
        "Build it",
        "Generate",
        "Sales region",
      ])
    );
  });

  it("deduplicates, so a repeated label is translated once", () => {
    // "Region" is a field label, a dashboard filter label and a per-widget one.
    expect(texts(layout).filter((t) => t === "Region")).toHaveLength(1);
  });

  it("never collects values the viewer submits back", () => {
    const collected = texts(layout);
    // Form/filter options are enum members a tool call or prompt template
    // receives verbatim — translating them would submit the wrong value.
    expect(collected).not.toContain("EMEA");
    expect(collected).not.toContain("APAC");
    // Nor the tool parameter name, nor the prompt template.
    expect(collected).not.toContain("region");
    expect(collected).not.toContain("Report for {{region}}");
  });
});

describe("applyLayoutText", () => {
  const map = {
    "Regional sales": "Regionaler Umsatz",
    "Gross revenue": "Bruttoumsatz",
    Region: "Region (de)",
    "Build it": "Los",
  };

  it("substitutes every slot it collected", () => {
    const out = applyLayoutText(layout, map);
    expect(out.title).toBe("Regionaler Umsatz");
    expect(out.components[0].title).toBe("Bruttoumsatz");
    expect(out.filters?.dashboard[0].label).toBe("Region (de)");
    expect(out.filters?.byComponent.c1[0].label).toBe("Region (de)");
    const form = out.components[2].config?.form as { fields: { label: string }[] };
    expect(form.fields[0].label).toBe("Region (de)");
  });

  it("passes untranslated text through rather than blanking it", () => {
    const out = applyLayoutText(layout, map);
    expect(out.components[1].config?.text).toBe("EMEA is down 12% week over week.");
    expect(out.views?.[0].title).toBe("Overview");
  });

  it("leaves submitted values alone", () => {
    const out = applyLayoutText(layout, { EMEA: "NEVER", region: "NEVER" });
    const form = out.components[2].config?.form as { fields: { options: string[] }[] };
    expect(form.fields[0].options).toEqual(["EMEA", "APAC"]);
    expect(out.filters?.dashboard[0].name).toBe("region");
    expect(out.filters?.dashboard[0].options).toEqual(["EMEA", "APAC"]);
  });

  it("does not mutate the input", () => {
    const before = JSON.stringify(layout);
    applyLayoutText(layout, map);
    expect(JSON.stringify(layout)).toBe(before);
  });

  it("rewrites hiddenColumns with the same map as the data", () => {
    // The projection matches column headers BY VALUE at render time, so if the
    // header is translated and this is not, hiding silently stops working.
    const out = applyLayoutText(layout, { Revenue: "Umsatz" });
    expect(out.components[0].config?.hiddenColumns).toEqual(["Umsatz"]);
  });
});

describe("canonical data", () => {
  const data: Record<string, CanonicalDataShape> = {
    OPQ_1: {
      type: "timeseries",
      series: [{ label: "Revenue", unit: "USD", points: [{ timestamp: "t", value: 1 }] }],
    },
    OPQ_2: {
      type: "table",
      columns: ["Product", "Units sold"],
      rows: [["Acme Widget", 12]],
    },
    OPQ_3: { type: "bars", unit: "orders", bars: [{ label: "EMEA", value: 3 }] },
    OPQ_4: { type: "status", level: "warning", headline: "Stockout risk", detail: "3 SKUs" },
    OPQ_5: { type: "metric", value: 1, label: "Gross revenue", unit: "USD" },
  };

  it("collects measure names, not the data behind them", () => {
    const collected = collectDataText(data).map((t) => t.text);
    expect(collected).toEqual(
      expect.arrayContaining(["Revenue", "Product", "Units sold", "Stockout risk", "Gross revenue"])
    );
    // A bar's label is the category axis — a group-by value, i.e. data.
    expect(collected).not.toContain("EMEA");
    // Table rows are data.
    expect(collected).not.toContain("Acme Widget");
  });

  it("marks tool-derived text as data so it gets fenced before a model sees it", () => {
    expect(collectDataText(data).every((t) => t.origin === "data")).toBe(true);
  });

  it("substitutes measure names and leaves rows untouched", () => {
    const out = applyDataText(data, { Revenue: "Umsatz", Product: "Produkt" });
    expect((out.OPQ_1 as { series: { label: string }[] }).series[0].label).toBe("Umsatz");
    const table = out.OPQ_2 as { columns: string[]; rows: unknown[][] };
    expect(table.columns).toEqual(["Produkt", "Units sold"]);
    expect(table.rows).toEqual([["Acme Widget", 12]]);
  });

  it("keeps a bar chart's categories verbatim", () => {
    const out = applyDataText(data, { EMEA: "NEVER" });
    expect((out.OPQ_3 as { bars: { label: string }[] }).bars[0].label).toBe("EMEA");
  });

  it("translates a structured column's heading and leaves its semantics alone", () => {
    const shape: Record<string, CanonicalDataShape> = {
      OPQ: {
        type: "table",
        columns: [{ label: "Revenue", format: { semanticType: "currency", currency: "USD" } }],
        rows: [[1]],
      },
    };
    expect(collectDataText(shape).map((t) => t.text)).toEqual(["Revenue"]);
    const out = applyDataText(shape, { Revenue: "Umsatz" });
    expect(out.OPQ).toEqual({
      type: "table",
      columns: [{ label: "Umsatz", format: { semanticType: "currency", currency: "USD" } }],
      rows: [[1]],
    });
  });

  it("does not send notation to a translator, but does send words", () => {
    const shape: Record<string, CanonicalDataShape> = {
      MONEY: { type: "metric", value: 1, unit: "$" },
      PCT: { type: "metric", value: 1, unit: "%" },
      WORD: { type: "metric", value: 1, unit: "seats" },
    };
    const collected = collectDataText(shape).map((t) => t.text);
    // "$" and "%" are notation. A translator handed "$" has nothing to do, and
    // the German rendering of a dollar amount comes from Intl, not a substitution.
    expect(collected).not.toContain("$");
    expect(collected).not.toContain("%");
    expect(collected).toContain("seats");
    // And a catalogue that happens to contain them cannot corrupt the notation.
    const out = applyDataText(shape, { $: "€", "%": "Prozent", seats: "Plätze" });
    expect((out.MONEY as { unit: string }).unit).toBe("$");
    expect((out.PCT as { unit: string }).unit).toBe("%");
    expect((out.WORD as { unit: string }).unit).toBe("Plätze");
  });
});

describe("mergeTranslatable", () => {
  it("deduplicates across collections, keeping first-encounter order", () => {
    expect(
      mergeTranslatable(
        [{ text: "Revenue", origin: "authored" }],
        [
          { text: "Orders", origin: "authored" },
          { text: "Revenue", origin: "authored" },
        ]
      )
    ).toEqual([
      { text: "Revenue", origin: "authored" },
      { text: "Orders", origin: "authored" },
    ]);
  });

  it("keeps a string as data when either side says it is", () => {
    // Origin decides whether text is fenced before a model sees it, so a string
    // that is tool-derived anywhere has to stay tool-derived here.
    const authoredFirst = mergeTranslatable(
      [{ text: "Revenue", origin: "authored" }],
      [{ text: "Revenue", origin: "data" }]
    );
    const dataFirst = mergeTranslatable(
      [{ text: "Revenue", origin: "data" }],
      [{ text: "Revenue", origin: "authored" }]
    );
    expect(authoredFirst).toEqual([{ text: "Revenue", origin: "data" }]);
    expect(dataFirst).toEqual([{ text: "Revenue", origin: "data" }]);
  });

  it("handles no input at all", () => {
    expect(mergeTranslatable()).toEqual([]);
  });
});

describe("walkConfig: the Blueprint path leaves a { key, fallback } object alone", () => {
  // The Experience path opts in (`walkConfig(..., true)`); without it the walk is exactly what it
  // was before the Experience existed, so a config object shaped like a loom-ui text is DATA here.
  const config = {
    text: { key: "widget.note", fallback: "EMEA is down" },
    submitLabel: { key: "go", fallback: "Go" },
    form: { fields: [{ label: { key: "f.region", fallback: "Region" } }] },
  };
  const seen: string[] = [];
  const visit = (t: string): string => {
    seen.push(t);
    return `<${t}>`;
  };

  it("visits none of it and returns it unchanged", () => {
    seen.length = 0;
    expect(walkConfig(config, visit, "W")).toEqual(config);
    expect(seen).toEqual([]);
  });

  it("opts in for the Experience path, which does visit and keep the key", () => {
    seen.length = 0;
    const out = walkConfig(config, visit, "W", true) as typeof config;
    expect(seen).toEqual(expect.arrayContaining(["EMEA is down", "Go", "Region"]));
    expect(out.text).toEqual({ key: "widget.note", fallback: "<EMEA is down>" });
  });
});
