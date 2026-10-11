import type { Finding } from "@loom-ui/core";
import type { Pool, PoolClient } from "pg";
import { loadUserComponentsIntoRegistry } from "../../services/userComponents";
import {
  LEGACY_ROW_COLUMNS,
  type LegacyRow,
  convertLegacyRow,
  intentFor,
  persistConversion,
} from "./legacy/legacyConversion";
import { judgeConversion } from "./legacy/legacyIdentity";

// ── Every legacy checkpoint → a sealed Experience (spec §3.8) ────────────────
// Versioned (MIGRATION_ID in app.schema_migrations), idempotent (only `version_hash IS NULL`
// rows are read or written), ONE TRANSACTION PER DASHBOARD (blobs included: they are written
// through that dashboard's client), so a lock is held for one dashboard's rows, never for a
// batch — well under the server's statement_timeout while the app keeps serving.
//
// This is the ONLY conversion of a legacy row: the dashboard path no longer converts lazily
// (6.3 D1b deleted `ensureExperience`), so the per-row rules below are this migration's own:
//   - `convertLegacyRow` + `persistConversion`; intent from the generate prompt, else
//     THE ROW'S OWN title (not the dashboard's first row's);
//   - 6.3: the REVERSE check is lifted (`judgeConversion`): a row the legacy columns cannot carry
//     back converts when its reverse finding is on the liftable list AND content identity is
//     proven; any other blocking reverse finding leaves it legacy as `refused`;
//   - each child is parented on the hash its parent row ALREADY has (never a re-derived version).
// The old columns (`public_layout`, `private_manifest`) are NOT dropped here.
//
// Failure classes:
//   REFUSAL (schema-unpinned, reverse-blocked): the row stays legacy; the dashboard's later rows
//     still convert, WITHOUT that parent (`parentUnconverted: true`). A re-run does NOT re-parent
//     them: their versions are already written.
//   THROWN (transient: convert-threw, deadlock, timeout, FK race): the WHOLE dashboard rolls
//     back, so a re-run converts it in order with the right chain.

export const MIGRATION_ID = "2026-09-23-dashboards-experience";
/** Dashboards fetched per keyset page (memory bound: one page of ids, then one dashboard at a time). */
const DEFAULT_PAGE = 50;
/** `pg_try_advisory_lock` key: one migration run at a time, per database. */
export const MIGRATION_LOCK_KEY = 7302309231;

export class MigrationLockedError extends Error {
  constructor() {
    super(`${MIGRATION_ID}: another run holds the migration advisory lock; only one run at a time`);
    this.name = "MigrationLockedError";
  }
}

export class MigrationLockLostError extends Error {
  constructor(cause: string) {
    super(
      `${MIGRATION_ID}: the advisory-lock connection was lost (${cause}); the run was aborted with a partial report, so two runs can never overlap. Already-committed dashboards stay converted; a re-run is idempotent.`
    );
    this.name = "MigrationLockLostError";
  }
}

export type RowStatus =
  | "converted" // live: re-pointed at `versionHash`
  | "would-convert" // dry run: what a live run would write
  | "skipped" // converted by someone else meanwhile (a concurrent run; `versionHash` = what it points at), or the row/dashboard was deleted
  | "refused" // the converter refuses the row; stays legacy
  | "not-dual-writable" // OLD REPORTS ONLY (6.1/6.2 runs): never produced since 6.3 V1 lifted the reverse check
  | "failed" // a thrown (transient) error; the whole dashboard rolled back
  | "rolled-back" // converted, then lost to a later row's failure (or a failed COMMIT, which MAY have been rolled back) in the same dashboard
  | "not-attempted"; // after a thrown failure in the same dashboard

