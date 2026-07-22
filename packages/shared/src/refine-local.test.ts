import { describe, expect, it } from "vitest";
import type { CanonicalDataShape } from "./data.js";
import { projectCanonicalData, tryColumnProjection } from "./refine-local.js";

const COLUMNS = ["Product", "Category", "Revenue", "Units"];

describe("tryColumnProjection — confident matches", () => {
  it("hides a named column", () => {
    expect(tryColumnProjection("remove the category column from the table", COLUMNS)).toEqual({
      hiddenColumns: ["Category"],
      summary: 'Hid the "Category" column.',
    });
  });
  it("accepts hide/drop/exclude verbs", () => {
    for (const v of [
      "hide the units column",
      "drop the units column",
      "exclude the units column",
    ]) {
      expect(tryColumnProjection(v, COLUMNS)?.hiddenColumns).toEqual(["Units"]);
    }
  });
  it("appends to already-hidden columns", () => {
    expect(tryColumnProjection("remove the revenue column", COLUMNS, ["Category"])).toEqual({
      hiddenColumns: ["Category", "Revenue"],
      summary: 'Hid the "Revenue" column.',
    });
  });
  it("restores a hidden column", () => {
    expect(tryColumnProjection("show the category column again", COLUMNS, ["Category"])).toEqual({
      hiddenColumns: [],
      summary: 'Restored the "Category" column.',
    });
  });
});

describe("tryColumnProjection — conservative fallbacks (→ null → LLM)", () => {
  const cases: { instr: string; cols?: string[]; hidden?: string[] }[] = [
    { instr: "remove the table" }, // whole-widget, no "column"
    { instr: "remove category" }, // no "column" noun (could be a re-aggregation)
    { instr: "remove the sales column" }, // no such column
    { instr: "remove a column" }, // no column named
    { instr: "hide the category and revenue columns" }, // two matches — ambiguous
    { instr: "group by category" }, // data change, no hide verb
    { instr: "make it bigger" }, // not a column edit
    { instr: "remove the category column", hidden: ["Category"] }, // already hidden
  ];
  for (const { instr, cols, hidden } of cases) {
    it(`→ null: "${instr}"`, () => {
      expect(tryColumnProjection(instr, cols ?? COLUMNS, hidden)).toBeNull();
    });
  }
});

describe("projectCanonicalData", () => {
  const table: CanonicalDataShape = {
    type: "table",
    columns: ["Product", "Category", "Revenue"],
    rows: [
      ["Widget", "Tools", 100],
      ["Gadget", "Toys", 200],
    ],
  };

  it("drops a hidden column and its cells", () => {
    const out = projectCanonicalData(table, { hiddenColumns: ["Category"] });
    expect(out).toEqual({
      type: "table",
      columns: ["Product", "Revenue"],
      rows: [
        ["Widget", 100],
        ["Gadget", 200],
      ],
    });
  });
  it("passes through when nothing is hidden or the config is absent", () => {
    expect(projectCanonicalData(table, undefined)).toBe(table);
    expect(projectCanonicalData(table, { hiddenColumns: [] })).toBe(table);
    expect(projectCanonicalData(table, { hiddenColumns: ["Nonexistent"] })).toBe(table);
  });
  it("leaves non-table shapes untouched", () => {
    const metric: CanonicalDataShape = { type: "metric", value: 1 };
    expect(projectCanonicalData(metric, { hiddenColumns: ["x"] })).toBe(metric);
  });
});

// A rough hit-rate probe over realistic phrasings — documents what the
// deterministic path captures vs. defers to the LLM.
describe("hit-rate probe", () => {
  it("reports confident-match rate on a sample set", () => {
    const samples = [
      "remove the category column from the table",
      "hide the units column",
      "drop the revenue column",
      "get rid of the category column", // "get rid of" not in HIDE_VERB → miss (deferred)
      "take out the units column",
      "exclude the category column",
      "show the category column",
      "can you remove the category column please",
    ];
    const hits = samples.filter((s) => tryColumnProjection(s, COLUMNS, [])).length;
    // Documented, not asserted tightly: the point is to SEE coverage.
    expect(hits).toBeGreaterThanOrEqual(6);
  });
});
