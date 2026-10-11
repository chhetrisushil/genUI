import type { Pool, PoolClient } from "pg";
import { MIGRATION_ID as DASHBOARDS_ID } from "./2026-09-23-dashboards-experience";
import { MIGRATION_ID as AUTHORING_ID } from "./2026-10-authoring-experience";
import {
  DROP_MIGRATION_ID,
  LEGACY_ARCHIVE_DDL,
  type LegacyArchiveKind,
  SCHEMA_GENERATION_ID,
  UNPROVEN_VERSION_KIND,
} from "./archive";
import { type ExportManifest, liveLegacyCounts } from "./dropExport";
import { type StatusReport, migrateStatus } from "./status";
import {
  type LoadedWaivers,
  type SignedWaiver,
  type SigningOptions,
  WAIVER_KINDS,
  type WaiverKind,
  type WaiverSubject,
  sha256Hex,
  signatureProblem,
  waiverSubject,
} from "./waivers";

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
//   5. archive: unproven versions + every waived subject -> `legacy_archive`; each row is READ BACK and
//      its payload digest + embedded signature verified (a pre-existing row is relied on only if it passes)
//   6. delete what `authoring-lineage-remove` waivers cover (children first; counts must equal the archive)
//   7. record the migrations a waiver left unrecorded
//   8. DROP TABLE blueprint_versions · DROP COLUMN public_layout, private_manifest
//   9. ADD CONSTRAINT ... CHECK (sha256:<64 hex>) NOT VALID, then VALIDATE
//  10. INSERT the `2026-10-drop-legacy` row (last statement before COMMIT)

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
  "blueprint_lineages",
  "blueprint_operations",
  "blueprint_promotions",
  "blueprint_versions",
  "checkpoints",
  "presubmit_reports",
  "schema_migrations",
] as const;

/** The pointer columns that may hold ONLY a `sha256:` content address once the old world is gone. */
export const NEW_HASH_CHECKS: readonly { table: string; column: string }[] = [
  { table: "blueprint_lineages", column: "genesis_version" },
  { table: "blueprint_lineages", column: "head_version" },
  { table: "blueprint_lineages", column: "forked_from" },
  { table: "blueprint_operations", column: "base_version" },
  { table: "blueprint_operations", column: "result_version" },
  { table: "presubmit_reports", column: "version_hash" },
  { table: "approvals", column: "version_hash" },
  { table: "blueprint_promotions", column: "version_hash" },
];
export const NEW_HASH_REGEX = "^sha256:[0-9a-f]{64}$";
export const checkName = (t: { table: string; column: string }): string =>
  `chk_${t.table}_${t.column}_new_hash`;

/** The SQL the transaction runs for the drop itself (printed by the dry run). */
export const DROP_SQL: readonly string[] = [
  "DROP TABLE app.blueprint_versions",
  "ALTER TABLE app.checkpoints DROP COLUMN IF EXISTS public_layout, DROP COLUMN IF EXISTS private_manifest",
  ...NEW_HASH_CHECKS.map(
    (t) =>
      `ALTER TABLE app.${t.table} ADD CONSTRAINT ${checkName(t)} CHECK (${t.column} ~ '${NEW_HASH_REGEX}') NOT VALID; ALTER TABLE app.${t.table} VALIDATE CONSTRAINT ${checkName(t)}`
  ),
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
  /** The operator's attested sha256 of the `pg_dump` file (this module does not take the dump). */
  pgdumpSha256: string;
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
  payload: unknown;
  payload_sha256: string;
  waiver: (Record<string, unknown> & { signature?: unknown }) | null;
}

/** The stored `waiver` column: the six signed fields beside the signature. */
function embeddedEntry(w: ArchiveRowRead["waiver"]): SignedWaiver | undefined {
  if (w === null || typeof w.signature !== "string") return undefined;
  const { signature, ...waiver } = w;
  return { waiver: waiver as SignedWaiver["waiver"], signature };
}