export interface RowReport {
  checkpointId: string;
  dashboardId: string;
  status: RowStatus;
  /** Set for converted / would-convert / skipped(concurrent): the version the row has or would have. */
  versionHash?: string;
  /** Forward findings, plus (for `not-dual-writable`) the blocking reverse findings. */
  findings: Finding[];
  /** `status === "converted"`. */
  converted: boolean;
  /** The row's parent checkpoint has no version: the row converted (or would) WITHOUT a version parent, and a re-run does not re-parent it. */
  parentUnconverted?: true;
  skipReason?: "concurrent" | "deleted";
}
export interface MigrationReport {
  id: typeof MIGRATION_ID;
  dryRun: boolean;
  /** Legacy rows read (summed per dashboard as it is processed). */
  scanned: number;
  converted: number;
  wouldConvert: number;
  /** Converted concurrently (another run), or deleted mid-run. */
  skipped: number;
  /** Rows left legacy that need a look: refused + not-dual-writable + thrown. The CLI exits 1 while > 0. */
  failed: number;
  /** Subset of `failed`: converts forward but is not reverse-projectable. */
  notDualWritable: number;
  /** Rows rolled back by a thrown failure elsewhere in their dashboard, or by a failed COMMIT (a re-run converts them). The CLI exits 1 while > 0. */
  rolledBack: number;
  /** Dashboards whose COMMIT failed (counted in `failed` too). The outcome is ambiguous if the connection died during COMMIT: the dashboard MAY have been rolled back. */
  commitFailed: number;
  /** Rows converted without a version parent because the parent row is legacy. */
  parentUnconverted: number;
  rows: RowReport[];
  startedAt: string;
  finishedAt: string;
}

function tally(report: MigrationReport, rows: readonly RowReport[], commitFailed: boolean): void {
  if (commitFailed) {
    report.failed += 1;
    report.commitFailed += 1;
  }
  for (const r of rows) {
    if (r.status === "converted") report.converted += 1;
    else if (r.status === "would-convert") report.wouldConvert += 1;
    else if (r.status === "skipped") report.skipped += 1;
    else if (r.status === "rolled-back") report.rolledBack += 1;
    else if (r.status === "not-dual-writable") {
      report.failed += 1;
      report.notDualWritable += 1;
    } else if (r.status === "refused" || r.status === "failed") report.failed += 1;
    if (r.parentUnconverted === true) report.parentUnconverted += 1;
  }
}

const threw = (e: unknown): Finding => ({
  code: "convert-threw",
  severity: "error",
  message: e instanceof Error ? e.message : String(e),
});

/** ROLLBACK that never masks the error being handled; reports whether the connection is still usable. */
async function rollbackQuietly(client: PoolClient): Promise<boolean> {
  try {
    await client.query("ROLLBACK");
    return true;
  } catch {
    return false;
  }
}

