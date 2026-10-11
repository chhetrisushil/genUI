import type { Pool } from "pg";
import { loadUserComponentsIntoRegistry } from "../../services/userComponents";
import {
  LEGACY_ROW_COLUMNS,
  type LegacyRow,
  convertLegacyRow,
  intentFor,
} from "../legacyConversion";
import { judgeConversion } from "../legacyIdentity";
import { MIGRATION_ID } from "./2026-09-23-dashboards-experience";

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
  /** The migration is recorded AND no checkpoint is left without a version. */
  convertedAll: boolean;
}

export async function verifyDashboards(pool: Pool): Promise<DashboardsVerifyReport> {
  await loadUserComponentsIntoRegistry(pool);
  const recorded =
    ((await pool.query("SELECT 1 FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID]))
      .rowCount ?? 0) > 0;
  const { rows } = await pool.query<LegacyRow>(
    `SELECT ${LEGACY_ROW_COLUMNS} FROM app.checkpoints c JOIN app.dashboards d ON d.id = c.dashboard_id WHERE c.version_hash IS NULL ORDER BY c.dashboard_id, c.seq`
  );
  const gen = new Map<string, string | undefined>();
  const unconverted: UnconvertedCheckpoint[] = [];
  for (const row of rows) {
    if (!gen.has(row.dashboard_id)) {
      const g = await pool.query<{ label: string }>(
        "SELECT coalesce(editor_label, label) AS label FROM app.checkpoints WHERE dashboard_id = $1 AND kind = 'generate' ORDER BY seq LIMIT 1",
        [row.dashboard_id]
      );
      gen.set(row.dashboard_id, g.rows[0]?.label);
    }
    let reason: string;
    try {
      const c = convertLegacyRow(
        row,
        intentFor(gen.get(row.dashboard_id), row.public_layout.title),
        undefined
      );
      if (!c.ok)
        reason = [
          ...new Set(c.findings.filter((f) => f.severity === "error").map((f) => f.code)),
        ].join(", ");
      else {
        const v = judgeConversion(row, c);
        reason =
          v.kind === "refuse"
            ? [
                ...new Set(v.findings.filter((f) => f.severity === "error").map((f) => f.code)),
              ].join(", ")
            : "convertible-not-migrated";
      }
    } catch (e) {
      reason = `convert-threw: ${e instanceof Error ? e.message : String(e)}`;
    }
    unconverted.push({ checkpointId: row.id, dashboardId: row.dashboard_id, reason });
  }
  return {
    recorded,
    unconverted,
    convertedAll: recorded && unconverted.length === 0,
  };
}
