import * as fs from "node:fs";
import { Pool } from "pg";
import {
  type AuthoringMigrationReport,
  MIGRATION_ID,
  MigrationLockedError,
  migrateAuthoring,
  verifyAuthoring,
} from "./2026-10-authoring-experience";
import { redactTarget } from "./cli";
import { nothingToMigrate } from "./dropState";
import { inSnapshot } from "./snapshot";

// The authoring rehash CLI (A3). Logic lives under app/ so `pnpm typecheck` covers it.
//   (no mode)                       DRY RUN: writes nothing, prints the report (the default)
//   --dry-run                       the same, explicitly
//   --confirm-live                  the live run; the ONLY mode that writes
//   --verify                        scrub every migrated lineage on the new hashes, run the census,
//                                   print `convertedAll` (the precondition of the 6.3 drop)
//   --accept-param-loss             U4: convert a message with `params` by dropping them (audited)
//   --database-url URL, --report FILE
// Resolves to the process exit code:
//   0 clean ·
//   1 something needs a look and nothing was committed (a dry run's gate: quarantined lineage,
//     unconvertible version, shared-old-hash loser, replay mismatch; `--verify` not convertedAll),
//     or the run aborted / crashed ·
//   2 refused before running (bad args, unwritable report, lock held) ·
//   3 a LIVE run COMMITTED (recorded) but left lineages that need review (losers, replay mismatch).
// Only the space-separated form of a value flag is accepted: `--database-url=URL` is rejected.

const USAGE = [
  `${MIGRATION_ID} [--dry-run | --confirm-live | --verify] [--accept-param-loss] [--database-url URL] [--report FILE]`,
  "  --dry-run (default)  write nothing, print the report",
  "  --confirm-live       the live run; the only mode that writes",
  "  --verify             scrub the migrated lineages, print convertedAll",
  "exit codes:",
  "  0  clean",
  "  1  needs a look and nothing was committed (dry-run gate, quarantine, verify not convertedAll), or the run aborted",
  "  2  refused before running (bad args, unwritable report, lock held)",
  "  3  a LIVE run committed but left lineages that need review (shared-old-hash losers, replay mismatch)",
];

