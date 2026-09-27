import type { Experience } from "@loom-ui/core";
import { getExperience, putExperience } from "@loom-ui/core/log";
import type { ContentRef } from "@loom/plugin-content";
import { UserFacingError } from "../errors";
import { type Queryable, TieredContentStore } from "./content";
import { appDb } from "./db";

// ── Experience versions ──────────────────────────────────────────────────────
// A checkpoint points at a sealed Experience by its versionHash. The bytes live in the
// content store (Postgres behind a memory tier, attached at boot in main.ts); the row in
// `app.experience_versions` maps the hash to the blob. Every read goes through loom-ui's
// `getExperience`, which re-mints the hash from the parsed bytes — a tampered, corrupt or
// missing blob is REFUSED (500), never served.

/** Sealed Experiences by content address. Postgres is attached at boot (main.ts). */
export const experienceBlobs = new TieredContentStore();

/** Store `exp` as a version of `dashboardId` (sealed here if it is not already). Idempotent. */
export async function putVersion(
  dashboardId: string,
  exp: Experience
): Promise<{ versionHash: string; ref: ContentRef }> {
  const put = await putExperience(experienceBlobs, exp);
  if (!put.ok) {
    throw new UserFacingError(`cannot store the dashboard's artifact: ${put.finding.message}`, 500);
  }
  const versionHash = put.experience.versionHash;
  // `dashboard_id` is ADVISORY (first writer wins on a shared hash): authorise through the
  // checkpoint's dashboard, never through this column.
  await appDb.query(
    `INSERT INTO app.experience_versions (version_hash, dashboard_id, content_ref)
     VALUES ($1, $2, $3) ON CONFLICT (version_hash) DO NOTHING`,
    [versionHash, dashboardId, put.ref.__loomContent]
  );
  await recordRefs(appDb, versionHash, refsOf(put.experience, put.ref.__loomContent));
  return { versionHash, ref: put.ref };
}

/** Every blob a version needs: its own bytes and each QuickJS script its providers name. */
export function refsOf(exp: Experience, contentRef: string): string[] {
  const out = new Set<string>([contentRef]);
  for (const spec of Object.values(exp.providers))
    if (spec.reshaping.engine === "QuickJS") out.add(spec.reshaping.scriptRef);
  return [...out];
}

export async function recordRefs(
  db: Queryable,
  versionHash: string,
  addresses: string[]
): Promise<void> {
  if (addresses.length === 0) return;
  await db.query(
    `INSERT INTO app.experience_refs (version_hash, blob_address)
     SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`,
    [versionHash, addresses]
  );
}

/**
 * Record the references of every version written before `app.experience_refs` existed (this
 * branch's own rows). Idempotent: a version that has any reference row is skipped. Run at boot,
 * after the durable content store is attached. Returns how many versions it recorded.
 */
export async function backfillExperienceRefs(): Promise<number> {
  const { rows } = await appDb.query<{ version_hash: string; content_ref: string }>(
    `SELECT v.version_hash, v.content_ref FROM app.experience_versions v
      WHERE NOT EXISTS (SELECT 1 FROM app.experience_refs r WHERE r.version_hash = v.version_hash)`
  );
  let done = 0;
  for (const r of rows) {
    try {
      const exp = await getVersion(r.version_hash);
      await recordRefs(appDb, r.version_hash, refsOf(exp, r.content_ref));
      done += 1;
    } catch (err) {
      // A version that cannot be read (tampered/missing) keeps no refs; its blob is still
      // protected by the content_ref FK, and the log names it.
      console.warn(`[retention] could not record refs of ${r.version_hash}:`, err);
    }
  }
  return done;
}

/**
 * Inside `db`'s transaction, after the dashboard's checkpoints are gone: delete the versions in
 * `candidates` that no remaining checkpoint references, then the blobs those versions referenced
 * that nothing references any more (another dashboard's fork or restore sharing a hash or a
 * script keeps it). Returns the deleted blob addresses (callers forget their cached copies).
 */
export async function collectUnreferenced(db: Queryable, candidates: string[]): Promise<string[]> {
  if (candidates.length === 0) return [];
  const { rows: free } = await db.query<{ version_hash: string; content_ref: string }>(
    `SELECT v.version_hash, v.content_ref FROM app.experience_versions v
      WHERE v.version_hash = ANY($1)
        AND NOT EXISTS (SELECT 1 FROM app.checkpoints c WHERE c.version_hash = v.version_hash)
      FOR UPDATE`,
    [candidates]
  );
  if (free.length === 0) return [];
  const hashes = free.map((f) => f.version_hash);
  // The blobs those versions name — collected BEFORE the versions (and, by cascade, their refs)
  // go; the content_ref too, for a version written before refs were recorded.
  const { rows: named } = await db.query<{ blob_address: string }>(
    "SELECT DISTINCT blob_address FROM app.experience_refs WHERE version_hash = ANY($1)",
    [hashes]
  );
  const blobCandidates = [
    ...new Set([...named.map((n) => n.blob_address), ...free.map((f) => f.content_ref)]),
  ];
  await db.query("DELETE FROM app.experience_versions WHERE version_hash = ANY($1)", [hashes]);
  const { rows: blobs } = await db.query<{ address: string }>(
    `DELETE FROM app.content_blobs b
      WHERE b.address = ANY($1)
        AND NOT EXISTS (SELECT 1 FROM app.experience_refs r WHERE r.blob_address = b.address)
        AND NOT EXISTS (SELECT 1 FROM app.experience_versions v WHERE v.content_ref = b.address)
      RETURNING b.address`,
    [blobCandidates]
  );
  return blobs.map((b) => b.address);
}

/** The sealed Experience at `versionHash`, verified against its bytes. 404 when unknown. */
export async function getVersion(versionHash: string): Promise<Experience> {
  const { rows } = await appDb.query(
    "SELECT content_ref FROM app.experience_versions WHERE version_hash = $1",
    [versionHash]
  );
  const ref = rows[0]?.content_ref as string | undefined;
  if (ref === undefined) throw new UserFacingError("dashboard version not found", 404);
  const got = await getExperience(experienceBlobs, { __loomContent: ref });
  if (!got.ok) {
    // The finding CODE (artifact-tampered / -invalid / -missing / -unhashable) leads the
    // message: loom-ui's tamper message alone ("does not match") does not name the failure.
    throw new UserFacingError(
      `dashboard artifact ${versionHash} refused (${got.finding.code}): ${got.finding.message}`,
      500
    );
  }
  if (got.experience.versionHash !== versionHash) {
    throw new UserFacingError(
      `dashboard artifact ${versionHash} resolved to ${got.experience.versionHash}`,
      500
    );
  }
  return got.experience;
}
