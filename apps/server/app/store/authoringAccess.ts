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

/**
 * Whether `versionHash` is in the ANCESTRY (inclusive) of the head of some lineage `ownerId` owns.
 * One recursive query seeded from that owner's heads; it stops at the first hit (LIMIT 1).
 */
export async function versionReadableBy(
  ownerId: string,
  versionHash: string,
  db: Queryable = appDb
): Promise<boolean> {
  const { rowCount } = await db.query(
    `WITH RECURSIVE anc(version_hash, parents) AS (
       SELECT v.version_hash, v.parents
         FROM app.blueprint_lineages l
         JOIN app.authoring_versions v ON v.version_hash = l.head_version
        WHERE l.owner_id = $1
       UNION
       SELECT v.version_hash, v.parents FROM anc a
         CROSS JOIN LATERAL jsonb_array_elements_text(a.parents) AS p(h)
         JOIN app.authoring_versions v ON v.version_hash = p.h
     ) SELECT 1 FROM anc WHERE version_hash = $2 LIMIT 1`,
    [ownerId, versionHash]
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