export async function runAuthoringMigrationCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    for (const l of USAGE) log(l);
    return 0;
  }
  const valueFlags = new Set(["--database-url", "--report"]);
  const boolFlags = new Set(["--dry-run", "--confirm-live", "--verify", "--accept-param-loss"]);
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const start = argv[0] === "--" ? 1 : 0;
  for (let i = start; i < argv.length; i++) {
    const t = argv[i] as string;
    const eq = t.indexOf("=");
    const name = eq === -1 ? t : t.slice(0, eq);
    if (eq !== -1 && t.startsWith("--") && (valueFlags.has(name) || boolFlags.has(name))) {
      log(
        `${t.slice(0, eq + 1)}... is not accepted: write \`${name}${valueFlags.has(name) ? " VALUE" : ""}\``
      );
      return 2;
    }
    if (boolFlags.has(t)) flags.add(t);
    else if (valueFlags.has(t)) {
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
        `unknown argument: ${t} (known: --dry-run, --confirm-live, --verify, --accept-param-loss, --database-url URL, --report FILE)`
      );
      return 2;
    }
  }
  const modes = ["--dry-run", "--confirm-live", "--verify"].filter((f) => flags.has(f));
  if (modes.length > 1) {
    log(`pass one of ${modes.join(", ")}, not several`);
    return 2;
  }
  const mode = modes[0] ?? "--dry-run";
  if (mode === "--verify" && flags.has("--accept-param-loss")) {
    log("--accept-param-loss has no meaning with --verify");
    return 2;
  }
  const flagUrl = values.get("--database-url");
  const url = flagUrl ?? env.DATABASE_URL_LOOM;
  if (url === undefined || url === "") {
    log("no --database-url and no DATABASE_URL_LOOM");
    return 2;
  }
  log(
    `${MIGRATION_ID} ${mode === "--confirm-live" ? "LIVE" : mode === "--verify" ? "VERIFY" : "DRY RUN"} target: ${redactTarget(url)} (from ${flagUrl !== undefined ? "--database-url" : "DATABASE_URL_LOOM"})`
  );
  const out = values.get("--report");
  if (out !== undefined) {
    try {
      fs.closeSync(fs.openSync(out, "a"));
    } catch (e) {
      log(`--report ${out} is not writable: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
  }
  const write = (doc: unknown): void => {
    if (out === undefined) return;
    const tmp = `${out}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
      fs.renameSync(tmp, out);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  };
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
  const pool = new Pool({ connectionString: url, max: 4 });
  try {
    if (mode === "--verify") {
      const v = await inSnapshot(pool, verifyAuthoring);
      write(v);
      log(
        `${MIGRATION_ID} VERIFY: recorded ${v.recorded}, legacy versions ${v.legacyVersions}, unmapped ${v.unmapped.length}, legacy pointers ${v.legacyPointers}, lineages replayed ${v.lineagesChecked}, replay mismatches ${v.replayMismatches.length}, unproven versions holding an approval or promotion ${v.unprovenWithAuthority.length}`
      );
      log(`convertedAll: ${v.convertedAll}`);
      return v.convertedAll ? 0 : 1;
    }
    let latest: AuthoringMigrationReport | undefined;
    const report = await migrateAuthoring(pool, {
      dryRun: mode !== "--confirm-live",
      acceptParamLoss: flags.has("--accept-param-loss"),
      onProgress: (d, t) => process.stderr.write(`\r${d}/${t}`),
      onReport: (p) => {
        latest = p;
      },
    });
    latest = report;
    write(report);
    log(summaryLine(report));
    if (report.sharedOldHashLosers.length > 0) {
      log(
        `\n!!! SHARED-OLD-HASH LOSER LINEAGES (${report.sharedOldHashLosers.length}): each reached a version another lineage OWNS (the same old hash made twice).`
      );
      log(
        "!!! Its head carries the OTHER lineage's experienceId, it does not replay, NO authority is carried for it, and it keeps `--verify` at convertedAll=false (it blocks the 6.3 drop) until an operator resolves it."
      );
      for (const k of report.sharedOldHashLosers)
        log(`!!!   lineage ${k.lineage} reaches ${k.version} owned by ${k.owner}`);
      log("");
    }
    if (report.crossOwnerEdges.length > 0) {
      log(
        `\n!!! CROSS-OWNER HISTORY EDGES (${report.crossOwnerEdges.length}): a lineage whose genesis or forked_from version is filed under ANOTHER OWNER's lineage (the old unchecked fork/rebase).`
      );
      log(
        "!!! The served store never walks across that boundary: the borrower cannot read the foreign part of its history. Nothing is repaired here; decide per lineage."
      );
      for (const e of report.crossOwnerEdges)
        log(
          `!!!   lineage ${e.lineage} (owner ${e.lineageOwner}) ${e.edge} ${e.version} is filed under ${e.versionLineage} (owner ${e.versionOwner})`
        );
      log("");
    }
    if (report.approvals.needsReapprovalIds.length > 0) {
      log(
        `\nNEEDS RE-APPROVAL UNDER THE TWO-PERSON RULE (${report.approvals.needsReapprovalIds.length}): carried approvals with no \`approve\` vote from a listed approver other than their creator.`
      );
      log(
        "They stay `approved` (history is kept), but promote and rollback refuse them (422) while GENUI_ALLOW_SELF_APPROVAL is off. Ask a second person to approve the version again."
      );
      for (const id of report.approvals.needsReapprovalIds)
        log(`  needs re-approval: approval ${id}`);
      log("");
    }
    for (const l of report.lineageDetails.filter((x) => x.status === "quarantined"))
      log(`  QUARANTINED lineage ${l.id} (left legacy): ${l.reasons.join("; ")}`);
    for (const l of report.lineageDetails.filter((x) => x.replay === "mismatch"))
      log(
        `  replay mismatch, no authority carried, lineage ${l.id}: ${l.replayReasons.join("; ")}`
      );
    for (const v of report.unconvertible)
      log(`  UNCONVERTIBLE ${v.oldHash} (lineage ${v.lineage}): ${v.reasons.join("; ")}`);
    for (const v of report.unproven)
      log(`  unproven ${v.oldHash} -> ${v.newHash}: ${v.reasons.join("; ")}`);
    for (const k of report.collisions)
      log(
        `  COLLISION ${k.newHash} <- ${k.oldHashes.join(", ")}: approvals ${k.decision}${k.reason ? ` (${k.reason})` : ""}`
      );
    void latest;
    const needsALook =
      report.lineages.quarantined > 0 ||
      report.versions.unconvertible > 0 ||
      report.sharedOldHashLosers.length > 0 ||
      report.crossOwnerEdges.length > 0 ||
      report.lineages.replayMismatch > 0;
    if (!needsALook) return 0;
    return !report.dryRun && report.recorded ? 3 : 1;
  } catch (e) {
    if (e instanceof MigrationLockedError) {
      log(e.message);
      return 2;
    }
    log(`${MIGRATION_ID}: run aborted: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    await pool.end();
  }
}

function summaryLine(r: AuthoringMigrationReport): string {
  const v = r.versions;
  return `\n${MIGRATION_ID} ${r.dryRun ? "DRY RUN (nothing written)" : "LIVE"}${r.noop ? " — nothing to do" : ""}: versions ${v.scanned} (already ${v.alreadyConverted}, ${r.dryRun ? `would convert ${v.wouldConvert}` : `converted ${v.converted}`}, unconvertible ${v.unconvertible}, proven ${v.proven}, unproven ${v.unproven}); lineages: legacy ${r.lineages.legacy}, ${r.dryRun ? "would migrate" : "migrated"} ${r.lineages.migrated}, quarantined ${r.lineages.quarantined}, replay mismatch ${r.lineages.replayMismatch}, new-world skipped ${r.lineages.newWorldSkipped}; approvals ${r.approvals.total} (carried ${r.approvals.carried}, not carried ${r.approvals.notCarried}, pending superseded ${r.approvals.pendingSuperseded}); promotions ${r.promotions.total} (carried ${r.promotions.carried}, not carried ${r.promotions.notCarried}); needs re-approval ${r.approvals.needsReapproval}; collisions ${r.collisions.length}; shared-old-hash losers ${r.sharedOldHashLosers.length}; cross-owner edges ${r.crossOwnerEdges.length}; re-keyed order keys ${r.orderKeys.rekeyed}; recorded ${r.recorded}`;
}
