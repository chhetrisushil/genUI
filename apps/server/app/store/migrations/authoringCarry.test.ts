import { describe, expect, it } from "vitest";
import {
  NO_COLLISION,
  collisionStateOf,
  decideApprovalCarry,
  decidePromotionCarry,
  rehashReport,
} from "./authoringCarry";

// The approval / promotion carry rule, as a table: authority crosses the rehash ONLY on a proof.

const ok = {
  status: "approved",
  versionProven: true,
  lineageReplays: true,
  evidence: "ok" as const,
  collision: NO_COLLISION,
};

describe("decideApprovalCarry", () => {
  it("carries an approved approval on a proven version, in a replaying lineage, with intact evidence", () => {
    expect(decideApprovalCarry(ok)).toEqual({ carried: true, status: "approved" });
  });

  it("NEVER carries onto an unproven version (the gate the migration exists for)", () => {
    expect(decideApprovalCarry({ ...ok, versionProven: false })).toEqual({
      carried: false,
      status: "superseded",
      reason: "unproven",
    });
  });

  it("does not carry when the lineage does not replay, or the evidence pair is broken", () => {
    expect(decideApprovalCarry({ ...ok, lineageReplays: false }).reason).toBe(
      "lineage-replay-mismatch"
    );
    expect(decideApprovalCarry({ ...ok, evidence: "report-missing" }).reason).toBe(
      "report-missing"
    );
    expect(decideApprovalCarry({ ...ok, evidence: "report-version-mismatch" }).reason).toBe(
      "report-version-mismatch"
    );
  });

  it("a pending approval is superseded whatever the proof says (U3); a rejected one stays rejected", () => {
    expect(decideApprovalCarry({ ...ok, status: "pending" })).toEqual({
      carried: false,
      status: "superseded",
      reason: "pending-not-carried",
    });
    expect(decideApprovalCarry({ ...ok, status: "rejected" })).toEqual({
      carried: false,
      status: "rejected",
    });
    expect(decideApprovalCarry({ ...ok, status: "rejected", versionProven: false }).status).toBe(
      "rejected"
    );
  });

  it("a status it does not know is left alone, never promoted to approved", () => {
    expect(decideApprovalCarry({ ...ok, status: "superseded" })).toEqual({
      carried: false,
      status: "superseded",
    });
  });

  describe("collisions (many old versions on ONE new hash)", () => {
    const group = (members: { approved: boolean; eligible: boolean }[]) =>
      collisionStateOf(members);
    it("carries when EVERY member was approved and eligible", () => {
      const c = group([
        { approved: true, eligible: true },
        { approved: true, eligible: true },
      ]);
      expect(decideApprovalCarry({ ...ok, collision: c }).carried).toBe(true);
    });
    it("carries NOTHING when the members disagree about approval", () => {
      const c = group([
        { approved: true, eligible: true },
        { approved: false, eligible: true },
      ]);
      expect(decideApprovalCarry({ ...ok, collision: c })).toEqual({
        carried: false,
        status: "superseded",
        reason: "collision-disagree",
      });
    });
    it("carries NOTHING when all were approved but one member is unproven (the shared hash would launder it)", () => {
      const c = group([
        { approved: true, eligible: true },
        { approved: true, eligible: false },
      ]);
      expect(decideApprovalCarry({ ...ok, collision: c }).reason).toBe("collision-member-unproven");
    });
    it("a singleton is not a collision", () => {
      expect(collisionStateOf([{ approved: false, eligible: false }])).toEqual(NO_COLLISION);
    });
  });
});

describe("decidePromotionCarry", () => {
  const p = {
    versionProven: true,
    lineageReplays: true,
    approvalCarried: true,
    approvalSameVersion: true,
    collision: NO_COLLISION,
  };
  it("carries only with a proven version AND a carried approval", () => {
    expect(decidePromotionCarry(p).carried).toBe(true);
    expect(decidePromotionCarry({ ...p, versionProven: false }).carried).toBe(false);
    expect(decidePromotionCarry({ ...p, approvalCarried: false })).toEqual({
      carried: false,
      reason: "approval-not-carried",
    });
    expect(decidePromotionCarry({ ...p, lineageReplays: false }).carried).toBe(false);
  });
  it("a promotion citing an approval of ANOTHER version is not carried, even when that approval was", () => {
    expect(decidePromotionCarry({ ...p, approvalSameVersion: false })).toEqual({
      carried: false,
      reason: "approval-version-mismatch",
    });
  });
  it("does not carry across a disagreeing collision", () => {
    const c = collisionStateOf([
      { approved: true, eligible: true },
      { approved: false, eligible: true },
    ]);
    expect(decidePromotionCarry({ ...p, collision: c }).carried).toBe(false);
  });
});

describe("rehashReport", () => {
  const checks = [{ id: "a", status: "pass", detail: "ok" }] as never;
  it("is the old hashReport algorithm over the NEW version, verbatim checks", () => {
    const a = rehashReport({ verdict: "pass", checks }, "sha256:aa");
    expect(a).toMatch(/^r_[0-9a-f]{40}$/);
    expect(rehashReport({ verdict: "pass", checks }, "sha256:aa")).toBe(a);
    expect(rehashReport({ verdict: "pass", checks }, "sha256:bb")).not.toBe(a);
    expect(rehashReport({ verdict: "fail", checks }, "sha256:aa")).not.toBe(a);
  });
});
