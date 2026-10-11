import * as fs from "node:fs";
import { Pool } from "pg";
import { redactTarget } from "./cli";
import { migrateStatus } from "./status";
import { type LoadedWaivers, WaiverFileError, loadWaiverFile } from "./waivers";

// `migrate:status` - READ-ONLY. Prints both migrations' state, every blocker (class, subject,
// detail, how to waive it) and `readyToDrop`.
//   [--waive-file waivers.json] [--database-url URL] [--report out.json]
// Exit codes: 0 readyToDrop · 1 not ready (or the run crashed) · 2 refused (bad args, unreadable or
// invalid waiver file, a stale or void waiver, unwritable report).

export async function runStatusCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log
): Promise<number> {
  const valueFlags = new Set(["--database-url", "--report", "--waive-file"]);
  const values = new Map<string, string>();
  const start = argv[0] === "--" ? 1 : 0;
  for (let i = start; i < argv.length; i++) {
    const t = argv[i] as string;
    if (!valueFlags.has(t)) {
      log(`unknown argument: ${t} (known: --waive-file FILE, --database-url URL, --report FILE)`);
      return 2;
    }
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
  }
  const flagUrl = values.get("--database-url");
  const url = flagUrl ?? env.DATABASE_URL_LOOM;
  if (url === undefined || url === "") {
    log("no --database-url and no DATABASE_URL_LOOM");
    return 2;
  }
  let waivers: LoadedWaivers | undefined;
  const wf = values.get("--waive-file");
  if (wf !== undefined) {
    try {
      waivers = loadWaiverFile(wf);
    } catch (e) {
      log(e instanceof WaiverFileError ? e.message : String(e));
      return 2;
    }
  }
  const out = values.get("--report");
  if (out !== undefined) {
    try {
      fs.closeSync(fs.openSync(out, "a"));
    } catch (e) {
      log(`--report ${out} is not writable: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
  }
  log(`migrate:status target: ${redactTarget(url)} (read-only)`);
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    const s = await migrateStatus(pool, waivers === undefined ? {} : { waivers });
    if (out !== undefined) fs.writeFileSync(out, JSON.stringify(s, null, 2));
    log(`dashboards: recorded ${s.dashboards.recorded}, convertedAll ${s.dashboards.convertedAll}`);
    log(`authoring:  recorded ${s.authoring.recorded}, convertedAll ${s.authoring.convertedAll}`);
    const classes = new Map<string, number>();
    for (const b of s.blockers) classes.set(b.class, (classes.get(b.class) ?? 0) + 1);
    log(
      `blockers: ${s.blockers.length} (${s.blockers.filter((b) => b.waived).length} waived)${classes.size > 0 ? ` - ${[...classes].map(([c, n]) => `${c} x${n}`).join(", ")}` : ""}`
    );
    for (const b of s.blockers)
      log(
        `  [${b.waived ? "WAIVED" : "BLOCKER"}] ${b.class} ${b.subject}: ${b.detail}${b.waiver !== undefined && !b.waived ? `\n      waive with: kind=${b.waiver.kind} id=${b.waiver.id} contentSha256=${b.waiver.contentSha256}` : ""}`
      );
    for (const e of s.waiverErrors) log(`  WAIVER ERROR: ${e}`);
    log(`readyToDrop: ${s.readyToDrop}`);
    if (s.waiverErrors.length > 0) return 2;
    return s.readyToDrop ? 0 : 1;
  } catch (e) {
    log(`migrate:status aborted: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    await pool.end();
  }
}
