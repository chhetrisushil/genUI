import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

// ── The pg_dump the live drop is gated on: VERIFIED, not merely attested ───────────────────────────
// The drop's only way back is a restore of this file, so the drop looks INSIDE it (`pg_restore -l`
// reads the table of contents without restoring anything) and refuses unless it is:
//   - non-empty, and a CUSTOM-format archive (`pg_dump -Fc`, magic `PGDMP`): a plain-SQL dump cannot be
//     inspected this way and cannot be restored selectively, so it is refused and the operator told why;
//   - a dump OF THIS DATABASE (the header's `dbname` equals `current_database()`);
//   - a dump that holds the table the drop deletes (a `TABLE DATA app blueprint_versions` entry);
//   - taken AFTER the export, proven by a NONCE, not by a clock: `--export` commits a random nonce as a
//     row of `app.drop_state` and records it in the manifest, and the dump must CONTAIN that row
//     (`pg_restore --data-only -n app -t drop_state -f -`). A dump taken before the export cannot hold a
//     value that did not exist yet. Nothing here reads a timestamp: the header's "Archive created at"
//     is the dumper's wall clock re-rendered in the READER's zone, so comparing it was wrong by up to
//     +-14 h whenever the dump came from another zone.

export class PgDumpError extends Error {
  constructor(readonly problems: string[]) {
    super(`pg_dump not acceptable: ${problems.join("; ")}`);
    this.name = "PgDumpError";
  }
}

const MAGIC = Buffer.from("PGDMP");

/** `pg_restore`: `$PGBIN/pg_restore`, then PATH, then the usual install directories. */
export function findPgTool(
  name: "pg_restore" | "pg_dump",
  env: NodeJS.ProcessEnv = process.env
): string {
  const dirs = [
    env.PGBIN,
    ...(env.PATH ?? "").split(path.delimiter),
    ...["17", "16", "15", "14"].flatMap((v) => [
      `/usr/lib/postgresql/${v}/bin`,
      `/Library/PostgreSQL/${v}/bin`,
      `/opt/homebrew/opt/postgresql@${v}/bin`,
    ]),
  ].filter((d): d is string => d !== undefined && d !== "");
  for (const d of dirs) {
    const f = path.join(d, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return f;
    } catch {
      // next
    }
  }
  return name;
}

export interface PgDumpFacts {
  dbname: string;
  /** The freshness nonce the dump holds (equal to the manifest's). */
  nonce: string;
}

/** Parse `pg_restore -l` output. Exported for the unit test. */
export function parseTocListing(listing: string): {
  dbname?: string;
  hasBlueprintVersionsData: boolean;
} {
  const dbname = /^;\s+dbname: (.*)$/m.exec(listing)?.[1]?.trim();
  return {
    ...(dbname !== undefined && { dbname }),
    hasBlueprintVersionsData: /^\d+; \d+ \d+ TABLE DATA app blueprint_versions\b/m.test(listing),
  };
}

/**
 * The `app.drop_state` rows in the plain-SQL `COPY` block `pg_restore --data-only -t drop_state -f -`
 * prints: `nonce`, `exported_at`, `manifest_sha256` (text COPY: tab-separated, `\N` is NULL). Exported
 * for the unit test.
 */
export function parseDropStateCopy(
  sql: string
): { nonce: string; manifestSha256: string | null }[] {
  const lines = sql.split("\n");
  const start = lines.findIndex((l) => /^COPY app\.drop_state \(/.test(l));
  if (start < 0) return [];
  const rows: { nonce: string; manifestSha256: string | null }[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i] as string;
    if (l === "\\.") break;
    const f = l.split("\t");
    if (f[0] !== undefined && f[0] !== "")
      rows.push({
        nonce: f[0],
        manifestSha256: f[2] === undefined || f[2] === "\\N" ? null : f[2],
      });
  }
  return rows;
}

/**
 * Throws `PgDumpError` listing every problem; resolves with what it read otherwise.
 * `database` is `current_database()`, `nonce` the manifest's freshness nonce.
 */
export function verifyPgDump(
  file: string,
  want: { database: string; nonce: string; manifestSha256: string }
): PgDumpFacts {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch (e) {
    throw new PgDumpError([`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`]);
  }
  if (size === 0)
    throw new PgDumpError([`${file} is empty (0 bytes): take the dump with \`pg_dump -Fc\``]);
  const head = Buffer.alloc(MAGIC.length);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (!head.equals(MAGIC))
    throw new PgDumpError([
      `${file} is not a custom-format archive (a plain-SQL dump cannot be inspected or selectively restored): take the dump with \`pg_dump -Fc\``,
    ]);
  const r = spawnSync(findPgTool("pg_restore"), ["-l", file], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error !== undefined)
    throw new PgDumpError([
      `pg_restore could not run (${r.error.message}); it is needed to read the dump`,
    ]);
  if (r.status !== 0)
    throw new PgDumpError([
      `pg_restore -l rejected ${file}: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? "failed"}`,
    ]);
  const toc = parseTocListing(r.stdout);
  const problems: string[] = [];
  if (toc.dbname === undefined) problems.push("the dump's header names no database");
  else if (toc.dbname !== want.database)
    problems.push(`the dump is of database "${toc.dbname}", this is "${want.database}"`);
  if (!toc.hasBlueprintVersionsData)
    problems.push(
      "the dump holds no `TABLE DATA app blueprint_versions` entry (not the data the drop deletes)"
    );
  // The nonce: the dump must hold the row `--export` committed (so it was taken after the export).
  const d = spawnSync(
    findPgTool("pg_restore"),
    ["--data-only", "--schema=app", "--table=drop_state", "-f", "-", file],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
  );
  if (d.error !== undefined || d.status !== 0)
    problems.push(
      `pg_restore could not read app.drop_state from the dump (${d.error?.message ?? (d.stderr || "failed").trim().split("\n")[0]})`
    );
  else {
    // The row must be the nonce AND bound to this manifest: `--export` commits the nonce first and
    // binds the manifest's sha256 only after the export is written, so a dump taken in between holds
    // the nonce with no binding - and may predate rows the export (and the live counts) contain.
    const rows = parseDropStateCopy(d.stdout);
    const mine = rows.filter((r) => r.nonce === want.nonce);
    if (mine.length === 0)
      problems.push(
        rows.length === 0 && !d.stdout.includes("COPY app.drop_state")
          ? "the dump does not hold this export's freshness nonce (no COPY data for app.drop_state): it was taken BEFORE the export, or with --inserts/--column-inserts (use plain `pg_dump -Fc`). Take the dump AFTER `--export`, right before the live run"
          : "the dump does not hold this export's freshness nonce (app.drop_state): it was taken BEFORE the export, or after a different export. Take the dump AFTER `--export`, right before the live run"
      );
    else if (!mine.some((r) => r.manifestSha256 === want.manifestSha256))
      problems.push(
        "the dump holds this export's nonce but not yet bound to its manifest: it was taken WHILE `--export` was still running. Take the dump AFTER `--export` has finished"
      );
  }
  if (problems.length > 0) throw new PgDumpError(problems);
  return { dbname: toc.dbname as string, nonce: want.nonce };
}
