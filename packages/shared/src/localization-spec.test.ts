import { sourceHash } from "@genui/i18n";
import { describe, expect, it } from "vitest";
import type { PublicLayoutSchema } from "./layout.js";
import { specFromLayout, specFromMany } from "./localization-spec.js";

const layout: PublicLayoutSchema = {
  blueprintId: "bp",
  title: "Sales overview",
  components: [
    {
      id: "c1",
      type: "metric_card",
      title: "Gross revenue",
      position: { x: 0, y: 0, w: 4, h: 2 },
      priority: "P0",
    },
    {
      id: "c2",
      type: "note",
      title: "Weekly takeaway",
      position: { x: 4, y: 0, w: 4, h: 2 },
      priority: "P1",
      config: { text: "Revenue held steady across every region." },
    },
  ],
};

describe("a spec derived from a dashboard", () => {
  const spec = specFromLayout("genui", layout);
  const byMessage = (m: string) => spec.entries.find((e) => e.sourceMessage === m);

  it("covers every user-visible string in the layout", () => {
    expect(spec.entries.map((e) => e.sourceMessage).sort()).toEqual([
      "Gross revenue",
      "Revenue held steady across every region.",
      "Sales overview",
      "Weekly takeaway",
    ]);
  });

  it("tells a translator where each string appears", () => {
    // The thing a bare catalogue cannot say, and the reason §13 exists.
    expect(byMessage("Sales overview")?.uiLocation).toBe("Dashboard > title");
    expect(byMessage("Gross revenue")?.uiLocation).toBe("Dashboard > Gross revenue > title");
    expect(byMessage("Revenue held steady across every region.")?.uiLocation).toContain("text");
  });

  it("says what KIND of string it is, not just where — the path twice helps nobody", () => {
    expect(byMessage("Sales overview")?.context).toBe("Dashboard page title");
    expect(byMessage("Gross revenue")?.context).toMatch(/Widget title/);
    expect(byMessage("Revenue held steady across every region.")?.context).toMatch(/prose/);
  });

  it("warns that a title has one line and prose does not", () => {
    expect(byMessage("Sales overview")?.constraints).toEqual({ maxLines: 1 });
    expect(byMessage("Revenue held steady across every region.")?.constraints).toBeUndefined();
  });

  it("records the source hash each translation will be measured against", () => {
    expect(byMessage("Gross revenue")?.sourceHash).toBe(sourceHash("Gross revenue"));
  });

  it("mints a readable, scoped key rather than using the English as one", () => {
    expect(byMessage("Sales overview")?.key).toBe("dashboard.sales_overview");
    expect(byMessage("Gross revenue")?.key).toBe("widget.gross_revenue");
  });

  it("gives casing variants ONE key, so the work is commissioned once", () => {
    // Five such pairs existed in the real dashboard estate.
    const variant: PublicLayoutSchema = {
      ...layout,
      components: [{ ...layout.components[0], title: "Gross Revenue" }],
    };
    const entry = specFromLayout("genui", variant).entries.find(
      (e) => e.sourceMessage === "Gross Revenue"
    );
    expect(entry?.key).toBe("widget.gross_revenue");
  });

  it("keeps keys stable when a message is reworded, given what came before", () => {
    // Minting alone cannot do this — it is a function of the words. The registry
    // is what turns a rewording into STALE translations rather than orphaned ones.
    const reworded: PublicLayoutSchema = {
      ...layout,
      components: [{ ...layout.components[0], title: "Net revenue" }],
    };
    const spec = specFromLayout("genui", reworded, {
      knownKeys: [{ key: "widget.gross_revenue", sourceMessage: "Net revenue", scope: "widget" }],
    });
    expect(spec.entries.find((e) => e.sourceMessage === "Net revenue")?.key).toBe(
      "widget.gross_revenue"
    );
  });

  it("is byte-identical when regenerated, so its diff shows only real change", () => {
    expect(JSON.stringify(specFromLayout("genui", layout))).toBe(JSON.stringify(spec));
  });
});

describe("a spec covering several dashboards", () => {
  const other: PublicLayoutSchema = {
    blueprintId: "bp2",
    title: "Sales overview",
    components: [
      {
        id: "x",
        type: "metric_card",
        title: "Orders",
        position: { x: 0, y: 0, w: 4, h: 2 },
        priority: "P0",
      },
    ],
  };

  it("asks for a shared phrase once, not once per dashboard", () => {
    // Sending the same string twice is how a glossary drifts: two translators,
    // two answers, and no way to tell which is right.
    const spec = specFromMany("genui", [{ layout }, { layout: other }]);
    const overview = spec.entries.filter((e) => e.sourceMessage === "Sales overview");
    expect(overview).toHaveLength(1);
    expect(spec.entries.some((e) => e.sourceMessage === "Orders")).toBe(true);
  });
});

describe("messages with placeholders", () => {
  it("tells a translator what must be preserved", () => {
    const withParams: PublicLayoutSchema = {
      blueprintId: "bp",
      title: "{count, plural, =0 {No orders} one {One order} other {# orders}}",
      components: [],
    };
    const entry = specFromLayout("genui", withParams).entries[0];
    expect(entry.type).toBe("plural");
    expect(entry.parameters).toEqual([{ name: "count", type: "plural" }]);
  });
});
