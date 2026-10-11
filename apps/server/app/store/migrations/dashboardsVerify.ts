import type { PoolClient } from "pg";
import { loadUserComponentsIntoRegistry } from "../../services/userComponents";
import { MIGRATION_ID } from "./2026-09-23-dashboards-experience";
import {
  LEGACY_ROW_COLUMNS,
  type LegacyRow,
  convertLegacyRow,
  intentFor,
} from "./legacy/legacyConversion";
import { judgeConversion } from "./legacy/legacyIdentity";

// `migrate:dashboards --verify` (V1). READ-ONLY: the unconverted set comes from the LIVE table
// (`version_hash IS NULL`), never from a stored report, and each row's reason is a fresh in-memory
// run of the SAME conversion + judgement the migration applies (`convertLegacyRow` +
// `judgeConversion`), so verify and the migration cannot disagree.

export interface UnconvertedCheckpoint {
  checkpointId: string;
  dashboardId: string;
  /** Comma-joined blocking finding codes, or `convertible-not-migrated` when a run would convert it. */
  reason: string;
}
export interface DashboardsVerifyReport {
  recorded: boolean;
  unconverted: UnconvertedCheckpoint[];
  /**
   * Checkpoints that HAVE a version but no `fields` (title, timeRange, filters, view kinds): after the
   * drop nothing could rebuild them, so they would silently lose those. Resolve; not waivable.
   */
  fieldsMissing: { checkpointId: string; dashboardId: string }[];
  /** The migration is recorded AND no checkpoint is left without a version or its fields. */
  convertedAll: boolean;
}

/** NULL-version rows are read in keyset batches: the legacy JSON of a big install never sits in memory at once. */
const BATCH = 200;

/**
 * Takes a CLIENT (never a pool): it opens no connection, so the caller owns the snapshot
 * (`migrate:status` runs it in a REPEATABLE READ READ ONLY transaction).
 */
export async function verifyDashboards(
  c: PoolClient,
  opts: { batch?: number } = {}
): Promise<DashboardsVerifyReport> {
  const batch = opts.batch ?? BATCH;
  await loadUserComponentsIntoRegistry(c);
  const recorded =
    ((await c.query("SELECT 1 FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID]))
      .rowCount ?? 0) > 0;
  const gen = new Map<string, string | undefined>();
  const unconverted: UnconvertedCheckpoint[] = [];
  let after: [string, number, string] | undefined;
  for (;;) {
    const { rows } = await c.query<LegacyRow>(
      `SELECT ${LEGACY_ROW_COLUMNS} FROM app.checkpoints c JOIN app.dashboards d ON d.id = c.dashboard_id WHERE c.version_hash IS NULL${after === undefined ? "" : " AND (c.dashboard_id, c.seq, c.id) > ($1, $2, $3)"} ORDER BY c.dashboard_id, c.seq, c.id LIMIT ${batch}`,
      after === undefined ? [] : after
    );
    for (const row of rows) {
      await judgeRow(c, row, gen, unconverted);
      if (gen.size > 64) gen.clear(); // bounded: rows arrive grouped by dashboard
    }
    if (rows.length < batch) break;
    const last = rows[rows.length - 1] as LegacyRow;
    after = [last.dashboard_id, last.seq, last.id];
  }
  const fieldsMissing = (
    await c.query<{ id: string; dashboard_id: string }>(
      "SELECT id, dashboard_id FROM app.checkpoints WHERE version_hash IS NOT NULL AND fields IS NULL ORDER BY dashboard_id, seq, id"
    )
  ).rows.map((r) => ({ checkpointId: r.id, dashboardId: r.dashboard_id }));
  return {
    recorded,
    unconverted,
    fieldsMissing,
    convertedAll: recorded && unconverted.length === 0 && fieldsMissing.length === 0,
  };
}

async function judgeRow(
  c: PoolClient,
  row: LegacyRow,
  gen: Map<string, string | undefined>,
  unconverted: UnconvertedCheckpoint[]
): Promise<void> {
  if (!gen.has(row.dashboard_id)) {
    const g = await c.query<{ label: string }>(
      "SELECT coalesce(editor_label, label) AS label FROM app.checkpoints WHERE dashboard_id = $1 AND kind = 'generate' ORDER BY seq LIMIT 1",
      [row.dashboard_id]
    );
    gen.set(row.dashboard_id, g.rows[0]?.label);
  }
  let reason: string;
  try {
    const conv = convertLegacyRow(
      row,
      intentFor(gen.get(row.dashboard_id), row.public_layout.title),
      undefined
    );
    if (!conv.ok)
      reason = [
        ...new Set(conv.findings.filter((f) => f.severity === "error").map((f) => f.code)),
      ].join(", ");
    else {
      const v = judgeConversion(row, conv);
      reason =
        v.kind === "refuse"
          ? [...new Set(v.findings.filter((f) => f.severity === "error").map((f) => f.code))].join(
              ", "
            )
          : "convertible-not-migrated";
    }
  } catch (e) {
    reason = `convert-threw: ${e instanceof Error ? e.message : String(e)}`;
  }
  unconverted.push({ checkpointId: row.id, dashboardId: row.dashboard_id, reason });
}
