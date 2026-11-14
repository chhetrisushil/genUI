import { viewDigest } from "@loomwork/workflow-runtime";
import { UserFacingError } from "../errors";
import { getAuthoringVersion } from "../store/authoringVersions";
import { getLineage } from "../store/blueprintLineage";
import type { ApprovalRecord } from "../store/governance";
import { getUserComponents } from "./userComponents";

// ── What an approver is shown, as one digest (loom ADR 0117) ─────────────────
// The approver's review surfaces (the inbox's `GET …/approvals/:id/preview`, the governance
// panel's approval rows) present ONE approval: this blueprint, this sealed version, this
// presubmit report, this quorum and roster, drawn with the owner's components under the lineage's
// title. `reviewDigest` is a canonical SHA-256 over exactly those facts. It is
//   - recorded on the durable gate at park time (`ctx.suspend({ viewDigest })`),
//   - returned to the approver with the review payload,
//   - required on every vote, and recomputed from what is stored NOW at vote time,
// so a vote whose digest no longer matches is refused (409), not counted.
//
// WHAT IS BOUND
//   - approvalId, blueprintId, requiredQuorum, the approver roster (immutable approval fields);
//   - versionHash and reportHash. Both are content addresses; `getAuthoringVersion` re-reads the
//     blob through the tamper-checking store and refuses one that resolves to another hash, so
//     the version CONTENT is bound without re-serialising a tree on every vote;
//   - the CREATOR-controlled, viewer-independent render inputs the preview draws: the lineage
//     title and the owner's user-component definitions (`renderingDigest`). The creator can edit
//     both after submitting, which is the one way what an approver saw can really change under
//     the two-person rule. If they do, votes are refused until the creator resubmits (a new
//     approval, a new gate, a fresh digest).
//
// WHAT IS NOT: the viewer's locale and translation files (they differ per viewer for the same
// artifact), and built-in widgets (they change only with a deploy, which must not strand every
// pending approval). Renderer coverage, pin freshness and release locales are re-checked at
// promote time.
//
// Every field of an approval record is immutable (only `status` is ever updated), so for the
// record-derived fields a mismatch is reachable only through a wrong client value, a re-pointing
// migration or a corrupted store; the rendering inputs are the ones that can legitimately move.

/** Bumps when the set of digested fields changes, so an old digest can never equal a new one. */
const REVIEW_SCHEMA = "genui.approval-review/v2";

/** The facts an approver reviews. Structural so the submit path (which has them in hand) and the
 * vote path (which reads an ApprovalRecord) compute the identical value. */
export interface ReviewSubject {
  approvalId: string;
  blueprintId: string;
  versionHash: string;
  reportHash: string;
  requiredQuorum: number;
  approvers: readonly string[];
  /** `renderingDigest` of the lineage title and the owner's components. */
  rendering: string;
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
    rendering: s.rendering,
  });
}

/** Digest of the creator-controlled render inputs: the lineage title and the owner's components. */
export async function renderingDigest(lineage: {
  ownerId: string;
  title: string;
}): Promise<string> {
  const components = (await getUserComponents(lineage.ownerId))
    .map((c) => ({ ...c }))
    .sort((x, y) => (x.type < y.type ? -1 : x.type > y.type ? 1 : 0));
  return viewDigest({ title: lineage.title, components });
}

export const subjectOfApproval = (a: ApprovalRecord, rendering: string): ReviewSubject => ({
  approvalId: a.id,
  blueprintId: a.blueprintId,
  versionHash: a.versionHash,
  reportHash: a.reportHash,
  requiredQuorum: a.requiredQuorum,
  approvers: a.approvers,
  rendering,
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
  const lineage = await getLineage(approval.blueprintId);
  if (lineage === undefined)
    throw new UserFacingError("the blueprint under review is no longer available", 409);
  return reviewDigest(subjectOfApproval(approval, await renderingDigest(lineage)));
}
