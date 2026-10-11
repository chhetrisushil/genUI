import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { type LoadedWaivers, partQuery, subjectPlan } from "./waivers";

// ── The forensic export of the legacy world (X1, `--export DIR`) ──────────────
// What the drop is about to delete, written to disk BEFORE it runs: every `blueprint_versions` row,
// the legacy columns of every checkpoint that still holds them, and the rows of each subject a
// waiver names. JSONL (one JSON object per line, primary-key order) plus `MANIFEST.json`: the row
// count and sha256 of each file, the database it came from, and the live counts the export was
// taken against. The live run refuses unless the manifest still matches (`verifyManifest`) AND the
// live counts inside its transaction still equal the manifest's, so an export that predates a write
// can never be the one the operator attested.
//
// POSTGRES'S CANONICAL RENDERING: every line is `to_jsonb(row)::text` as Postgres rendered it, written
// verbatim (never parsed into a JS value and re-serialised, which would round a big integer, a long
// decimal or a microsecond timestamp). That is the exact stored values, not the original bytes of the
// original input: jsonb columns are already normalized by Postgres, float8 renders shortest-round-trip,
// NaN/Infinity as strings, bytea as hex. The session timezone is pinned to UTC, so a timestamptz renders
// the same whatever zone the connection or the role defaults to. Rows are in primary-key order, so the export is DETERMINISTIC: the live run
// recomputes every file's sha256 from the live rows, inside its lock, and refuses on any difference.
//
// FRESHNESS NONCE. `--export` makes ONE write: a random nonce committed as a row of `app.drop_state`
// (created IF NOT EXISTS), recorded in the manifest. Everything else it does is read-only. The live
// run requires the `pg_dump` to CONTAIN that row (so the dump postdates the export, with no clock
// involved) and, in its lock, that the row still exists and names this manifest. The row is kept after
// the drop as an audit record; the drop report names the nonce.
//
// This is NOT a restore path (6.3 has no legacy readers; the restore path is the verified
// `pg_dump`). It is the readable record of what existed.

export const MANIFEST_NAME = "MANIFEST.json";

/** The freshness-nonce table. Created by `--export` (never by the baseline); kept after the drop. */
export const DROP_STATE_DDL = `
CREATE TABLE IF NOT EXISTS app.drop_state (
  nonce           text PRIMARY KEY,
  exported_at     timestamptz NOT NULL DEFAULT now(),
  manifest_sha256 text
)` as const;

/** Commit a fresh nonce (the export's one write). Autocommit: it is durable before the export reads. */
export async function recordExportNonce(pool: Pool): Promise<string> {
  const nonce = randomBytes(32).toString("hex");
  await pool.query(DROP_STATE_DDL);
  await pool.query("INSERT INTO app.drop_state (nonce) VALUES ($1)", [nonce]);
  return nonce;
}

/** Bind the nonce to the manifest file's sha256 once the manifest is written. */
export async function bindNonceToManifest(
  pool: Pool,
  nonce: string,
  manifestSha256: string
): Promise<void> {
  await pool.query("UPDATE app.drop_state SET manifest_sha256 = $2 WHERE nonce = $1", [
    nonce,
    manifestSha256,
  ]);
}

/** In the drop's lock: the nonce row still exists and names this manifest. Returns the problem, if any. */
export async function nonceProblem(
  c: Pick<PoolClient, "query">,
  nonce: string,
  manifestSha256: string
): Promise<string | undefined> {
  const t = await c.query<{ t: string | null }>("SELECT to_regclass('app.drop_state')::text AS t");
  if (t.rows[0]?.t == null)
    return "app.drop_state does not exist: the export's freshness nonce is gone. Re-export, re-take the pg_dump, re-run";
  const r = await c.query<{ manifest_sha256: string | null }>(
    "SELECT manifest_sha256 FROM app.drop_state WHERE nonce = $1",
    [nonce]
  );
  if (r.rows.length === 0)
    return "the export's freshness nonce is no longer in app.drop_state (deleted): re-export, re-take the pg_dump, re-run";
  if (r.rows[0]?.manifest_sha256 !== manifestSha256)
    return "the nonce row names a different manifest than the one supplied: re-export, re-take the pg_dump, re-run";
  return undefined;
}
const BATCH = 200;