/**
 * Why this `legacy_archive` row cannot be relied on, or `undefined` when it can. A WAIVED row must
 * (1) hold a payload whose sha256 is its `payload_sha256`; (2) carry the waiver for exactly this
 * kind and subject; (3) bind the payload to what was signed (`sha256({kind,id,rows:payload})` is the
 * waiver's `contentSha256`); and (4) carry a signature that verifies (the approver's real ssh
 * signature against the allowed signers, signer != operator). An UNPROVEN-version row carries no
 * waiver and only needs (1). Used on every row X1 writes AND every row it finds already there.
 */
export function archiveRowProblem(
  row: ArchiveRowRead,
  signing: SigningOptions | undefined
): string | undefined {
  const name = `${row.kind}:${row.subject_id}`;
  if (sha256Hex(row.payload) !== row.payload_sha256)
    return `archive ${name}: payload_sha256 does not match its payload`;
  if (row.kind === UNPROVEN_VERSION_KIND)
    return row.waiver === null
      ? undefined
      : `archive ${name}: an unproven version carries no waiver`;
  if (!WAIVER_KIND_SET.has(row.kind)) return `archive ${name}: unknown kind`;
  const entry = embeddedEntry(row.waiver);
  if (entry === undefined) return `archive ${name}: no embedded waiver signature`;
  if (entry.waiver.kind !== row.kind || entry.waiver.id !== row.subject_id)
    return `archive ${name}: its waiver names ${entry.waiver.kind}:${entry.waiver.id}`;
  const bound = sha256Hex({ kind: row.kind, id: row.subject_id, rows: row.payload });
  if (bound !== entry.waiver.contentSha256)
    return `archive ${name}: its payload is not what the waiver signed (contentSha256 mismatch)`;
  if (signing === undefined)
    return `archive ${name}: no allowed_signers / operator given, so its signature cannot be verified`;
  return signatureProblem(entry, signing);
}

