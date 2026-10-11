import type { Finding } from "@loom-ui/core";
import { type Experience, Experience as ExperienceSchema } from "@loom-ui/core";
import { getExperience, putExperience } from "@loom-ui/core/log";
import type { ContentRef } from "@loom/plugin-content";
import { UserFacingError } from "../errors";
import type { Queryable } from "./content";
import { appDb } from "./db";
import { VersionRefused, experienceBlobs, refsOf } from "./experiences";

// ── Authoring versions (slice 6.2 / A2) ──────────────────────────────────────
// A sealed authoring Experience by its versionHash, in `app.authoring_versions` — NOT in
// `app.experience_versions`. That table belongs to the dashboard path, whose orphan sweep reaps
// any version no checkpoint references; nothing references an authoring version, so one stored
// there would be reaped on the next boot. The bytes are the same kind of blob (the tiered
// Postgres content store, read back through loom-ui's tamper-checking `getExperience`), and
// `app.authoring_version_refs` names every blob a version needs so the dashboard retention
// (`collectUnreferenced`, `PgContentStore.delete`) keeps a script a blueprint shares.
//
// `lineage_id` is the Experience's `experienceId`, which is inside the hash: a version has
// exactly one owning lineage (a fork's barrier belongs to the PARENT; the child's first version
// is stamped with the child's id by `applyOp`).

export interface AuthoringVersionSummary {
  versionHash: string;
  lineageId: string;
  parents: string[];
  author: string;
  sourceKind: string;
  createdAt: string;
}

/** What `blueprintToExperience` could not carry (A1's `LegacySidecar`), plus its findings. */
export interface LegacyRecord {
  oldHash: string;
  legacyBlueprintId?: string | undefined;
  legacyParents: readonly string[];
  /** The old `{minSdkVersion, components}` floor, verbatim. */
  legacyFloor: unknown;
  findings?: readonly Finding[] | undefined;
}

export interface InsertOptions {
  /** Keep the original creation time (the migration); default `clock_timestamp()`. */
  createdAt?: string | undefined;
  /** Record the old -> new mapping and sidecar in the SAME transaction (the migration). */
  legacy?: LegacyRecord | undefined;
}

/** The blob a sealed Experience was put under, and the Experience as stored (canonical). */
export interface PreparedVersion {
  experience: Experience;
  ref: ContentRef;
}

/** Put the sealed bytes of `exp` in the content store (idempotent, canonical). Refuses nothing else. */
export async function prepareAuthoringVersion(exp: Experience): Promise<PreparedVersion> {
  const put = await putExperience(experienceBlobs, exp);
  if (!put.ok) {
    throw new UserFacingError(`cannot store the authoring artifact: ${put.finding.message}`, 500);
  }
  return { experience: put.experience, ref: put.ref };
}

/**
 * Insert the version row and its references through `db` (a transaction's client). Idempotent on
 * the hash. A reference that cannot be recorded (a script deleted by a racing retention) fails
 * the foreign key, so the caller's transaction rolls back: never a version without its blobs.
 */
export async function insertAuthoringVersion(
  db: Queryable,
  p: PreparedVersion,
  opts: InsertOptions = {}
): Promise<void> {
  const exp = p.experience;
  const ins = await db.query(
    `INSERT INTO app.authoring_versions
       (version_hash, lineage_id, parents, author, source_kind, created_at, content_ref)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, clock_timestamp()), $7)
     ON CONFLICT (version_hash) DO NOTHING`,
    [
      exp.versionHash,
      exp.experienceId,
      JSON.stringify(exp.parents),
      exp.meta.author,
      exp.meta.sourceKind,
      opts.createdAt ?? null,
      p.ref.__loomContent,
    ]
  );
  if ((ins.rowCount ?? 0) === 0) {
    // The version already existed. Its row may name a DIFFERENT blob (the same hash stored under
    // another encoding): pinning this call's blob would leak it for good, so record nothing for
    // it and drop the bytes just written (reference-aware: the existing version's own stay).
    const { rows } = await db.query<{ content_ref: string }>(
      "SELECT content_ref FROM app.authoring_versions WHERE version_hash = $1",
      [exp.versionHash]
    );
    if (rows[0]?.content_ref !== p.ref.__loomContent) await discardPrepared([p]);
  } else {
    await db.query(
      `INSERT INTO app.authoring_version_refs (version_hash, blob_address)
       SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`,
      [exp.versionHash, refsOf(exp, p.ref.__loomContent)]
    );
  }
  if (opts.legacy !== undefined) await recordLegacySidecar(db, exp, opts.legacy);
}

