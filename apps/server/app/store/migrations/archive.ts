// ── The `app.legacy_archive` contract (V1 defined it; X1 creates and fills it) ──
// X1 copies the rows into this table before it deletes them (as Postgres's canonical jsonb rendering of
// the row: the exact stored values; jsonb columns are already normalized by Postgres; float8 renders
// shortest-round-trip, NaN/Infinity as strings, bytea as hex), so the drop is lossy only where an
// operator signed for it and lossless everywhere else. `migrate:status` stays read-only and reports
// against this contract, so the plan an operator reads before the drop is the plan the drop executes.
//
// USER RULING (V1 review): an UNPROVEN authoring version (`authoring_hash_map.proven = false`) is
// ALWAYS archived: X1 copies its `blueprint_versions` row (canonical jsonb rendering) into `legacy_archive` before it
// drops that table. It is neither a blocker nor a waiver - the row is simply kept, in the DB.
// A waived subject (a signed waiver) is archived the same way, before its rows are deleted.

/** The archive table's DDL: `2026-10-drop-legacy` runs it inside its transaction. */
export const LEGACY_ARCHIVE_DDL = `
CREATE TABLE IF NOT EXISTS app.legacy_archive (
  kind           text        NOT NULL,   -- one of LEGACY_ARCHIVE_KINDS
  subject_id     text        NOT NULL,   -- the old hash / lineage id / checkpoint id the kind names
  payload        jsonb       NOT NULL,   -- unproven version: to_jsonb(the blueprint_versions row), every column;
                                         -- waived subject: { table: [to_jsonb(row), ...] } for each table the
                                         -- subject covers (waivers.ts subjectParts), FULL rows (updated_at too).
                                         -- Built by Postgres itself (INSERT ... SELECT), never through a JS value.
  payload_sha256 text        NOT NULL,   -- ARCHIVE_DIGEST_SQL: sha256 of the UTF-8 bytes of payload::text, hex
  waiver         jsonb,                  -- the signed waiver entry; NULL for an unproven version
  archived_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, subject_id)
)` as const;

/**
 * THE archive digest, one definition: `sha256` over the UTF-8 bytes of the jsonb's own text rendering
 * (`payload::text`), lower-case hex, computed BY POSTGRES. jsonb's text form is deterministic for a
 * value (keys in a fixed order, numerics kept at full precision, timestamps as the strings
 * `to_jsonb` produced), so it never passes through a JS number or Date. The drop writes it, the
 * drop's read-back and the boot guard (`isRealArchive`) recompute it with this same expression.
 * `col` is the jsonb column expression (`payload`, `a.payload`).
 */
export const archiveDigestSql = (col = "payload"): string =>
  `encode(sha256(convert_to(${col}::text, 'UTF8')), 'hex')`;

export const UNPROVEN_VERSION_KIND = "authoring-unproven-version" as const;

/** Every `kind` a `legacy_archive` row can have: the unproven-version class plus the four waiver kinds. */
export const LEGACY_ARCHIVE_KINDS = [
  UNPROVEN_VERSION_KIND,
  "checkpoint-archive",
  "authoring-lineage-remove",
  "authoring-replay-acknowledged",
  "authoring-authority-dropped",
] as const;
export type LegacyArchiveKind = (typeof LEGACY_ARCHIVE_KINDS)[number];

/** One `legacy_archive` row, as X1 inserts it. */
export interface LegacyArchiveRow {
  kind: LegacyArchiveKind;
  subject_id: string;
  payload: unknown;
  payload_sha256: string;
  waiver: unknown | null;
}

/** What X1 will archive for one class (`migrate:status` prints it before anything is dropped). */
export interface ArchivePlanClass {
  class: LegacyArchiveKind;
  /** Subjects archived: unproven versions, or waived subjects. */
  subjects: number;
  /** `legacy_archive` rows X1 inserts (one per subject). */
  archiveRows: number;
  /** Source rows the payloads hold (a waived lineage is several tables' rows). */
  sourceRows: number;
}
export interface ArchivePlan {
  classes: ArchivePlanClass[];
  totalArchiveRows: number;
  /** The unproven versions, named, so the operator sees exactly which rows are kept. */
  unprovenVersions: { oldHash: string; newHash: string; lineage: string }[];
}

// ── Ids shared by the drop migration, the boot guard and the status tooling ──
// Kept here (a module with no imports) so the boot guard can name the drop without importing the
// migration, and the migration can name the guard's marker without importing the app's database pool.

/** The drop migration's row in `app.schema_migrations` (its presence IS the post-drop state). */
export const DROP_MIGRATION_ID = "2026-10-drop-legacy" as const;
/** The marker a passing 6.3 boot records; the drop requires it (proof a 6.3 server has run here). */
export const SCHEMA_GENERATION_ID = "2026-10-schema-generation-6.3" as const;
