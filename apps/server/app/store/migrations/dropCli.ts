import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Pool } from "pg";
import {
  DROP_SQL,
  DropLockedError,
  DropNotReadyError,
  DropOutcomeUnknownError,
  DropRefusedError,
  type DropReport,
  MIGRATION_ID,
  dropLegacy,
} from "./2026-10-drop-legacy";
import { redactTarget } from "./cli";
import {
  MANIFEST_NAME,
  ManifestError,
  assertExportDirUsable,
  bindNonceToManifest,
  exportLegacy,
  recordExportNonce,
  verifyManifest,
} from "./dropExport";
import { inSnapshot } from "./snapshot";
import { DEFAULT_ALLOWED_SIGNERS } from "./statusCli";
import {
  type LoadedWaivers,
  type SigningOptions,
  WaiverFileError,
  loadWaiverFile,
} from "./waivers";

// `migrate:drop-legacy` (6.3 X1): the IRREVERSIBLE drop of the pre-6.2 world.
//
//   (no mode flag) | --dry-run        runs EVERY step inside the transaction, then ROLLS BACK: writes nothing
//   --export DIR                      DIR/*.jsonl + DIR/MANIFEST.json (a new or empty directory). Read-only
//                                     except ONE write: the freshness nonce row in app.drop_state
//   --confirm-irreversible --export-manifest DIR/MANIFEST.json --pgdump-file FILE --pgdump-sha256 HEX
//                          --operator ID                  the live run: one transaction, COMMIT
// Options: [--waive-file FILE --operator ID [--allowed-signers FILE]]
//          [--database-url URL] [--report out.json]
//
// A live run refuses unless (1) the manifest verifies (every file's sha256, byte size and row count),
// names THIS database (name, cluster system_identifier and database oid), and every export file
// recomputed from the live rows INSIDE the locked transaction hashes the same (an UPDATE, not just an
// INSERT, is caught), (2) the `pg_dump -Fc` file hashes to the operator's `--pgdump-sha256` AND is
// VERIFIED by `pg_restore` (non-empty, custom format, a dump of this database, holding
// app.blueprint_versions AND the export's nonce row, i.e. taken after the export; this tool does not
// take the dump), and (3) `migrateStatus`
// says ready under the locks.
//
// Exit codes: 0 done (dry run: would drop; live: dropped; or already dropped, a no-op)
//             1 not ready / the run failed and rolled back / the schema and the record disagree /
//               the connection was lost during COMMIT (OUTCOME UNKNOWN: re-run migrate:status)
//             2 refused before any write (bad arguments, unusable export or attestation, a waiver
//               or signature that does not verify, another run holds the lock)

const SHA256 = /^[0-9a-f]{64}$/;

