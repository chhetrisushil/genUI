import * as fs from "node:fs";
import { Pool } from "pg";
import {
  MIGRATION_ID,
  MigrationLockedError,
  type MigrationReport,
  migrateDashboards,
} from "./2026-09-23-dashboards-experience";

// The CLI's logic lives under app/ so `pnpm typecheck` covers it (scripts/ is outside the
// tsconfig include); scripts/migrate-dashboards.ts only calls this.
//   --dry-run [--database-url URL] [--report out.json]        writes nothing
//   --confirm-live [--database-url URL] [--report out.json]   the live run; refused without the flag
// --database-url defaults to DATABASE_URL_LOOM. Resolves to the process exit code:
//   0 clean · 1 rows failed / the run crashed · 2 refused before running (bad args, unwritable
//   report, another run holds the lock).

/** host:port/db only — never the user or password. */
export function redactTarget(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port === "" ? "5432" : u.port}${u.pathname}`;
  } catch {
    return "(not a URL — not echoed)";
  }
}

const REPORT_FLUSH_MS = 2000;

export async function runMigrationCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log,
  migrate: typeof migrateDashboards = migrateDashboards
): Promise<number> {
  const flag = (name: string) => argv.includes(name);
  // A flag that takes a value must have one: a trailing `--database-url` must NOT fall back to
  // the env's database — that is how a run lands on the wrong target.
  const opt = (name: string): { value?: string } | { error: string } => {
    const i = argv.indexOf(name);
    if (i === -1) return {};
    const v = argv[i + 1];
    if (v === undefined || v === "" || v.startsWith("--"))
      return { error: `${name} needs a value` };
    return { value: v };
  };
  const dryRun = flag("--dry-run");
  if (!dryRun && !flag("--confirm-live")) {
    log(`${MIGRATION_ID}: pass --dry-run, or --confirm-live to write`);
    return 2;
  }
  const dbOpt = opt("--database-url");
  const reportOpt = opt("--report");
  for (const o of [dbOpt, reportOpt])
    if ("error" in o) {
      log(o.error);
      return 2;
    }
  const flagUrl = "value" in dbOpt ? dbOpt.value : undefined;
  const url = flagUrl ?? env.DATABASE_URL_LOOM;
  if (url === undefined || url === "") {
    log("no --database-url and no DATABASE_URL_LOOM");
    return 2;
  }
  log(
    `${MIGRATION_ID} ${dryRun ? "DRY RUN" : "LIVE"} target: ${redactTarget(url)} (from ${flagUrl !== undefined ? "--database-url" : "DATABASE_URL_LOOM"})`
  );
  const out = "value" in reportOpt ? reportOpt.value : undefined;
  if (out !== undefined) {
    // Before a live run starts: an unwritable report path must not be discovered afterwards.
    try {
      fs.closeSync(fs.openSync(out, "a"));
    } catch (e) {
      log(`--report ${out} is not writable: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
  }
  let latest: MigrationReport | undefined;
  let flushedAt = 0;
  const flush = (extra: Record<string, unknown> = {}) => {
    if (out === undefined || latest === undefined) return;
    fs.writeFileSync(out, JSON.stringify({ ...latest, ...extra }, null, 2));
    flushedAt = Date.now();
  };
  const pool = new Pool({ connectionString: url, max: 4 });
  try {
    const report = await migrate(pool, {
      dryRun,
      onProgress: (d, t) => process.stderr.write(`\r${d}/${t}`),
      // Progressive: a crash mid-run still leaves the report so far.
      onReport: (partial) => {
        latest = partial;
        if (Date.now() - flushedAt >= REPORT_FLUSH_MS) flush({ partial: true });
      },
    });
    latest = report;
    flush();
    const flagged = report.rows.filter((r) =>
      r.status !== "converted" && r.status !== "would-convert"
        ? true
        : r.findings.length > 0 || r.parentUnconverted === true
    );
    log(
      `\n${MIGRATION_ID} ${dryRun ? "DRY RUN" : "LIVE"}: scanned ${report.scanned}, ${dryRun ? `would convert ${report.wouldConvert}` : `converted ${report.converted}`}, skipped ${report.skipped}, failed ${report.failed} (not dual-writable ${report.notDualWritable}), rolled back ${report.rolledBack}, converted without a version parent ${report.parentUnconverted}`
    );
    for (const r of flagged) {
      const note =
        r.status === "not-dual-writable"
          ? " (NOT dual-writable — left legacy, same as the dashboard path)"
          : r.status === "refused"
            ? " (NOT converted — left legacy)"
            : r.status === "failed"
              ? " (FAILED — dashboard rolled back; re-run converts it)"
              : r.status === "rolled-back" || r.status === "not-attempted"
                ? ` (${r.status} — re-run converts it)`
                : r.status === "skipped"
                  ? ` (skipped: ${r.skipReason})`
                  : r.parentUnconverted === true
                    ? " (converted WITHOUT a version parent — a re-run does not re-parent it)"
                    : "";
      log(
        `  ${r.dashboardId}/${r.checkpointId}${note}: ${r.findings.map((f) => `${f.code}: ${f.message}`).join("; ")}`
      );
    }
    return report.failed > 0 ? 1 : 0;
  } catch (e) {
    if (e instanceof MigrationLockedError) {
      log(e.message);
      return 2;
    }
    flush({ partial: true, aborted: true, error: e instanceof Error ? e.message : String(e) });
    log(`${MIGRATION_ID}: run aborted: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    await pool.end();
  }
}
