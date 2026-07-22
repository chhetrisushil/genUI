import type { UserComponentInput } from "@genui/shared";
import { describe, expect, it } from "vitest";
import { toCatalogueEntry } from "./userComponents";

// Pure projection tests (the DB-backed create/list/delete are exercised against a
// live Postgres in the integration verification, not here).

const declarative: UserComponentInput = {
  type: "fancy_gauge",
  goodFor: "a radial gauge for a single 0-100 metric",
  dataShape: "metric",
  defaultSize: { w: 3, h: 3 },
  render: {
    kind: "declarative",
    view: { nodes: [{ id: "root", component: "Text", text: { path: "/value" } }] },
  },
};

describe("toCatalogueEntry", () => {
  it("maps a data-bound component to a non-static entry that reuses the shape spec", () => {
    const e = toCatalogueEntry(declarative);
    expect(e.type).toBe("fancy_gauge");
    expect(e.static).toBe(false);
    expect(e.canonicalShape).toBe("metric");
    // Reuses the built-in metric shape contract so the reshape gate matches.
    expect(e.shape).toContain('"type": "metric"');
  });

  it("maps a dataShape-less component to a STATIC entry", () => {
    const e = toCatalogueEntry({
      type: "callout_banner",
      goodFor: "a static banner",
      dataShape: "",
      defaultSize: { w: 12, h: 1 },
      render: { kind: "code", code: "root.textContent = 'hi';" },
    });
    expect(e.static).toBe(true);
    expect(e.canonicalShape).toBe("");
    expect(e.shape).toContain("STATIC");
  });
});
