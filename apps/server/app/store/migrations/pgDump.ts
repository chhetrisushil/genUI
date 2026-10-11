import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

// ── The pg_dump the live drop is gated on: VERIFIED, not merely attested ───────────────────────────
// The drop's only way back is a restore of this file, so the drop looks INSIDE it (`pg_restore -l`
// reads the table of contents without restoring anything) and refuses unless it is:
//   - non-empty, and a CUSTOM-format archive (`pg_dump -Fc`, magic `PGDMP`): a plain-SQL dump cannot be
//     inspected this way and cannot be restored selectively, so it is refused and the operator told why;
//   - a dump OF THIS DATABASE (the header's `dbname` equals `current_database()`);
//   - taken AFTER the export (the header's "Archive created at" is not before the manifest's
//     `exportedAt`), so a dump from before the last write the export captured is refused;
//   - a dump that holds the table the drop deletes (a `TABLE DATA app blueprint_versions` entry).
// "Archive created at" has one-second resolution and is printed in the timezone of the machine that
// ran pg_dump with no offset, so it is read in THIS process's timezone (take the dump on the machine
// that runs the drop) and compared at whole seconds.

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
  /** The header's timestamp, read as local time, whole seconds since the epoch. */
  createdAtSec: number;
}

/** Parse `pg_restore -l` output. Exported for the unit test. */
export function parseTocListing(listing: string): {
  dbname?: string;
  createdAtSec?: number;
  hasBlueprintVersionsData: boolean;
} {
  const created = /^; Archive created at (\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)/m.exec(listing);
  const dbname = /^;\s+dbname: (.*)$/m.exec(listing)?.[1]?.trim();
  return {
    ...(dbname !== undefined && { dbname }),
    ...(created !== null && {
      createdAtSec: Math.floor(
        new Date(
          Number(created[1]),
          Number(created[2]) - 1,
          Number(created[3]),
          Number(created[4]),
          Number(created[5]),
          Number(created[6])
        ).getTime() / 1000
      ),
    }),
    hasBlueprintVersionsData: /^\d+; \d+ \d+ TABLE DATA app blueprint_versions\b/m.test(listing),
  };
}

/**
 * Throws `PgDumpError` listing every problem; resolves with what it read otherwise.
 * `database` is `current_database()`, `exportedAt` the manifest's ISO time.
 */
export function verifyPgDump(
  file: string,
  want: { database: string; exportedAt: string }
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
  const exportedSec = Math.floor(Date.parse(want.exportedAt) / 1000);
  if (toc.createdAtSec === undefined) problems.push("the dump's header has no creation time");
  else if (Number.isNaN(exportedSec) || toc.createdAtSec < exportedSec)
    problems.push(
      `the dump (${new Date((toc.createdAtSec ?? 0) * 1000).toISOString()}) is older than the export (${want.exportedAt}): take the dump AFTER the export, right before the live run`
    );
  if (!toc.hasBlueprintVersionsData)
    problems.push(
      "the dump holds no `TABLE DATA app blueprint_versions` entry (not the data the drop deletes)"
    );
  if (problems.length > 0) throw new PgDumpError(problems);
  return { dbname: toc.dbname as string, createdAtSec: toc.createdAtSec as number };
}
