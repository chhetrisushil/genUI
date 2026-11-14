// apps/server/app/experience/reshapers.ts
import type { CanonicalDataShape } from "@genui/shared";
import { type ReshaperRegistry, defineReshapers } from "@loomwork/ui-hydration";

// ── Built-in reshapers (token optimization) ──────────────────────────────────
// The LLM's plan only needs a hand-written reshapeScript when wiring a tool the
// runtime doesn't already know how to map. For the standard domain tools we
// have deterministic reshapers here, so the model OMITS the script (large
// output-token saving) and the hydrate path skips the QuickJS sandbox entirely.
// New/unknown tools still get an LLM-authored script — genericness preserved.

type Raw = Record<string, unknown>;
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v) || 0);
const cents = (v: unknown): number => Math.round(num(v)) / 100;

type Reshaper = (raw: unknown) => CanonicalDataShape;

// Keyed by `${tool}|${widgetType}`.
const BUILTINS: Record<string, Reshaper> = {
  "sales.revenue_timeseries|timeseries_chart": (raw) => {
    const buckets = ((raw as Raw).buckets as Raw[]) ?? [];
    return {
      type: "timeseries",
      series: [
        {
          label: "Revenue",
          unit: "USD",
          axis: "left",
          points: buckets.map((b) => ({ timestamp: String(b.ts), value: cents(b.gross_cents) })),
        },
        {
          label: "Orders",
          unit: "orders",
          axis: "right",
          points: buckets.map((b) => ({ timestamp: String(b.ts), value: num(b.order_count) })),
        },
      ],
    };
  },
  "inventory.timeseries|timeseries_chart": (raw) => {
    const buckets = ((raw as Raw).buckets as Raw[]) ?? [];
    return {
      type: "timeseries",
      series: [
        {
          label: "Stock on hand",
          unit: "units",
          axis: "left",
          points: buckets.map((b) => ({ timestamp: String(b.ts), value: num(b.total_qty) })),
        },
        {
          label: "Low-stock items",
          unit: "count",
          axis: "right",
          points: buckets.map((b) => ({ timestamp: String(b.ts), value: num(b.low_stock_count) })),
        },
      ],
    };
  },
  "sales.summary|metric_card": (raw) => {
    const r = raw as Raw;
    return {
      type: "metric",
      value: cents(r.gross_cents),
      unit: "USD",
      label: "Gross revenue",
      deltaPct: r.delta_pct_vs_prev == null ? null : num(r.delta_pct_vs_prev),
    };
  },
  "sales.revenue_by_region|bar_chart": (raw) => ({
    type: "bars",
    unit: "USD",
    bars: (((raw as Raw).rows as Raw[]) ?? []).map((r) => ({
      label: String(r.region_name ?? r.region),
      value: cents(r.gross_cents),
    })),
  }),
  "sales.top_products|data_table": (raw) => ({
    type: "table",
    columns: ["SKU", "Product", "Category", "Units", "Revenue"],
    rows: (((raw as Raw).rows as Raw[]) ?? []).map((r) => [
      String(r.sku),
      String(r.name),
      String(r.category),
      num(r.units),
      cents(r.gross_cents),
    ]),
  }),
  "inventory.levels|data_table": (raw) => ({
    type: "table",
    columns: ["SKU", "Product", "Warehouse", "Region", "Qty", "Reorder at"],
    rows: (((raw as Raw).items as Raw[]) ?? [])
      .slice(0, 20)
      .map((i) => [
        String(i.sku),
        String(i.name),
        String(i.warehouse),
        String(i.region),
        num(i.qty),
        num(i.reorder_point),
      ]),
  }),
  "products.list|data_table": (raw) => ({
    type: "table",
    columns: ["SKU", "Product", "Category", "Unit price"],
    rows: (((raw as Raw).products as Raw[]) ?? []).map((p) => [
      String(p.sku),
      String(p.name),
      String(p.category),
      cents(p.unit_price_cents),
    ]),
  }),
  "regions.list|data_table": (raw) => ({
    type: "table",
    columns: ["ID", "Region"],
    rows: (((raw as Raw).regions as Raw[]) ?? []).map((r) => [String(r.id), String(r.name)]),
  }),
};

/** Every built-in reshaper by its `${tool}|${widgetType}` key — what hydration registers as `Named` reshapers. */
export function builtinReshapers(): Readonly<Record<string, Reshaper>> {
  return { ...BUILTINS };
}

export function hasBuiltin(tool: string, widgetType: string): boolean {
  return `${tool}|${widgetType}` in BUILTINS;
}

/** Reshape raw tool output using the built-in mapping, or undefined if none. */
export function builtinReshape(
  tool: string,
  widgetType: string,
  raw: unknown
): CanonicalDataShape | undefined {
  const fn = BUILTINS[`${tool}|${widgetType}`];
  return fn ? fn(raw) : undefined;
}

/** Prompt fragment: which (tool → widget) mappings are built in. */
export function builtinDoc(): string {
  const byTool = new Map<string, string[]>();
  for (const key of Object.keys(BUILTINS)) {
    const [tool, type] = key.split("|");
    byTool.set(tool, [...(byTool.get(tool) ?? []), type]);
  }
  return [...byTool.entries()].map(([tool, types]) => `- ${tool} → ${types.join(", ")}`).join("\n");
}

/** The tool names with a built-in reshaper for a given widget type — the tools an
 * author can bind that widget to and get live data with zero reshape script. */
export function builtinToolsFor(widgetType: string): string[] {
  const tools: string[] = [];
  for (const key of Object.keys(BUILTINS)) {
    const [tool, type] = key.split("|");
    if (type === widgetType) tools.push(tool);
  }
  return tools;
}

/** genUI's eight built-in `(tool, widgetType)` reshapers as loom-ui `Named` reshapers, keyed `<tool>|<widgetType>` (the `scriptRef` a `Named` provider carries). Their output keeps the `type` discriminator: loom-ui's value contracts are non-strict, and the legacy readers switch on it. */
export const namedReshapers: ReshaperRegistry = defineReshapers(builtinReshapers());

export const NAMED_RESHAPER_KEYS: readonly string[] = Object.keys(builtinReshapers()).sort();
