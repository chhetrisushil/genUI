import * as fs from "node:fs";
import { Pool } from "pg";
import {
  MIGRATION_ID,
  MigrationLockedError,
  type MigrationReport,
  migrateDashboards,
} from "./2026-09-23-dashboards-experience";
import { verifyDashboards } from "./dashboardsVerify";
import { nothingToMigrate } from "./dropState";
import { inSnapshot } from "./snapshot";

// The CLI's logic lives under app/ so `pnpm typecheck` covers it (scripts/ is outside the
// tsconfig include); scripts/migrate-dashboards.ts only calls this.
//   --dry-run [--database-url URL] [--report out.json]        writes nothing
//   --confirm-live [--database-url URL] [--report out.json]   the live run; refused without the flag
//   --verify [--database-url URL] [--report out.json]         READ-ONLY: every checkpoint without a version, with its
//                                                             reason; prints `convertedAll`; exit 0 only when true
// --database-url defaults to DATABASE_URL_LOOM. Resolves to the process exit code:
//   0 clean · 1 rows failed or rolled back / the run crashed / the lock connection was lost ·
//   2 refused before running (unknown or malformed args, unwritable report, lock held).
// Only the space-separated form is accepted: `--database-url=URL` is rejected, never ignored.

/** host:port/db only — never the user, password or query. Anything that is not a plain
 * postgres(ql):// URL with a host is not echoed at all (`new URL("user:pass@host/db")` parses
 * `user:` as the SCHEME and would leak the rest). */
export function redactTarget(url: string): string {
  try {
    const u = new URL(url);
    if ((u.protocol !== "postgres:" && u.protocol !== "postgresql:") || u.hostname === "")
      return "(not echoed)";
    return `${u.hostname}:${u.port === "" ? "5432" : u.port}${u.pathname}`;
  } catch {
    return "(not echoed)";
  }
}

const REPORT_FLUSH_MS = 2000;

