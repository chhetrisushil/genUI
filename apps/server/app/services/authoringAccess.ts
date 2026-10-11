import { UserFacingError } from "../errors";
import { versionInHistoryOf, versionReadableBy } from "../store/authoringAccess";
import { type LineageRecord, getLineage } from "../store/blueprintLineage";

// ── The authorization model of the authoring routes (slice 6.2 / A4b) ────────
// The authoring SERVICE checks nothing (owner and author are inputs). Every route runs through
// these guards first, so the model lives in one place and one unit test:
//
//   lineage          the caller must OWN it. A foreign or unknown id is the SAME 404
//                    ("blueprint not found"): an id is not probeable.
//   version hash     any hash the caller supplies (a merge operand, a rebase target, a fork
//                    barrier, a presubmit/approval/promote/rollback/hydrate subject) must be in
//                    the ANCESTRY of the head of a lineage the caller owns — never merely
//                    "stored", never merely "owned by a lineage the caller owns"
//                    (`authoring_versions.lineage_id` is not enough: a fork's genesis is its
//                    parent's). A version outside it is the SAME 404 ("version not found").
//                    The walk NEVER crosses into a version filed under another owner's lineage
//                    (store/authoringAccess.ts): a pre-flip unchecked fork/rebase may have left
//                    such an edge, and it must not make the victim's history readable.
//   author, owner    the authenticated principal, never a request field.
//
// `AccessDeps` is the storage seam so the guards unit-test against a fake.

export interface AccessDeps {
  getLineage(id: string): Promise<LineageRecord | undefined>;
  /** Whether `hash` is in the history of `headHash`, inside `ownerId`'s boundary (no foreign-owner version). */
  inHistory(ownerId: string, headHash: string, hash: string): Promise<boolean>;
  /** Whether the hash is in the ancestry of the head of some lineage `ownerId` owns. */
  versionReadableBy(ownerId: string, versionHash: string): Promise<boolean>;
}

export const NO_SUCH_BLUEPRINT = "blueprint not found";
export const NO_SUCH_VERSION = "version not found";

export function createAuthoringAccess(deps: AccessDeps) {
  /** The lineage, if `userId` owns it; the same 404 for unknown and foreign. */
  async function ownedLineage(userId: string, id: string): Promise<LineageRecord> {
    const lineage = await deps.getLineage(id);
    if (lineage === undefined || lineage.ownerId !== userId)
      throw new UserFacingError(NO_SUCH_BLUEPRINT, 404);
    return lineage;
  }

  /** `hash` is in the ancestry of the head of a lineage `userId` owns. */
  async function readableVersion(userId: string, hash: string): Promise<void> {
    if (typeof hash !== "string" || hash === "" || !(await deps.versionReadableBy(userId, hash)))
      throw new UserFacingError(NO_SUCH_VERSION, 404);
  }

  /**
   * `hash` is in the history of lineage `lineageId`'s OWN head (and the caller owns that lineage):
   * the subject of presubmit / approval / promote / rollback / hydrate / release-locales.
   */
  async function versionOfOwned(
    userId: string,
    lineageId: string,
    hash: string
  ): Promise<LineageRecord> {
    const lineage = await ownedLineage(userId, lineageId);
    if (
      typeof hash !== "string" ||
      hash === "" ||
      !(await deps.inHistory(userId, lineage.headVersion, hash))
    )
      throw new UserFacingError(NO_SUCH_VERSION, 404);
    return lineage;
  }

  return { ownedLineage, readableVersion, versionOfOwned };
}

export type AuthoringAccess = ReturnType<typeof createAuthoringAccess>;

export const authoringAccess = createAuthoringAccess({
  getLineage: (id) => getLineage(id),
  inHistory: (o, head, h) => versionInHistoryOf(o, head, h),
  versionReadableBy: (o, h) => versionReadableBy(o, h),
});
