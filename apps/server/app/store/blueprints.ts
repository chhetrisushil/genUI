import { createHash } from "node:crypto";
import {
  type Blueprint,
  type Operation,
  type SourceKind,
  blueprintArtifact,
  stableStringify,
} from "@genui/shared";
import { appDb, newId } from "./db";

// ── Content-addressed blueprint store (authoring platform §3) ────────────────
// Versions are immutable and content-addressed: two authors producing a
// byte-identical artifact converge on one `versionHash`, and re-persisting an
// existing artifact is a no-op. Lineages carry the mutable head pointer and the
// genesis the operation log replays from.

/** The version hash IS the SHA-256 of the canonical artifact — the content address. */
export function hashBlueprint(bp: Blueprint): string {
  const hex = createHash("sha256")
    .update(stableStringify(blueprintArtifact(bp)))
    .digest("hex");
  return `v_${hex.slice(0, 40)}`;
}

export interface LineageRecord {
  id: string;
  title: string;
  ownerId: string;
  genesisVersion: string;
  headVersion: string;
  forkedFrom?: string;
  sourceKind: SourceKind;
  createdAt: string;
  updatedAt: string;
}

export interface VersionSummary {
  versionHash: string;
  blueprintId: string;
  parents: string[];
  sourceKind: SourceKind;
  author: string;
  createdAt: string;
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

function toLineage(r: Record<string, unknown>): LineageRecord {
  return {
    id: r.id as string,
    title: r.title as string,
    ownerId: r.owner_id as string,
    genesisVersion: r.genesis_version as string,
    headVersion: r.head_version as string,
    ...(r.forked_from != null && { forkedFrom: r.forked_from as string }),
    sourceKind: r.source_kind as SourceKind,
    createdAt: new Date(r.created_at as string).toISOString(),
    updatedAt: new Date(r.updated_at as string).toISOString(),
  };
}

/**
 * Persist a blueprint under its content address. The passed blueprint's
 * `versionHash` is (re)derived here — the caller never assigns it — so the store
 * is the single authority on identity. Idempotent: re-persisting an identical
 * artifact returns the same hash without a second row.
 */
export async function putVersion(bp: Omit<Blueprint, "versionHash">): Promise<string> {
  const versionHash = hashBlueprint({ ...bp, versionHash: "" });
  await appDb.query(
    `INSERT INTO app.blueprint_versions
       (version_hash, blueprint_id, parents, layout, providers, vocabulary_floor, meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (version_hash) DO NOTHING`,
    [
      versionHash,
      bp.blueprintId,
      JSON.stringify(bp.parents),
      JSON.stringify(bp.layout),
      JSON.stringify(bp.providers),
      JSON.stringify(bp.vocabularyFloor),
      JSON.stringify(bp.meta),
    ]
  );
  return versionHash;
}

export async function getVersion(versionHash: string): Promise<Blueprint | undefined> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.blueprint_versions WHERE version_hash = $1",
    [versionHash]
  );
  const r = rows[0];
  if (!r) return undefined;
  return {
    blueprintId: r.blueprint_id,
    versionHash: r.version_hash,
    parents: r.parents,
    layout: r.layout,
    providers: r.providers,
    vocabularyFloor: r.vocabulary_floor,
    meta: r.meta,
  };
}

/** Every version in a lineage, newest first — the raw material for the version graph. */
export async function listVersions(blueprintId: string): Promise<VersionSummary[]> {
  const { rows } = await appDb.query(
    `SELECT version_hash, blueprint_id, parents, meta, created_at
       FROM app.blueprint_versions WHERE blueprint_id = $1 ORDER BY created_at ASC`,
    [blueprintId]
  );
  return rows.map((r) => ({
    versionHash: r.version_hash,
    blueprintId: r.blueprint_id,
    parents: r.parents,
    sourceKind: (r.meta?.sourceKind ?? "prompt") as SourceKind,
    author: (r.meta?.author ?? "") as string,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

export async function createLineage(input: {
  title: string;
  ownerId: string;
  genesisVersion: string;
  sourceKind: SourceKind;
  forkedFrom?: string;
  id?: string;
}): Promise<LineageRecord> {
  const id = input.id ?? newId("bp");
  const { rows } = await appDb.query(
    `INSERT INTO app.blueprint_lineages
       (id, title, owner_id, genesis_version, head_version, forked_from, source_kind)
     VALUES ($1,$2,$3,$4,$4,$5,$6) RETURNING *`,
    [
      id,
      input.title,
      input.ownerId,
      input.genesisVersion,
      input.forkedFrom ?? null,
      input.sourceKind,
    ]
  );
  return toLineage(rows[0]);
}

export async function getLineage(id: string): Promise<LineageRecord | undefined> {
  const { rows } = await appDb.query("SELECT * FROM app.blueprint_lineages WHERE id = $1", [id]);
  return rows[0] ? toLineage(rows[0]) : undefined;
}

export async function listLineages(ownerId: string): Promise<LineageRecord[]> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.blueprint_lineages WHERE owner_id = $1 ORDER BY updated_at DESC",
    [ownerId]
  );
  return rows.map(toLineage);
}

export async function setHead(id: string, headVersion: string): Promise<void> {
  await appDb.query(
    "UPDATE app.blueprint_lineages SET head_version = $2, updated_at = now() WHERE id = $1",
    [id, headVersion]
  );
}

/** Append an operation to a lineage's log, assigning the next per-lineage seq. */
export async function appendOperation(input: {
  blueprintId: string;
  baseVersion: string;
  resultVersion: string;
  op: Operation;
  author: string;
}): Promise<OperationRecord> {
  const { rows } = await appDb.query(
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
  const r = rows[0];
  return {
    id: r.id,
    blueprintId: r.blueprint_id,
    seq: r.seq,
    baseVersion: r.base_version,
    resultVersion: r.result_version,
    op: r.op,
    author: r.author,
    createdAt: new Date(r.created_at).toISOString(),
  };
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
  return rows.map((r) => ({
    id: r.id,
    blueprintId: r.blueprint_id,
    seq: r.seq,
    baseVersion: r.base_version,
    resultVersion: r.result_version,
    op: r.op,
    author: r.author,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}