/** One dashboard, one transaction. Returns its rows' final reports (already reflecting a rollback). */
async function migrateDashboard(
  pool: Pool,
  dashboardId: string,
  dryRun: boolean,
  onRow: () => void
): Promise<{ scanned: number; rows: RowReport[]; commitFailed: boolean }> {
  const client = await pool.connect();
  let broken: Error | undefined;
  let commitFailed = false;
  try {
    await client.query("BEGIN");
    // Read at the point of processing (short staleness window): this dashboard's unconverted rows,
    // the hashes of its already-converted checkpoints (a parent is read, never re-derived), and
    // its generate prompt (even when the generate checkpoint itself is already converted; since
    // the privacy rulings the prompt is `editor_label`, a pre-ruling row has only `label`).
    const { rows } = await client.query<LegacyRow>(
      `SELECT ${LEGACY_ROW_COLUMNS} FROM app.checkpoints c JOIN app.dashboards d ON d.id = c.dashboard_id WHERE c.dashboard_id = $1 AND c.version_hash IS NULL ORDER BY c.seq`,
      [dashboardId]
    );
    const known = await client.query<{ id: string; version_hash: string }>(
      "SELECT id, version_hash FROM app.checkpoints WHERE dashboard_id = $1 AND version_hash IS NOT NULL",
      [dashboardId]
    );
    const hashes = new Map(known.rows.map((r) => [r.id, r.version_hash]));
    const gen = await client.query<{ label: string }>(
      "SELECT coalesce(editor_label, label) AS label FROM app.checkpoints WHERE dashboard_id = $1 AND kind = 'generate' ORDER BY seq LIMIT 1",
      [dashboardId]
    );
    const generateLabel = gen.rows[0]?.label;

    const out: RowReport[] = [];
    const mk = (row: LegacyRow, status: RowStatus, extra: Partial<RowReport> = {}): RowReport => ({
      checkpointId: row.id,
      dashboardId,
      status,
      converted: status === "converted",
      findings: [],
      ...extra,
    });
    let abort: "thrown" | "deleted" | undefined;
    for (const row of rows) {
      if (abort !== undefined) {
        out.push(
          abort === "deleted"
            ? mk(row, "skipped", { skipReason: "deleted" })
            : mk(row, "not-attempted")
        );
        onRow();
        continue;
      }
      // A savepoint per row: a SQL error in one row's persist must not poison the transaction
      // before we decide what to do with it.
      await client.query("SAVEPOINT row");
      try {
        // The generate prompt, else THIS ROW's own title.
        const intent = intentFor(generateLabel, row.public_layout.title);
        const parent =
          row.parent_checkpoint_id !== null ? hashes.get(row.parent_checkpoint_id) : undefined;
        const noParent = row.parent_checkpoint_id !== null && parent === undefined;
        const c = convertLegacyRow(row, intent, parent);
        if (!c.ok) {
          out.push(mk(row, "refused", { findings: c.findings }));
        } else {
          // 6.3 (V1): the reverse projection no longer gates a conversion - the legacy columns are
          // being dropped, so "can the columns carry it back" is moot. What replaces it is a
          // CONTENT-IDENTITY proof (`judgeConversion`): a reverse finding is lifted only when its
          // code is on the explicit liftable list AND the Experience is proven identical to the
          // row; anything else stays legacy as `refused`, named, never converted by guess.
          const verdict = judgeConversion(row, c);
          if (verdict.kind === "refuse") {
            out.push(mk(row, "refused", { findings: verdict.findings }));
          } else if (dryRun) {
            hashes.set(row.id, c.experience.versionHash);
            out.push(
              mk(row, "would-convert", {
                versionHash: c.experience.versionHash,
                findings: [...c.findings, ...verdict.lifted],
                ...(noParent && { parentUnconverted: true as const }),
              })
            );
          } else if (await persistConversion(client, row, c)) {
            hashes.set(row.id, c.experience.versionHash);
            out.push(
              mk(row, "converted", {
                versionHash: c.experience.versionHash,
                findings: [...c.findings, ...verdict.lifted],
                ...(noParent && { parentUnconverted: true as const }),
              })
            );
          } else {
            // The row was converted meanwhile (a concurrent run). Undo what persistConversion wrote
            // (an unreferenced version + blob nothing sweeps), and use the hash the row ACTUALLY
            // has: children parent on it, the report says it.
            await client.query("ROLLBACK TO SAVEPOINT row");
            const now = await client.query<{ version_hash: string | null }>(
              "SELECT version_hash FROM app.checkpoints WHERE id = $1",
              [row.id]
            );
            const actual = now.rows[0]?.version_hash ?? undefined;
            if (now.rows.length === 0) {
              abort = "deleted";
              out.push(mk(row, "skipped", { skipReason: "deleted" }));
            } else if (actual === undefined) {
              throw new Error(`${row.id}: not re-pointed and still has no version_hash`);
            } else {
              hashes.set(row.id, actual);
              out.push(mk(row, "skipped", { versionHash: actual, skipReason: "concurrent" }));
            }
          }
        }
        await client.query("RELEASE SAVEPOINT row");
      } catch (e) {
        await client.query("ROLLBACK TO SAVEPOINT row");
        const alive = await client.query("SELECT 1 FROM app.dashboards WHERE id = $1", [
          dashboardId,
        ]);
        if (alive.rows.length === 0) {
          // Deleted mid-run: not a failure.
          abort = "deleted";
          out.push(mk(row, "skipped", { skipReason: "deleted" }));
        } else {
          abort = "thrown";
          out.push(mk(row, "failed", { findings: [threw(e)] }));
        }
      }
      onRow();
    }
    if (abort === undefined) {
      try {
        await client.query(dryRun ? "ROLLBACK" : "COMMIT");
      } catch (e) {
        // A failed COMMIT (deadlock, timeout, deferred constraint, dead connection) lost the whole
        // dashboard: a transient of THIS dashboard, not of the run. Counted as `failed`. If the
        // connection died DURING the COMMIT the server may have committed: the outcome is ambiguous.
        abort = "thrown";
        commitFailed = true;
        const finding: Finding = {
          code: "commit-failed",
          severity: "error",
          message: `COMMIT failed (${e instanceof Error ? e.message : String(e)}): this dashboard may have been rolled back (if the connection died during COMMIT the outcome is ambiguous). A re-run is idempotent: it converts whatever is still legacy.`,
        };
        const last = out[out.length - 1];
        // A dashboard whose rows all vanished still gets a line in the report, not just a count.
        if (last !== undefined) last.findings = [...last.findings, finding];
        else
          out.push({
            checkpointId: "",
            dashboardId,
            status: "failed",
            findings: [finding],
            converted: false,
          });
        if (!(await rollbackQuietly(client)))
          broken = e instanceof Error ? e : new Error(String(e));
      }
    } else {
      await client.query("ROLLBACK");
    }
    if (abort === "thrown") {
      // Every row converted in this dashboard's transaction is undone: a re-run redoes them in order.
      for (const r of out)
        if (r.status === "converted") {
          r.status = "rolled-back";
          r.converted = false;
        }
    } else if (abort === "deleted") {
      for (const r of out)
        if (r.status === "converted" || r.status === "would-convert") {
          r.status = "skipped";
          r.skipReason = "deleted";
          r.converted = false;
        }
    }
    return { scanned: rows.length, rows: out, commitFailed };
  } catch (e) {
    // Infrastructure failure: never mask it with a ROLLBACK error, never hand a suspect client back.
    broken = e instanceof Error ? e : new Error(String(e));
    if (await rollbackQuietly(client)) broken = undefined;
    throw e;
  } finally {
    client.release(broken);
  }
}

