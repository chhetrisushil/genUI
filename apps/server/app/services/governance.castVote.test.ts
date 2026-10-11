import { beforeEach, describe, expect, it, vi } from "vitest";

// A lost settle (the approval was superseded between the vote and the tally) must NEVER resume the
// parked execution: the caller is told 409, so the run cannot proceed as approved.
const state = vi.hoisted(() => ({ settle: true, order: [] as string[] }));

vi.mock("../store/governance", () => ({
  getApproval: async () => ({
    id: "ap1",
    executionId: "exec1",
    status: "pending",
    approvers: [],
    requiredQuorum: 1,
  }),
  recordVote: async () => undefined,
  listVotes: async () => [{ approver: "alice", decision: "approve" }],
  setApprovalStatus: async () => {
    state.order.push("settle");
    return state.settle;
  },
}));
vi.mock("../http/settle", () => ({ waitForExecutionChange: async () => undefined }));
vi.mock("../human/approvalGrant", () => ({ mintApprovalGrant: () => ({}) }));
vi.mock("../wiring", () => ({ listToolInfo: async () => [] }));

import { setSelfApprovalAllowed } from "./approvalPolicy";
import { bindGovernanceApp, castVote } from "./governance";

const resume = vi.fn(async () => {
  state.order.push("resume");
});

describe("castVote ordering", () => {
  beforeEach(() => {
    setSelfApprovalAllowed(true); // these cases are about settle ordering, not who may vote
    state.order.length = 0;
    resume.mockClear();
    bindGovernanceApp({ runtime: { resume } } as never);
  });

  it("a lost settle returns 409 and never resumes the execution", async () => {
    state.settle = false;
    await expect(
      castVote({ approvalId: "ap1", approver: "alice", decision: "approve" })
    ).rejects.toMatchObject({ status: 409 });
    expect(resume).not.toHaveBeenCalled();
    expect(state.order).toEqual(["settle"]);
  });

  it("a won settle resumes, and only after the settle", async () => {
    state.settle = true;
    const r = await castVote({ approvalId: "ap1", approver: "alice", decision: "approve" });
    expect(r.status).toBe("approved");
    expect(state.order).toEqual(["settle", "resume"]);
  });
});
