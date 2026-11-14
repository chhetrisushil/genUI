import type { Operation } from "@loomwork/ui-core";
import type { Queryable } from "./content";
import { appDb, newId } from "./db";

// ── Authoring lineages and operation logs (slice 6.2 / A2) ───────────────────
// The SAME tables the old authoring store uses (`app.blueprint_lineages`, `blueprint_operations`):
// they hold version HASHES only, so the rehash migration (A3) rewrites the pointers in place and
// these accessors serve both worlds. The one difference from the retired `blueprints.ts` (6.3 E1) is the
// payload: `op` is a loom-ui `Operation`, and every accessor takes the `db` to run on so a
// version, its operation and the head move can share ONE transaction.

export interface LineageRecord {
  id: string;
  title: string;
  ownerId: string;
  genesisVersion: string;
  headVersion: string;
  /** A replay barrier VERSION hash (fork/rebase/merge), despite the name. */
  forkedFrom?: string;
  sourceKind: string;
  createdAt: string;
  updatedAt: string;
}

export interface OperationRecord {
  id: string;
  blueprintId: string;
  seq: number;
  baseVersion: string;
  resultVersion: string;
  op: Operation;
  author: string;
  createdAt: string;
}

const toLineage = (r: Record<string, unknown>): LineageRecord => ({
  id: r.id as string,
  title: r.title as string,
  ownerId: r.owner_id as string,
  genesisVersion: r.genesis_version as string,
  headVersion: r.head_version as string,
  ...(r.forked_from != null && { forkedFrom: r.forked_from as string }),
  sourceKind: r.source_kind as string,
  createdAt: new Date(r.created_at as string).toISOString(),
  updatedAt: new Date(r.updated_at as string).toISOString(),
});

const toOperation = (r: Record<string, unknown>): OperationRecord => ({
  id: r.id as string,
  blueprintId: r.blueprint_id as string,
  seq: r.seq as number,
  baseVersion: r.base_version as string,
  resultVersion: r.result_version as string,
  op: r.op as Operation,
  author: r.author as string,
  createdAt: new Date(r.created_at as string).toISOString(),
});

export interface NewLineage {
  id: string;
  title: string;
  ownerId: string;
  genesisVersion: string;
  sourceKind: string;
  forkedFrom?: string | undefined;
}

export async function insertLineage(db: Queryable, input: NewLineage): Promise<LineageRecord> {
  const { rows } = await db.query(
    `INSERT INTO app.blueprint_lineages
       (id, title, owner_id, genesis_version, head_version, forked_from, source_kind)
     VALUES ($1,$2,$3,$4,$4,$5,$6) RETURNING *`,
    [
      input.id,
      input.title,
      input.ownerId,
      input.genesisVersion,
      input.forkedFrom ?? null,
      input.sourceKind,
    ]
  );
  return toLineage(rows[0]);
}

export async function getLineage(
  id: string,
  db: Queryable = appDb
): Promise<LineageRecord | undefined> {
  const { rows } = await db.query("SELECT * FROM app.blueprint_lineages WHERE id = $1", [id]);
  return rows[0] ? toLineage(rows[0]) : undefined;
}

/** The lineage row LOCKED for the rest of `db`'s transaction (serialises writers of one lineage). */
export async function lockLineage(db: Queryable, id: string): Promise<LineageRecord | undefined> {
  const { rows } = await db.query("SELECT * FROM app.blueprint_lineages WHERE id = $1 FOR UPDATE", [
    id,
  ]);
  return rows[0] ? toLineage(rows[0]) : undefined;
}

export async function listLineages(ownerId: string): Promise<LineageRecord[]> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.blueprint_lineages WHERE owner_id = $1 ORDER BY updated_at DESC",
    [ownerId]
  );
  return rows.map(toLineage);
}

export async function setHead(db: Queryable, id: string, headVersion: string): Promise<void> {
  await db.query(
    "UPDATE app.blueprint_lineages SET head_version = $2, updated_at = now() WHERE id = $1",
    [id, headVersion]
  );
}

/**
 * Append an operation, assigning the next per-lineage seq. Call it after `lockLineage` in the
 * same transaction: `max(seq) + 1` is only race-free for the holder of that lock.
 */
export async function appendOperation(
  db: Queryable,
  input: {
    blueprintId: string;
    baseVersion: string;
    resultVersion: string;
    op: Operation;
    author: string;
  }
): Promise<OperationRecord> {
  const { rows } = await db.query(
    `INSERT INTO app.blueprint_operations
       (id, blueprint_id, seq, base_version, result_version, op, author)
     VALUES (
       $1, $2,
       COALESCE((SELECT max(seq) + 1 FROM app.blueprint_operations WHERE blueprint_id = $2), 0),
       $3, $4, $5, $6
     ) RETURNING *`,
    [
      newId("op"),
      input.blueprintId,
      input.baseVersion,
      input.resultVersion,
      JSON.stringify(input.op),
      input.author,
    ]
  );
  return toOperation(rows[0]);
}

/** A lineage's operation log in seq order (optionally truncated at a barrier seq). */
export async function listOperations(
  blueprintId: string,
  uptoSeq?: number
): Promise<OperationRecord[]> {
  const { rows } = await appDb.query(
    `SELECT * FROM app.blueprint_operations
       WHERE blueprint_id = $1 ${uptoSeq !== undefined ? "AND seq <= $2" : ""}
     ORDER BY seq ASC`,
    uptoSeq !== undefined ? [blueprintId, uptoSeq] : [blueprintId]
  );
  return rows.map(toOperation);
}
