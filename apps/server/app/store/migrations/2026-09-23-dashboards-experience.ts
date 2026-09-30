import type { Finding } from "@loom-ui/core";
import type { Pool } from "pg";
import { blockingFindings, experienceToArtifacts } from "../../experience/convert";
import {
  LEGACY_ROW_COLUMNS,
  type LegacyRow,
  convertLegacyRow,
  intentFor,
  persistConversion,
} from "../legacyConversion";

// ── Every legacy checkpoint → a sealed Experience (spec §3.8) ────────────────
// Versioned (MIGRATION_ID in app.schema_migrations), idempotent (only `version_hash IS NULL`
// rows are read or written), one transaction per batch of dashboards (blobs included: they are
// written through the batch's client). The conversion itself is Part D's `convertLegacyRow` —
// the same code the dashboard path runs when it converts a head lazily on its first write — and
// each child is parented on the hash its parent row ALREADY has (never a re-derived version).
// The old columns (`public_layout`, `private_manifest`) are NOT dropped here.

export const MIGRATION_ID = "2026-09-23-dashboards-experience";
const DEFAULT_BATCH = 50;

// `dualWritable: false` (only set when the row converts) is the README's documented
// non-reversible edge (`dependency-not-projected`): it converts forward, but D5's
// `writeCheckpoint` refuses to dual-write it on this dashboard's next edit. Reported now — a dry
// run counts it too, since the reverse check runs on every mode.
export interface RowReport {
  checkpointId: string;
  dashboardId: string;
  versionHash?: string;
  findings: Finding[];
  converted: boolean;
  dualWritable?: boolean;
}
export interface MigrationReport {
  id: typeof MIGRATION_ID;
  dryRun: boolean;
  scanned: number;
  converted: number;
  skipped: number;
  failed: number;
  notDualWritable: number;
  rows: RowReport[];
  startedAt: string;
  finishedAt: string;
}

export async function migrateDashboards(
  pool: Pool,
  opts: { dryRun: boolean; batchSize?: number; onProgress?: (done: number, total: number) => void }
): Promise<MigrationReport> {
  const startedAt = new Date().toISOString();
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH);
  // Every unconverted checkpoint, dashboard by dashboard, parents before children (seq order).
  const { rows } = await pool.query<LegacyRow>(
    `SELECT ${LEGACY_ROW_COLUMNS} FROM app.checkpoints c JOIN app.dashboards d ON d.id = c.dashboard_id WHERE c.version_hash IS NULL ORDER BY c.dashboard_id, c.seq`
  );
  const byDash = new Map<string, LegacyRow[]>();
  for (const r of rows) {
    const list = byDash.get(r.dashboard_id);
    if (list === undefined) byDash.set(r.dashboard_id, [r]);
    else list.push(r);
  }
  const report: MigrationReport = {
    id: MIGRATION_ID,
    dryRun: opts.dryRun,
    scanned: rows.length,
    converted: 0,
    skipped: 0,
    failed: 0,
    notDualWritable: 0,
    rows: [],
    startedAt,
    finishedAt: "",
  };
  // Hashes of already-converted checkpoints (converted lazily by the dashboard path, or by an
  // interrupted run): a parent is read, never re-derived.
  const known = await pool.query<{ id: string; version_hash: string }>(
    "SELECT id, version_hash FROM app.checkpoints WHERE version_hash IS NOT NULL"
  );
  const hashes = new Map(known.rows.map((r) => [r.id, r.version_hash]));
  // The generate prompt per dashboard, even when the generate checkpoint itself is already
  // converted. Since the privacy rulings the prompt is `editor_label` (`label` is neutral); a
  // pre-ruling row has only `label` — same rule as `intentForDashboard`.
  const gen = await pool.query<{ dashboard_id: string; label: string }>(
    "SELECT DISTINCT ON (dashboard_id) dashboard_id, coalesce(editor_label, label) AS label FROM app.checkpoints WHERE kind = 'generate' ORDER BY dashboard_id, seq"
  );
  const generateLabel = new Map(gen.rows.map((r) => [r.dashboard_id, r.label]));
  let done = 0;
  const dashboards = [...byDash.entries()];
  for (let i = 0; i < dashboards.length; i += batchSize) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const [dashboardId, dashRows] of dashboards.slice(i, i + batchSize)) {
        const intent = intentFor(generateLabel.get(dashboardId), dashRows[0].public_layout.title);
        for (const row of dashRows) {
          // A savepoint per row: a SQL error in one row's persist must not poison the batch.
          await client.query("SAVEPOINT row");
          try {
            const parent =
              row.parent_checkpoint_id !== null ? hashes.get(row.parent_checkpoint_id) : undefined;
            const c = convertLegacyRow(row, intent, parent);
            if (!c.ok) {
              report.failed += 1;
              report.rows.push({
                checkpointId: row.id,
                dashboardId,
                findings: c.findings,
                converted: false,
              });
            } else {
              let repointed = false;
              if (!opts.dryRun) repointed = await persistConversion(client, row, c);
              hashes.set(row.id, c.experience.versionHash);
              // The REVERSE check, on every mode: can D5's `writeCheckpoint` dual-write this back?
              const reverse = experienceToArtifacts(c.experience, c.fields, (ref) =>
                c.scripts.get(ref)
              );
              const dualWritable = blockingFindings(reverse.findings).every(
                (f) => f.code !== "dependency-not-projected"
              );
              if (!dualWritable) report.notDualWritable += 1;
              if (!opts.dryRun) {
                if (repointed) report.converted += 1;
                else report.skipped += 1; // converted concurrently by the dashboard path
              }
              report.rows.push({
                checkpointId: row.id,
                dashboardId,
                versionHash: c.experience.versionHash,
                findings: c.findings,
                converted: !opts.dryRun && repointed,
                dualWritable,
              });
            }
            await client.query("RELEASE SAVEPOINT row");
          } catch (e) {
            await client.query("ROLLBACK TO SAVEPOINT row");
            report.failed += 1;
            report.rows.push({
              checkpointId: row.id,
              dashboardId,
              findings: [
                {
                  code: "convert-threw",
                  severity: "error",
                  message: e instanceof Error ? e.message : String(e),
                },
              ],
              converted: false,
            });
          }
          done += 1;
          opts.onProgress?.(done, rows.length);
        }
      }
      await client.query(opts.dryRun ? "ROLLBACK" : "COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  report.finishedAt = new Date().toISOString();
  if (!opts.dryRun)
    await pool.query(
      "INSERT INTO app.schema_migrations (id, report) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET applied_at = now(), report = EXCLUDED.report",
      [
        MIGRATION_ID,
        JSON.stringify({
          ...report,
          rows: report.rows.filter(
            (r) => !r.converted || r.findings.length > 0 || r.dualWritable === false
          ),
        }),
      ]
    );
  return report;
}
