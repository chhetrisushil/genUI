import * as os from "node:os";
import type { Pool, PoolClient } from "pg";
import {
  NEW_HASH_CHECKS,
  NEW_HASH_REGEX,
  addCheckSql,
  addNewHashChecks,
  checkName,
  validateCheckSql,
} from "../newHashChecks";
import { MIGRATION_ID as DASHBOARDS_ID } from "./2026-09-23-dashboards-experience";
import { MIGRATION_ID as AUTHORING_ID } from "./2026-10-authoring-experience";
import {
  DROP_MIGRATION_ID,
  LEGACY_ARCHIVE_DDL,
  type LegacyArchiveKind,
  SCHEMA_GENERATION_ID,
  UNPROVEN_VERSION_KIND,
  archiveDigestSql,
} from "./archive";
import {
  type ExportManifest,
  exportMismatches,
  liveLegacyCounts,
  nonceProblem,
  readIdentity,
} from "./dropExport";
import { PgDumpError, verifyPgDump } from "./pgDump";
import { type StatusReport, migrateStatus } from "./status";
import {
  type LoadedWaivers,
  type SignedWaiver,
  type SigningOptions,
  type SubjectPlan,
  WAIVER_KINDS,
  type WaiverKind,
  type WaiverSubject,
  sha256Hex,
  signatureProblem,
  subjectPayloadSql,
  subjectPlan,
  waiverSubject,
} from "./waivers";

export { NEW_HASH_CHECKS, NEW_HASH_REGEX, checkName };

// ── 2026-10-drop-legacy (6.3 X1): the IRREVERSIBLE drop ───────────────────────
// Removes the pre-6.2 world: `app.blueprint_versions`, and `app.checkpoints.public_layout` /
// `private_manifest`; adds CHECK constraints so a `v_<sha1>` pointer can never be written again; and
// archives into `app.legacy_archive`, BEFORE deleting, every byte an operator did not convert.
//
// ONE TRANSACTION does all of it (Postgres DDL is transactional): the locks, the readiness
// re-check, the archive inserts, the waived deletes, the two drops, the constraints and the
// `schema_migrations` row commit or roll back together. A crash, a failed check or a
// `--dry-run` (which runs the whole thing and ROLLS BACK) leaves the database exactly as it was.
//
// ORDER (each step is a `DropStep` the `onStep` hook observes; the tests fail the run after each):
//   1. xact advisory lock (one run at a time) · already-dropped? -> no-op
//   2. lock timeout, then ACCESS EXCLUSIVE on every table below, alphabetical (deterministic order)
//   3. the in-lock re-check: 6.3 marker, export still matches the live counts, `migrateStatus(client)`
//      on THIS client (every precondition, every blocker, every waiver signature) - abort if not ready
//   4. every waiver's signature is verified AGAIN, by this module, before anything is written
//   5. archive: unproven versions + every waived subject -> `legacy_archive`, as POSTGRES'S CANONICAL
//      RENDERING of the row (the exact stored values; jsonb columns are already normalized by Postgres;
//      float8 renders shortest-round-trip, NaN/Infinity as strings, bytea as hex): the
//      payload is `to_jsonb(row)` built by Postgres in an `INSERT ... SELECT` (a row never becomes a JS
//      value, so no big integer, long decimal or microsecond timestamp is rounded), and the digest is
//      `archiveDigestSql` (sha256 of `payload::text`). Each row is READ BACK: digest, embedded signature,
//      and `payload::text = to_jsonb(source)::text` in SQL (a pre-existing row is relied on only if it passes)
//   6. delete what `authoring-lineage-remove` waivers cover (children first; counts must equal the archive)
//   7. record the migrations a waiver left unrecorded
//   8. VERIFY THE ARCHIVE AGAIN, in SQL, while every source still exists: each archived payload equals
//      `to_jsonb(source)` and no unproven version is unarchived. Abort otherwise.
//   9. DROP TABLE blueprint_versions · DROP COLUMN public_layout, private_manifest
//  10. ADD CONSTRAINT ... CHECK (sha256 address) NOT VALID, then VALIDATE
//  11. INSERT the `2026-10-drop-legacy` row (last statement before COMMIT)

export const MIGRATION_ID = DROP_MIGRATION_ID;
/** `pg_try_advisory_xact_lock` key; distinct from 6.1's 7302309231 and A3's 7302309232. */
export const MIGRATION_LOCK_KEY = 7302309233;
const LOCK_TIMEOUT = "15s";

