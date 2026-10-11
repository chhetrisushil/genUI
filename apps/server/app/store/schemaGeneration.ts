import type { Queryable } from "./content";
import { appDb } from "./db";

// ── The dashboard boot guard (6.3 D1b, user ruling U-S: refuse to start) ─────
// Since D1b the server reads and writes ONLY the Experience format: no lazy conversion of an old
// checkpoint, no fallback to `public_layout` / `private_manifest`. A checkpoint that never got a
// `version_hash` is therefore either
//   - ARCHIVED: an operator waived it (a `kind: "checkpoint-archive"` row in `app.legacy_archive`,
//     which the drop migration X1 writes), and every viewer route answers 410 `archived`; or
//   - UNCONVERTED: nothing can serve it, and the only honest behaviour is to refuse to start.
// There is no third state. Booting and answering 410 for an unconverted dashboard would turn a
// migration nobody ran into a quiet outage of the end-user surface, which is why this refuses.
//
// It runs in `main.ts` right after the schema migrations, before anything listens. It is a pure
// read until it passes; on a pass it records `SCHEMA_GENERATION_ID` in `app.schema_migrations`,
// which is the proof the drop migration (X1) requires that a 6.3 server has run against this
// database. A fresh database (no checkpoint) passes.
//
// The authoring side has its own, softer guard (`authoringReady`): an unmigrated authoring store
// answers 503 on /api/authoring/* but the server still boots. Dashboards are the end-user surface
// and have no such degraded mode.

/** The marker a passing boot writes into `app.schema_migrations` (X1 precondition 5). */
export const SCHEMA_GENERATION_ID = "2026-10-schema-generation-6.3";

/** How many unconverted checkpoints the refusal names (the count is always complete). */
export const SAMPLE_SIZE = 10;

export interface UnconvertedCheckpoint {
  checkpointId: string;
  dashboardId: string;
  /** `no-version`: `version_hash IS NULL` (what `migrate:dashboards` converts);
   * `no-fields`: a version with no dashboard fields beside it (cannot be served either). */
  reason: "no-version" | "no-fields";
}

export interface SchemaGenerationState {
  /** Checkpoints that are neither converted nor archived (a refusal when > 0). */
  unconverted: number;
  /** The first SAMPLE_SIZE of them, oldest first. */
  sample: UnconvertedCheckpoint[];
  /** Checkpoints with no version that an operator archived (informational). */
  archived: number;
}

/** Whatever refuses boot: carries the full operator-facing message. */
export class SchemaGenerationRefused extends Error {
  constructor(
    message: string,
    readonly state: SchemaGenerationState
  ) {
    super(message);
    this.name = "SchemaGenerationRefused";
  }
}

/** Reads the state; writes nothing. Works whether or not `app.legacy_archive` exists yet. */
export async function readSchemaGeneration(db: Queryable = appDb): Promise<SchemaGenerationState> {
  const { rows: reg } = await db.query<{ t: string | null }>(
    "SELECT to_regclass('app.legacy_archive')::text AS t"
  );
  const hasArchive = reg[0]?.t != null;
  // A waived checkpoint is archived only by an explicit, subject-named archive row.
  const archivedRow = hasArchive
    ? `EXISTS (SELECT 1 FROM app.legacy_archive a
                WHERE a.kind = 'checkpoint-archive' AND a.subject_id = c.id)`
    : "false";
  const { rows } = await db.query<{
    id: string;
    dashboard_id: string;
    no_version: boolean;
    archived: boolean;
  }>(
    `SELECT c.id, c.dashboard_id, (c.version_hash IS NULL) AS no_version, ${archivedRow} AS archived
       FROM app.checkpoints c
      WHERE c.version_hash IS NULL OR c.fields IS NULL
      ORDER BY c.created_at, c.id`
  );
  const live = rows.filter((r) => !r.archived);
  return {
    unconverted: live.length,
    sample: live.slice(0, SAMPLE_SIZE).map((r) => ({
      checkpointId: r.id,
      dashboardId: r.dashboard_id,
      reason: r.no_version ? "no-version" : "no-fields",
    })),
    archived: rows.filter((r) => r.archived && r.no_version).length,
  };
}

/** The refusal text: what is wrong, that nothing was changed, and exactly how to fix it. */
export function refusalMessage(state: SchemaGenerationState): string {
  const more = state.unconverted - state.sample.length;
  const lines = state.sample.map(
    (s) =>
      `    - checkpoint ${s.checkpointId} (dashboard ${s.dashboardId}): ${
        s.reason === "no-version"
          ? "no Experience version (version_hash IS NULL)"
          : "an Experience version but no dashboard fields"
      }`
  );
  return [
    `[genui] REFUSING TO START: ${state.unconverted} dashboard checkpoint(s) were never converted to the Experience format.`,
    "        This server (6.3) reads and writes only that format - it no longer converts an old row on the fly,",
    "        and it will not serve a dashboard it cannot read. Nothing was changed in the database.",
    ...lines,
    ...(more > 0 ? [`    ... and ${more} more`] : []),
    "        To fix it:",
    "          1. pnpm --filter @genui/server migrate:dashboards -- --dry-run          (see what converts; writes nothing)",
    "          2. pnpm --filter @genui/server migrate:dashboards -- --confirm-live     (convert the rows)",
    "          3. pnpm --filter @genui/server migrate:status                           (lists every row that still blocks, and why)",
    "          4. A row that genuinely cannot convert can be archived under a signed waiver - see `migrate:status`",
    "             and apps/server/README.md. An archived dashboard version answers 410 and the server starts.",
    "        Then start the server again.",
  ].join("\n");
}

/**
 * Throws `SchemaGenerationRefused` when any checkpoint is neither converted nor archived;
 * otherwise records the generation marker and resolves with the state it judged.
 */
export async function assertSchemaGeneration(
  db: Queryable = appDb
): Promise<SchemaGenerationState> {
  const state = await readSchemaGeneration(db);
  if (state.unconverted > 0) throw new SchemaGenerationRefused(refusalMessage(state), state);
  await db.query(
    "INSERT INTO app.schema_migrations (id, report) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
    [SCHEMA_GENERATION_ID, JSON.stringify({ archivedCheckpoints: state.archived })]
  );
  return state;
}
