import type { UserInfo } from "@genui/shared";
import { appDb } from "./db";

export async function getUser(id: string): Promise<UserInfo | undefined> {
  const { rows } = await appDb.query(
    `SELECT id, name, allowed_regions FROM app.users WHERE id = $1`,
    [id]
  );
  const r = rows[0];
  return r ? { id: r.id, name: r.name, allowedRegions: r.allowed_regions } : undefined;
}

export async function listUsers(): Promise<UserInfo[]> {
  const { rows } = await appDb.query(`SELECT id, name, allowed_regions FROM app.users ORDER BY id`);
  return rows.map((r) => ({ id: r.id, name: r.name, allowedRegions: r.allowed_regions }));
}

/** RegionResolver for the MCP tool layer: unknown/absent user → no regions. */
export async function allowedRegions(userId: string | undefined): Promise<string[]> {
  if (userId === undefined) return [];
  const user = await getUser(userId);
  return user?.allowedRegions ?? [];
}
