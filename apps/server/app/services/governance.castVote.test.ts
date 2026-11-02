import { beforeEach, describe, expect, it, vi } from "vitest";

// castVote's ordering and its ADR 0117 binding:
//  - a lost settle (the approval was superseded between the vote and the tally) must NEVER resume
//    the parked execution: the caller is told 409, so the run cannot proceed as approved;
//  - a vote must echo the digest of what is stored NOW; a stale or missing one is refused BEFORE
//    the ballot is recorded, so it counts for nothing.
const state = vi.hoisted(() => ({
  settle: true,
  order: [] as string[],
  approval: {
    id: "ap1",
    blueprintId: "bp1",
    versionHash: "ver-1",
    reportHash: "rep-1",
    executionId: "exec1",
    status: "pending",
    approvers: [] as string[],
    requiredQuorum: 1,
    createdBy: "carol",
  },
  versions: new Set<string>(["ver-1", "ver-2"]),
  mintArgs: [] as unknown[],
  recorded: false,
  twoApproves: false,
  superseded: 0,
  listed: [] as unknown[],
}));

vi.mock("../store/governance", () => ({
  getApproval: async () => ({ ...state.approval }),
  recordVote: async () => {
    state.order.push("record");
    state.recorded = true;
  },
  // Before alice's ballot is recorded there are no votes; after, hers.
  listVotes: async () =>
    state.recorded
      ? [
          { approver: "alice", decision: "approve" },
          ...(state.twoApproves ? [{ approver: "bob", decision: "approve" }] : []),
        ]
      : [],
  listApprovals: async () => state.listed,
  supersedePendingApproval: async () => {
    state.superseded++;
    return true;
  },
  setApprovalStatus: async () => {
    state.order.push("settle");
    return state.settle;
  },
}));
vi.mock("../store/authoringVersions", () => ({
  getAuthoringVersion: async (h: string) =>
    state.versions.has(h) ? { versionHash: h } : undefined,
}));
vi.mock("../store/blueprintLineage", () => ({
  getLineage: async () => ({ id: "bp1", ownerId: "carol", title: "Board" }),
}));
vi.mock("./userComponents", () => ({ getUserComponents: async () => [] }));
vi.mock("../http/settle", () => ({ waitForExecutionChange: async () => undefined }));
vi.mock("../human/approvalGrant", () => ({
  mintApprovalGrant: (a: unknown) => {
    state.mintArgs.push(a);
    return {};
  },
}));
vi.mock("../wiring", () => ({ listToolInfo: async () => [] }));

import { setSelfApprovalAllowed } from "./approvalPolicy";
import { bindGovernanceApp, castVote, promote } from "./governance";
import { renderingDigest, reviewDigest, subjectOfApproval } from "./reviewDigest";

const resume = vi.fn(async (_id: string, _event: unknown) => {
  state.order.push("resume");
});
const gate = vi.hoisted(() => ({
  parked: { status: "suspended", suspendedOn: { viewDigest: undefined as string | undefined } } as {
    status: string;
    suspendedOn?: { viewDigest?: string | undefined };
  } | null,
  seq: 5 as number | undefined,
}));
const runtime = {
  resume,
  loadState: async () => gate.parked,
  parkedAtSequence: async () => gate.seq,
};

let RENDERING = "";
const digestOf = (over: Record<string, unknown> = {}) =>
  reviewDigest(subjectOfApproval({ ...state.approval, ...over } as never, RENDERING));

const vote = (viewDigest: string | undefined) =>
  castVote({ approvalId: "ap1", approver: "alice", decision: "approve", viewDigest });