const FileEntry = z
  .object({
    path: z.string().min(1),
    rows: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export const ExportManifestSchema = z
  .object({
    version: z.literal(3),
    /** The freshness nonce `--export` committed to `app.drop_state`: the `pg_dump` must contain it. */
    nonce: z.string().regex(/^[0-9a-f]{64}$/),
    database: z.string().min(1),
    /** `pg_control_system().system_identifier`: which CLUSTER (a restored copy has the same name, not this). */
    systemIdentifier: z.string().regex(/^\d+$/),
    /** `pg_database.oid` of the database: which incarnation of that name (a drop + create changes it). */
    databaseOid: z.string().regex(/^\d+$/),
    serverVersion: z.string().min(1),
    exportedAt: z.string(),
    /** Live counts at export time: the in-transaction re-check compares these to the database. */
    counts: z
      .object({
        blueprint_versions: z.number().int().nonnegative(),
        checkpoints_with_legacy_columns: z.number().int().nonnegative(),
      })
      .strict(),
    files: z.array(FileEntry),
    waived: z.array(z.object({ kind: z.string(), id: z.string(), file: z.string() }).strict()),
  })
  .strict();
export type ExportManifest = z.infer<typeof ExportManifestSchema>;

export interface LegacyCounts {
  blueprint_versions: number;
  checkpoints_with_legacy_columns: number;
}

/** What the drop deletes, counted on `c` (the caller chooses the snapshot or the locked transaction). */
export async function liveLegacyCounts(c: Pick<PoolClient, "query">): Promise<LegacyCounts> {
  const bv = await c.query<{ n: string }>("SELECT count(*) AS n FROM app.blueprint_versions");
  const ck = await c.query<{ n: string }>(
    "SELECT count(*) AS n FROM app.checkpoints WHERE public_layout IS NOT NULL OR private_manifest IS NOT NULL"
  );
  return {
    blueprint_versions: Number(bv.rows[0]?.n ?? 0),
    checkpoints_with_legacy_columns: Number(ck.rows[0]?.n ?? 0),
  };
}

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, "_");

/** Who the connected database is: its name, cluster and incarnation. */
export interface DbIdentity {
  database: string;
  serverVersion: string;
  systemIdentifier: string;
  databaseOid: string;
  currentUser: string;
  sessionUser: string;
}
export async function readIdentity(c: Pick<PoolClient, "query">): Promise<DbIdentity> {
  const r = (
    await c.query<{
      db: string;
      v: string;
      sid: string;
      oid: string;
      cu: string;
      su: string;
    }>(
      `SELECT current_database() AS db, current_setting('server_version') AS v,
              (SELECT system_identifier::text FROM pg_control_system()) AS sid,
              (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid,
              current_user AS cu, session_user AS su`
    )
  ).rows[0] as { db: string; v: string; sid: string; oid: string; cu: string; su: string };
  return {
    database: r.db,
    serverVersion: r.v,
    systemIdentifier: r.sid,
    databaseOid: r.oid,
    currentUser: r.cu,
    sessionUser: r.su,
  };
}

/** Where an export's lines go: a file on disk, or just a hash (the in-lock recomputation). */
interface LineSink {
  write(line: string): void;
  entry(): { rows: number; bytes: number; sha256: string };
}
class HashSink implements LineSink {
  private readonly hash = createHash("sha256");
  private rows = 0;
  private bytes = 0;
  write(line: string): void {
    const l = `${line}\n`;
    this.hash.update(l);
    this.rows += 1;
    this.bytes += Buffer.byteLength(l);
  }
  entry(): { rows: number; bytes: number; sha256: string } {
    return { rows: this.rows, bytes: this.bytes, sha256: this.hash.digest("hex") };
  }
}
class FileSink extends HashSink {
  constructor(private readonly file: string) {
    super();
    fs.writeFileSync(file, "");
  }
  override write(line: string): void {
    fs.appendFileSync(this.file, `${line}\n`);
    super.write(line);
  }
}

/** The directory must be new or empty: an export never overwrites an earlier one. */
export function assertExportDirUsable(dir: string): void {
  if (fs.existsSync(dir)) {
    if (!fs.statSync(dir).isDirectory()) throw new Error(`${dir} exists and is not a directory`);
    if (fs.readdirSync(dir).length > 0)
      throw new Error(`${dir} is not empty: an export never overwrites an earlier one`);
  }
}

/** The relative path of a waived subject's file. */
const waivedPath = (kind: string, id: string): string => `waived/${kind}__${safeName(id)}.jsonl`;

/**
 * Produce the export's lines, in order, into the sink `open(relPath)` returns for each file. The ONE
 * place the export's content is defined: `exportLegacy` writes it to disk, `recomputeExport` hashes it
 * under the drop's locks. Every line is `to_jsonb(...)::text` straight from Postgres.
 */
async function produceExport(
  c: Pick<PoolClient, "query">,
  waivers: LoadedWaivers | undefined,
  open: (relPath: string) => LineSink
): Promise<{ waived: ExportManifest["waived"] }> {
  // timestamptz text in to_jsonb follows the session zone: pin it, so the export (and the in-lock
  // recomputation) is the same text whatever zone the connection defaults to.
  await c.query("SET LOCAL timezone = 'UTC'");
  const versions = open("blueprint_versions.jsonl");
  let after = "";
  for (;;) {
    const { rows } = await c.query<{ j: string; k: string }>(
      `SELECT to_jsonb(v)::text AS j, v.version_hash AS k FROM app.blueprint_versions v
        WHERE v.version_hash > $1 ORDER BY v.version_hash LIMIT $2`,
      [after, BATCH]
    );
    for (const r of rows) versions.write(r.j);
    if (rows.length < BATCH) break;
    after = (rows[rows.length - 1] as { k: string }).k;
  }

  const checkpoints = open("checkpoints.legacy.jsonl");
  after = "";
  for (;;) {
    const { rows } = await c.query<{ j: string; k: string }>(
      `SELECT to_jsonb(t)::text AS j, t.id AS k
         FROM (SELECT id, dashboard_id, seq, public_layout, private_manifest FROM app.checkpoints
                WHERE id > $1 AND (public_layout IS NOT NULL OR private_manifest IS NOT NULL)
                ORDER BY id LIMIT $2) t
        ORDER BY t.id`,
      [after, BATCH]
    );
    for (const r of rows) checkpoints.write(r.j);
    if (rows.length < BATCH) break;
    after = (rows[rows.length - 1] as { k: string }).k;
  }

  const waived: ExportManifest["waived"] = [];
  for (const { waiver } of waivers?.entries ?? []) {
    const plan = await subjectPlan(c, waiver.kind, waiver.id);
    if (plan === undefined) continue; // a waiver for a vanished subject is a status error, not an export one
    const file = waivedPath(waiver.kind, waiver.id);
    const f = open(file);
    for (const part of plan.parts) {
      const q = partQuery(plan, part);
      const { rows } = await c.query<{ j: string }>(
        `SELECT jsonb_build_object('table', '${part.table}'::text, 'row', to_jsonb(x))::text AS j FROM (${q.sql}) x`,
        q.params
      );
      for (const r of rows) f.write(r.j);
    }
    waived.push({ kind: waiver.kind, id: waiver.id, file });
  }
  return { waived };
}

/**
 * Write the export. READ-ONLY on the database (the nonce is committed by the caller, before): the caller hands a client inside
 * `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` (the CLI uses `inSnapshot`), so the files and
 * the counts in the manifest describe one moment.
 */
export async function exportLegacy(
  c: PoolClient,
  dir: string,
  opts: { nonce: string; waivers?: LoadedWaivers }
): Promise<ExportManifest> {
  assertExportDirUsable(dir);
  fs.mkdirSync(path.join(dir, "waived"), { recursive: true });
  const sinks: { path: string; sink: LineSink }[] = [];
  const { waived } = await produceExport(c, opts.waivers, (rel) => {
    const sink = new FileSink(path.join(dir, rel));
    sinks.push({ path: rel, sink });
    return sink;
  });
  const files = sinks.map(({ path: p, sink }) => ({ path: p, ...sink.entry() }));
  const id = await readIdentity(c);
  const manifest: ExportManifest = {
    version: 3,
    nonce: opts.nonce,
    database: id.database,
    systemIdentifier: id.systemIdentifier,
    databaseOid: id.databaseOid,
    serverVersion: id.serverVersion,
    exportedAt: new Date().toISOString(),
    counts: await liveLegacyCounts(c),
    files,
    waived,
  };
  fs.writeFileSync(path.join(dir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * Recompute every export file from the LIVE rows (no file is written) and return what differs from
 * `manifest`: a changed row, a missing or extra file, a different waiver set. Empty = the export still
 * describes the database exactly. Call it inside the drop's locks.
 */
export async function exportMismatches(
  c: Pick<PoolClient, "query">,
  manifest: ExportManifest,
  waivers: LoadedWaivers | undefined
): Promise<string[]> {
  const live = new Map<string, HashSink>();
  const { waived } = await produceExport(c, waivers, (rel) => {
    const sink = new HashSink();
    live.set(rel, sink);
    return sink;
  });
  const problems: string[] = [];
  const key = (w: { kind: string; id: string }) => `${w.kind}:${w.id}`;
  const want = [...(waivers?.entries ?? [])].map((e) => key(e.waiver)).sort();
  const have = manifest.waived.map(key).sort();
  if (want.join("\n") !== have.join("\n"))
    problems.push(
      `the export's waived subjects [${have.join(", ")}] are not this run's waivers [${want.join(", ")}]`
    );
  for (const w of waived)
    if (!manifest.waived.some((m) => m.kind === w.kind && m.id === w.id && m.file === w.file))
      problems.push(`waived subject ${key(w)}: not in the export (or in another file)`);
  const byPath = new Map(manifest.files.map((f) => [f.path, f]));
  for (const [rel, sink] of live) {
    const f = byPath.get(rel);
    const e = sink.entry();
    if (f === undefined) problems.push(`${rel}: not in the export`);
    else if (f.sha256 !== e.sha256 || f.rows !== e.rows || f.bytes !== e.bytes)
      problems.push(
        `${rel}: the live rows hash to ${e.sha256} (${e.rows} row(s), ${e.bytes} bytes), the export says ${f.sha256} (${f.rows}, ${f.bytes})`
      );
  }
  for (const rel of byPath.keys())
    if (!live.has(rel)) problems.push(`${rel}: in the export but not produced by this run`);
  return problems;
}

export interface VerifiedManifest {
  manifest: ExportManifest;
  /** sha256 of the manifest file's own bytes (recorded in `schema_migrations.report`). */
  manifestSha256: string;
}

export class ManifestError extends Error {
  constructor(readonly problems: string[]) {
    super(`export manifest not acceptable: ${problems.join("; ")}`);
    this.name = "ManifestError";
  }
}

/**
 * Re-read the manifest and every file it names: the file exists, its sha256, byte size and line
 * count match. Throws `ManifestError` listing every problem (a tampered or truncated export).
 */
export function verifyManifest(manifestPath: string): VerifiedManifest {
  let text: string;
  try {
    text = fs.readFileSync(manifestPath, "utf8");
  } catch (e) {
    throw new ManifestError([
      `cannot read ${manifestPath}: ${e instanceof Error ? e.message : String(e)}`,
    ]);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ManifestError([`${manifestPath} is not JSON`]);
  }
  const parsed = ExportManifestSchema.safeParse(json);
  if (!parsed.success)
    throw new ManifestError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  const manifest = parsed.data;
  const root = path.dirname(path.resolve(manifestPath));
  const problems: string[] = [];
  for (const f of manifest.files) {
    const full = path.resolve(root, f.path);
    if (!full.startsWith(`${root}${path.sep}`)) {
      problems.push(`${f.path}: outside the export directory`);
      continue;
    }
    let buf: Buffer;
    try {
      buf = fs.readFileSync(full);
    } catch {
      problems.push(`${f.path}: missing`);
      continue;
    }
    const sha = createHash("sha256").update(buf).digest("hex");
    if (sha !== f.sha256) problems.push(`${f.path}: sha256 ${sha} != manifest ${f.sha256}`);
    if (buf.length !== f.bytes)
      problems.push(`${f.path}: ${buf.length} bytes != manifest ${f.bytes}`);
    const lines = buf.length === 0 ? 0 : buf.toString("utf8").split("\n").length - 1;
    if (lines !== f.rows) problems.push(`${f.path}: ${lines} rows != manifest ${f.rows}`);
  }
  for (const name of ["blueprint_versions.jsonl", "checkpoints.legacy.jsonl"])
    if (!manifest.files.some((f) => f.path === name)) problems.push(`${name}: not in the manifest`);
  const bv = manifest.files.find((f) => f.path === "blueprint_versions.jsonl");
  if (bv !== undefined && bv.rows !== manifest.counts.blueprint_versions)
    problems.push("blueprint_versions.jsonl rows != counts.blueprint_versions");
  const ck = manifest.files.find((f) => f.path === "checkpoints.legacy.jsonl");
  if (ck !== undefined && ck.rows !== manifest.counts.checkpoints_with_legacy_columns)
    problems.push("checkpoints.legacy.jsonl rows != counts.checkpoints_with_legacy_columns");
  if (problems.length > 0) throw new ManifestError(problems);
  return { manifest, manifestSha256: createHash("sha256").update(text).digest("hex") };
}
