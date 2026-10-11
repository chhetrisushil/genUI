import type { Queryable } from "./content";
import { appDb } from "./db";

// ── The pre-6.3 boot guard ───────────────────────────────────────────────────────────────────────
// The legacy artifact model is gone from the code (6.3 F5): no migration, no reader, no converter.
// A database that STILL holds its objects is therefore one this server cannot read correctly - an
// old backup restored over a migrated database, or a pre-6.3 estate that never ran the drop. The only
// honest behaviour is to refuse to start, loudly, before anything listens or sweeps.
//
// What it looks for (the exact objects the one-time drop removed):
//   - the table `app.blueprint_versions`
//   - the columns `app.checkpoints.public_layout` / `private_manifest`
// A fresh baseline never has them, and the dropped database no longer does. The read-only history
// tables `app.legacy_archive` and `app.drop_state` are NOT legacy objects: they are what the drop left
// behind, they hold no live data, and nothing reads them.

/** The legacy objects a database may still hold, as `table` / `table.column` names. */
export const LEGACY_OBJECTS: readonly string[] = [
  "app.blueprint_versions",
  "app.checkpoints.public_layout",
  "app.checkpoints.private_manifest",
];

/** Thrown when the database still holds a legacy object: carries the full operator-facing message. */
export class LegacyDatabaseRefused extends Error {
  constructor(readonly found: readonly string[]) {
    super(refusalMessage(found));
    this.name = "LegacyDatabaseRefused";
  }
}

/** The refusal text. */
export function refusalMessage(found: readonly string[]): string {
  return [
    "[genui] REFUSING TO START: this server cannot open a pre-6.3 database; restore it with a 6.3-era release and run the drop first.",
    `        The database still holds the legacy model: ${found.join(", ")}.`,
    "        This start changed nothing.",
  ].join("\n");
}

/** Which legacy objects the database still holds (empty when it holds none). Writes nothing. */
export async function readLegacyObjects(db: Queryable = appDb): Promise<string[]> {
  const { rows } = await db.query<{ found: string }>(
    `SELECT 'app.blueprint_versions' AS found WHERE to_regclass('app.blueprint_versions') IS NOT NULL
     UNION ALL
     SELECT 'app.checkpoints.' || column_name
       FROM information_schema.columns
      WHERE table_schema = 'app' AND table_name = 'checkpoints'
        AND column_name IN ('public_layout', 'private_manifest')
      ORDER BY 1`
  );
  return rows.map((r) => r.found);
}

/** Throws `LegacyDatabaseRefused` when the database still holds any legacy object. */
export async function assertNoLegacyObjects(db: Queryable = appDb): Promise<void> {
  const found = await readLegacyObjects(db);
  if (found.length > 0) throw new LegacyDatabaseRefused(found);
}