export const DROP_STEPS = [
  "locked",
  "rechecked",
  "archived",
  "deleted",
  "recorded-migrations",
  "verified-archive",
  "dropped",
  "constrained",
  "recorded",
] as const;
export type DropStep = (typeof DROP_STEPS)[number];

/** Every table the transaction reads or writes, in lock order (alphabetical: two runs cannot deadlock). */
export const LOCKED_TABLES = [
  "approval_votes",
  "approvals",
  "authoring_hash_map",
  "authoring_migration_audit",
  "authoring_public_links",
  "authoring_report_map",
  "authoring_versions",
  "blueprint_lineages",
  "blueprint_operations",
  "blueprint_promotions",
  "blueprint_versions",
  "checkpoints",
  "presubmit_reports",
  "schema_migrations",
] as const;

/** The SQL the transaction runs for the drop itself (printed by the dry run). */
export const DROP_SQL: readonly string[] = [
  "DROP TABLE app.blueprint_versions",
  "ALTER TABLE app.checkpoints DROP COLUMN IF EXISTS public_layout, DROP COLUMN IF EXISTS private_manifest",
  ...NEW_HASH_CHECKS.map((t) => `${addCheckSql(t)}; ${validateCheckSql(t)}`),
];

export class DropLockedError extends Error {
  constructor() {
    super(`${MIGRATION_ID}: another drop run holds the advisory lock; only one run at a time`);
    this.name = "DropLockedError";
  }
}
/** Not ready: a precondition or a blocker. Exit 1. The report says which. */
export class DropNotReadyError extends Error {
  constructor(
    message: string,
    readonly report?: StatusReport
  ) {
    super(message);
    this.name = "DropNotReadyError";
  }
}
/**
 * The connection was lost while COMMIT was in flight: the transaction either committed or it did not,
 * and this process cannot tell which. Exit 1 with "outcome unknown" - NEVER "rolled back".
 */
export class DropOutcomeUnknownError extends Error {
  constructor(readonly cause: unknown) {
    super(
      `${MIGRATION_ID}: the connection was lost during COMMIT (${cause instanceof Error ? cause.message : String(cause)}); outcome unknown`
    );
    this.name = "DropOutcomeUnknownError";
  }
}
/** Refused before any write: a bad waiver / signature / export / attestation. Exit 2. */
export class DropRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DropRefusedError";
  }
}

export interface DropAttestation {
  manifest: ExportManifest;
  /** sha256 of MANIFEST.json's own bytes. */
  manifestSha256: string;
  /** sha256 of the `pg_dump` file (the CLI hashes the file and requires it to equal the operator's attested value). */
  pgdumpSha256: string;
  /** The `pg_dump -Fc` file. VERIFIED inside the transaction (`verifyPgDump`): this database, holds blueprint_versions and the export's freshness nonce (so: taken after the export). */
  pgdumpFile: string;
}

export interface DropOptions {
  /** Run everything, then ROLL BACK. A live run needs `attestation`. */
  dryRun: boolean;
  waivers?: LoadedWaivers;
  signing?: SigningOptions;
  attestation?: DropAttestation;
  /** Who runs the drop (recorded in the report). */
  operator?: string;
  /** Observes each step after it ran, inside the transaction; a throw aborts and rolls back. */
  onStep?: (step: DropStep) => void | Promise<void>;
}

export interface DropReport {
  status: "dropped" | "would-drop" | "already-dropped";
  serverVersion?: string;
  database?: string;
  rowCounts: { blueprint_versions: number; checkpoints_with_legacy_columns: number };
  /** `legacy_archive` rows written, by kind. */
  archived: Partial<Record<LegacyArchiveKind, number>>;
  /** Rows deleted, by table (only `authoring-lineage-remove` waivers delete rows). */
  deleted: Record<string, number>;
  appliedWaivers: { kind: string; id: string; signedBy: string; contentSha256: string }[];
  recordedMigrations: string[];
  droppedObjects: string[];
  constraints: string[];
  exportManifestSha256?: string;
  pgdumpSha256?: string;
  waiverFileSha256?: string;
  operator?: string;
  /** The database roles and OS user that ran it (the report is evidence of WHO). */
  runAs?: { currentUser: string; sessionUser: string; osUser: string };
  /** What the pg_dump held (the dump was verified, not just hashed): its database and the freshness nonce it contained. */
  pgdump?: { dbname: string; nonce: string };
  /** What `migrateStatus` said inside the lock (the proof the drop was allowed). */
  readiness?: Pick<StatusReport, "readyToDrop" | "dashboards" | "authoring"> & {
    blockers: number;
    waived: number;
  };
}