export async function migrateDashboards(
  pool: Pool,
  opts: {
    dryRun: boolean;
    /** Dashboards per keyset page (default 50). */
    batchSize?: number;
    onProgress?: (done: number, total: number) => void;
    /** Called after each dashboard with the report so far (`finishedAt` empty until the end). */
    onReport?: (partial: MigrationReport) => void;
  }
): Promise<MigrationReport> {
  const startedAt = new Date().toISOString();
  const pageSize = Math.max(1, opts.batchSize ?? DEFAULT_PAGE);
  // One run at a time (session lock on a dedicated connection, held for the whole run).
  const lock = await pool.connect();
  let lockErr: Error | undefined;
  // A session lock lives exactly as long as its connection. If that connection dies the lock is
  // released SILENTLY (and an unhandled 'error' event would crash the process): remember it, and
  // probe the connection before every dashboard so a run never continues unlocked.
  let lost: string | undefined;
  const onLockError = (e: Error) => {
    lost ??= e.message;
  };
  lock.on("error", onLockError);
  const assertLock = async () => {
    if (lost === undefined) {
      try {
        await lock.query("SELECT 1");
      } catch (e) {
        lost = e instanceof Error ? e.message : String(e);
      }
    }
    if (lost !== undefined) throw new MigrationLockLostError(lost);
  };
  try {
    const got = await lock.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [
      MIGRATION_LOCK_KEY,
    ]);
    if (got.rows[0]?.ok !== true) throw new MigrationLockedError();
    try {
      return await run(pool, opts, pageSize, startedAt, assertLock);
    } finally {
      try {
        await lock.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
      } catch (e) {
        lockErr = e instanceof Error ? e : new Error(String(e));
      }
    }
  } catch (e) {
    if (!(e instanceof MigrationLockedError)) lockErr ??= e instanceof Error ? e : undefined;
    throw e;
  } finally {
    lock.off("error", onLockError);
    // A lost connection is destroyed, never handed back to the pool.
    lock.release(lockErr ?? (lost !== undefined ? new Error(lost) : undefined));
  }
}

