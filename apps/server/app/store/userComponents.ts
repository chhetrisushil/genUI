import type { UserComponentInfo, UserComponentInput } from "@genui/shared";
import type { Queryable } from "./content";
import { appDb, newId } from "./db";

// ── User-component persistence ────────────────────────────────────────────────
// The durable half of the owner-scoped component catalogue. The full authoring
// payload lives in `definition` (jsonb); rows are folded back into the in-memory
// per-owner registry (compose/catalogue) at boot and after each write.

interface Row {
  id: string;
  owner_id: string;
  definition: UserComponentInput;
  created_at: Date;
  updated_at: Date;
}

function toInfo(row: Row): UserComponentInfo {
  return {
    ...row.definition,
    id: row.id,
    ownerId: row.owner_id,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** Upsert a component for an owner (unique per (owner, type)); returns the stored
 * record. Re-registering the same type replaces its definition and bumps updated_at. */
export async function upsertUserComponent(
  ownerId: string,
  input: UserComponentInput
): Promise<UserComponentInfo> {
  const { rows } = await appDb.query(
    `INSERT INTO app.user_components (id, owner_id, type, definition)
       VALUES ($1, $2, $3, $4)
     ON CONFLICT (owner_id, type)
       DO UPDATE SET definition = EXCLUDED.definition, updated_at = now()
     RETURNING id, owner_id, definition, created_at, updated_at`,
    [newId("uc"), ownerId, input.type, JSON.stringify(input)]
  );
  return toInfo(rows[0] as Row);
}

/** An owner's components, newest first. */
export async function listUserComponents(ownerId: string): Promise<UserComponentInfo[]> {
  const { rows } = await appDb.query(
    `SELECT id, owner_id, definition, created_at, updated_at
       FROM app.user_components WHERE owner_id = $1 ORDER BY created_at DESC`,
    [ownerId]
  );
  return (rows as Row[]).map(toInfo);
}

/** Delete an owner's component by type. Returns whether a row was removed. */
export async function deleteUserComponent(ownerId: string, type: string): Promise<boolean> {
  const { rowCount } = await appDb.query(
    "DELETE FROM app.user_components WHERE owner_id = $1 AND type = $2",
    [ownerId, type]
  );
  return (rowCount ?? 0) > 0;
}

/** Every stored component across all owners — the boot-time load set. `db` defaults to the app
 * pool; the dashboards migration passes its own. */
export async function listAllUserComponents(db: Queryable = appDb): Promise<UserComponentInfo[]> {
  const { rows } = await db.query(
    "SELECT id, owner_id, definition, created_at, updated_at FROM app.user_components"
  );
  return (rows as Row[]).map(toInfo);
}