const norm = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const WAIVER_KIND_SET: ReadonlySet<string> = new Set(WAIVER_KINDS);

// ── the archive ──────────────────────────────────────────────────────────────

interface ArchiveRowRead {
  kind: string;
  subject_id: string;
  payload_sha256: string;
  waiver: (Record<string, unknown> & { signature?: unknown }) | null;
  /** `archiveDigestSql(payload) = payload_sha256`, evaluated by Postgres. */
  digest_ok: boolean;
}

/** The stored `waiver` column: the six signed fields beside the signature. */
function embeddedEntry(w: ArchiveRowRead["waiver"]): SignedWaiver | undefined {
  if (w === null || typeof w.signature !== "string") return undefined;
  const { signature, ...waiver } = w;
  return { waiver: waiver as SignedWaiver["waiver"], signature };
}

/**
 * Why this `legacy_archive` row cannot be relied on, or `undefined` when it can. A WAIVED row must
 * (1) hold a payload whose `archiveDigestSql` is its `payload_sha256`; (2) carry the waiver for exactly
 * this kind and subject; and (3) carry a signature that verifies (the approver's real ssh signature
 * against the allowed signers, signer != operator). An UNPROVEN-version row carries no waiver and only
 * needs (1). That the payload IS the source rows is checked separately, in SQL, against the live rows
 * (`matches_source`), and the live subject's V1 digest is checked against the waiver's `contentSha256`
 * before anything is written. Used on every row X1 writes AND every row it finds already there.
 */
export function archiveRowProblem(
  row: ArchiveRowRead,
  signing: SigningOptions | undefined
): string | undefined {
  const name = `${row.kind}:${row.subject_id}`;
  if (!row.digest_ok) return `archive ${name}: payload_sha256 does not match its payload`;
  if (row.kind === UNPROVEN_VERSION_KIND)
    return row.waiver === null
      ? undefined
      : `archive ${name}: an unproven version carries no waiver`;
  if (!WAIVER_KIND_SET.has(row.kind)) return `archive ${name}: unknown kind`;
  const entry = embeddedEntry(row.waiver);
  if (entry === undefined) return `archive ${name}: no embedded waiver signature`;
  if (entry.waiver.kind !== row.kind || entry.waiver.id !== row.subject_id)
    return `archive ${name}: its waiver names ${entry.waiver.kind}:${entry.waiver.id}`;
  if (signing === undefined)
    return `archive ${name}: no allowed_signers / operator given, so its signature cannot be verified`;
  return signatureProblem(entry, signing);
}

/** What one archive row must equal: a jsonb expression over the live source rows (`params` bind `$1`...). */
interface ArchiveTarget {
  kind: LegacyArchiveKind;
  subjectId: string;
  expr: string;
  params: unknown[];
}
const unprovenTarget = (oldHash: string): ArchiveTarget => ({
  kind: UNPROVEN_VERSION_KIND,
  subjectId: oldHash,
  expr: "(SELECT to_jsonb(v) FROM app.blueprint_versions v WHERE v.version_hash = $1)",
  params: [oldHash],
});
const waivedTarget = (plan: SubjectPlan): ArchiveTarget => ({
  kind: plan.kind,
  subjectId: plan.id,
  expr: subjectPayloadSql(plan),
  params: plan.params,
});

/** The row as stored, with Postgres' verdict on its digest and on whether it equals the live source. */
async function readArchive(
  c: PoolClient,
  t: ArchiveTarget
): Promise<(ArchiveRowRead & { matches_source: boolean; source_exists: boolean }) | undefined> {
  const n = t.params.length;
  return (
    await c.query(
      `SELECT a.kind, a.subject_id, a.payload_sha256, a.waiver,
              ${archiveDigestSql("a.payload")} = a.payload_sha256 AS digest_ok,
              coalesce(a.payload::text = (${t.expr})::text, false) AS matches_source,
              (${t.expr}) IS NOT NULL AS source_exists
         FROM app.legacy_archive a WHERE a.kind = $${n + 1} AND a.subject_id = $1`,
      [...t.params, t.kind]
    )
  ).rows[0];
}

