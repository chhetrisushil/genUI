import type { ContentRef } from "@loomwork/plugin-content";
import type { Experience } from "@loomwork/ui-core";
import { getExperience, putExperience } from "@loomwork/ui-core/log";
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
  // `putExperience` stores canonical bytes (loom-ui G19): one address per version, whatever order
  // the keys arrived in (a flow output read back from the event log is reordered by JSONB).
  const put = await putExperience(experienceBlobs, exp);
  if (!put.ok) {
    throw new UserFacingError(`cannot store the dashboard's artifact: ${put.finding.message}`, 500);
  }
  const versionHash = put.experience.versionHash;
  // The version row and its references commit TOGETHER: a reference that cannot be recorded
  // (a script deleted by a racing retention) rolls the row back, and the Experience bytes just
  // put — which carry the private generate prompt — are deleted again unless something else
  // references them. Never a version without its refs, never orphaned prompt bytes.
  const client = await appDb.connect();
  try {
    await client.query("BEGIN");
    // `dashboard_id` is ADVISORY (first writer wins on a shared hash): authorise through the
    // checkpoint's dashboard, never through this column.
    await client.query(
      `INSERT INTO app.experience_versions (version_hash, dashboard_id, content_ref, refs_recorded_at)
       VALUES ($1, $2, $3, now()) ON CONFLICT (version_hash) DO NOTHING`,
      [versionHash, dashboardId, put.ref.__loomContent]
    );
    await recordRefs(client, versionHash, refsOf(put.experience, put.ref.__loomContent));
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    await experienceBlobs.delete(put.ref).catch(() => undefined); // reference-aware
    throw err;
  } finally {
    client.release();
  }
  return { versionHash, ref: put.ref };
}

/** A version the store cannot serve, by loom-ui's finding code (`artifact-missing`, …). */
export class VersionRefused extends UserFacingError {
  constructor(
    readonly versionHash: string,
    readonly findingCode: string,
    detail: string
  ) {
    super(`dashboard artifact ${versionHash} refused (${findingCode}): ${detail}`, 500);
    this.name = "VersionRefused";
  }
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
 * Record the references of every version written before `app.experience_refs` existed. Each
 * version is attempted ONCE (`refs_recorded_at` marks it, whatever the outcome), so a version
 * that cannot be read is warned about once, not every boot. References are recorded one by one:
 * a script that no longer exists is skipped while the version's other blobs are still
 * protected; an unreadable version still records its own bytes (`content_ref`). Returns how
 * many versions it visited.
 */
export async function backfillExperienceRefs(): Promise<number> {
  const { rows } = await appDb.query<{ version_hash: string; content_ref: string }>(
    "SELECT version_hash, content_ref FROM app.experience_versions WHERE refs_recorded_at IS NULL"
  );
  for (const r of rows) {
    let addresses = [r.content_ref];
    try {
      addresses = refsOf(await getVersion(r.version_hash), r.content_ref);
    } catch (err) {
      console.warn(
        `[retention] ${r.version_hash} is unreadable; only its own bytes are kept:`,
        err
      );
    }
    await appDb.query(
      `INSERT INTO app.experience_refs (version_hash, blob_address)
       SELECT $1, a FROM unnest($2::text[]) AS a
        WHERE EXISTS (SELECT 1 FROM app.content_blobs b WHERE b.address = a)
       ON CONFLICT DO NOTHING`,
      [r.version_hash, addresses]
    );
    await appDb.query(
      "UPDATE app.experience_versions SET refs_recorded_at = now() WHERE version_hash = $1",
      [r.version_hash]
    );
  }
  return rows.length;
}

/**
 * Collect every version no checkpoint references whose dashboard no longer exists — what a
 * crash (or a lost race) between putting a version and committing its checkpoint leaves behind
 * once the dashboard is deleted. Reference-aware (`collectUnreferenced`). Run at boot and
 * periodically. Returns the deleted blob addresses.
 */
export async function sweepOrphanVersions(
  /** Versions younger than this are left alone: an in-flight writer (a fork/restore sharing the
   * hash, between putting it and inserting its checkpoint) is never raced in practice. */
  graceSeconds = 3600
): Promise<string[]> {
  const client = await appDb.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ version_hash: string }>(
      `SELECT v.version_hash FROM app.experience_versions v
        WHERE NOT EXISTS (SELECT 1 FROM app.checkpoints c WHERE c.version_hash = v.version_hash)
          AND NOT EXISTS (SELECT 1 FROM app.dashboards d WHERE d.id = v.dashboard_id)
          AND v.created_at < now() - make_interval(secs => $1)`,
      [graceSeconds]
    );
    const gone = await collectUnreferenced(
      client,
      rows.map((r) => r.version_hash)
    );
    await client.query("COMMIT");
    for (const a of gone) experienceBlobs.forgetCached(a);
    return gone;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** Collect one version if nothing references it (a checkpoint write that failed after putting
 * it). Reference-aware; errors are logged, never thrown (the caller is already failing). */
export async function collectIfOrphan(versionHash: string): Promise<void> {
  const client = await appDb.connect();
  try {
    await client.query("BEGIN");
    const gone = await collectUnreferenced(client, [versionHash]);
    await client.query("COMMIT");
    for (const a of gone) experienceBlobs.forgetCached(a);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    console.warn(`[retention] could not collect orphan version ${versionHash}:`, err);
  } finally {
    client.release();
  }
}

/**
 * Inside `db`'s transaction, after the dashboard's checkpoints are gone: delete the versions in
 * `candidates` that no remaining checkpoint references, then the blobs those versions referenced
 * that nothing references any more (another dashboard's fork or restore sharing a hash or a
 * script keeps it). A blob an AUTHORING version names (`app.authoring_version_refs`: a QuickJS
 * script is content-addressed and may be shared by a dashboard and a blueprint) is kept too.
 * Returns the deleted blob addresses (callers forget their cached copies).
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
        AND NOT EXISTS (SELECT 1 FROM app.authoring_version_refs ar WHERE ar.blob_address = b.address)
        AND NOT EXISTS (SELECT 1 FROM app.authoring_versions av WHERE av.content_ref = b.address)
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
    throw new VersionRefused(versionHash, got.finding.code, got.finding.message);
  }
  if (got.experience.versionHash !== versionHash) {
    throw new UserFacingError(
      `dashboard artifact ${versionHash} resolved to ${got.experience.versionHash}`,
      500
    );
  }
  return got.experience;
}
