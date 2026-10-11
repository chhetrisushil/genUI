// ── The `app.legacy_archive` contract (X1 creates it; V1 only DEFINES it) ────
// X1 copies bytes into this table before it deletes them, so the drop is lossy only where an
// operator signed for it and lossless everywhere else. V1 creates NOTHING (`migrate:status` stays
// read-only); this module is the typed contract X1 implements and `migrate:status` reports against,
// so the plan an operator reads before the drop is the plan the drop executes.
//
// USER RULING (V1 review): an UNPROVEN authoring version (`authoring_hash_map.proven = false`) is
// ALWAYS archived: X1 copies its original `blueprint_versions` row into `legacy_archive` before it
// drops that table. It is neither a blocker nor a waiver - the bytes are simply kept, in the DB.
// A waived subject (a signed waiver) is archived the same way, before its rows are deleted.

/** X1's DDL for the archive table (documentation only here; nothing in V1 executes it). */
export const LEGACY_ARCHIVE_DDL = `
CREATE TABLE IF NOT EXISTS app.legacy_archive (
  kind           text        NOT NULL,   -- one of LEGACY_ARCHIVE_KINDS
  subject_id     text        NOT NULL,   -- the old hash / lineage id / checkpoint id the kind names
  payload        jsonb       NOT NULL,   -- unproven version: the blueprint_versions row, every column;
                                         -- waived subject: the WaiverSubject.rows signed (waivers.ts)
  payload_sha256 text        NOT NULL,   -- sha256Hex(payload) at copy time (re-checked before the delete)
  waiver         jsonb,                  -- the signed waiver entry; NULL for an unproven version
  archived_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, subject_id)
)` as const;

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
  /** The unproven versions, named, so the operator sees exactly which bytes are kept. */
  unprovenVersions: { oldHash: string; newHash: string; lineage: string }[];
}
