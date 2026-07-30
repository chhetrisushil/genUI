import { randomBytes } from "node:crypto";
import { appDb } from "./db";

// ── Public links for authoring production dashboards ─────────────────────────
// One (unguessable) token per lineage. The token is the access grant — a
// login-free page resolves it to the lineage's CURRENT production version.

export interface PublicLink {
  token: string;
  blueprintId: string;
  publisherId: string;
  createdAt: string;
  revokedAt?: string;
}

function toLink(r: Record<string, unknown>): PublicLink {
  return {
    token: r.token as string,
    blueprintId: r.blueprint_id as string,
    publisherId: r.publisher_id as string,
    createdAt: new Date(r.created_at as string).toISOString(),
    ...(r.revoked_at != null && { revokedAt: new Date(r.revoked_at as string).toISOString() }),
  };
}

/** Mint (or return the existing) public token for a lineage — idempotent. */
export async function createOrGetLink(
  blueprintId: string,
  publisherId: string
): Promise<PublicLink> {
  const existing = await getLinkByBlueprint(blueprintId);
  if (existing) return existing;
  const token = randomBytes(16).toString("hex");
  const { rows } = await appDb.query(
    `INSERT INTO app.authoring_public_links (token, blueprint_id, publisher_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (blueprint_id) DO UPDATE SET blueprint_id = EXCLUDED.blueprint_id
     RETURNING *`,
    [token, blueprintId, publisherId]
  );
  return toLink(rows[0]);
}

export async function getLinkByBlueprint(blueprintId: string): Promise<PublicLink | undefined> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.authoring_public_links WHERE blueprint_id = $1 AND revoked_at IS NULL",
    [blueprintId]
  );
  return rows[0] ? toLink(rows[0]) : undefined;
}

export async function getLinkByToken(token: string): Promise<PublicLink | undefined> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.authoring_public_links WHERE token = $1 AND revoked_at IS NULL",
    [token]
  );
  return rows[0] ? toLink(rows[0]) : undefined;
}
