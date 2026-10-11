import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { PoolClient } from "pg";
import { z } from "zod";
import { type LoadedWaivers, waiverSubject } from "./waivers";

// ── The forensic export of the legacy world (X1, `--export DIR`) ──────────────
// What the drop is about to delete, written to disk BEFORE it runs: every `blueprint_versions` row,
// the legacy columns of every checkpoint that still holds them, and the rows of each subject a
// waiver names. JSONL (one JSON object per line, primary-key order) plus `MANIFEST.json`: the row
// count and sha256 of each file, the database it came from, and the live counts the export was
// taken against. The live run refuses unless the manifest still matches (`verifyManifest`) AND the
// live counts inside its transaction still equal the manifest's, so an export that predates a write
// can never be the one the operator attested.
//
// This is NOT a restore path (6.3 has no legacy readers; the restore path is the attested
// `pg_dump`). It is the readable record of what existed.

export const MANIFEST_NAME = "MANIFEST.json";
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
    version: z.literal(1),
    database: z.string().min(1),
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

class JsonlFile {
  private readonly hash = createHash("sha256");
  rows = 0;
  bytes = 0;
  constructor(private readonly file: string) {
    fs.writeFileSync(file, "");
  }
  write(value: unknown): void {
    const line = `${JSON.stringify(value)}\n`;
    fs.appendFileSync(this.file, line);
    this.hash.update(line);
    this.rows += 1;
    this.bytes += Buffer.byteLength(line);
  }
  entry(root: string): z.infer<typeof FileEntry> {
    return {
      path: path.relative(root, this.file).split(path.sep).join("/"),
      rows: this.rows,
      bytes: this.bytes,
      sha256: this.hash.digest("hex"),
    };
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

/**
 * Write the export. READ-ONLY on the database: the caller hands a client inside
 * `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` (the CLI uses `inSnapshot`), so the files and
 * the counts in the manifest describe one moment.
 */
export async function exportLegacy(
  c: PoolClient,
  dir: string,
  opts: { waivers?: LoadedWaivers } = {}
): Promise<ExportManifest> {
  assertExportDirUsable(dir);
  fs.mkdirSync(path.join(dir, "waived"), { recursive: true });
  const files: z.infer<typeof FileEntry>[] = [];

  const versions = new JsonlFile(path.join(dir, "blueprint_versions.jsonl"));
  let after = "";
  for (;;) {
    const { rows } = await c.query(
      "SELECT * FROM app.blueprint_versions WHERE version_hash > $1 ORDER BY version_hash LIMIT $2",
      [after, BATCH]
    );
    for (const r of rows) versions.write(r);
    if (rows.length < BATCH) break;
    after = rows[rows.length - 1].version_hash as string;
  }
  files.push(versions.entry(dir));

  const checkpoints = new JsonlFile(path.join(dir, "checkpoints.legacy.jsonl"));
  after = "";
  for (;;) {
    const { rows } = await c.query(
      `SELECT id, dashboard_id, seq, public_layout, private_manifest FROM app.checkpoints
        WHERE id > $1 AND (public_layout IS NOT NULL OR private_manifest IS NOT NULL)
        ORDER BY id LIMIT $2`,
      [after, BATCH]
    );
    for (const r of rows) checkpoints.write(r);
    if (rows.length < BATCH) break;
    after = rows[rows.length - 1].id as string;
  }
  files.push(checkpoints.entry(dir));

  const waived: ExportManifest["waived"] = [];
  for (const { waiver } of opts.waivers?.entries ?? []) {
    const sub = await waiverSubject(c, waiver.kind, waiver.id);
    if (sub === undefined) continue; // a waiver for a vanished subject is a status error, not an export one
    const f = new JsonlFile(
      path.join(dir, "waived", `${waiver.kind}__${safeName(waiver.id)}.jsonl`)
    );
    for (const [table, rows] of Object.entries(sub.rows))
      for (const row of rows) f.write({ table, row });
    const e = f.entry(dir);
    files.push(e);
    waived.push({ kind: waiver.kind, id: waiver.id, file: e.path });
  }

  const meta = (
    await c.query<{ db: string; v: string }>(
      "SELECT current_database() AS db, current_setting('server_version') AS v"
    )
  ).rows[0] as { db: string; v: string };
  const manifest: ExportManifest = {
    version: 1,
    database: meta.db,
    serverVersion: meta.v,
    exportedAt: new Date().toISOString(),
    counts: await liveLegacyCounts(c),
    files,
    waived,
  };
  fs.writeFileSync(path.join(dir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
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
