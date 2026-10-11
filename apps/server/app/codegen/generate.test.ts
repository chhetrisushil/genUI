import type { CanonicalDataShape } from "@genui/shared";
import { describe, expect, it } from "vitest";
import {
  type LegacyFixture,
  compiledFor,
  legacyFixtures,
} from "../experience/fixtures.test-support";
import { generateCode } from "./generate";

// The generator reads the Blueprint a viewer is served (slice 6.2, R1) — never the stored layout.
// No codegen test existed before the port; these pin the output the port must keep.

const DATA: Record<string, CanonicalDataShape> = {
  OPQ_001: { type: "metric", value: 4200, unit: "$" },
  OPQ_002: { type: "table", columns: ["Name"], rows: [["x"]] },
};

async function viewsFixture(): Promise<LegacyFixture> {
  const fx = (await legacyFixtures()).find((f) => f.name === "views-and-static");
  if (fx === undefined) throw new Error("fixture views-and-static missing");
  return fx;
}

describe("generateCode (from the served Blueprint)", () => {
  it("html: titled from the dashboard, one cell per widget at its placement, data embedded", async () => {
    const { blueprint, title } = compiledFor(await viewsFixture());
    const out = generateCode({ blueprint, dashboard: { title } }, DATA, "html");
    expect(out.target).toBe("html");
    expect(out.files).toHaveLength(1);
    const html = out.files[0].contents;
    expect(out.files[0].path).toBe("ops.html");
    expect(html).toContain("<title>Ops</title>");
    // "rev" sits at x0,y0,w4,h2 in the first (grid) view; "tbl" at x4,y0,w8,h4.
    expect(html).toContain("grid-column:1/span 4;grid-row:1/span 2");
    expect(html).toContain("grid-column:5/span 8;grid-row:1/span 4");
    expect(html).toContain('data-handle="OPQ_001"');
    expect(html).toContain("var DATA = ");
    expect(out.summary).toContain("6 widgets");
  });

  it("a later view starts below the one before it: views never overprint", async () => {
    const { blueprint, title } = compiledFor(await viewsFixture());
    const html = generateCode({ blueprint, dashboard: { title } }, DATA, "html").files[0].contents;
    const rows = [...html.matchAll(/grid-row:(\d+)\/span (\d+)/g)].map((m) => [
      Number(m[1]),
      Number(m[2]),
    ]);
    // Every cell's starting row, per view, is at or below where the previous view ended.
    const firstViewEnd = Math.max(...rows.slice(0, 2).map(([y, h]) => y + h - 1));
    for (const [y] of rows.slice(2)) expect(y).toBeGreaterThan(firstViewEnd);
  });

  it("react: component, widgets, data, types and css files", async () => {
    const { blueprint, title } = compiledFor(await viewsFixture());
    const out = generateCode({ blueprint, dashboard: { title } }, DATA, "react");
    expect(out.files.map((f) => f.path)).toEqual([
      "src/genui/ops/Dashboard.tsx",
      "src/genui/ops/widgets.tsx",
      "src/genui/ops/data.ts",
      "src/genui/ops/types.ts",
      "src/genui/ops/dashboard.css",
    ]);
    const dash = out.files[0].contents;
    expect(dash).toContain("export function OpsDashboard()");
    expect(dash).toContain('DASHBOARD_DATA["OPQ_001"]');
    expect(dash).toContain('gridColumn: "5 / span 8"');
  });

  it("carries no tool, parameter or script — only the handle and the data snapshot", async () => {
    const fx = await viewsFixture();
    const { blueprint, title } = compiledFor(fx);
    for (const target of ["html", "react"] as const) {
      const text = generateCode({ blueprint, dashboard: { title } }, DATA, target)
        .files.map((f) => f.contents)
        .join("\n");
      for (const node of fx.manifest.nodes) {
        expect(text).not.toContain(node.tool);
        expect(text).not.toContain(node.expectedSchemaHash);
      }
      expect(text).not.toMatch(/executionGraph|reshap|scriptRef|toolName/i);
    }
  });

  it("escapes a title that is markup", async () => {
    const { blueprint } = compiledFor(await viewsFixture());
    const html = generateCode(
      { blueprint, dashboard: { title: '<script>alert("x")</script>' } },
      {},
      "html"
    ).files[0].contents;
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
  });
});
