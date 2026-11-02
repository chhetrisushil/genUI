import { viewDigest } from "@loom/workflow-runtime";
import { UserFacingError } from "../errors";
import { getAuthoringVersion } from "../store/authoringVersions";
import type { ApprovalRecord } from "../store/governance";

// ── What an approver is shown, as one digest (loom ADR 0117) ─────────────────
// The approver's review surfaces (the inbox's `GET …/approvals/:id/preview`, the governance
// panel's approval rows) present ONE approval: this blueprint, this sealed version, this
// presubmit report, this quorum and roster. `reviewDigest` is a canonical SHA-256 over exactly
// those facts. It is
//   - recorded on the durable gate at park time (`ctx.suspend({ viewDigest })`),
//   - returned to the approver with the review payload,
//   - required on every vote, and recomputed from the CURRENT stored artifact at vote time,
// so a vote whose digest no longer matches what is stored is refused, not counted.
//
// The version CONTENT is bound by `versionHash`: it is a content address (the Experience's own
// hash, `experienceId` inside it) and `getAuthoringVersion` re-reads the blob through the
// tamper-checking content store and refuses a blob that resolves to any other hash. Likewise
// `reportHash` is the presubmit report's content address. Digesting the hashes therefore binds the
// content without re-serialising a large tree on every vote, while `currentReviewDigest` still
// proves the version RESOLVES to that hash right now (a deleted or corrupted blob fails closed).
//
// NOT in the digest: renderer inputs that live outside the sealed artifact (the owner's user
// component catalogue, translation files, the viewer's locale). Locale in particular would make
// the digest differ per viewer for the same artifact. Those are re-checked at promote time
// (renderer coverage, pin freshness, release locales), not at vote time.

/** Bumps when the set of digested fields changes, so an old digest can never equal a new one. */
const REVIEW_SCHEMA = "genui.approval-review/v1";

/** The facts an approver reviews. Structural so the submit path (which has them in hand) and the
 * vote path (which reads an ApprovalRecord) compute the identical value. */
export interface ReviewSubject {
  approvalId: string;
  blueprintId: string;
  versionHash: string;
  reportHash: string;
  requiredQuorum: number;
  approvers: readonly string[];
}

/** Pure: the canonical digest of `s`. The roster is sorted (its order carries no meaning). */
export function reviewDigest(s: ReviewSubject): string {
  return viewDigest({
    schema: REVIEW_SCHEMA,
    approvalId: s.approvalId,
    blueprintId: s.blueprintId,
    versionHash: s.versionHash,
    reportHash: s.reportHash,
    requiredQuorum: s.requiredQuorum,
    approvers: [...s.approvers].sort(),
  });
}

export const subjectOfApproval = (a: ApprovalRecord): ReviewSubject => ({
  approvalId: a.id,
  blueprintId: a.blueprintId,
  versionHash: a.versionHash,
  reportHash: a.reportHash,
  requiredQuorum: a.requiredQuorum,
  approvers: a.approvers,
});

/**
 * The digest of what is stored for `approval` NOW. Fails closed (409) when the bound version no
 * longer resolves, rather than digesting a hash nobody can look at.
 */
export async function currentReviewDigest(approval: ApprovalRecord): Promise<string> {
  const version = await getAuthoringVersion(approval.versionHash);
  if (version === undefined || version.versionHash !== approval.versionHash)
    throw new UserFacingError(
      "the version under review is no longer available — reload the approval",
      409
    );
  return reviewDigest(subjectOfApproval(approval));
}
