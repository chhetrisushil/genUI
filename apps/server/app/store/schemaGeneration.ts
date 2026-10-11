import type { PoolClient } from "pg";
import type { Queryable } from "./content";
import { appDb } from "./db";
import { DROP_MIGRATION_ID, SCHEMA_GENERATION_ID } from "./migrations/archive";
import { verifyDashboards } from "./migrations/dashboardsVerify";
import { DEFAULT_ALLOWED_SIGNERS } from "./migrations/statusCli";
import {
  type LoadedWaivers,
  type SigningOptions,
  type Waiver,
  WaiverFileError,
  checkSignatures,
  evaluateWaivers,
  loadWaiverFile,
  sha256Hex,
  waiverContentDigest,
  waiverKey,
} from "./migrations/waivers";

// ── The dashboard boot guard (6.3 D1b, user ruling U-S: refuse to start) ─────
// Since D1b the server reads and writes ONLY the Experience format: no lazy conversion of an old
// checkpoint, no fallback to `public_layout` / `private_manifest`. A checkpoint that never got a
// `version_hash` (or got one but no `fields`) is therefore one of
//   - CONVERTED: it has both; nothing to say.
//   - ARCHIVED (it has no version; every viewer route answers 410 `archived`), by EITHER
//       (a) a REAL X1 archive row: `app.legacy_archive` holds a `checkpoint-archive` row for it
//           with a non-null `waiver` AND a `payload_sha256` that matches its `payload` (what the
//           drop migration writes before it deletes the legacy columns; after the drop this is the
//           only evidence left), or
//       (b) a VALID SIGNED WAIVER, supplied now: `GENUI_WAIVE_FILE` names a waiver file, and the
//           row's `checkpoint-archive` entry verifies exactly as `migrate:status` verifies it (an
//           approver's ssh signature against `GENUI_ALLOWED_SIGNERS`, default
//           ops/waiver-allowed-signers; signer != `GENUI_OPERATOR`; `contentSha256` equal to the
//           live row's digest) AND the row is genuinely unconvertible. A void, stale, unsigned,
//           operator-signed, wrong-kind waiver covers nothing; a row `migrate:dashboards` would
//           convert is never waivable; `no-fields` (a version with no fields) is never waivable.
//       Without (b) a waiver could only take effect AFTER the drop migration, which itself
//       requires this guard's marker: refuse -> no marker -> no drop -> no archive row -> refuse.
//   - UNCONVERTED: nothing can serve it, and the only honest behaviour is to refuse to start.
// There is no fourth state. Booting and answering 410 for an unconverted dashboard would turn a
// migration nobody ran into a quiet outage of the end-user surface, which is why this refuses.
//
// It runs in `main.ts` right after the schema migrations, before the retention backfill/sweep
// (which delete blobs) and before anything listens. It is a pure read until it passes; on a pass it
// records `SCHEMA_GENERATION_ID` in `app.schema_migrations`, which is the proof the drop migration
// (X1) requires that a 6.3 server has run against this database. A fresh database passes.
//
// It also reads where the database stands relative to the legacy DROP (`readDropState`, 6.3 X1) and
// refuses a database whose schema and record disagree: the drop recorded but the old objects still
// there (a restored older dump), or the old objects gone with no drop recorded (dropped by hand).
// `fresh`, `pre-drop` (drop pending) and `post-drop` boot. `app.legacy_archive` rows are INTEGRITY
// evidence only here (the app role can write that table); the signature that authorizes a deletion
// is verified by the drop migration, before it deletes.
//
// The authoring side has its own, softer guard (`authoringReady`): an unmigrated authoring store
// answers 503 on /api/authoring/* but the server still boots. Dashboards are the end-user surface
// and have no such degraded mode.

