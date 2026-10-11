import * as fs from "node:fs";
import * as path from "node:path";
import { Pool } from "pg";
import { redactTarget } from "./cli";
import { inSnapshot } from "./snapshot";
import { migrateStatus } from "./status";
import {
  type LoadedWaivers,
  type SigningOptions,
  WaiverFileError,
  loadWaiverFile,
} from "./waivers";

/** The committed approver keys (ships with NO keys: an operator adds one by PR). */
export const DEFAULT_ALLOWED_SIGNERS = path.resolve(
  __dirname,
  "../../../../..",
  "ops/waiver-allowed-signers"
);

// `migrate:status` - READ-ONLY. Prints both migrations' state, every blocker (class, subject,
// detail, how to waive it) and `readyToDrop`.
//   [--waive-file waivers.json --operator ID [--allowed-signers FILE]]
//   [--database-url URL] [--report out.json] [--report-dir DIR]
// The whole report is ONE snapshot: `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` (Postgres
// refuses any write). A waiver counts only if its approver's SSH signature verifies against the
// committed allowed_signers AND the signer is not `--operator` (or $GENUI_OPERATOR), the person
// running the drop. `--report-dir` writes each waivable subject's canonical JSON (what the approver
// reads and signs) as `<kind>__<id>.subject.json`.
// Exit codes: 0 readyToDrop · 1 not ready (or the run crashed) · 2 refused (bad args, unreadable or
// invalid waiver file, a stale or void waiver, unwritable report).

export async function runStatusCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log
): Promise<number> {
  const valueFlags = new Set([
    "--database-url",
    "--report",
    "--report-dir",
    "--waive-file",
    "--operator",
    "--allowed-signers",
  ]);
  const values = new Map<string, string>();
  const start = argv[0] === "--" ? 1 : 0;
  for (let i = start; i < argv.length; i++) {
    const t = argv[i] as string;
    if (!valueFlags.has(t)) {
      log(
        `unknown argument: ${t} (known: --waive-file FILE, --operator ID, --allowed-signers FILE, --database-url URL, --report FILE, --report-dir DIR)`
      );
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
  const operator = values.get("--operator") ?? env.GENUI_OPERATOR;
  let signing: SigningOptions | undefined;
  if (waivers !== undefined) {
    if (operator === undefined || operator === "") {
      log(
        "--waive-file needs --operator ID (or $GENUI_OPERATOR): a waiver signed by the operator is refused"
      );
      return 2;
    }
    signing = {
      allowedSigners: values.get("--allowed-signers") ?? DEFAULT_ALLOWED_SIGNERS,
      operator,
    };
  }
  const reportDir = values.get("--report-dir");
  if (reportDir !== undefined) {
    try {
      fs.mkdirSync(reportDir, { recursive: true });
    } catch (e) {
      log(
        `--report-dir ${reportDir} is not writable: ${e instanceof Error ? e.message : String(e)}`
      );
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
    const s = await inSnapshot(pool, (c) =>
      migrateStatus(c, {
        ...(waivers !== undefined && { waivers }),
        ...(signing !== undefined && { signing }),
        emitSubjects: reportDir !== undefined,
      })
    );
    if (reportDir !== undefined)
      for (const b of s.blockers)
        if (b.waiver?.subjectJson !== undefined) {
          const f = path.join(
            reportDir,
            `${b.waiver.kind}__${b.waiver.id.replace(/[^A-Za-z0-9._-]/g, "_")}.subject.json`
          );
          fs.writeFileSync(f, b.waiver.subjectJson);
          log(`  subject for ${b.waiver.kind}:${b.waiver.id} -> ${f}`);
        }
    if (out !== undefined) {
      // The subjects are on disk under --report-dir; the report keeps only their digests.
      const slim = {
        ...s,
        blockers: s.blockers.map((b) =>
          b.waiver === undefined ? b : { ...b, waiver: { ...b.waiver, subjectJson: undefined } }
        ),
      };
      fs.writeFileSync(out, JSON.stringify(slim, null, 2));
    }
    if (s.fresh === true)
      log(
        "this database is a fresh baseline (it never had the legacy world): nothing to convert, archive or drop"
      );
    if (s.dropped === true)
      log(
        "the legacy drop already ran (2026-10-drop-legacy is recorded): nothing is left to check"
      );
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
    log(
      `X1 will archive ${s.archivePlan.totalArchiveRows} row(s) into app.legacy_archive before deleting: ${s.archivePlan.classes.map((x) => `${x.class} x${x.archiveRows} (${x.sourceRows} source row(s))`).join(", ")}`
    );
    for (const u of s.archivePlan.unprovenVersions)
      log(`  [ARCHIVE] unproven version ${u.oldHash} (lineage ${u.lineage}, now ${u.newHash})`);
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
