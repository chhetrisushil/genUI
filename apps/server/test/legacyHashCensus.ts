import { Pool } from "pg";

/** Which columns hold a version pointer. */
const POINTER_COLUMN =
  /version_hash|head_version|genesis_version|base_version|result_version|forked_from/;
/** The retired `v_<sha1>` address shape. */
const LEGACY_SQL = "^v_[0-9a-f]{40}$";

// ── G-H (runtime half): after every authoring route has been exercised, no `v_<sha1>` anywhere ──
// The census (the one `migrate:status` took before F5): every `app.*` column whose name is a version
// pointer (`version_hash`, `head_version`, ...), text or text[], counted for the legacy `v_<sha1>`
// shape. A route that still minted or copied a legacy hash would leave a row here. The table
// `blueprint_versions` no longer exists (the 6.3 drop ran); it is excluded by name only so a
// restored pre-drop database fails the boot guard, not this census.

export interface LegacyHashHit {
  column: string;
  rows: number;
}

/** Every `table.column` that holds at least one `v_<sha1>` value, with the row count. */
export async function legacyHashCensus(pool: Pool): Promise<LegacyHashHit[]> {
  const { rows: cols } = await pool.query<{
    table_name: string;
    column_name: string;
    data_type: string;
  }>(
    `SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'app' AND table_name <> 'blueprint_versions'`
  );
  const hits: LegacyHashHit[] = [];
  let scanned = 0;
  for (const c of cols) {
    if (!POINTER_COLUMN.test(c.column_name)) continue;
    if (c.data_type !== "text" && c.data_type !== "ARRAY" && c.data_type !== "character varying")
      continue;
    scanned++;
    for (const id of [c.table_name, c.column_name])
      if (!/^[a-z_][a-z0-9_]*$/.test(id)) throw new Error(`unexpected identifier ${id}`);
    const where =
      c.data_type === "ARRAY"
        ? `EXISTS (SELECT 1 FROM unnest("${c.column_name}") AS e WHERE e::text ~ $1)`
        : `"${c.column_name}" ~ $1`;
    const { rows } = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM app."${c.table_name}" WHERE ${where}`,
      [LEGACY_SQL]
    );
    const n = Number(rows[0]?.n ?? 0);
    if (n > 0) hits.push({ column: `${c.table_name}.${c.column_name}`, rows: n });
  }
  // Not vacuous: a census that found no pointer column at all would pass on any schema.
  if (scanned === 0) throw new Error("legacy-hash census scanned no pointer column: it is vacuous");
  return hits;
}

/** Throws when any `app.*` pointer column holds a legacy `v_<sha1>` hash. */
export async function assertNoLegacyHashes(pool: Pool): Promise<void> {
  const hits = await legacyHashCensus(pool);
  if (hits.length > 0)
    throw new Error(
      `legacy v_<sha1> hashes survive the authoring routes: ${hits.map((h) => `${h.column} (${h.rows})`).join(", ")}`
    );
}

/** Convenience for suites that hold no pool of their own: a short-lived one on the test loom DB. */
export async function assertNoLegacyHashesOn(url: string): Promise<void> {
  const pool = new Pool({ connectionString: url, max: 1 });
  try {
    await assertNoLegacyHashes(pool);
  } finally {
    await pool.end();
  }
}
