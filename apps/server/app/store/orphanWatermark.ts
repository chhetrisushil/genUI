import type { SweepWatermark } from "../orphans";

// ── The orphan sweep's watermark, on Postgres ────────────────────────────────
//
// `load`/`save` keep one row in genUI's own schema (app.orphan_sweep_watermark). `touchedSince`
// asks the event log which executions have had an event since a point in time.
//
// That one query reads loom's `events` table directly, and it is the only place genUI does: loom's
// EventStore SPI can list execution ids, but not "changed since", and listing them is what made a
// full sweep O(the whole log). It is ONE read-only statement — a sequential scan, measured at
// ~0.3 s over 351k events, against the minutes the per-execution folds it replaces cost — and it
// is covered by an integration test against the real loom schema (test/orphan-watermark.itest.ts),
// so a loom schema change fails a test rather than a boot. It needs no index loom does not create.
// If the query fails anyway, the sweep throws, logs "aborted", saves nothing, and the next boot
// tries again: it never claims coverage it did not get.

const ROW = "orphan-sweep";

/** What this needs of a pool: genUI's `appDb` and loom's `loomDb` come from two copies of `pg`. */
interface Queryable {
  query<R extends Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[] }>;
}

export function postgresSweepWatermark(pools: {
  /** genUI's app pool (the watermark row). */
  app: Queryable;
  /** The pool loom's event store runs on (the `events` table). */
  loom: Queryable;
}): SweepWatermark {
  return {
    async load() {
      const { rows } = await pools.app.query<{ w: string }>(
        "SELECT watermark_ms::text AS w FROM app.orphan_sweep_watermark WHERE name = $1",
        [ROW]
      );
      return rows[0] === undefined ? undefined : Number(rows[0].w);
    },
    async save(watermarkMs) {
      await pools.app.query(
        `INSERT INTO app.orphan_sweep_watermark (name, watermark_ms) VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET watermark_ms = EXCLUDED.watermark_ms, updated_at = now()`,
        [ROW, Math.floor(watermarkMs)]
      );
    },
    async *touchedSince(sinceMs) {
      const { rows } = await pools.loom.query<{ id: string }>(
        `SELECT DISTINCT execution_id COLLATE "C" AS id FROM events WHERE "timestamp" >= $1 ORDER BY 1`,
        [Math.floor(sinceMs)]
      );
      for (const r of rows) yield r.id;
    },
  };
}