function sha256OfFile(file: string): string {
  const h = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

export function formatPlan(r: DropReport, log: (l: string) => void): void {
  log(`  database ${r.database ?? "?"} (PostgreSQL ${r.serverVersion ?? "?"})`);
  log(
    `  deletes: ${r.rowCounts.blueprint_versions} blueprint_versions row(s); legacy columns on ${r.rowCounts.checkpoints_with_legacy_columns} checkpoint(s)`
  );
  const kinds = Object.entries(r.archived);
  log(
    `  archives into app.legacy_archive before deleting: ${kinds.length === 0 ? "nothing" : kinds.map(([k, n]) => `${k} x${n}`).join(", ")}`
  );
  for (const w of r.appliedWaivers)
    log(`  waiver ${w.kind}:${w.id} signed by ${w.signedBy} (${w.contentSha256.slice(0, 12)}...)`);
  const del = Object.entries(r.deleted);
  if (del.length > 0) log(`  waived rows deleted: ${del.map(([t, n]) => `${t} x${n}`).join(", ")}`);
  if (r.recordedMigrations.length > 0)
    log(`  records as complete: ${r.recordedMigrations.join(", ")}`);
  log("  SQL:");
  for (const s of DROP_SQL) log(`    ${s};`);
  log(`  records ${MIGRATION_ID} in app.schema_migrations`);
}

export async function runDropCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log,
  /** Test seam: observes each step inside the transaction (the same hook `dropLegacy` takes). */
  hooks: { onStep?: Parameters<typeof dropLegacy>[1]["onStep"] } = {}
): Promise<number> {
  const valueFlags = new Set([
    "--database-url",
    "--report",
    "--export",
    "--export-manifest",
    "--pgdump-sha256",
    "--pgdump-file",
    "--waive-file",
    "--operator",
    "--allowed-signers",
  ]);
  const boolFlags = new Set(["--dry-run", "--confirm-irreversible"]);
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const start = argv[0] === "--" ? 1 : 0;
  for (let i = start; i < argv.length; i++) {
    const t = argv[i] as string;
    const eq = t.indexOf("=");
    const name = eq === -1 ? t : t.slice(0, eq);
    if (eq !== -1 && t.startsWith("--") && (valueFlags.has(name) || boolFlags.has(name))) {
      log(`${name}=... is not accepted: write \`${name}${valueFlags.has(name) ? " VALUE" : ""}\``);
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
        `unknown argument: ${t} (known: --dry-run, --export DIR, --confirm-irreversible, --export-manifest FILE, --pgdump-sha256 HEX, --pgdump-file FILE, --waive-file FILE, --operator ID, --allowed-signers FILE, --database-url URL, --report FILE)`
      );
      return 2;
    }
  }
  const exportDir = values.get("--export");
  const live = flags.has("--confirm-irreversible");
  if (live && flags.has("--dry-run")) {
    log("pass --dry-run or --confirm-irreversible, not both");
    return 2;
  }
  if (exportDir !== undefined && (live || flags.has("--dry-run"))) {
    log(
      "--export is read-only and stands alone: do not combine it with --dry-run or --confirm-irreversible"
    );
    return 2;
  }
  if (!live) {
    for (const f of ["--export-manifest", "--pgdump-sha256", "--pgdump-file"])
      if (values.has(f)) {
        log(`${f} belongs to --confirm-irreversible`);
        return 2;
      }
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
  const operator =
    values.get("--operator") ?? (env.GENUI_OPERATOR === "" ? undefined : env.GENUI_OPERATOR);
  let signing: SigningOptions | undefined;
  if (waivers !== undefined) {
    if (operator === undefined) {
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

  const out = values.get("--report");
  if (out !== undefined) {
    try {
      fs.closeSync(fs.openSync(out, "a"));
    } catch (e) {
      log(`--report ${out} is not writable: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
  }
  const mode = exportDir !== undefined ? "EXPORT" : live ? "LIVE (IRREVERSIBLE)" : "DRY RUN";
  log(
    `${MIGRATION_ID} ${mode} target: ${redactTarget(url)} (from ${flagUrl !== undefined ? "--database-url" : "DATABASE_URL_LOOM"})`
  );

  // ── --export: read-only ──
  if (exportDir !== undefined) {
    try {
      assertExportDirUsable(exportDir);
    } catch (e) {
      log(e instanceof Error ? e.message : String(e));
      return 2;
    }
    const pool = new Pool({ connectionString: url, max: 2 });
    try {
      // The export's ONE write, committed first: the freshness nonce the manifest records and the
      // pg_dump must contain (see dropExport.ts).
      const nonce = await recordExportNonce(pool);
      const m = await inSnapshot(pool, (c) =>
        exportLegacy(c, exportDir, { nonce, ...(waivers !== undefined && { waivers }) })
      );
      await bindNonceToManifest(
        pool,
        nonce,
        createHash("sha256")
          .update(fs.readFileSync(path.join(exportDir, MANIFEST_NAME)))
          .digest("hex")
      );
      for (const f of m.files)
        log(`  ${f.path}: ${f.rows} row(s), ${f.bytes} bytes, sha256 ${f.sha256}`);
      log(
        `exported ${m.counts.blueprint_versions} blueprint_versions and ${m.counts.checkpoints_with_legacy_columns} legacy checkpoint(s) from ${m.database} -> ${exportDir}/MANIFEST.json`
      );
      return 0;
    } catch (e) {
      log(`${MIGRATION_ID}: export aborted: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    } finally {
      await pool.end();
    }
  }

  // ── the live run's attestation, checked before a connection is opened ──
  let attestation: Parameters<typeof dropLegacy>[1]["attestation"];
  if (live) {
    const mpath = values.get("--export-manifest");
    const sha = values.get("--pgdump-sha256");
    const dumpFile = values.get("--pgdump-file");
    if (mpath === undefined || sha === undefined || dumpFile === undefined) {
      log(
        "--confirm-irreversible needs --export-manifest DIR/MANIFEST.json (from --export), --pgdump-file FILE (a `pg_dump -Fc` taken AFTER the export: it must contain the export's nonce) and --pgdump-sha256 HEX (its sha256)"
      );
      return 2;
    }
    if (operator === undefined) {
      log(
        "--confirm-irreversible needs --operator ID (or $GENUI_OPERATOR): the report records who ran it"
      );
      return 2;
    }
    if (!SHA256.test(sha)) {
      log("--pgdump-sha256 must be 64 lowercase hex characters");
      return 2;
    }
    try {
      const v = verifyManifest(mpath);
      attestation = {
        manifest: v.manifest,
        manifestSha256: v.manifestSha256,
        pgdumpSha256: sha,
        pgdumpFile: dumpFile,
      };
    } catch (e) {
      log(e instanceof ManifestError ? e.message : String(e));
      return 2;
    }
    let actual: string;
    try {
      actual = sha256OfFile(dumpFile);
    } catch (e) {
      log(`--pgdump-file ${dumpFile}: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
    if (actual !== sha) {
      log(`--pgdump-file ${dumpFile} hashes to ${actual}, not the attested ${sha}`);
      return 2;
    }
  }

  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    const report = await dropLegacy(pool, {
      dryRun: !live,
      ...(waivers !== undefined && { waivers }),
      ...(signing !== undefined && { signing }),
      ...(attestation !== undefined && { attestation }),
      ...(operator !== undefined && { operator }),
      ...(hooks.onStep !== undefined && { onStep: hooks.onStep }),
    });
    if (out !== undefined) fs.writeFileSync(out, JSON.stringify(report, null, 2));
    if (report.status === "already-dropped") {
      log(`${MIGRATION_ID}: already dropped (recorded in app.schema_migrations); nothing to do`);
      return 0;
    }
    formatPlan(report, log);
    if (report.status === "would-drop") {
      log(
        `${MIGRATION_ID} DRY RUN: everything above ran inside the transaction and was ROLLED BACK; nothing changed`
      );
      return 0;
    }
    log(
      `${MIGRATION_ID}: DROPPED and committed. The only way back is the pg_dump: restore it into a NEW database (never over this one) and deploy 6.2.`
    );
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const unknown = e instanceof DropOutcomeUnknownError;
    if (out !== undefined)
      fs.writeFileSync(
        out,
        JSON.stringify(
          unknown
            ? { aborted: true, error: msg, outcomeUnknown: true }
            : { aborted: true, error: msg, rolledBack: true },
          null,
          2
        )
      );
    if (unknown) {
      log(`${msg}`);
      log(
        `${MIGRATION_ID}: outcome unknown: re-run migrate:status (it reports the drop as already ran if the COMMIT landed); if it did not land, nothing changed. Do not re-run the drop until you know.`
      );
      return 1;
    }
    if (e instanceof DropLockedError || e instanceof DropRefusedError) {
      log(`${MIGRATION_ID}: REFUSED, rolled back, nothing changed: ${msg}`);
      return 2;
    }
    if (e instanceof DropNotReadyError) {
      log(`${MIGRATION_ID}: ${msg}`);
      log("rolled back, nothing changed");
      return 1;
    }
    log(`${MIGRATION_ID}: run aborted and rolled back, nothing changed: ${msg}`);
    return 1;
  } finally {
    await pool.end();
  }
}