describe("castVote", () => {
  beforeEach(async () => {
    RENDERING = await renderingDigest({ ownerId: "carol", title: "Board" });
    state.recorded = false;
    state.twoApproves = false;
    state.superseded = 0;
    state.listed = [];
    state.approval.requiredQuorum = 1;
    setSelfApprovalAllowed(true); // these cases are about ordering and binding, not who may vote
    state.order.length = 0;
    state.mintArgs.length = 0;
    state.settle = true;
    state.approval.versionHash = "ver-1";
    state.approval.status = "pending";
    gate.parked = { status: "suspended", suspendedOn: { viewDigest: digestOf() } };
    gate.seq = 5;
    resume.mockClear();
    bindGovernanceApp({ runtime } as never);
  });

  it("a lost settle returns 409 and never resumes the execution", async () => {
    state.settle = false;
    await expect(vote(digestOf())).rejects.toMatchObject({ status: 409 });
    expect(resume).not.toHaveBeenCalled();
    expect(state.order).toEqual(["record", "settle"]);
  });

  it("a won settle resumes, and only after the settle", async () => {
    const r = await vote(digestOf());
    expect(r.status).toBe("approved");
    expect(state.order).toEqual(["record", "settle", "resume"]);
  });

  it("a matching digest counts, is echoed to the runtime, and the grant is bound to the park", async () => {
    await vote(digestOf());
    expect(resume).toHaveBeenCalledTimes(1);
    expect((resume.mock.calls[0]?.[1] as { payload: unknown }).payload).toMatchObject({
      status: "approved",
      viewDigest: digestOf(),
    });
    expect(state.mintArgs[0]).toMatchObject({
      executionId: "exec1",
      approvalId: "ap1",
      parkedAtSequence: 5,
    });
  });

  it("looks the park up only when the ballot settles the approval", async () => {
    const seq = vi.fn(async () => 5);
    bindGovernanceApp({ runtime: { ...runtime, parkedAtSequence: seq } } as never);
    state.approval.requiredQuorum = 2; // one approve of two: pending, nothing to settle
    gate.parked = {
      status: "suspended",
      suspendedOn: { viewDigest: digestOf({ requiredQuorum: 2 }) },
    };
    await vote(digestOf({ requiredQuorum: 2 }));
    expect(seq).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    state.approval.requiredQuorum = 1;
    state.recorded = false;
    gate.parked = { status: "suspended", suspendedOn: { viewDigest: digestOf() } };
    await vote(digestOf());
    expect(seq).toHaveBeenCalledTimes(1);
  });

  it("refuses a vote with no digest (400), recording nothing", async () => {
    for (const d of [undefined, ""]) {
      await expect(vote(d)).rejects.toMatchObject({ status: 400 });
    }
    expect(state.order).toEqual([]);
  });

  it("refuses a STALE digest (409): the artifact changed after the approver looked", async () => {
    const shown = digestOf(); // the approver reviewed ver-1 ...
    state.approval.versionHash = "ver-2"; // ... which is no longer what is stored
    await expect(vote(shown)).rejects.toMatchObject({ status: 409 });
    expect(state.order).toEqual([]);
    expect(resume).not.toHaveBeenCalled();
  });

  it("refuses when the version under review no longer resolves", async () => {
    const shown = digestOf();
    state.versions.delete("ver-1");
    await expect(vote(shown)).rejects.toMatchObject({ status: 409 });
    expect(state.order).toEqual([]);
    state.versions.add("ver-1");
  });

  it("refuses when the gate parked on a different proposal than the one now stored", async () => {
    gate.parked = {
      status: "suspended",
      suspendedOn: { viewDigest: digestOf({ reportHash: "x" }) },
    };
    await expect(vote(digestOf())).rejects.toMatchObject({ status: 409 });
    expect(state.order).toEqual([]);
  });

  it("an in-flight gate that parked before digests existed is still settled (fail-closed on the stored artifact, no echo)", async () => {
    gate.parked = { status: "suspended", suspendedOn: {} };
    await vote(digestOf());
    const payload = (resume.mock.calls[0]?.[1] as { payload: Record<string, unknown> }).payload;
    expect(Object.hasOwn(payload, "viewDigest")).toBe(false);
    await expect(vote("v2:wrong")).rejects.toMatchObject({ status: 409 });
  });

  it("refuses when the gate is not parked or its park cannot be located", async () => {
    gate.parked = { status: "completed" };
    await expect(vote(digestOf())).rejects.toMatchObject({ status: 409 });
    gate.parked = { status: "suspended", suspendedOn: { viewDigest: digestOf() } };
    gate.seq = undefined;
    await expect(vote(digestOf())).rejects.toMatchObject({ status: 409 });
    expect(state.order).toEqual([]);
  });

  it("a non-approver gets the same 404 whatever digest they send", async () => {
    state.approval.approvers = ["bob"];
    await expect(vote(digestOf())).rejects.toMatchObject({ status: 404 });
    await expect(vote(undefined)).rejects.toMatchObject({ status: 404 });
    state.approval.approvers = [];
  });

  it("a park that vanishes AFTER the ballot is recorded retires the approval instead of wedging it", async () => {
    state.approval.requiredQuorum = 2;
    state.twoApproves = true; // a concurrent vote makes this ballot the settling one
    gate.parked = {
      status: "suspended",
      suspendedOn: { viewDigest: digestOf({ requiredQuorum: 2 }) },
    };
    let calls = 0;
    bindGovernanceApp({
      runtime: { ...runtime, parkedAtSequence: async () => (++calls === 1 ? 5 : undefined) },
    } as never);
    // First lookup is skipped (predicted non-settling); make the fallback lookup be the failing one.
    calls = 1;
    await expect(vote(digestOf({ requiredQuorum: 2 }))).rejects.toMatchObject({ status: 409 });
    expect(state.superseded).toBe(1);
    expect(resume).not.toHaveBeenCalled();
  });
});

describe("promote re-checks the render inputs the approval was voted on", () => {
  const approved = () => ({ ...state.approval, status: "approved" });
  beforeEach(() => {
    setSelfApprovalAllowed(true);
    state.listed = [approved()];
    state.approval.versionHash = "ver-1";
  });
  const withRecorded = (viewDigest: string | undefined) =>
    bindGovernanceApp({
      runtime: {
        loadState: async () => ({
          status: "completed",
          variables: { _output: { status: "approved", votes: [], viewDigest } },
        }),
      },
    } as never);
  const promoteIt = () => promote({ blueprintId: "bp1", versionHash: "ver-1", actor: "carol" });

  it("refuses (409) when the title or components changed since the approval was voted", async () => {
    withRecorded(digestOf({ reportHash: "what-was-voted" })); // differs from today's digest
    await expect(promoteIt()).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("resubmit"),
    });
  });

  it("does not refuse on the render check when the digest still matches, or none was recorded", async () => {
    for (const recorded of [digestOf(), undefined]) {
      withRecorded(recorded);
      const err = await promoteIt().catch((e) => e);
      expect(String(err?.message)).not.toContain("changed since it was approved");
    }
  });
});
