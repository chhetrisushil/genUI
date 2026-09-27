import type { ShareAccess, ShareMode } from "@genui/shared";
import { appDb, newId } from "./db";
import { forgetToken } from "./shareVisits";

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
  /** Optional lifetime; omit for a link that never expires. */
  expiresInSeconds?: number;
}): Promise<string> {
  const token = newId("shr");
  const expiresAt =
    input.expiresInSeconds !== undefined && input.expiresInSeconds > 0
      ? new Date(Date.now() + input.expiresInSeconds * 1000).toISOString()
      : null;
  await appDb.query(
    `INSERT INTO app.share_links (token, dashboard_id, mode, access, checkpoint_id, snapshot_id, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      token,
      input.dashboardId,
      input.mode,
      input.access,
      input.checkpointId,
      input.snapshotId ?? null,
      input.createdBy,
      expiresAt,
    ]
  );
  return token;
}

export async function getShare(token: string): Promise<ShareRecord | undefined> {
  // Expired links read as not-found (and are pruned opportunistically).
  const { rows } = await appDb.query(
    "SELECT * FROM app.share_links WHERE token = $1 AND (expires_at IS NULL OR expires_at > now())",
    [token]
  );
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

/** List a dashboard's active (unexpired) share links, for the owner. */
export async function listShares(dashboardId: string): Promise<ShareRecord[]> {
  const { rows } = await appDb.query(
    `SELECT * FROM app.share_links
      WHERE dashboard_id = $1 AND (expires_at IS NULL OR expires_at > now())
      ORDER BY created_at DESC`,
    [dashboardId]
  );
  return rows.map((r) => ({
    token: r.token,
    dashboardId: r.dashboard_id,
    mode: r.mode,
    access: (r.access ?? "review") as ShareAccess,
    checkpointId: r.checkpoint_id,
    snapshotId: r.snapshot_id ?? undefined,
    createdBy: r.created_by,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

/** Revoke a share link (delete it). Scoped to the dashboard so a caller can't
 * revoke a token belonging to a different dashboard. */
export async function revokeShare(dashboardId: string, token: string): Promise<boolean> {
  const { rowCount } = await appDb.query(
    "DELETE FROM app.share_links WHERE token = $1 AND dashboard_id = $2",
    [token, dashboardId]
  );
  // Its recipients leave the dashboard's live audience with it (the rows go by FK cascade).
  forgetToken(token);
  return (rowCount ?? 0) > 0;
}
