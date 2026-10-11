import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasSecondPersonApproval,
  selfApprovalAllowed,
  setSelfApprovalAllowed,
} from "./approvalPolicy";

afterEach(() => {
  vi.unstubAllEnvs();
  setSelfApprovalAllowed(false);
});

describe("setSelfApprovalAllowed is a test seam", () => {
  it("works under NODE_ENV=test", () => {
    setSelfApprovalAllowed(true);
    expect(selfApprovalAllowed()).toBe(true);
  });

  it("throws anywhere else, and changes nothing", () => {
    setSelfApprovalAllowed(false);
    for (const env of ["production", "development", ""]) {
      vi.stubEnv("NODE_ENV", env);
      expect(() => setSelfApprovalAllowed(true), env).toThrow(/test seam/);
    }
    expect(selfApprovalAllowed()).toBe(false);
  });
});

describe("hasSecondPersonApproval", () => {
  const approval = { approvers: ["alice", "bob"], createdBy: "alice" };
  it("needs an approve vote from a listed approver who is not the creator", () => {
    expect(hasSecondPersonApproval(approval, [{ approver: "bob", decision: "approve" }])).toBe(
      true
    );
  });
  it("refuses the creator's own vote, a reject, and a non-approver", () => {
    expect(hasSecondPersonApproval(approval, [{ approver: "alice", decision: "approve" }])).toBe(
      false
    );
    expect(hasSecondPersonApproval(approval, [{ approver: "bob", decision: "reject" }])).toBe(
      false
    );
    expect(hasSecondPersonApproval(approval, [{ approver: "carol", decision: "approve" }])).toBe(
      false
    );
    expect(hasSecondPersonApproval(approval, [])).toBe(false);
  });
});
