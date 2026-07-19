import type { ShareAccess, ShareMode } from "@genui/shared";
import { appDb, newId } from "./db";

export interface ShareRecord {
  token: string;
  dashboardId: string;
  mode: ShareMode;
  access: ShareAccess;
  checkpointId: string;
  snapshotId?: string;
  createdBy: string;
  createdAt: string;
}

export async function createShare(input: {
  dashboardId: string;
  mode: ShareMode;
  access: ShareAccess;
  checkpointId: string;
  snapshotId?: string;
  createdBy: string;
}): Promise<string> {
  const token = newId("shr");
  await appDb.query(
    `INSERT INTO app.share_links (token, dashboard_id, mode, access, checkpoint_id, snapshot_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [token, input.dashboardId, input.mode, input.access, input.checkpointId, input.snapshotId ?? null, input.createdBy]
  );
  return token;
}

export async function getShare(token: string): Promise<ShareRecord | undefined> {
  const { rows } = await appDb.query(`SELECT * FROM app.share_links WHERE token = $1`, [token]);
  const r = rows[0];
  if (!r) return undefined;
  return {
    token: r.token,
    dashboardId: r.dashboard_id,
    mode: r.mode,
    access: (r.access ?? "review") as ShareAccess,
    checkpointId: r.checkpoint_id,
    snapshotId: r.snapshot_id ?? undefined,
    createdBy: r.created_by,
    createdAt: new Date(r.created_at).toISOString(),
  };
}