/** The marker a passing boot writes into `app.schema_migrations` (X1 precondition 5). */
export { SCHEMA_GENERATION_ID };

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
export async function readDropState(db: Queryable = appDb): Promise<DropStateReading> {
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
                     WHERE genesis_version ~ '^v_[0-9a-f]{40}$' OR head_version ~ '^v_[0-9a-f]{40}$') AS v_pointers`,
    [DROP_MIGRATION_ID, ["2026-09-23-dashboards-experience", "2026-10-authoring-experience"]]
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

/** How many unconverted checkpoints the refusal names (the count is always complete). */
export const SAMPLE_SIZE = 10;

export interface UnconvertedCheckpoint {
  checkpointId: string;
  dashboardId: string;
  /** `no-version`: `version_hash IS NULL` (what `migrate:dashboards` converts);
   * `no-fields`: a version with no dashboard fields beside it (cannot be served; never waivable). */
  reason: "no-version" | "no-fields";
}

export interface SchemaGenerationState {
  /** Checkpoints that are neither converted nor archived nor waived (a refusal when > 0). */
  unconverted: number;
  /** The first SAMPLE_SIZE of them, oldest first. */
  sample: UnconvertedCheckpoint[];
  /** Version-less checkpoints with a REAL X1 archive row (informational). */
  archived: number;
  /** Version-less checkpoints covered by a valid signed waiver supplied at this boot: 410 until X1 archives them. */
  waived: number;
  /** Why a supplied waiver file / entry did not count (empty when none was supplied). */
  waiverProblems: string[];
  /** sha256 of the waiver file's bytes, when one was supplied and read. */
  waiverFileSha256?: string;
  /** Where the database stands relative to the legacy drop (see `DropState`). */
  dropState: DropState | "inconsistent";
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

/** The waiver environment: the same three inputs `migrate:status` takes as flags. */
function waiverEnv(env: NodeJS.ProcessEnv): {
  file?: string;
  operator?: string;
  allowedSigners: string;
} {
  const nonEmpty = (v: string | undefined) => (v === undefined || v === "" ? undefined : v);
  const file = nonEmpty(env.GENUI_WAIVE_FILE);
  const operator = nonEmpty(env.GENUI_OPERATOR);
  return {
    ...(file !== undefined && { file }),
    ...(operator !== undefined && { operator }),
    allowedSigners: nonEmpty(env.GENUI_ALLOWED_SIGNERS) ?? DEFAULT_ALLOWED_SIGNERS,
  };
}

/**
 * True when `a` looks like a REAL X1 archive: a `checkpoint-archive` waiver naming THIS subject with a
 * content digest, and a payload that still matches its digest. This is INTEGRITY evidence, not
 * authorization: the app role can write this table (it can already write checkpoints), so the
 * signature is verified where it authorizes a deletion - in X1, before it deletes - not here.
 */
function isRealArchive(a: {
  subject_id: string;
  payload: unknown;
  payload_sha256: string;
  waiver: unknown;
}): boolean {
  const w = a.waiver as { kind?: unknown; id?: unknown; contentSha256?: unknown } | null;
  return (
    typeof w === "object" &&
    w !== null &&
    w.kind === "checkpoint-archive" &&
    w.id === a.subject_id &&
    typeof w.contentSha256 === "string" &&
    sha256Hex(a.payload) === a.payload_sha256
  );
}

/**
 * Reads the state; writes nothing. Works whether or not `app.legacy_archive` exists yet.
 * `env` supplies the waiver inputs (GENUI_WAIVE_FILE / GENUI_OPERATOR / GENUI_ALLOWED_SIGNERS).
 */
export async function readSchemaGeneration(
  db: Queryable = appDb,
  env: NodeJS.ProcessEnv = process.env
): Promise<SchemaGenerationState> {
  const drop = await readDropState(db);
  if (drop.state === "inconsistent")
    throw new SchemaGenerationRefused(
      `[genui] REFUSING TO START: the database schema and the migration record disagree.\n        ${drop.problem}`,
      {
        unconverted: 0,
        sample: [],
        archived: 0,
        waived: 0,
        waiverProblems: [],
        dropState: "inconsistent",
      }
    );
  const { rows } = await db.query<{
    id: string;
    dashboard_id: string;
    no_version: boolean;
  }>(
    `SELECT c.id, c.dashboard_id, (c.version_hash IS NULL) AS no_version
       FROM app.checkpoints c
      WHERE c.version_hash IS NULL OR c.fields IS NULL
      ORDER BY c.created_at, c.id`
  );
  const state: SchemaGenerationState = {
    unconverted: 0,
    sample: [],
    archived: 0,
    waived: 0,
    waiverProblems: [],
    dropState: drop.state,
  };
  if (rows.length === 0) return state;

  // (a) real X1 archive rows (the table only exists once X1 created it).
  const reg = await db.query<{ t: string | null }>(
    "SELECT to_regclass('app.legacy_archive')::text AS t"
  );
  const archivedIds = new Set<string>();
  if (reg.rows[0]?.t != null) {
    const ids = rows.filter((r) => r.no_version).map((r) => r.id);
    if (ids.length > 0) {
      const { rows: arch } = await db.query<{
        subject_id: string;
        payload: unknown;
        payload_sha256: string;
        waiver: unknown;
      }>(
        `SELECT subject_id, payload, payload_sha256, waiver FROM app.legacy_archive
          WHERE kind = 'checkpoint-archive' AND subject_id = ANY($1)`,
        [ids]
      );
      for (const a of arch) if (isRealArchive(a)) archivedIds.add(a.subject_id);
    }
  }

  // (b) a valid signed waiver, for what is still unaccounted for. Only worth the work (and the
  // in-memory conversion probe) when a waiver file was supplied.
  const open = rows.filter((r) => r.no_version && !archivedIds.has(r.id));
  const waivedIds = new Set<string>();
  const cfg = waiverEnv(env);
  if (open.length > 0 && cfg.file !== undefined && drop.state === "post-drop") {
    // The legacy columns are gone: a waiver can no longer take effect (the drop's own archive rows,
    // above, are the only evidence), and the conversion probe below reads those columns.
    state.waiverProblems.push(
      `the legacy drop already ran (${DROP_MIGRATION_ID}): a waiver can no longer cover a checkpoint, only an archive row written by the drop does`
    );
  } else if (open.length > 0 && cfg.file !== undefined) {
    let loaded: LoadedWaivers | undefined;
    try {
      loaded = loadWaiverFile(cfg.file);
      state.waiverFileSha256 = loaded.fileSha256;
    } catch (e) {
      state.waiverProblems.push(e instanceof WaiverFileError ? e.message : String(e));
    }
    if (loaded !== undefined && cfg.operator === undefined)
      state.waiverProblems.push(
        "GENUI_WAIVE_FILE needs GENUI_OPERATOR: a waiver signed by the operator running the server is refused"
      );
    else if (loaded !== undefined && cfg.operator !== undefined) {
      const signing: SigningOptions = {
        allowedSigners: cfg.allowedSigners,
        operator: cfg.operator,
      };
      // Only `checkpoint-archive` waivers can say anything about a dashboard checkpoint.
      const mine: LoadedWaivers = {
        ...loaded,
        entries: loaded.entries.filter((e) => e.waiver.kind === "checkpoint-archive"),
      };
      const { valid, errors } = checkSignatures(mine, signing);
      state.waiverProblems.push(...errors);
      if (valid.length > 0) {
        // A row a `migrate:dashboards` run would convert is NOT waivable (same probe as migrate:status).
        const probe = await verifyDashboards(db as unknown as PoolClient);
        const convertible = new Set(
          probe.unconverted
            .filter((u) => u.reason === "convertible-not-migrated")
            .map((u) => u.checkpointId)
        );
        const waivable = new Map<string, string>();
        for (const r of open) {
          if (convertible.has(r.id)) continue;
          const digest = await waiverContentDigest(db, "checkpoint-archive", r.id);
          if (digest !== undefined) waivable.set(waiverKey("checkpoint-archive", r.id), digest);
        }
        const ev = evaluateWaivers(valid as Waiver[], waivable);
        state.waiverProblems.push(...ev.errors);
        for (const r of open)
          if (ev.covering.has(waiverKey("checkpoint-archive", r.id))) waivedIds.add(r.id);
      }
    }
  }

  const live = rows.filter(
    (r) => !(r.no_version && (archivedIds.has(r.id) || waivedIds.has(r.id)))
  );
  state.unconverted = live.length;
  state.sample = live.slice(0, SAMPLE_SIZE).map((r) => ({
    checkpointId: r.id,
    dashboardId: r.dashboard_id,
    reason: r.no_version ? "no-version" : "no-fields",
  }));
  state.archived = archivedIds.size;
  state.waived = waivedIds.size;
  return state;
}

/** The refusal text: what is wrong, what this start did and did not touch, and exactly how to fix it. */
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
    `[genui] REFUSING TO START: ${state.unconverted} dashboard checkpoint(s) were never converted to the Experience format and are not covered by a valid signed waiver.`,
    "        This server (6.3) reads and writes only that format - it no longer converts an old row on the fly,",
    "        and it will not serve a dashboard it cannot read. This start changed no dashboard row or version",
    "        (only the additive schema migrations have run; no blob was swept).",
    ...lines,
    ...(more > 0 ? [`    ... and ${more} more`] : []),
    "        To fix it:",
    "          1. pnpm --filter @genui/server migrate:dashboards -- --dry-run          (see what converts; writes nothing)",
    "          2. pnpm --filter @genui/server migrate:dashboards -- --confirm-live     (convert the rows)",
    "          3. pnpm --filter @genui/server migrate:status                           (lists every row that still blocks, and why)",
    "          4. A row that genuinely cannot convert can be waived: have an approver sign a `checkpoint-archive` waiver",
    "             for it (`migrate:status --report-dir` prints what to sign; see apps/server/README.md), then start with",
    "               GENUI_WAIVE_FILE=<waivers.json> GENUI_OPERATOR=<you> [GENUI_ALLOWED_SIGNERS=<file>]",
    "             (default allowed signers: ops/waiver-allowed-signers). A covered row answers 410 `archived` (and its",
    "             dashboard is read-only) until the drop migration archives it. A waiver that is void, stale, unsigned,",
    "             signed by the operator or of another kind does not count; a row that can convert, or a version with no",
    "             fields, is never waivable.",
    ...(state.waiverProblems.length > 0
      ? [
          "        The waiver input was not accepted:",
          ...state.waiverProblems.map((p) => `          - ${p}`),
        ]
      : []),
    "        Then start the server again.",
  ].join("\n");
}

/**
 * Throws `SchemaGenerationRefused` when any checkpoint is neither converted, archived nor covered by
 * a valid signed waiver; otherwise records the generation marker and resolves with the state it judged.
 */
export async function assertSchemaGeneration(
  db: Queryable = appDb,
  env: NodeJS.ProcessEnv = process.env
): Promise<SchemaGenerationState> {
  const state = await readSchemaGeneration(db, env);
  if (state.unconverted > 0) throw new SchemaGenerationRefused(refusalMessage(state), state);
  await db.query(
    "INSERT INTO app.schema_migrations (id, report) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
    [
      SCHEMA_GENERATION_ID,
      JSON.stringify({
        archivedCheckpoints: state.archived,
        waivedCheckpoints: state.waived,
        ...(state.waiverFileSha256 !== undefined && { waiverFileSha256: state.waiverFileSha256 }),
      }),
    ]
  );
  return state;
}