async function writeArchive(
  c: PoolClient,
  t: ArchiveTarget,
  waiver: SignedWaiver | undefined,
  signing: SigningOptions | undefined
): Promise<void> {
  const embedded =
    waiver === undefined ? null : norm({ ...waiver.waiver, signature: waiver.signature });
  const n = t.params.length;
  // The payload is built and hashed INSIDE Postgres: `to_jsonb(row)` is Postgres's canonical jsonb rendering
  // of the row (the exact stored values), never a JS value.
  await c.query(
    `INSERT INTO app.legacy_archive (kind, subject_id, payload, payload_sha256, waiver)
     SELECT $${n + 1}::text, $1::text, s.p, ${archiveDigestSql("s.p")}, $${n + 2}::jsonb
       FROM (SELECT ${t.expr} AS p) s
     ON CONFLICT (kind, subject_id) DO NOTHING`,
    [...t.params, t.kind, embedded === null ? null : JSON.stringify(embedded)]
  );
  // Read it back: this is the row the delete will rely on, whether this run wrote it or not.
  const back = await readArchive(c, t);
  if (back === undefined)
    throw new DropRefusedError(`archive ${t.kind}:${t.subjectId} was not stored`);
  const problem = archiveRowProblem(back, signing);
  if (problem !== undefined) throw new DropRefusedError(problem);
  if (!back.matches_source)
    throw new DropRefusedError(
      `archive ${t.kind}:${t.subjectId}: its payload is not to_jsonb of the live source rows (a different archive row is already stored for this subject, or the source changed)`
    );
}

/**
 * Before the DROP, while every source still exists: each archived payload equals `to_jsonb(source)` in
 * SQL, and no unproven version is without its archive row. Throws `DropRefusedError` (the caller's
 * transaction rolls back). A subject whose rows a lineage-removal just deleted was compared when it was
 * written, before the delete, and has no source left to compare to.
 */
async function assertArchiveMatchesSource(
  c: PoolClient,
  unproven: readonly string[],
  waived: readonly SubjectPlan[]
): Promise<void> {
  const targets = [
    ...unproven.map(unprovenTarget),
    ...waived.filter((p) => p.kind !== "authoring-lineage-remove").map(waivedTarget),
  ];
  for (const t of targets) {
    const back = await readArchive(c, t);
    if (back === undefined)
      throw new DropRefusedError(`archive ${t.kind}:${t.subjectId} is missing before the drop`);
    if (!back.digest_ok)
      throw new DropRefusedError(
        `archive ${t.kind}:${t.subjectId}: payload_sha256 does not match its payload`
      );
    // an unproven version whose lineage a waiver just deleted has no source left; its row was compared when written
    if (back.source_exists && !back.matches_source)
      throw new DropRefusedError(
        `archive ${t.kind}:${t.subjectId}: its payload no longer equals to_jsonb of the source row; nothing was dropped`
      );
  }
  const missing = (
    await c.query<{ old_hash: string }>(
      `SELECT m.old_hash FROM app.authoring_hash_map m
        WHERE m.proven IS NOT TRUE
          AND EXISTS (SELECT 1 FROM app.blueprint_versions v WHERE v.version_hash = m.old_hash)
          AND NOT EXISTS (SELECT 1 FROM app.legacy_archive a WHERE a.kind = $1 AND a.subject_id = m.old_hash)`,
      [UNPROVEN_VERSION_KIND]
    )
  ).rows;
  if (missing.length > 0)
    throw new DropRefusedError(
      `${missing.length} unproven version(s) are not archived (${missing
        .slice(0, 3)
        .map((m) => m.old_hash)
        .join(", ")}${missing.length > 3 ? ", ..." : ""}); nothing was dropped`
    );
}

// ── deleting what a lineage-removal waiver covers ───────────────────────────

