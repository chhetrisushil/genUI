import type { Queryable } from "../content";
import { DROP_MIGRATION_ID } from "./archive";

// Where the database stands relative to the legacy drop (6.3 X1). It names the legacy objects, so
// it lives with the migrations (the boot guard imports it).
const LEGACY_POINTER = "^v_[0-9a-f]{40}$";

/**
 * Where the database stands relative to the legacy drop (6.3 X1):
 *   - `fresh`     a baseline that never had the old objects: no `blueprint_versions`, no legacy
 *                 checkpoint columns, no trace of either old migration or a `v_` pointer.
 *   - `pre-drop`  `blueprint_versions` exists, the drop is not recorded: the 6.2 world, drop pending.
 *   - `post-drop` the drop is recorded AND the old objects are gone.
 * Anything else is a database whose schema and record disagree, which REFUSES to start.
 */
export type DropState = "fresh" | "pre-drop" | "post-drop";

export interface DropStateReading {
  state: DropState | "inconsistent";
  /** Why it is inconsistent (the refusal text). */
  problem?: string;
}

/** Reads (never writes) which of the three states the database is in, or why it is none of them. */
export async function readDropState(db: Queryable): Promise<DropStateReading> {
  const { rows } = await db.query<{
    bv: boolean;
    cols: boolean;
    dropped: boolean;
    old_migrations: boolean;
    v_pointers: boolean;
  }>(
    `SELECT to_regclass('app.blueprint_versions') IS NOT NULL AS bv,
            EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'app' AND table_name = 'checkpoints'
                       AND column_name IN ('public_layout', 'private_manifest')) AS cols,
            EXISTS (SELECT 1 FROM app.schema_migrations WHERE id = $1) AS dropped,
            EXISTS (SELECT 1 FROM app.schema_migrations WHERE id = ANY($2)) AS old_migrations,
            EXISTS (SELECT 1 FROM app.blueprint_lineages
                     WHERE genesis_version ~ $3 OR head_version ~ $3) AS v_pointers`,
    [
      DROP_MIGRATION_ID,
      ["2026-09-23-dashboards-experience", "2026-10-authoring-experience"],
      LEGACY_POINTER,
    ]
  );
  const r = rows[0];
  if (r === undefined) return { state: "fresh" };
  if (r.dropped)
    return r.bv || r.cols
      ? {
          state: "inconsistent",
          problem: `${DROP_MIGRATION_ID} is recorded but ${[r.bv ? "app.blueprint_versions" : "", r.cols ? "the legacy checkpoint columns" : ""].filter(Boolean).join(" and ")} still exist: this database was restored from before the drop, or the record was copied across. Restore the post-drop database (or the pre-drop pg_dump and deploy 6.2), then start again.`,
        }
      : { state: "post-drop" };
  if (r.bv) return { state: "pre-drop" };
  if (r.cols || r.old_migrations || r.v_pointers)
    return {
      state: "inconsistent",
      problem: `app.blueprint_versions is gone but ${DROP_MIGRATION_ID} is not recorded${r.cols ? " and the legacy checkpoint columns remain" : ""}${r.old_migrations ? " (an earlier migration is recorded, so this was a pre-6.3 database)" : ""}${r.v_pointers ? " (lineages still point at v_ hashes)" : ""}: something was dropped by hand. Restore it, then run migrate:drop-legacy.`,
    };
  return { state: "fresh" };
}

/**
 * For the two conversion CLIs (`migrate:dashboards`, `migrate:authoring`): the sentence to print and
 * exit 0 on when there is no legacy model left to convert, else `undefined`. They read the dropped
 * tables and columns, so after the drop (or on a baseline that never had them) they would otherwise
 * die with an SQL error.
 */
export async function nothingToMigrate(db: Queryable): Promise<string | undefined> {
  let reading: DropStateReading;
  try {
    reading = await readDropState(db);
  } catch {
    return undefined; // no app.schema_migrations yet: not a state this can judge; the CLI's own path reports it
  }
  if (reading.state === "post-drop")
    return `the legacy model is already dropped (${DROP_MIGRATION_ID} is recorded): nothing to migrate`;
  if (reading.state === "fresh")
    return "this database never had the legacy model (a fresh baseline): nothing to migrate";
  return undefined;
}
