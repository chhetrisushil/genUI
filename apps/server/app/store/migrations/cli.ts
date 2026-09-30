import * as fs from "node:fs";
import { Pool } from "pg";
import { MIGRATION_ID, migrateDashboards } from "./2026-09-23-dashboards-experience";

// The CLI's logic lives under app/ so `pnpm typecheck` covers it (scripts/ is outside the
// tsconfig include); scripts/migrate-dashboards.ts only calls this.
//   --dry-run [--database-url URL] [--report out.json]        writes nothing
//   --confirm-live [--database-url URL] [--report out.json]   the live run; refused without the flag
// --database-url defaults to DATABASE_URL_LOOM. Resolves to the process exit code.
export async function runMigrationCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log
): Promise<number> {
  const flag = (name: string) => argv.includes(name);
  const opt = (name: string) => {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
  };
  const dryRun = flag("--dry-run");
  if (!dryRun && !flag("--confirm-live")) {
    log(`${MIGRATION_ID}: pass --dry-run, or --confirm-live to write`);
    return 2;
  }
  const url = opt("--database-url") ?? env.DATABASE_URL_LOOM;
  if (url === undefined) {
    log("no --database-url and no DATABASE_URL_LOOM");
    return 2;
  }
  const pool = new Pool({ connectionString: url, max: 4 });
  try {
    const report = await migrateDashboards(pool, {
      dryRun,
      onProgress: (d, t) => process.stderr.write(`\r${d}/${t}`),
    });
    const out = opt("--report");
    if (out !== undefined) fs.writeFileSync(out, JSON.stringify(report, null, 2));
    // `dependency-not-projected` never lands in a row's own `findings` (it is the REVERSE check,
    // run beside the forward conversion) — a not-dual-writable row is flagged even when it
    // otherwise converted clean.
    const withFindings = report.rows.filter(
      (r) => r.findings.length > 0 || r.dualWritable === false
    );
    const wouldConvert = report.scanned - report.failed;
    log(
      `\n${MIGRATION_ID} ${dryRun ? "DRY RUN" : "LIVE"}: scanned ${report.scanned}, ${dryRun ? `would convert ${wouldConvert}` : `converted ${report.converted}`}, failed ${report.failed}, not dual-writable ${report.notDualWritable}, rows with findings ${withFindings.length}`
    );
    for (const r of withFindings)
      log(
        `  ${r.dashboardId}/${r.checkpointId}${r.versionHash === undefined ? " (NOT converted)" : ""}${r.dualWritable === false ? " (NOT dual-writable — see D5/README)" : ""}: ${r.findings.map((f) => `${f.code}: ${f.message}`).join("; ")}`
      );
    return report.failed > 0 ? 1 : 0;
  } finally {
    await pool.end();
  }
}
