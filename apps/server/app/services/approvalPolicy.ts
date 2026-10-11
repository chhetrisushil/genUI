// ── The two-person rule (A4b review P2-3, user ruling) ───────────────────────
// Default: an approval needs a DIFFERENT principal than the one who asked for it.
//   - creating one with no approver other than its creator is refused (422);
//   - the creator's own vote is refused with the same 404 a non-approver gets;
//   - only a LISTED approver may vote, reject included.
// `GENUI_ALLOW_SELF_APPROVAL=1` restores the old single-user behaviour (empty approvers = any
// signed-in user, self-votes allowed) for dev and single-user installs. It is read ONCE, when this
// module loads (boot), and `main.ts` logs it loudly when on.

let allowSelfApproval = process.env.GENUI_ALLOW_SELF_APPROVAL === "1";

export const selfApprovalAllowed = (): boolean => allowSelfApproval;

/** Test seam: set the policy without a process restart. Production reads the env at boot only. */
export function setSelfApprovalAllowed(allow: boolean): void {
  // A production process must never be able to flip the two-person rule at runtime.
  if (process.env.NODE_ENV !== "test")
    throw new Error("setSelfApprovalAllowed is a test seam (NODE_ENV must be 'test')");
  allowSelfApproval = allow;
}

/** Whether `approver` may vote on an approval (`createdBy` asked for it, `approvers` is the list). */
export function mayVote(
  approvers: readonly string[],
  createdBy: string,
  approver: string
): boolean {
  if (allowSelfApproval) return approvers.length === 0 || approvers.includes(approver);
  return approvers.includes(approver) && approver !== createdBy;
}

/**
 * Whether `caller` may DISCOVER and READ an approval (the inbox listing and the approver preview).
 * Strictly narrower than `mayVote`: in the opt-out an empty approver list lets anyone VOTE, but
 * that must not become "anyone may list and read everyone's pending work", so reading also needs
 * the caller to be a listed approver or the approval's creator. Default mode: unchanged.
 */
export function mayReview(
  approvers: readonly string[],
  createdBy: string,
  caller: string
): boolean {
  return (
    mayVote(approvers, createdBy, caller) && (approvers.includes(caller) || caller === createdBy)
  );
}

/**
 * Two-person provenance of a SETTLED approval: at least one `approve` vote from a principal who is
 * a listed approver and is not the approval's creator. Re-checked at promote/rollback (not only at
 * vote time) so an approval minted under the opt-out era, or carried by the A3 migration, cannot
 * be spent once the rule is on. Moot while the opt-out is on.
 */
export function hasSecondPersonApproval(
  approval: { approvers: readonly string[]; createdBy: string },
  votes: readonly { approver: string; decision: string }[]
): boolean {
  return votes.some(
    (v) =>
      v.decision === "approve" &&
      approval.approvers.includes(v.approver) &&
      v.approver !== approval.createdBy
  );
}
