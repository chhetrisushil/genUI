import { beforeEach, describe, expect, it, vi } from "vitest";

// The approver inbox applies castVote's EXACT predicate (`mayVote`) over a coarse SQL prefilter,
// keyset-paged. These cases pin: the policy decides (not the SQL), a filtered-out row never
// consumes page budget, and the cursor resumes after the last returned row.
const rows = vi.hoisted(() => ({ all: [] as unknown[] }));

vi.mock("../store/governance", () => ({
  pendingApprovalCandidates: async (
    _user: string,
    after: { at: string; id: string } | undefined,
    limit: number
  ) => {
    const list = rows.all as { cursorAt: string; approval: { id: string } }[];
    const from = after === undefined ? 0 : list.findIndex((c) => c.approval.id === after.id) + 1;
    return list.slice(from, from + limit);
  },
}));
vi.mock("../wiring", () => ({ listToolInfo: async () => [] }));

import { setSelfApprovalAllowed } from "./approvalPolicy";
import { pendingApprovalsFor } from "./governance";

const cand = (n: number, approvers: string[], createdBy = "alice") => ({
  cursorAt: `2026-10-11 00:00:${String(60 - n).padStart(2, "0")}+00`,
  lineageTitle: `Board ${n}`,
  creatorName: createdBy,
  votes: [],
  approval: {
    id: `appr_${n}`,
    blueprintId: `bp_${n}`,
    versionHash: `h${n}`,
    requiredQuorum: 1,
    approvers,
    createdBy,
    createdAt: "2026-10-11T00:00:00.000Z",
    status: "pending",
  },
});

describe("pendingApprovalsFor", () => {
  beforeEach(() => setSelfApprovalAllowed(false));

  it("applies mayVote: the creator and a non-approver are filtered out under the two-person rule", async () => {
    rows.all = [cand(1, ["alice", "bob"], "alice"), cand(2, ["bob"], "bob"), cand(3, ["carol"])];
    expect((await pendingApprovalsFor("bob")).items.map((i) => i.approvalId)).toEqual(["appr_1"]);
    expect((await pendingApprovalsFor("alice")).items).toEqual([]); // creator of 1; unlisted on 3
  });

  it("opt-out: the creator is included when listed, and an empty list is open to anyone", async () => {
    setSelfApprovalAllowed(true);
    rows.all = [cand(1, ["alice", "bob"], "alice"), cand(2, []), cand(3, ["carol"])];
    expect((await pendingApprovalsFor("alice")).items.map((i) => i.approvalId)).toEqual([
      "appr_1",
      "appr_2",
    ]);
  });

  it("filtered rows do not consume the page; the cursor resumes after the last returned row", async () => {
    rows.all = [
      cand(1, ["carol"]),
      cand(2, ["bob"]),
      cand(3, ["carol"]),
      cand(4, ["bob"]),
      cand(5, ["bob"]),
    ];
    const p1 = await pendingApprovalsFor("bob", { limit: 2 });
    expect(p1.items.map((i) => i.approvalId)).toEqual(["appr_2", "appr_4"]);
    expect(p1.next).toBeDefined();
    const p2 = await pendingApprovalsFor("bob", { limit: 2, after: p1.next as string });
    expect(p2.items.map((i) => i.approvalId)).toEqual(["appr_5"]);
    expect(p2.next).toBeUndefined();
  });

  it("bounds the page size and refuses a malformed cursor (400)", async () => {
    rows.all = Array.from({ length: 150 }, (_, i) => cand(i + 1, ["bob"]));
    expect((await pendingApprovalsFor("bob", { limit: 10_000 })).items).toHaveLength(100);
    await expect(pendingApprovalsFor("bob", { after: "%%%" })).rejects.toMatchObject({
      status: 400,
    });
  });

  it("returns only what an approver needs", async () => {
    rows.all = [cand(1, ["bob"])];
    const [item] = (await pendingApprovalsFor("bob")).items;
    expect(Object.keys(item as object).sort()).toEqual([
      "approvalId",
      "createdAt",
      "creatorName",
      "lineageId",
      "lineageTitle",
      "quorum",
      "versionHash",
      "votes",
    ]);
  });
});