/** Children first. Every table here is also a key of `WaiverSubject.rows` for the kind, so all of it is archived. */
const LINEAGE_DELETES: readonly { table: string; sql: string }[] = [
  {
    table: "approval_votes",
    sql: "DELETE FROM app.approval_votes WHERE approval_id IN (SELECT id FROM app.approvals WHERE blueprint_id = $1)",
  },
  { table: "approvals", sql: "DELETE FROM app.approvals WHERE blueprint_id = $1" },
  {
    table: "blueprint_promotions",
    sql: "DELETE FROM app.blueprint_promotions WHERE blueprint_id = $1",
  },
  { table: "presubmit_reports", sql: "DELETE FROM app.presubmit_reports WHERE blueprint_id = $1" },
  {
    table: "authoring_public_links",
    sql: "DELETE FROM app.authoring_public_links WHERE blueprint_id = $1",
  },
  {
    table: "blueprint_operations",
    sql: "DELETE FROM app.blueprint_operations WHERE blueprint_id = $1",
  },
  {
    table: "blueprint_versions",
    sql: "DELETE FROM app.blueprint_versions WHERE blueprint_id = $1",
  },
  { table: "blueprint_lineages", sql: "DELETE FROM app.blueprint_lineages WHERE id = $1" },
];

/**
 * A delete must not reach a row that is not in the archive. The explicit deletes above cover every
 * table the subject archived; this refuses if some OTHER table holds a foreign key into one of them
 * with a cascading / nulling action (it would be changed without being archived).
 */
async function assertNoUnarchivedCascade(c: PoolClient): Promise<void> {
  const targets = LINEAGE_DELETES.map((d) => `app.${d.table}`);
  const { rows } = await c.query<{ child: string; parent: string; action: string }>(
    `SELECT cl.relname AS child, pl.relname AS parent, k.confdeltype AS action
       FROM pg_constraint k
       JOIN pg_class cl ON cl.oid = k.conrelid
       JOIN pg_class pl ON pl.oid = k.confrelid
      WHERE k.contype = 'f' AND k.confrelid = ANY($1::regclass[]) AND k.confdeltype IN ('c','n','d')`,
    [targets]
  );
  const covered = new Set(LINEAGE_DELETES.map((d) => d.table));
  const bad = rows.filter((r) => !covered.has(r.child));
  if (bad.length > 0)
    throw new DropRefusedError(
      `refusing to delete: ${bad.map((b) => `${b.child} -> ${b.parent} (ON DELETE ${b.action})`).join(", ")} would change rows that are not archived`
    );
}

async function deleteLineage(
  c: PoolClient,
  sub: WaiverSubject,
  deleted: Record<string, number>
): Promise<void> {
  for (const d of LINEAGE_DELETES) {
    const expected = (sub.rows[d.table] ?? []).length;
    const n = (await c.query(d.sql, [sub.id])).rowCount ?? 0;
    if (n !== expected)
      throw new DropRefusedError(
        `lineage ${sub.id}: deleted ${n} ${d.table} row(s) but the archive holds ${expected}`
      );
    deleted[d.table] = (deleted[d.table] ?? 0) + n;
  }
}

// ── the migration ────────────────────────────────────────────────────────────

const exists = async (c: PoolClient, rel: string): Promise<boolean> =>
  (await c.query<{ t: string | null }>("SELECT to_regclass($1)::text AS t", [rel])).rows[0]?.t !=
  null;
const columnsPresent = async (c: PoolClient): Promise<string[]> =>
  (
    await c.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'checkpoints' AND column_name IN ('public_layout','private_manifest') ORDER BY column_name"
    )
  ).rows.map((r) => r.column_name);

