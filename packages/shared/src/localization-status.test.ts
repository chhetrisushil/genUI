import { describe, expect, it } from "vitest";
import type { LayoutNode } from "./blueprint.js";
import { coverageOf, localizationStatus } from "./localization-status.js";

function tree(...titles: string[]): LayoutNode {
  return {
    id: "root",
    order: "U",
    kind: "container",
    direction: "grid",
    span: 12,
    children: titles.map((title, i) => ({
      id: `w${i}`,
      order: "G",
      kind: "widget" as const,
      span: 6,
      component: { name: "metric_card", version: "1.0.0" },
      props: { title },
    })),
  } as LayoutNode;
}

describe("classifying a blueprint against a catalogue", () => {
  it("says which strings a reader will see translated", () => {
    const rows = localizationStatus(tree("Revenue", "Orders"), { "widget.revenue": "Umsatz" });
    expect(rows.find((r) => r.source === "Revenue")).toMatchObject({
      state: "translated",
      rendered: "Umsatz",
    });
    expect(rows.find((r) => r.source === "Orders")).toMatchObject({
      state: "fallback",
      rendered: "Orders",
    });
  });

  it("resolves by key first, then by the English text", () => {
    // The same order the server projects with, so this cannot promise a
    // translation the renderer will not use.
    const byText = localizationStatus(tree("Revenue"), { Revenue: "Umsatz (text)" });
    expect(byText[0].rendered).toBe("Umsatz (text)");

    const byKey = localizationStatus(tree("Revenue"), {
      "widget.revenue": "Umsatz (key)",
      Revenue: "Umsatz (text)",
    });
    expect(byKey[0].rendered).toBe("Umsatz (key)");
  });

  it("treats a blank entry as untranslated, not as a translation to nothing", () => {
    const rows = localizationStatus(tree("Revenue"), { "widget.revenue": "" });
    expect(rows[0]).toMatchObject({ state: "fallback", rendered: "Revenue" });
  });

  it("names where each string appears, for someone who has to find it", () => {
    const rows = localizationStatus(tree("Revenue"), {});
    expect(rows[0].where).toContain("title");
  });
});

describe("text expansion (§26)", () => {
  it("flags a translation much longer than its source", () => {
    // The failure the stress test catches at a viewport, visible here per
    // string and before then.
    const rows = localizationStatus(tree("Revenue"), {
      "widget.revenue": "Gesamtumsatzentwicklung im Zeitraum",
    });
    expect(rows[0].expansion).toBeGreaterThan(1.4);
  });

  it("says nothing about a translation of ordinary length", () => {
    expect(localizationStatus(tree("Revenue"), { "widget.revenue": "Umsatz" })[0].expansion).toBe(
      undefined
    );
  });

  it("does not flag an untranslated string as expanded", () => {
    // It renders as its own source, so the ratio is 1 by construction — but a
    // fallback reported as "60% longer" would send someone hunting for nothing.
    expect(localizationStatus(tree("Revenue"), {})[0].expansion).toBeUndefined();
  });
});

describe("coverage", () => {
  it("counts what is done out of what there is", () => {
    const rows = localizationStatus(tree("Revenue", "Orders", "Customers"), {
      "widget.revenue": "Umsatz",
    });
    expect(coverageOf(rows)).toEqual({ translated: 1, total: 3, percent: 33 });
  });

  it("calls a blueprint with no text fully covered, not zero", () => {
    // Nothing is missing. Reporting 0% would read as an outage.
    expect(coverageOf([])).toEqual({ translated: 0, total: 0, percent: 100 });
  });
});
