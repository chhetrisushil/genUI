import type { Experience } from "@loom-ui/core";
import { getExperience, putExperience } from "@loom-ui/core/log";
import type { ContentRef } from "@loom/plugin-content";
import { UserFacingError } from "../errors";
import { TieredContentStore } from "./content";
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
  return { versionHash, ref: put.ref };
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
