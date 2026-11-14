import type { CanonicalDataShape } from "@genui/shared";
import type { Blueprint } from "@loomwork/blueprint-runtime";
import { describe, expect, it } from "vitest";
import { generateCode } from "../codegen/generate";
import { widgetsFromBlueprint } from "../mcp/payload";
import { dashboardCreateSurface } from "../surface/a2uiEgress";

// Future-proofing for Blueprint IR 2.5.0 `WidgetSource.redacted`: a widget withheld for the
// audience arrives as `{ type: "redacted", version: "1", redacted: true }`. Even if a stray
// binding, title or text rode along, no reader may turn it into a value.
const SECRET: CanonicalDataShape = { type: "metric", value: 424242, unit: "SECRETUNIT" };

const blueprint = {
  _tag: "Blueprint",
  irVersion: "2.5.0",
  id: "bp_r@sha256:x",
  title: "T",
  layout: {
    type: "grid",
    id: "root",
    columns: 12,
    children: [
      {
        span: 6,
        row: 1,
        column: 1,
        node: {
          _tag: "Widget",
          id: "w_red",
          kind: "redacted",
          title: "SECRETTITLE",
          props: { text: "SECRETTEXT" },
          source: { type: "redacted", version: "1", redacted: true },
          binding: { projectionId: "loom-ui.hydration", path: "values.OPQ_SECRET" },
        },
      },
    ],
  },
  projections: ["loom-ui.hydration"],
  projectionVersions: { "loom-ui.hydration": "1.1.0" },
} as unknown as Blueprint;
const DATA = { OPQ_SECRET: SECRET };
const LEAKS = ["424242", "SECRETUNIT", "SECRETTITLE", "SECRETTEXT", "OPQ_SECRET"];

describe("a redacted widget draws a placeholder and carries no value", () => {
  it("MCP payload", () => {
    const ws = widgetsFromBlueprint(blueprint, DATA);
    expect(ws).toEqual([{ id: "w_red", type: "redacted", span: 6, unavailable: "withheld" }]);
    for (const l of LEAKS) expect(JSON.stringify(ws)).not.toContain(l);
  });

  it("A2UI surface", () => {
    const msg = JSON.stringify(
      dashboardCreateSurface(blueprint, DATA, { surfaceId: "s", ownerId: "alice" })
    );
    expect(msg).toContain('"w_red"');
    for (const l of LEAKS) expect(msg).not.toContain(l);
  });

  it("codegen (html and react)", () => {
    for (const target of ["html", "react"] as const) {
      const out = JSON.stringify(
        generateCode({ blueprint, dashboard: { title: "T" } }, DATA, target)
      );
      for (const l of LEAKS) expect(out, `${target}: ${l}`).not.toContain(l);
    }
  });
});
