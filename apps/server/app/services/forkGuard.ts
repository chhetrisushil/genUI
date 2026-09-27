import { UserFacingError } from "../errors";

// ── A fork racing its source's deletion ─────────────────────────────────────────────────────
// Deleting a dashboard deletes the versions and blobs only it referenced (retention). A fork of
// it running at that moment can find its source gone: the source version or its bytes vanish
// under the read, or the copy's reference to a just-deleted script blob fails the
// `experience_refs` foreign key. That is the source no longer existing — answered 404
// "dashboard not found", never a 500. Not 409: a retry cannot succeed (the source is deleted),
// so "try again" would mislead. The half-made copy is rolled back on ANY failure.

/** Postgres SQLSTATE for a foreign-key violation. */
const FOREIGN_KEY_VIOLATION = "23503";

function sourceGone(err: unknown): boolean {
  if ((err as { code?: unknown })?.code === FOREIGN_KEY_VIOLATION) return true;
  if (err instanceof UserFacingError) {
    if (err.status === 404) return true;
    // getVersion's refusal when the version row outlived its bytes for a moment.
    if (err.status === 500 && err.message.includes("(artifact-missing)")) return true;
  }
  return false;
}

/** Run a fork's writes; on failure roll the copy back, and answer a vanished source as 404. */
export async function forkOrGone<T>(
  work: () => Promise<T>,
  rollback: () => Promise<void>
): Promise<T> {
  try {
    return await work();
  } catch (err) {
    await rollback().catch((rb: unknown) => {
      console.error("[fork] rolling back a failed fork failed:", rb);
    });
    if (sourceGone(err)) throw new UserFacingError("dashboard not found", 404);
    throw err;
  }
}