async function writeArchive(
  c: PoolClient,
  row: {
    kind: LegacyArchiveKind;
    subjectId: string;
    payload: unknown;
    waiver: SignedWaiver | undefined;
  },
  signing: SigningOptions | undefined
): Promise<void> {
  const payload = norm(row.payload);
  const digest = sha256Hex(payload);
  const embedded =
    row.waiver === undefined
      ? null
      : norm({ ...row.waiver.waiver, signature: row.waiver.signature });
  await c.query(
    `INSERT INTO app.legacy_archive (kind, subject_id, payload, payload_sha256, waiver)
     VALUES ($1, $2, $3::jsonb, $4, $5::jsonb) ON CONFLICT (kind, subject_id) DO NOTHING`,
    [
      row.kind,
      row.subjectId,
      JSON.stringify(payload),
      digest,
      embedded === null ? null : JSON.stringify(embedded),
    ]
  );
  // Read it back: this is the row the delete will rely on, whether this run wrote it or not.
  const back = (
    await c.query<ArchiveRowRead>(
      "SELECT kind, subject_id, payload, payload_sha256, waiver FROM app.legacy_archive WHERE kind = $1 AND subject_id = $2",
      [row.kind, row.subjectId]
    )
  ).rows[0];
  if (back === undefined)
    throw new DropRefusedError(`archive ${row.kind}:${row.subjectId} was not stored`);
  if (back.payload_sha256 !== digest)
    throw new DropRefusedError(
      `archive ${row.kind}:${row.subjectId}: a different archive row is already stored for this subject (digest ${back.payload_sha256}, this run holds ${digest})`
    );
  const problem = archiveRowProblem(back, signing);
  if (problem !== undefined) throw new DropRefusedError(problem);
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
  let committed = false;
  try {
    await c.query("BEGIN");
    // A stray 6.2 server holding a lock must fail this run cleanly, not hang it.
    await c.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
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

    // ── 2. locks ──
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
    const meta = (
      await c.query<{ db: string; v: string }>(
        "SELECT current_database() AS db, current_setting('server_version') AS v"
      )
    ).rows[0] as { db: string; v: string };
    if (opts.attestation !== undefined) {
      const m = opts.attestation.manifest;
      if (m.database !== meta.db)
        throw new DropRefusedError(
          `the export was taken from database "${m.database}", this is "${meta.db}"`
        );
      if (
        m.counts.blueprint_versions !== counts.blueprint_versions ||
        m.counts.checkpoints_with_legacy_columns !== counts.checkpoints_with_legacy_columns
      )
        throw new DropRefusedError(
          `the export is stale: it counted ${m.counts.blueprint_versions} blueprint_versions / ${m.counts.checkpoints_with_legacy_columns} checkpoints with legacy columns, the database now has ${counts.blueprint_versions} / ${counts.checkpoints_with_legacy_columns}. Re-export, re-attest, re-run.`
        );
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
    const archived: DropReport["archived"] = {};
    const bump = (k: LegacyArchiveKind) => {
      archived[k] = (archived[k] ?? 0) + 1;
    };
    // The user ruling: every UNPROVEN version's original bytes are kept, always (not a blocker, not a waiver).
    const unproven = (
      await c.query<{ old_hash: string }>(
        `SELECT m.old_hash FROM app.authoring_hash_map m
          WHERE m.proven IS NOT TRUE
            AND EXISTS (SELECT 1 FROM app.blueprint_versions v WHERE v.version_hash = m.old_hash)
          ORDER BY m.old_hash`
      )
    ).rows;
    for (const u of unproven) {
      const row = (
        await c.query("SELECT * FROM app.blueprint_versions WHERE version_hash = $1", [u.old_hash])
      ).rows[0];
      await writeArchive(
        c,
        {
          kind: UNPROVEN_VERSION_KIND,
          subjectId: u.old_hash,
          payload: row,
          waiver: undefined,
        },
        opts.signing
      );
      bump(UNPROVEN_VERSION_KIND);
    }
    const subjects: { entry: SignedWaiver; sub: WaiverSubject }[] = [];
    for (const entry of entries) {
      const w = entry.waiver;
      const sub = await waiverSubject(c, w.kind, w.id);
      if (sub === undefined)
        throw new DropRefusedError(`waiver ${w.kind}:${w.id}: its subject no longer exists`);
      if (sha256Hex(sub) !== w.contentSha256)
        throw new DropRefusedError(
          `waiver ${w.kind}:${w.id}: the subject changed since it was signed`
        );
      subjects.push({ entry, sub });
      await writeArchive(
        c,
        { kind: w.kind, subjectId: w.id, payload: sub.rows, waiver: entry },
        opts.signing
      );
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

    // ── 8. the drops ──
    await c.query("DROP TABLE app.blueprint_versions");
    await c.query(
      "ALTER TABLE app.checkpoints DROP COLUMN IF EXISTS public_layout, DROP COLUMN IF EXISTS private_manifest"
    );
    await step("dropped");

    // ── 9. no v_ pointer can be written again, by any code path ──
    const constraints: string[] = [];
    for (const t of NEW_HASH_CHECKS) {
      const name = checkName(t);
      const have = await c.query(
        "SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass",
        [name, `app.${t.table}`]
      );
      if ((have.rowCount ?? 0) === 0) {
        await c.query(
          `ALTER TABLE app.${t.table} ADD CONSTRAINT ${name} CHECK (${t.column} ~ '${NEW_HASH_REGEX}') NOT VALID`
        );
        await c.query(`ALTER TABLE app.${t.table} VALIDATE CONSTRAINT ${name}`);
      }
      constraints.push(name);
    }
    await step("constrained");

    // ── 10. the record: last statement before COMMIT ──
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
    await c.query("COMMIT");
    committed = true;
    return report;
  } catch (e) {
    if (!committed) {
      try {
        await c.query("ROLLBACK");
      } catch {
        // the connection is gone: the server rolls the open transaction back
      }
    }
    throw e;
  } finally {
    c.release();
  }
}
