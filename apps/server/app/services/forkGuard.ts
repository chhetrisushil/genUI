import { UserFacingError } from "../errors";
import { VersionRefused } from "../store/experiences";

// ── A fork racing its source's deletion ─────────────────────────────────────────────────────
// Deleting a dashboard deletes the versions and blobs only it referenced (retention). A fork of
// it running at that moment can find its source gone: the source version or its bytes vanish
// under the read, or the copy's reference to a just-deleted script blob fails the
// `experience_refs` foreign key. When — and only when — a fresh read confirms the source
// dashboard no longer exists, that is answered 404 "dashboard not found", never a 500. Not 409:
// a retry cannot succeed (the source is deleted), so "try again" would mislead. The same
// failure with the source still there is a real fault and surfaces unchanged. The half-made copy
// is rolled back on ANY failure.

/** Postgres SQLSTATE for a foreign-key violation. */
const FOREIGN_KEY_VIOLATION = "23503";

/** The failures a deleted source produces — confirmed against the source before being believed. */
function lookslikeSourceGone(err: unknown): boolean {
  if ((err as { code?: unknown } | null)?.code === FOREIGN_KEY_VIOLATION) return true;
  if (err instanceof VersionRefused) return err.findingCode === "artifact-missing";
  return err instanceof UserFacingError && err.status === 404;
}

/** Run a fork's writes; on failure roll the copy back, and answer a DELETED source as 404. */
export async function forkOrGone<T>(
  work: () => Promise<T>,
  rollback: () => Promise<void>,
  /** A fresh read: does the source dashboard still exist? */
  sourceExists: () => Promise<boolean>
): Promise<T> {
  try {
    return await work();
  } catch (err) {
    await rollback().catch((rb: unknown) => {
      console.error("[fork] rolling back a failed fork failed:", rb);
    });
    if (lookslikeSourceGone(err) && !(await sourceExists()))
      throw new UserFacingError("dashboard not found", 404);
    throw err;
  }
}
