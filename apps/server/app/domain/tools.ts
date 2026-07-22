import type { Pool } from "pg";

// ── The sales + inventory MCP toolset ────────────────────────────────────────
// Raw outputs are deliberately backend-native (cents, snake_case, nested
// buckets) — different from the client's CanonicalDataShapes — so the
// LLM-authored reshaping scripts in the QuickJS sandbox have real work to do.
//
// RBAC: every tool's input schema reserves an optional `__user` property. The
// hydrate flow injects the *executing viewer's* userId at call time (it is
// never stored in a manifest), and each tool intersects the requested regions
// with that user's allowed_regions. Two users executing the same blueprint see
// different data — the live-share model.

export type RegionResolver = (userId: string | undefined) => Promise<string[]>;

export interface DomainTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Prose description of the RAW output shape, fed to the layout composer LLM. */
  rawOutputDoc: string;
  run(args: Record<string, unknown>, pool: Pool, regions: RegionResolver): Promise<unknown>;
}

const ALL_REGIONS = ["NA", "EMEA", "APAC", "LATAM"];

function schema(
  properties: Record<string, unknown>,
  required: string[] = []
): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      ...properties,
      __user: {
        type: "string",
        description: "reserved: injected by the runtime, never set by plans",
      },
    },
    ...(required.length > 0 && { required }),
  };
}

const timeRangeProps = {
  from: { type: "string", description: "ISO timestamp (inclusive)" },
  to: { type: "string", description: "ISO timestamp (exclusive)" },
};

