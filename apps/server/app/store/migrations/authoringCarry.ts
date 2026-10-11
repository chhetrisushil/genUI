import { createHash } from "node:crypto";
import { type PresubmitReport, canonicalReportString } from "@genui/shared";

// ── The approval / promotion carry rule (plan 4.2 step 2d / 2f, spec 4.6) ────
// PURE. Authority never crosses the rehash on anything but a proof. An approval is carried onto the
// new hash only when ALL of these hold; otherwise it is marked `superseded` (its history stays):
//   1. it was `approved` (a pending approval is never carried: U3; a rejected one stays rejected);
//   2. its version's content-identity proof passed (`proven`: no blocking finding, no difference,
//      the old address recomputes, the sidecar reads back, the catalogue validation is clean);
//   3. its lineage replays to the stored hashes (scrub's `matchesStored` on the new hashes);
//   4. the evidence pair is intact: the approval's report exists and is about THIS version;
//   5. COLLISIONS (old -> new is many-to-one: the floor and a bare-vs-keyed message are not in the
//      new hash): the colliding old versions share ONE new hash, so a carry would approve all of
//      them. The group carries only if EVERY member was approved AND proven AND in a replaying
//      lineage; if any member is not (they DISAGREE), NONE is carried.
// A promotion is carried only if its version is proven, its lineage replays, the group agrees, the
// approval it cites was itself carried AND is about the promotion's own version.

export type ApprovalStatus = "pending" | "approved" | "rejected" | string;

export type NotCarriedReason =
  | "pending-not-carried"
  | "unproven"
  | "lineage-replay-mismatch"
  | "collision-disagree"
  | "collision-member-unproven"
  | "report-missing"
  | "report-version-mismatch";

export interface CollisionState {
  /** Another old version shares this one's new hash. */
  collides: boolean;
  /** Every member of the group had an approved approval. */
  allApproved: boolean;
  /** At least one member had an approved approval. */
  anyApproved: boolean;
  /** Every member passed its proof and sits in a replaying lineage. */
  allEligible: boolean;
}
export const NO_COLLISION: CollisionState = {
  collides: false,
  allApproved: true,
  anyApproved: true,
  allEligible: true,
};

export interface ApprovalCarryInput {
  status: ApprovalStatus;
  versionProven: boolean;
  lineageReplays: boolean;
  evidence: "ok" | "report-missing" | "report-version-mismatch";
  collision: CollisionState;
}
export interface ApprovalCarry {
  carried: boolean;
  /** The status to write: unchanged when carried (or rejected), `superseded` otherwise. */
  status: ApprovalStatus;
  reason?: NotCarriedReason;
}

export function decideApprovalCarry(i: ApprovalCarryInput): ApprovalCarry {
  if (i.status === "rejected") return { carried: false, status: "rejected" };
  if (i.status === "pending")
    return { carried: false, status: "superseded", reason: "pending-not-carried" };
  if (i.status !== "approved") return { carried: false, status: i.status };
  const no = (reason: NotCarriedReason): ApprovalCarry => ({
    carried: false,
    status: "superseded",
    reason,
  });
  if (!i.versionProven) return no("unproven");
  if (!i.lineageReplays) return no("lineage-replay-mismatch");
  if (i.evidence !== "ok") return no(i.evidence);
  if (i.collision.collides) {
    if (!i.collision.allApproved) return no("collision-disagree");
    if (!i.collision.allEligible) return no("collision-member-unproven");
  }
  return { carried: true, status: "approved" };
}

export interface PromotionCarryInput {
  versionProven: boolean;
  lineageReplays: boolean;
  /** The approval the promotion cites was carried. */
  approvalCarried: boolean;
  /** The cited approval is about THIS promotion's version (compared on the OLD hashes). */
  approvalSameVersion: boolean;
  collision: CollisionState;
}
export function decidePromotionCarry(i: PromotionCarryInput): {
  carried: boolean;
  reason?: string;
} {
  if (!i.versionProven) return { carried: false, reason: "unproven" };
  if (!i.lineageReplays) return { carried: false, reason: "lineage-replay-mismatch" };
  if (i.collision.collides && (!i.collision.allApproved || !i.collision.allEligible))
    return { carried: false, reason: "collision-disagree" };
  if (!i.approvalCarried) return { carried: false, reason: "approval-not-carried" };
  // An approval of ANOTHER version carries its own authority to that version, not to this one.
  if (!i.approvalSameVersion) return { carried: false, reason: "approval-version-mismatch" };
  return { carried: true };
}

/** The collision state of one old version, given its group's members. */
export function collisionStateOf(
  members: readonly { approved: boolean; eligible: boolean }[]
): CollisionState {
  if (members.length < 2) return NO_COLLISION;
  return {
    collides: true,
    allApproved: members.every((m) => m.approved),
    anyApproved: members.some((m) => m.approved),
    allEligible: members.every((m) => m.eligible),
  };
}

/**
 * The report address over the NEW version hash: the same algorithm as the old `hashReport`
 * (store/governance.ts) — `r_` + 40 hex of the canonical (createdAt-free) report. The checks are
 * copied verbatim, never re-run.
 */
export function rehashReport(
  report: Pick<PresubmitReport, "verdict" | "checks">,
  newVersion: string
): string {
  const full: PresubmitReport = {
    versionHash: newVersion,
    verdict: report.verdict,
    checks: report.checks,
    warnings: 0,
  };
  return `r_${createHash("sha256").update(canonicalReportString(full)).digest("hex").slice(0, 40)}`;
}