/** Delete the blobs of versions whose insert did not commit (reference-aware: shared blobs stay). */
export async function discardPrepared(prepared: readonly PreparedVersion[]): Promise<void> {
  for (const p of prepared) await experienceBlobs.delete(p.ref).catch(() => undefined);
}

/**
 * Store `exp` as an authoring version in its OWN transaction (row + refs together; the bytes
 * just put are deleted again, reference-aware, if the commit fails). Idempotent.
 */
export async function putAuthoringVersion(
  exp: Experience,
  opts: InsertOptions = {}
): Promise<{ versionHash: string; ref: ContentRef }> {
  const prepared = await prepareAuthoringVersion(exp);
  const client = await appDb.connect();
  try {
    await client.query("BEGIN");
    await insertAuthoringVersion(client, prepared, opts);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    await discardPrepared([prepared]);
    throw err;
  } finally {
    client.release();
  }
  return { versionHash: prepared.experience.versionHash, ref: prepared.ref };
}

/**
 * Record the old -> new hash and the legacy sidecar (A1: floor, parents, blueprint id). Idempotent
 * for the same pair; the same old hash mapped to a DIFFERENT new hash throws (the migration must
 * never rewrite history). Returns the OTHER old hashes already mapped to this new hash: old -> new
 * is many-to-one (the floor is not in the hash), and a colliding hash is the caller's to report.
 */
