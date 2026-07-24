import { appDb, newId } from "./db";

// Public links — the unguessable token an external web app links/iframes to render
// a published page's blueprint with no login. The token points at the DASHBOARD, so
// serving reads the current published_checkpoint_id (republishing keeps the URL
// stable). Hydration runs under publisher_id (the page owner), NOT the viewer — see
// store/migrate.ts for why this is kept separate from share_links.

export interface PublishedLink {
  token: string;
  dashboardId: string;
  publisherId: string;
}

function toLink(r: Record<string, unknown>): PublishedLink {
  return {
    token: r.token as string,
    dashboardId: r.dashboard_id as string,
    publisherId: r.publisher_id as string,
  };
}

/** Idempotently ensure a (non-revoked) public link for a dashboard, returning its
 * token. Re-publishing an unpublished page un-revokes the existing token. */
export async function ensurePublishedLink(input: {
  dashboardId: string;
  publisherId: string;
}): Promise<string> {
  const { rows } = await appDb.query(
    `INSERT INTO app.published_links (token, dashboard_id, publisher_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (dashboard_id) DO UPDATE SET revoked_at = NULL
     RETURNING token`,
    [newId("pub"), input.dashboardId, input.publisherId]
  );
  return rows[0].token as string;
}

/** Resolve a public token to its link, or undefined if missing/revoked. */
export async function getPublishedLink(token: string): Promise<PublishedLink | undefined> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.published_links WHERE token = $1 AND revoked_at IS NULL",
    [token]
  );
  return rows[0] ? toLink(rows[0]) : undefined;
}

export async function getPublishedLinkByDashboard(
  dashboardId: string
): Promise<PublishedLink | undefined> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.published_links WHERE dashboard_id = $1 AND revoked_at IS NULL",
    [dashboardId]
  );
  return rows[0] ? toLink(rows[0]) : undefined;
}

/** Revoke a dashboard's public link (on unpublish) — the URL then 404s. */
export async function revokePublishedLink(dashboardId: string): Promise<void> {
  await appDb.query(
    "UPDATE app.published_links SET revoked_at = now() WHERE dashboard_id = $1 AND revoked_at IS NULL",
    [dashboardId]
  );
}