export async function dropLegacy(pool: Pool, opts: DropOptions): Promise<DropReport> {
  if (!opts.dryRun && opts.attestation === undefined)
    throw new DropRefusedError(
      "a live drop needs the export manifest and the attested pg_dump sha256 (--export-manifest, --pgdump-sha256)"
    );
  const step = async (s: DropStep) => {
    await opts.onStep?.(s);
  };
  const c = await pool.connect();
  // A connection that dies between statements emits 'error' with no query to give it to; without a
  // listener that is an uncaught exception. The NEXT query (or COMMIT) fails with the real cause.
  const onConnectionError = () => {};
  c.on("error", onConnectionError);
  let committed = false;
  let commitSent = false;
  try {
    await c.query("BEGIN");
    // A stray 6.2 server holding a lock must fail this run cleanly, not hang it.
    await c.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    // to_jsonb renders timestamptz in the session zone: pin it, so the archive and the export recomputation
    // are the same text whatever zone the connection or the role defaults to.
    await c.query("SET LOCAL timezone = 'UTC'");
    await c.query("SET LOCAL statement_timeout = 0");
    const got = await c.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock($1) AS ok", [
      MIGRATION_LOCK_KEY,
    ]);
    if (got.rows[0]?.ok !== true) throw new DropLockedError();

    // ── already dropped: a no-op, provided the schema agrees with the record ──
    const recorded =
      ((await c.query("SELECT 1 FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID]))
        .rowCount ?? 0) > 0;
    const hasBv = await exists(c, "app.blueprint_versions");
    const legacyCols = await columnsPresent(c);
    if (recorded) {
      if (hasBv || legacyCols.length > 0)
        throw new DropNotReadyError(
          `${MIGRATION_ID} is recorded but the legacy objects exist (${[hasBv ? "app.blueprint_versions" : "", ...legacyCols].filter(Boolean).join(", ")}): schema and record disagree (a restored older dump?). Restore the post-drop database or remove nothing by hand; nothing was changed.`
        );
      await c.query("ROLLBACK");
      return {
        status: "already-dropped",
        rowCounts: { blueprint_versions: 0, checkpoints_with_legacy_columns: 0 },
        archived: {},
        deleted: {},
        appliedWaivers: [],
        recordedMigrations: [],
        droppedObjects: [],
        constraints: [],
      };
    }
    if (!hasBv)
      throw new DropRefusedError(
        `app.blueprint_versions does not exist and ${MIGRATION_ID} is not recorded: not a pre-6.3 database (or the table was dropped by hand). Nothing was changed.`
      );

    // ── 2. identity checks, then locks ──
    // Everything that needs no table lock happens first (the dump check shells out to pg_restore).
    const who = await readIdentity(c);
    let dump: { dbname: string; nonce: string } | undefined;
    if (opts.attestation !== undefined) {
      const m = opts.attestation.manifest;
      if (m.database !== who.database)
        throw new DropRefusedError(
          `the export was taken from database "${m.database}", this is "${who.database}"`
        );
      if (m.systemIdentifier !== who.systemIdentifier)
        throw new DropRefusedError(
          `the export was taken from another cluster (system_identifier ${m.systemIdentifier}, this is ${who.systemIdentifier})`
        );
      if (m.databaseOid !== who.databaseOid)
        throw new DropRefusedError(
          `the export was taken from another incarnation of "${who.database}" (database oid ${m.databaseOid}, this is ${who.databaseOid}: dropped and re-created, or restored elsewhere)`
        );
      try {
        dump = verifyPgDump(opts.attestation.pgdumpFile, {
          database: who.database,
          nonce: m.nonce,
          manifestSha256: opts.attestation.manifestSha256,
        });
      } catch (e) {
        if (e instanceof PgDumpError) throw new DropRefusedError(e.message);
        throw e;
      }
    }
    await c.query(
      `LOCK TABLE ${LOCKED_TABLES.map((t) => `app.${t}`).join(", ")} IN ACCESS EXCLUSIVE MODE`
    );
    await step("locked");

    // ── 3. the in-lock re-check ──
    const marker = await c.query("SELECT 1 FROM app.schema_migrations WHERE id = $1", [
      SCHEMA_GENERATION_ID,
    ]);
    if ((marker.rowCount ?? 0) === 0)
      throw new DropNotReadyError(
        `${SCHEMA_GENERATION_ID} is not recorded: no 6.3 server has booted against this database (start one, it writes the marker), then re-run`
      );
    const counts = await liveLegacyCounts(c);
    const meta = { db: who.database, v: who.serverVersion };
    if (opts.attestation !== undefined) {
      const m = opts.attestation.manifest;
      if (
        m.counts.blueprint_versions !== counts.blueprint_versions ||
        m.counts.checkpoints_with_legacy_columns !== counts.checkpoints_with_legacy_columns
      )
        throw new DropRefusedError(
          `the export is stale: it counted ${m.counts.blueprint_versions} blueprint_versions / ${m.counts.checkpoints_with_legacy_columns} checkpoints with legacy columns, the database now has ${counts.blueprint_versions} / ${counts.checkpoints_with_legacy_columns}. Re-export, re-attest, re-run.`
        );
    }
    if (opts.attestation !== undefined) {
      // The freshness nonce `--export` committed: still there, and still naming this manifest.
      const np = await nonceProblem(
        c,
        opts.attestation.manifest.nonce,
        opts.attestation.manifestSha256
      );
      if (np !== undefined) throw new DropRefusedError(np);
    }
    // Every precondition, every blocker, every waiver (signature, void, stale), on THIS client,
    // under the locks: a row written since the dry run is caught here.
    const status = await migrateStatus(c, {
      ...(opts.waivers !== undefined && { waivers: opts.waivers }),
      ...(opts.signing !== undefined && { signing: opts.signing }),
    });
    if (status.waiverErrors.length > 0)
      throw new DropRefusedError(`waiver(s) refused: ${status.waiverErrors.join("; ")}`);
    if (!status.readyToDrop) {
      const open = status.blockers.filter((b) => !b.waived);
      throw new DropNotReadyError(
        `not ready to drop: ${open.length} blocker(s): ${open
          .slice(0, 5)
          .map((b) => `${b.class} ${b.subject}`)
          .join("; ")}${open.length > 5 ? "; ..." : ""} (run migrate:status)`,
        status
      );
    }
    if (opts.attestation !== undefined) {
      // The export is deterministic (to_jsonb text, primary-key order): recompute every file from the
      // LIVE rows, under the locks, and compare. Counts alone would miss an UPDATE.
      const problems = await exportMismatches(c, opts.attestation.manifest, opts.waivers);
      if (problems.length > 0)
        throw new DropRefusedError(
          `the export no longer matches the live rows (${problems.join("; ")}). Re-export, re-take the pg_dump, re-run.`
        );
    }
    await step("rechecked");

    // ── 4. the signatures, again, by this module, before anything is written ──
    const entries = opts.waivers?.entries ?? [];
    if (entries.length > 0 && opts.signing === undefined)
      throw new DropRefusedError(
        "waivers were given without --operator / allowed_signers: no signature can be verified"
      );
    for (const e of entries) {
      const problem = opts.signing === undefined ? undefined : signatureProblem(e, opts.signing);
      if (problem !== undefined) throw new DropRefusedError(problem);
    }

    // ── 5. archive ──
    await c.query(LEGACY_ARCHIVE_DDL);
    // The table the app role can write: nothing else may touch it while the archive is written and checked.
    await c.query("LOCK TABLE app.legacy_archive IN ACCESS EXCLUSIVE MODE");
    const archived: DropReport["archived"] = {};
    const bump = (k: LegacyArchiveKind) => {
      archived[k] = (archived[k] ?? 0) + 1;
    };
    // The user ruling: every UNPROVEN version's row is kept (Postgres's canonical jsonb rendering of it), always (not a blocker, not a waiver).
    const unproven = (
      await c.query<{ old_hash: string }>(
        `SELECT m.old_hash FROM app.authoring_hash_map m
          WHERE m.proven IS NOT TRUE
            AND EXISTS (SELECT 1 FROM app.blueprint_versions v WHERE v.version_hash = m.old_hash)
          ORDER BY m.old_hash`
      )
    ).rows.map((u) => u.old_hash);
    for (const oldHash of unproven) {
      await writeArchive(c, unprovenTarget(oldHash), undefined, opts.signing);
      bump(UNPROVEN_VERSION_KIND);
    }
    const subjects: { entry: SignedWaiver; sub: WaiverSubject }[] = [];
    const plans: SubjectPlan[] = [];
    for (const entry of entries) {
      const w = entry.waiver;
      const sub = await waiverSubject(c, w.kind, w.id);
      const plan = await subjectPlan(c, w.kind, w.id);
      if (sub === undefined || plan === undefined)
        throw new DropRefusedError(`waiver ${w.kind}:${w.id}: its subject no longer exists`);
      // The signed digest is V1's (the stable projection through JS, minus `updated_at`); what is
      // ARCHIVED is the full to_jsonb rows of the very same queries.
      if (sha256Hex(sub) !== w.contentSha256)
        throw new DropRefusedError(
          `waiver ${w.kind}:${w.id}: the subject changed since it was signed`
        );
      subjects.push({ entry, sub });
      plans.push(plan);
      await writeArchive(c, waivedTarget(plan), entry, opts.signing);
      bump(w.kind);
    }
    await step("archived");

    // ── 6. delete what a lineage-removal waiver covers (archived above, digest-checked) ──
    const deleted: Record<string, number> = {};
    if (subjects.some((s) => s.sub.kind === "authoring-lineage-remove"))
      await assertNoUnarchivedCascade(c);
    for (const { sub } of subjects)
      if (sub.kind === "authoring-lineage-remove") await deleteLineage(c, sub, deleted);
    for (const { entry } of subjects) {
      const w = entry.waiver;
      await c.query(
        `INSERT INTO app.authoring_migration_audit (id, kind, subject_id, old, new, migration_id, run_id)
         VALUES ($1, 'waiver-applied', $2, $3::jsonb, $4::jsonb, $5, $6) ON CONFLICT (id) DO NOTHING`,
        [
          `waiver-applied:${w.kind}:${w.id}`,
          w.id,
          JSON.stringify({ kind: w.kind, contentSha256: w.contentSha256 }),
          JSON.stringify({ signedBy: w.signedBy, signedAt: w.signedAt, reason: w.reason }),
          MIGRATION_ID,
          MIGRATION_ID,
        ]
      );
    }
    await step("deleted");

    // ── 7. a migration a waiver left unrecorded is recorded now (the boot guard keys off it) ──
    const recordedMigrations: string[] = [];
    for (const id of [DASHBOARDS_ID, AUTHORING_ID]) {
      const r = await c.query(
        "INSERT INTO app.schema_migrations (id, report) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING",
        [
          id,
          JSON.stringify({
            recordedBy: MIGRATION_ID,
            note: "left unrecorded only by waived subjects",
          }),
        ]
      );
      if ((r.rowCount ?? 0) > 0) recordedMigrations.push(id);
    }
    await step("recorded-migrations");

    // ── 8. the archive, proven against the sources, before the sources are destroyed ──
    await assertArchiveMatchesSource(c, unproven, plans);
    await step("verified-archive");

    // ── 9. the drops ──
    await c.query("DROP TABLE app.blueprint_versions");
    await c.query(
      "ALTER TABLE app.checkpoints DROP COLUMN IF EXISTS public_layout, DROP COLUMN IF EXISTS private_manifest"
    );
    await step("dropped");

    // ── 10. no v_ pointer can be written again, by any code path ──
    const constraints = await addNewHashChecks(c, { strict: true });
    await step("constrained");

    // ── 11. the record: last statement before COMMIT ──
    const report: DropReport = {
      status: opts.dryRun ? "would-drop" : "dropped",
      serverVersion: meta.v,
      database: meta.db,
      rowCounts: counts,
      archived,
      deleted,
      appliedWaivers: entries.map((e) => ({
        kind: e.waiver.kind,
        id: e.waiver.id,
        signedBy: e.waiver.signedBy,
        contentSha256: e.waiver.contentSha256,
      })),
      recordedMigrations,
      droppedObjects: [
        "app.blueprint_versions",
        "app.checkpoints.public_layout",
        "app.checkpoints.private_manifest",
      ],
      constraints,
      ...(opts.attestation !== undefined && {
        exportManifestSha256: opts.attestation.manifestSha256,
        pgdumpSha256: opts.attestation.pgdumpSha256,
      }),
      ...(dump !== undefined && {
        pgdump: { dbname: dump.dbname, nonce: dump.nonce },
      }),
      runAs: {
        currentUser: who.currentUser,
        sessionUser: who.sessionUser,
        osUser: osUser(),
      },
      ...(opts.waivers !== undefined && { waiverFileSha256: opts.waivers.fileSha256 }),
      ...(opts.operator !== undefined && { operator: opts.operator }),
      readiness: {
        readyToDrop: status.readyToDrop,
        dashboards: status.dashboards,
        authoring: status.authoring,
        blockers: status.blockers.length,
        waived: status.blockers.filter((b) => b.waived).length,
      },
    };
    await c.query("INSERT INTO app.schema_migrations (id, report) VALUES ($1, $2::jsonb)", [
      MIGRATION_ID,
      JSON.stringify(report),
    ]);
    await step("recorded");

    if (opts.dryRun) {
      await c.query("ROLLBACK");
      return report;
    }
    commitSent = true;
    try {
      await c.query("COMMIT");
    } catch (e) {
      // The COMMIT statement was sent and no answer came back: it may or may not have committed.
      throw new DropOutcomeUnknownError(e);
    }
    committed = true;
    return report;
  } catch (e) {
    if (!committed && !commitSent) {
      try {
        await c.query("ROLLBACK");
      } catch {
        // the connection is gone: the server rolls the open transaction back
      }
    }
    throw e;
  } finally {
    c.removeListener("error", onConnectionError);
    // a connection that died during COMMIT must not go back into the pool
    c.release(commitSent && !committed ? true : undefined);
  }
}

/** The operating-system user (best effort: `userInfo` throws for a uid with no passwd entry). */
function osUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? "unknown";
  }
}
