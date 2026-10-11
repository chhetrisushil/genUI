import type { Queryable } from "./content";
import { appDb } from "./db";

// ── Which versions may a principal NAME? (slice 6.2 / A4b) ───────────────────
// A version hash is a capability only if it is in the history of something the caller may read.
// `authoring_versions.lineage_id` alone is not that test: a fork's genesis belongs to its PARENT, a
// merge names two parents, a rebase lands on another lineage's version — so a hash can be owned by
// a lineage the caller has nothing to do with while being reachable from one they own. And a hash
// the caller merely KNOWS (sha256 of someone else's content, leaked in a log) must read nothing.
//
// The reader set of a lineage is its owner (authoring has no sharing: an approver votes on an
// approval, which is not read access to the blueprint).

// THE OWNER BOUNDARY. A version is filed under one lineage (`authoring_versions.lineage_id`), and
// the walks below never cross into a version filed under a lineage with a DIFFERENT owner. Pre-flip
// fork/rebase did not check ownership, so history may hold a cross-owner edge (a victim's version as
// the parent of an attacker's); a post-flip fork requires owning the parent, so stopping at the
// boundary costs nothing legitimate. (The census of such edges: the A3 migration report.)

/** Whether `hash` exists and is filed under a lineage `ownerId` owns — O(1), no walk. */
export async function versionFiledForOwner(
  ownerId: string,
  hash: string,
  db: Queryable = appDb
): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM app.authoring_versions v
       JOIN app.blueprint_lineages l ON l.id = v.lineage_id
      WHERE v.version_hash = $1 AND l.owner_id = $2`,
    [hash, ownerId]
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Whether `hash` is in the history (inclusive) of `headHash`, walking only versions filed under a
 * lineage `ownerId` owns. EXISTS-style: one recursive query, nothing pulled into Node, stops at the
 * first hit; an unknown or foreign-filed hash is refused by an O(1) probe BEFORE any walk.
 */
export async function versionInHistoryOf(
  ownerId: string,
  headHash: string,
  hash: string,
  db: Queryable = appDb
): Promise<boolean> {
  if (!(await versionFiledForOwner(ownerId, hash, db))) return false;
  if (headHash === hash) return true;
  const { rowCount } = await db.query(
    `WITH RECURSIVE anc(version_hash, parents) AS (
       SELECT v.version_hash, v.parents
         FROM app.authoring_versions v
         JOIN app.blueprint_lineages l ON l.id = v.lineage_id AND l.owner_id = $1
        WHERE v.version_hash = $2
       UNION
       SELECT v.version_hash, v.parents FROM anc a
         CROSS JOIN LATERAL jsonb_array_elements_text(a.parents) AS p(h)
         JOIN app.authoring_versions v ON v.version_hash = p.h
         JOIN app.blueprint_lineages l ON l.id = v.lineage_id AND l.owner_id = $1
     ) SELECT 1 FROM anc WHERE version_hash = $3 LIMIT 1`,
    [ownerId, headHash, hash]
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Whether `versionHash` is in the ANCESTRY (inclusive) of the head of some lineage `ownerId` owns,
 * inside the owner boundary above. One recursive query seeded from that owner's heads; it stops at
 * the first hit (LIMIT 1); an unknown or foreign-filed hash is refused before any walk.
 */
export async function versionReadableBy(
  ownerId: string,
  versionHash: string,
  db: Queryable = appDb
): Promise<boolean> {
  if (!(await versionFiledForOwner(ownerId, versionHash, db))) return false;
  const { rowCount } = await db.query(
    `WITH RECURSIVE anc(version_hash, parents) AS (
       SELECT v.version_hash, v.parents
         FROM app.blueprint_lineages l
         JOIN app.authoring_versions v ON v.version_hash = l.head_version
         JOIN app.blueprint_lineages vl ON vl.id = v.lineage_id AND vl.owner_id = $1
        WHERE l.owner_id = $1
       UNION
       SELECT v.version_hash, v.parents FROM anc a
         CROSS JOIN LATERAL jsonb_array_elements_text(a.parents) AS p(h)
         JOIN app.authoring_versions v ON v.version_hash = p.h
         JOIN app.blueprint_lineages vl ON vl.id = v.lineage_id AND vl.owner_id = $1
     ) SELECT 1 FROM anc WHERE version_hash = $2 LIMIT 1`,
    [ownerId, versionHash]
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Whether a QuickJS script blob is named by some version filed under a lineage `ownerId` owns. A
 * client-supplied `scriptRef` must pass this (or be written by the request's own reshaper), so a
 * known content address is not a way to probe for or reuse another tenant's script.
 */
export async function scriptReferencedByOwner(
  ownerId: string,
  address: string,
  db: Queryable = appDb
): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM app.authoring_version_refs r
       JOIN app.authoring_versions v ON v.version_hash = r.version_hash
       JOIN app.blueprint_lineages l ON l.id = v.lineage_id
      WHERE r.blob_address = $1 AND l.owner_id = $2 LIMIT 1`,
    [address, ownerId]
  );
  return (rowCount ?? 0) > 0;
}

/**
 * The lineages among `ids` whose HEAD belongs to another lineage (`authoring_versions.lineage_id`
 * is the Experience's `experienceId`): a fork with no edit of its own yet, or the loser of a shared
 * old hash after the rehash. One join, no blob read.
 */
export async function foreignHeadLineages(
  ids: readonly string[],
  db: Queryable = appDb
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await db.query<{ id: string }>(
    `SELECT l.id FROM app.blueprint_lineages l
       JOIN app.authoring_versions v ON v.version_hash = l.head_version
      WHERE l.id = ANY($1) AND v.lineage_id <> l.id`,
    [ids]
  );
  return new Set(rows.map((r) => r.id));
}