async function run(
  pool: Pool,
  opts: Parameters<typeof migrateDashboards>[1],
  pageSize: number,
  startedAt: string,
  assertLock: () => Promise<void>
): Promise<MigrationReport> {
  // The widget registry this process validates against: user-registered widgets live in memory,
  // filled at server boot — a CLI would otherwise refuse every user-component checkpoint as
  // `unknown-type`. Loaded from THIS pool.
  await loadUserComponentsIntoRegistry(pool);
  const total = Number(
    (
      await pool.query<{ n: string }>(
        "SELECT count(*) AS n FROM app.checkpoints WHERE version_hash IS NULL"
      )
    ).rows[0]?.n ?? 0
  );
  const report: MigrationReport = {
    id: MIGRATION_ID,
    dryRun: opts.dryRun,
    scanned: 0,
    converted: 0,
    wouldConvert: 0,
    skipped: 0,
    failed: 0,
    notDualWritable: 0,
    rolledBack: 0,
    commitFailed: 0,
    parentUnconverted: 0,
    rows: [],
    startedAt,
    finishedAt: "",
  };
  let done = 0;
  let after = "";
  for (;;) {
    // Keyset page over dashboards that still have a legacy row (refused rows stay legacy, and
    // `dashboard_id > after` guarantees progress past them).
    const page = await pool.query<{ dashboard_id: string }>(
      "SELECT DISTINCT dashboard_id FROM app.checkpoints WHERE version_hash IS NULL AND dashboard_id > $1 ORDER BY dashboard_id LIMIT $2",
      [after, pageSize]
    );
    if (page.rows.length === 0) break;
    for (const { dashboard_id: dashboardId } of page.rows) {
      try {
        await assertLock();
      } catch (e) {
        // Hand the caller the partial report before aborting.
        opts.onReport?.(report);
        throw e;
      }
      const r = await migrateDashboard(pool, dashboardId, opts.dryRun, () => {
        done += 1;
        opts.onProgress?.(done, total);
      });
      report.scanned += r.scanned;
      report.rows.push(...r.rows);
      tally(report, r.rows, r.commitFailed);
      opts.onReport?.(report);
    }
    after = page.rows[page.rows.length - 1]?.dashboard_id ?? after;
  }
  report.finishedAt = new Date().toISOString();
  // Still ours? A lock lost after the last dashboard must not record a completion.
  if (!opts.dryRun && report.failed === 0 && report.rolledBack === 0) await assertLock();
  // `schema_migrations` means "this migration COMPLETED": written only when nothing failed and
  // nothing was rolled back. A run that leaves rows behind is not recorded (its report is the
  // CLI's `--report` file); the verify step stays `version_hash IS NULL` count.
  if (!opts.dryRun && report.failed === 0 && report.rolledBack === 0)
    await pool.query(
      "INSERT INTO app.schema_migrations (id, report) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET applied_at = now(), report = EXCLUDED.report",
      [
        MIGRATION_ID,
        JSON.stringify({
          ...report,
          rows: report.rows.filter(
            (r) => r.status !== "converted" || r.findings.length > 0 || r.parentUnconverted === true
          ),
        }),
      ]
    );
  return report;
}
