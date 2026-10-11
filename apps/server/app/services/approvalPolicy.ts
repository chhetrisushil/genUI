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
