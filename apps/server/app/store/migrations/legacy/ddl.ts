import type { Pool } from "pg";

// ── The pre-6.3 schema objects, for the migrations' own tests ─────────────────
// A fresh database no longer has `app.blueprint_versions` or the two legacy checkpoint columns
// (`store/migrate.ts` and `scripts/app-tables.sql` stopped creating them in 6.3 X1; the drop
// migration removes them from an old one). The migrations still READ them, so a test that seeds a
// pre-6.3 world calls `ensureLegacyDdl` first. This is the DDL exactly as 6.2 created it, except
// the two checkpoint columns are nullable (the server stopped writing them in D1b).
// Frozen with the rest of `store/migrations/legacy/`; nothing outside the migrations imports it.

/** The pre-6.3 objects a migration reads (the two checkpoint columns stay nullable). */
export const LEGACY_DDL = `
  CREATE TABLE IF NOT EXISTS app.blueprint_versions (
    version_hash     text PRIMARY KEY,
    blueprint_id     text NOT NULL,
    parents          jsonb NOT NULL,
    layout           jsonb NOT NULL,
    providers        jsonb NOT NULL,
    vocabulary_floor jsonb NOT NULL,
    meta             jsonb NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_bp_versions_lineage ON app.blueprint_versions (blueprint_id);
  ALTER TABLE app.checkpoints ADD COLUMN IF NOT EXISTS public_layout jsonb;
  ALTER TABLE app.checkpoints ADD COLUMN IF NOT EXISTS private_manifest jsonb;
`;

/** Make the database look like a pre-6.3 one (idempotent). */
export async function ensureLegacyDdl(pool: Pick<Pool, "query">): Promise<void> {
  await pool.query(LEGACY_DDL);
}