async function effectiveRegions(
  args: Record<string, unknown>,
  regions: RegionResolver
): Promise<string[]> {
  const allowed = await regions(typeof args.__user === "string" ? args.__user : undefined);
  const requested =
    typeof args.region === "string" && args.region.length > 0 ? [args.region] : ALL_REGIONS;
  const effective = requested.filter((r) => allowed.includes(r));
  return effective.length > 0 ? effective : ["__none__"];
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function makeDomainTools(): DomainTool[] {
  return [
    {
      name: "sales.revenue_timeseries",
      description:
        "Gross revenue and order counts bucketed over time. Filter by region and/or product category.",
      inputSchema: schema(
        {
          ...timeRangeProps,
          granularity: {
            type: "string",
            enum: ["hour", "day", "week"],
            description: "bucket size",
          },
          region: { type: "string", enum: ALL_REGIONS, description: "optional region filter" },
          category: { type: "string", description: "optional product category filter" },
        },
        ["from", "to", "granularity"]
      ),
      rawOutputDoc:
        '{ "buckets": [ { "ts": "2026-07-12T00:00:00.000Z", "gross_cents": 1234500, "order_count": 42 } ] } — one bucket per granularity step, cents are integers',
      async run(args, pool, regions) {
        const eff = await effectiveRegions(args, regions);
        const category = str(args.category);
        const { rows } = await pool.query(
          `SELECT date_trunc($1, o.ordered_at) AS ts,
                  coalesce(sum(oi.qty * oi.unit_price_cents), 0)::bigint AS gross_cents,
                  count(DISTINCT o.id)::int AS order_count
             FROM orders o
             JOIN order_items oi ON oi.order_id = o.id
             JOIN products p ON p.id = oi.product_id
            WHERE o.status = 'completed'
              AND o.ordered_at >= $2 AND o.ordered_at < $3
              AND o.region_id = ANY($4)
              AND ($5::text IS NULL OR p.category = $5)
            GROUP BY 1 ORDER BY 1`,
          [args.granularity, args.from, args.to, eff, category ?? null]
        );
        return {
          buckets: rows.map((r) => ({
            ts: new Date(r.ts).toISOString(),
            gross_cents: Number(r.gross_cents),
            order_count: r.order_count,
          })),
        };
      },
    },
    {
      name: "sales.summary",
      description:
        "Headline sales figures for a period: gross revenue, order count, average order value, and % change vs the previous period of equal length.",
      inputSchema: schema({ ...timeRangeProps, region: { type: "string", enum: ALL_REGIONS } }, [
        "from",
        "to",
      ]),
      rawOutputDoc:
        '{ "gross_cents": 45600000, "orders": 1234, "aov_cents": 36950, "delta_pct_vs_prev": -12.4 }',
      async run(args, pool, regions) {
        const eff = await effectiveRegions(args, regions);
        const { rows } = await pool.query(
          `WITH cur AS (
             SELECT coalesce(sum(oi.qty * oi.unit_price_cents), 0)::bigint AS gross,
                    count(DISTINCT o.id)::int AS orders
               FROM orders o JOIN order_items oi ON oi.order_id = o.id
              WHERE o.status = 'completed' AND o.ordered_at >= $1::timestamptz
                AND o.ordered_at < $2::timestamptz AND o.region_id = ANY($3)
           ), prev AS (
             SELECT coalesce(sum(oi.qty * oi.unit_price_cents), 0)::bigint AS gross
               FROM orders o JOIN order_items oi ON oi.order_id = o.id
              WHERE o.status = 'completed'
                AND o.ordered_at >= $1::timestamptz - ($2::timestamptz - $1::timestamptz)
                AND o.ordered_at < $1::timestamptz AND o.region_id = ANY($3)
           )
           SELECT cur.gross, cur.orders, prev.gross AS prev_gross FROM cur, prev`,
          [args.from, args.to, eff]
        );
        const r = rows[0];
        const gross = Number(r.gross);
        const prev = Number(r.prev_gross);
        return {
          gross_cents: gross,
          orders: r.orders,
          aov_cents: r.orders > 0 ? Math.round(gross / r.orders) : 0,
          delta_pct_vs_prev: prev > 0 ? Math.round(((gross - prev) / prev) * 1000) / 10 : null,
        };
      },
    },
    {
      name: "sales.top_products",
      description: "Best-selling products by gross revenue for a period.",
      inputSchema: schema(
        {
          ...timeRangeProps,
          limit: { type: "number", description: "max rows, default 10" },
          region: { type: "string", enum: ALL_REGIONS },
        },
        ["from", "to"]
      ),
      rawOutputDoc:
        '{ "rows": [ { "sku": "SKU-JULIE", "name": "Juliet 4K Monitor", "category": "Electronics", "units": 310, "gross_cents": 12369000 } ] }',
      async run(args, pool, regions) {
        const eff = await effectiveRegions(args, regions);
        const limit = typeof args.limit === "number" ? Math.min(Math.max(1, args.limit), 50) : 10;
        const { rows } = await pool.query(
          `SELECT p.sku, p.name, p.category,
                  sum(oi.qty)::int AS units,
                  sum(oi.qty * oi.unit_price_cents)::bigint AS gross_cents
             FROM orders o JOIN order_items oi ON oi.order_id = o.id
             JOIN products p ON p.id = oi.product_id
            WHERE o.status = 'completed' AND o.ordered_at >= $1 AND o.ordered_at < $2
              AND o.region_id = ANY($3)
            GROUP BY p.sku, p.name, p.category
            ORDER BY gross_cents DESC LIMIT $4`,
          [args.from, args.to, eff, limit]
        );
        return { rows: rows.map((r) => ({ ...r, gross_cents: Number(r.gross_cents) })) };
      },
    },
    {
      name: "sales.revenue_by_region",
      description:
        "Gross revenue per region for a period (the user only sees regions they may access).",
      inputSchema: schema({ ...timeRangeProps }, ["from", "to"]),
      rawOutputDoc:
        '{ "rows": [ { "region": "EMEA", "region_name": "Europe, Middle East & Africa", "gross_cents": 8900000 } ] }',
      async run(args, pool, regions) {
        const eff = await effectiveRegions(args, regions);
        const { rows } = await pool.query(
          `SELECT o.region_id AS region, r.name AS region_name,
                  sum(oi.qty * oi.unit_price_cents)::bigint AS gross_cents
             FROM orders o JOIN order_items oi ON oi.order_id = o.id
             JOIN regions r ON r.id = o.region_id
            WHERE o.status = 'completed' AND o.ordered_at >= $1 AND o.ordered_at < $2
              AND o.region_id = ANY($3)
            GROUP BY 1, 2 ORDER BY gross_cents DESC`,
          [args.from, args.to, eff]
        );
        return { rows: rows.map((r) => ({ ...r, gross_cents: Number(r.gross_cents) })) };
      },
    },
    {
      name: "inventory.levels",
      description:
        "Current stock level per product/warehouse (latest snapshot), with reorder points. Use low_stock_only to focus on stockout risk; skus to restrict to specific products.",
      inputSchema: schema({
        region: { type: "string", enum: ALL_REGIONS },
        category: { type: "string" },
        low_stock_only: { type: "boolean", description: "only rows at/below reorder point" },
        skus: { type: "array", items: { type: "string" }, description: "restrict to these SKUs" },
      }),
      rawOutputDoc:
        '{ "items": [ { "sku": "SKU-ALPHA", "name": "Aurora Desk Lamp", "category": "Lighting", "warehouse": "Rotterdam DC", "region": "EMEA", "qty": 64, "reorder_point": 120 } ] }',
      async run(args, pool, regions) {
        const eff = await effectiveRegions(args, regions);
        const category = str(args.category);
        const skus =
          Array.isArray(args.skus) && args.skus.length > 0 ? (args.skus as string[]) : null;
        const { rows } = await pool.query(
          `SELECT DISTINCT ON (s.warehouse_id, s.product_id)
                  p.sku, p.name, p.category, w.name AS warehouse, w.region_id AS region,
                  s.qty, s.reorder_point
             FROM inventory_snapshots s
             JOIN warehouses w ON w.id = s.warehouse_id
             JOIN products p ON p.id = s.product_id
            WHERE w.region_id = ANY($1)
              AND ($2::text IS NULL OR p.category = $2)
              AND ($3::text[] IS NULL OR p.sku = ANY($3))
            ORDER BY s.warehouse_id, s.product_id, s.taken_at DESC`,
          [eff, category ?? null, skus]
        );
        const items = rows.filter((r) => args.low_stock_only !== true || r.qty <= r.reorder_point);
        items.sort((a, b) => a.qty / a.reorder_point - b.qty / b.reorder_point);
        return { items };
      },
    },
    {
      name: "inventory.timeseries",
      description:
        "Total stock on hand and count of low-stock product/warehouse pairs over time (daily snapshots).",
      inputSchema: schema(
        {
          ...timeRangeProps,
          region: { type: "string", enum: ALL_REGIONS },
          category: { type: "string" },
        },
        ["from", "to"]
      ),
      rawOutputDoc:
        '{ "buckets": [ { "ts": "2026-07-12T00:00:00.000Z", "total_qty": 48210, "low_stock_count": 3 } ] }',
      async run(args, pool, regions) {
        const eff = await effectiveRegions(args, regions);
        const category = str(args.category);
        const { rows } = await pool.query(
          `SELECT date_trunc('day', s.taken_at) AS ts,
                  sum(s.qty)::bigint AS total_qty,
                  count(*) FILTER (WHERE s.qty <= s.reorder_point)::int AS low_stock_count
             FROM inventory_snapshots s
             JOIN warehouses w ON w.id = s.warehouse_id
             JOIN products p ON p.id = s.product_id
            WHERE s.taken_at >= $1 AND s.taken_at < $2
              AND w.region_id = ANY($3)
              AND ($4::text IS NULL OR p.category = $4)
            GROUP BY 1 ORDER BY 1`,
          [args.from, args.to, eff, category ?? null]
        );
        return {
          buckets: rows.map((r) => ({
            ts: new Date(r.ts).toISOString(),
            total_qty: Number(r.total_qty),
            low_stock_count: r.low_stock_count,
          })),
        };
      },
    },
    {
      name: "products.list",
      description: "The product catalog (SKU, name, category, unit price).",
      inputSchema: schema({ category: { type: "string" } }),
      rawOutputDoc:
        '{ "products": [ { "sku": "SKU-ALPHA", "name": "Aurora Desk Lamp", "category": "Lighting", "unit_price_cents": 4900 } ] }',
      async run(args, pool) {
        const category = str(args.category);
        const { rows } = await pool.query(
          `SELECT sku, name, category, unit_price_cents FROM products
            WHERE ($1::text IS NULL OR category = $1) ORDER BY sku`,
          [category ?? null]
        );
        return { products: rows };
      },
    },
    {
      name: "regions.list",
      description: "All sales regions.",
      inputSchema: schema({}),
      rawOutputDoc: '{ "regions": [ { "id": "EMEA", "name": "Europe, Middle East & Africa" } ] }',
      async run(_args, pool) {
        const { rows } = await pool.query("SELECT id, name FROM regions ORDER BY id");
        return { regions: rows };
      },
    },
  ];
}

/**
 * The tool-discovery demo: a new capability appearing on the backend.
 * Registered via POST /api/admin/tools/add-forecast; the tool-watch schedule
 * spots the new schema hash and announces it in chat.
 */
export function makeForecastTool(): DomainTool {
  return {
    name: "sales.forecast",
    description:
      "Projected daily gross revenue for the next N days, extrapolated from the trailing 28 days.",
    inputSchema: schema(
      {
        days: { type: "number", description: "days to project, default 14" },
        region: { type: "string", enum: ALL_REGIONS },
      },
      []
    ),
    rawOutputDoc:
      '{ "buckets": [ { "ts": "2026-07-21T00:00:00.000Z", "projected_cents": 1180000 } ] }',
    async run(args, pool, regions) {
      const eff = await effectiveRegions(args, regions);
      const days = typeof args.days === "number" ? Math.min(Math.max(1, args.days), 60) : 14;
      const { rows } = await pool.query(
        `SELECT date_trunc('day', o.ordered_at) AS ts,
                sum(oi.qty * oi.unit_price_cents)::bigint AS gross
           FROM orders o JOIN order_items oi ON oi.order_id = o.id
          WHERE o.status = 'completed' AND o.ordered_at >= now() - interval '28 days'
            AND o.region_id = ANY($1)
          GROUP BY 1 ORDER BY 1`,
        [eff]
      );
      const ys = rows.map((r) => Number(r.gross));
      const n = ys.length;
      if (n === 0) return { buckets: [] };
      const mean = ys.reduce((a, b) => a + b, 0) / n;
      const xMean = (n - 1) / 2;
      let num = 0;
      let den = 0;
      for (let i = 0; i < n; i++) {
        num += (i - xMean) * (ys[i] - mean);
        den += (i - xMean) ** 2;
      }
      const slope = den > 0 ? num / den : 0;
      const last = new Date(rows[n - 1].ts).getTime();
      const buckets = Array.from({ length: days }, (_, i) => ({
        ts: new Date(last + (i + 1) * 86400000).toISOString(),
        projected_cents: Math.max(0, Math.round(mean + slope * (n + i - xMean))),
      }));
      return { buckets };
    },
  };
}
