// apps/server/app/experience/values.test.ts
import { checkKindValue } from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import { builtinReshape } from "../compose/reshapers";
import { kindForShape } from "./catalog";
import { NAMED_RESHAPER_KEYS, namedReshapers } from "./reshapers";

const EMPTY: Record<string, unknown> = {
  "sales.revenue_timeseries": { buckets: [] },
  "inventory.timeseries": { buckets: [] },
  "sales.summary": { gross_cents: 0, delta_pct_vs_prev: null },
  "sales.revenue_by_region": { rows: [] },
  "sales.top_products": { rows: [] },
  "inventory.levels": { items: [] },
  "products.list": { products: [] },
  "regions.list": { regions: [] },
};
const NULLS: Record<string, unknown> = {
  "sales.top_products": {
    rows: [{ sku: "A", name: null, category: "C", units: 0, gross_cents: null }],
  },
  "inventory.levels": {
    items: [{ sku: "A", name: "n", warehouse: "w", region: null, qty: 0, reorder_point: 1 }],
  },
};

// widgetType -> canonical shape, exactly the shapes `builtinReshape` produces for these keys.
const SHAPE_BY_WIDGET_TYPE: Record<string, string> = {
  timeseries_chart: "timeseries",
  bar_chart: "bars",
  metric_card: "metric",
  data_table: "table",
  status_card: "status",
};

/** The loom-ui kind for a widget type's canonical shape, or a loud failure — never a silent
 * "undefined" kind name (carried ruling from B1 review: no `as string` cast over `undefined`). */
function requireKind(widgetType: string): string {
  const shape = SHAPE_BY_WIDGET_TYPE[widgetType];
  if (shape === undefined)
    throw new Error(`no canonical shape mapped for widget type "${widgetType}"`);
  const kind = kindForShape(shape);
  if (kind === undefined)
    throw new Error(`kindForShape("${shape}") is undefined — no loom-ui kind for this shape`);
  return kind;
}

describe("B2 — genUI's reshaped values satisfy loom-ui's contracts even when empty or null-bearing", () => {
  it("registers every built-in as a Named reshaper", () => {
    for (const key of NAMED_RESHAPER_KEYS) expect(namedReshapers.get(key)).toBeTypeOf("function");
    expect(NAMED_RESHAPER_KEYS).toHaveLength(8);
  });
  for (const key of NAMED_RESHAPER_KEYS) {
    const [tool, widgetType] = key.split("|");
    const kind = requireKind(widgetType);
    it(`${key}: an empty result is a valid ${kind}`, () => {
      // `checkKindValue` accepts `undefined` (the loading row), so a missing fixture or a reshaper
      // that returns nothing would pass vacuously: require both.
      expect(EMPTY[tool], `no empty fixture for ${tool}`).toBeDefined();
      const value = builtinReshape(tool, widgetType, EMPTY[tool]);
      expect(value, `${key} reshaped an empty result to undefined`).toBeDefined();
      expect(checkKindValue(kind, value)).toEqual({ ok: true });
    });
    if (NULLS[tool] !== undefined)
      it(`${key}: a null cell is a valid ${kind}`, () => {
        const value = builtinReshape(tool, widgetType, NULLS[tool]);
        expect(value, `${key} reshaped a null-bearing result to undefined`).toBeDefined();
        expect(checkKindValue(kind, value)).toEqual({ ok: true });
      });
  }
});