export async function recordLegacySidecar(
  db: Queryable,
  exp: Pick<Experience, "versionHash" | "experienceId">,
  rec: LegacyRecord
): Promise<{ collidesWith: string[] }> {
  const { rows: existing } = await db.query<{ new_hash: string }>(
    "SELECT new_hash FROM app.authoring_hash_map WHERE old_hash = $1",
    [rec.oldHash]
  );
  const was = existing[0]?.new_hash;
  if (was !== undefined && was !== exp.versionHash) {
    throw new Error(
      `authoring_hash_map: ${rec.oldHash} is already mapped to ${was}, not ${exp.versionHash}`
    );
  }
  if (was === undefined) {
    await db.query(
      `INSERT INTO app.authoring_hash_map
         (old_hash, new_hash, lineage_id, legacy_blueprint_id, legacy_parents, legacy_floor, findings)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        rec.oldHash,
        exp.versionHash,
        exp.experienceId,
        rec.legacyBlueprintId ?? null,
        JSON.stringify(rec.legacyParents),
        rec.legacyFloor === undefined ? null : JSON.stringify(rec.legacyFloor),
        JSON.stringify(rec.findings ?? []),
      ]
    );
  }
  const { rows } = await db.query<{ old_hash: string }>(
    "SELECT old_hash FROM app.authoring_hash_map WHERE new_hash = $1 AND old_hash <> $2 ORDER BY old_hash",
    [exp.versionHash, rec.oldHash]
  );
  return { collidesWith: rows.map((r) => r.old_hash) };
}

/**
 * The vocabulary floors the A3 rehash recorded verbatim for `newHash` (one per old hash that
 * mapped to it: old -> new is many-to-one, the floor is not in the hash). Empty for a version
 * written after the migration. The Experience's own floor is `{types: []}`, so this is where the
 * old `{minSdkVersion, components}` lives.
 */
export async function legacyFloorsOf(newHash: string, db: Queryable = appDb): Promise<unknown[]> {
  const { rows } = await db.query<{ legacy_floor: unknown }>(
    "SELECT legacy_floor FROM app.authoring_hash_map WHERE new_hash = $1 AND legacy_floor IS NOT NULL ORDER BY old_hash",
    [newHash]
  );
  return rows.map((r) => r.legacy_floor);
}

/** The sealed Experience at `versionHash`, verified against its bytes; undefined when unknown. */
export async function getAuthoringVersion(versionHash: string): Promise<Experience | undefined> {
  const { rows } = await appDb.query(
    "SELECT content_ref FROM app.authoring_versions WHERE version_hash = $1",
    [versionHash]
  );
  const ref = rows[0]?.content_ref as string | undefined;
  if (ref === undefined) return undefined;
  const got = await getExperience(experienceBlobs, { __loomContent: ref });
  if (!got.ok) throw new VersionRefused(versionHash, got.finding.code, got.finding.message);
  if (got.experience.versionHash !== versionHash) {
    throw new UserFacingError(
      `authoring artifact ${versionHash} resolved to ${got.experience.versionHash}`,
      500
    );
  }
  return ExperienceSchema.parse(got.experience);
}

const toSummary = (r: Record<string, unknown>): AuthoringVersionSummary => ({
  versionHash: r.version_hash as string,
  lineageId: r.lineage_id as string,
  parents: r.parents as string[],
  author: r.author as string,
  sourceKind: r.source_kind as string,
  createdAt: new Date(r.created_at as string).toISOString(),
});

/** Every version a lineage owns, oldest first, WITHOUT loading a blob (the version graph). */
export async function listAuthoringVersions(lineageId: string): Promise<AuthoringVersionSummary[]> {
  const { rows } = await appDb.query(
    `SELECT version_hash, lineage_id, parents, author, source_kind, created_at
       FROM app.authoring_versions WHERE lineage_id = $1 ORDER BY seq ASC`,
    [lineageId]
  );
  return rows.map(toSummary);
}

export async function getAuthoringSummary(
  versionHash: string
): Promise<AuthoringVersionSummary | undefined> {
  const { rows } = await appDb.query(
    `SELECT version_hash, lineage_id, parents, author, source_kind, created_at
       FROM app.authoring_versions WHERE version_hash = $1`,
    [versionHash]
  );
  return rows[0] === undefined ? undefined : toSummary(rows[0]);
}

/**
 * `versionHash` and every ancestor, as hash -> parents, in ONE recursive query (the merge-base
 * search needs the whole DAG, never a blob). A dangling parent is simply absent from the map.
 */
export async function authoringAncestry(versionHash: string): Promise<Map<string, string[]>> {
  const { rows } = await appDb.query<{ version_hash: string; parents: string[] }>(
    `WITH RECURSIVE anc(version_hash, parents) AS (
       SELECT version_hash, parents FROM app.authoring_versions WHERE version_hash = $1
       UNION
       SELECT v.version_hash, v.parents FROM anc a
         CROSS JOIN LATERAL jsonb_array_elements_text(a.parents) AS p(h)
         JOIN app.authoring_versions v ON v.version_hash = p.h
     ) SELECT version_hash, parents FROM anc`,
    [versionHash]
  );
  return new Map(rows.map((r) => [r.version_hash, r.parents]));
}

// ── The boot guard (plan 4.6, U6: migrate-before-serve) ──────────────────────

/** The id the rehash migration (A3) records in `app.schema_migrations`. */
export const AUTHORING_MIGRATION_ID = "2026-10-authoring-experience";
/** The drop migration (6.3 X1): after it, there is nothing legacy left to migrate. */
export const DROP_MIGRATION_ID = "2026-10-drop-legacy";

/**
 * Whether the authoring store may be served: the rehash migration has run, the legacy drop has run,
 * or there is nothing legacy to migrate (no `blueprint_versions` table, or no row in it). Routes
 * answer 503 until it holds (A4b).
 *
 * After the 6.3 drop `app.blueprint_versions` does not exist, so it is asked about with
 * `to_regclass` FIRST and only queried when it is there (a statement that names a missing table
 * fails at parse time, whatever its OR short-circuits).
 */
export async function authoringReady(db: Queryable = appDb): Promise<boolean> {
  const { rows } = await db.query<{ done: boolean; legacy: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM app.schema_migrations WHERE id = ANY($1)) AS done,
            to_regclass('app.blueprint_versions') IS NOT NULL AS legacy`,
    [[AUTHORING_MIGRATION_ID, DROP_MIGRATION_ID]]
  );
  if (rows[0]?.done === true || rows[0]?.legacy !== true) return rows[0] !== undefined;
  const left = await db.query<{ empty: boolean }>(
    "SELECT NOT EXISTS (SELECT 1 FROM app.blueprint_versions) AS empty"
  );
  return left.rows[0]?.empty === true;
}

export async function assertAuthoringReady(db: Queryable = appDb): Promise<void> {
  if (!(await authoringReady(db)))
    throw new UserFacingError("authoring data not migrated — run migrate:authoring", 503);
}