export async function runMigrationCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log,
  migrate: typeof migrateDashboards = migrateDashboards
): Promise<number> {
  // Strict parse: every token must be a known flag or the value a value-flag consumes. A typo
  // (`--databse-url X`) or the `=` form must NEVER be ignored, or the run falls back to the env's
  // database.
  const valueFlags = new Set(["--database-url", "--report"]);
  const boolFlags = new Set(["--dry-run", "--confirm-live", "--verify"]);
  const flags = new Set<string>();
  const values = new Map<string, string>();
  // pnpm (10.x) forwards the literal `--` of `pnpm … migrate:dashboards -- --dry-run` to the script,
  // so ONE leading `--` is the documented invocation, not an argument; a `--` anywhere else is not.
  const start = argv[0] === "--" ? 1 : 0;
  for (let i = start; i < argv.length; i++) {
    const t = argv[i] as string;
    const eq = t.indexOf("=");
    const name = eq === -1 ? t : t.slice(0, eq);
    if (eq !== -1 && t.startsWith("--") && (valueFlags.has(name) || boolFlags.has(name))) {
      log(
        `${t.slice(0, eq + 1)}... is not accepted: write \`${name}${valueFlags.has(name) ? " VALUE" : ""}\` (e.g. --database-url URL, --report out.json)`
      );
      return 2;
    }
    if (boolFlags.has(t)) {
      flags.add(t);
    } else if (valueFlags.has(t)) {
      const v = argv[i + 1];
      if (v === undefined || v === "" || v.startsWith("--")) {
        log(`${t} needs a value`);
        return 2;
      }
      if (values.has(t)) {
        log(`${t} given twice`);
        return 2;
      }
      values.set(t, v);
      i += 1;
    } else {
      log(
        `unknown argument: ${t} (known: --dry-run, --confirm-live, --verify, --database-url URL, --report FILE)`
      );
      return 2;
    }
  }
  const dryRun = flags.has("--dry-run");
  const verify = flags.has("--verify");
  if (verify && (dryRun || flags.has("--confirm-live"))) {
    log(
      "--verify is read-only and stands alone: do not combine it with --dry-run or --confirm-live"
    );
    return 2;
  }
  if (dryRun && flags.has("--confirm-live")) {
    log("pass --dry-run or --confirm-live, not both");
    return 2;
  }
  if (!verify && !dryRun && !flags.has("--confirm-live")) {
    log(`${MIGRATION_ID}: pass --dry-run, or --confirm-live to write (or --verify)`);
    return 2;
  }
  const dbOpt = { value: values.get("--database-url") };
  const reportOpt = { value: values.get("--report") };
  const flagUrl = dbOpt.value;
  const url = flagUrl ?? env.DATABASE_URL_LOOM;
  if (url === undefined || url === "") {
    log("no --database-url and no DATABASE_URL_LOOM");
    return 2;
  }
  log(
    `${MIGRATION_ID} ${verify ? "VERIFY" : dryRun ? "DRY RUN" : "LIVE"} target: ${redactTarget(url)} (from ${flagUrl !== undefined ? "--database-url" : "DATABASE_URL_LOOM"})`
  );
  const out = reportOpt.value;
  if (out !== undefined) {
    // Before a live run starts: an unwritable report path must not be discovered afterwards.
    try {
      fs.closeSync(fs.openSync(out, "a"));
    } catch (e) {
      log(`--report ${out} is not writable: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
  }
  {
    // Nothing to convert after the drop (or on a baseline that never had the legacy model): say so, exit 0.
    const probe = new Pool({ connectionString: url, max: 1 });
    try {
      const msg = await nothingToMigrate(probe);
      if (msg !== undefined) {
        if (out !== undefined)
          fs.writeFileSync(out, JSON.stringify({ nothingToMigrate: true, message: msg }, null, 2));
        log(`${MIGRATION_ID}: ${msg}`);
        return 0;
      }
    } finally {
      await probe.end().catch(() => {});
    }
  }
  if (verify) {
    const pool = new Pool({ connectionString: url, max: 2 });
    try {
      const v = await inSnapshot(pool, verifyDashboards);
      if (out !== undefined) fs.writeFileSync(out, JSON.stringify(v, null, 2));
      log(
        `${MIGRATION_ID} VERIFY: recorded ${v.recorded}, checkpoints without a version ${v.unconverted.length}`
      );
      for (const u of v.unconverted) log(`  ${u.dashboardId}/${u.checkpointId}: ${u.reason}`);
      log(`convertedAll: ${v.convertedAll}`);
      return v.convertedAll ? 0 : 1;
    } catch (e) {
      log(`${MIGRATION_ID}: verify aborted: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    } finally {
      await pool.end();
    }
  }
  let latest: MigrationReport | undefined;
  let flushedAt = 0;
  const flush = (extra: Record<string, unknown> = {}) => {
    if (out === undefined || latest === undefined) return;
    // Atomic: a crash mid-write must not truncate the previous report.
    const tmp = `${out}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...latest, ...extra }, null, 2));
      fs.renameSync(tmp, out);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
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
      `\n${MIGRATION_ID} ${dryRun ? "DRY RUN" : "LIVE"}: scanned ${report.scanned}, ${dryRun ? `would convert ${report.wouldConvert}` : `converted ${report.converted}`}, skipped ${report.skipped}, failed ${report.failed} (not dual-writable ${report.notDualWritable}), rolled back ${report.rolledBack}${report.commitFailed > 0 ? ` (${report.commitFailed} dashboard(s) failed at COMMIT: they MAY have been rolled back; a re-run is idempotent)` : ""}, converted without a version parent ${report.parentUnconverted}`
    );
    for (const r of flagged) {
      const note =
        r.status === "not-dual-writable"
          ? " (NOT dual-writable — left legacy)"
          : r.status === "refused"
            ? " (NOT converted — left legacy)"
            : r.status === "failed"
              ? " (FAILED — dashboard rolled back; re-run converts it)"
              : r.status === "rolled-back"
                ? " (rolled-back — this dashboard may have been rolled back; a re-run is idempotent and converts whatever is still legacy)"
                : r.status === "not-attempted"
                  ? " (not-attempted — re-run converts it)"
                  : r.status === "skipped"
                    ? ` (skipped: ${r.skipReason})`
                    : r.parentUnconverted === true
                      ? " (converted WITHOUT a version parent — a re-run does not re-parent it)"
                      : "";
      log(
        `  ${r.dashboardId}/${r.checkpointId}${note}: ${r.findings.map((f) => `${f.code}: ${f.message}`).join("; ")}`
      );
    }
    return report.failed > 0 || report.rolledBack > 0 ? 1 : 0;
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
