import { beforeEach, describe, expect, it, vi } from "vitest";

// The approver inbox applies castVote's EXACT predicate (`mayVote`) over a coarse SQL prefilter,
// keyset-paged. These cases pin: the policy decides (not the SQL), a filtered-out row never
// consumes page budget, and the cursor resumes after the last returned row.
const rows = vi.hoisted(() => ({ all: [] as unknown[], calls: 0 }));

vi.mock("../store/governance", () => ({
  pendingApprovalCandidates: async (
    _user: string,
    after: { at: string; id: string } | undefined,
    limit: number
  ) => {
    rows.calls++;
    const list = rows.all as { cursorAt: string; approval: { id: string } }[];
    const from = after === undefined ? 0 : list.findIndex((c) => c.approval.id === after.id) + 1;
    return list.slice(from, from + limit);
  },
}));
vi.mock("../wiring", () => ({ listToolInfo: async () => [] }));

import { setSelfApprovalAllowed } from "./approvalPolicy";
import { pendingApprovalsFor } from "./governance";

const cand = (n: number, approvers: string[], createdBy = "alice") => ({
  cursorAt: new Date(Date.UTC(2026, 9, 11) - n * 1000).toISOString(),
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
  beforeEach(() => {
    setSelfApprovalAllowed(false);
    rows.calls = 0;
  });

  it("applies mayVote: the creator and a non-approver are filtered out under the two-person rule", async () => {
    rows.all = [cand(1, ["alice", "bob"], "alice"), cand(2, ["bob"], "bob"), cand(3, ["carol"])];
    expect((await pendingApprovalsFor("bob")).items.map((i) => i.approvalId)).toEqual(["appr_1"]);
    expect((await pendingApprovalsFor("alice")).items).toEqual([]); // creator of 1; unlisted on 3
  });

  it("opt-out: mayReview, not mayVote: the creator sees their own open-list approval, a stranger sees nothing", async () => {
    setSelfApprovalAllowed(true);
    rows.all = [cand(1, ["alice", "bob"], "alice"), cand(2, []), cand(3, ["carol"])];
    expect((await pendingApprovalsFor("alice")).items.map((i) => i.approvalId)).toEqual([
      "appr_1",
      "appr_2",
    ]);
    // an open list is VOTABLE by anyone but is not DISCOVERABLE by a stranger
    expect((await pendingApprovalsFor("mallory")).items).toEqual([]);
  });

  it("bounds the scan: a hard rows-scanned cap, a bounded query count, and a cursor that continues", async () => {
    rows.all = Array.from({ length: 2500 }, (_, i) => cand(i + 1, ["carol"])); // none for bob
    rows.all.push(cand(2501, ["bob"]));
    const p1 = await pendingApprovalsFor("bob");
    expect(p1.items).toEqual([]);
    expect(rows.calls).toBe(10); // 1000 rows / batch of 100
    expect(p1.next).toBeDefined();
    const p2 = await pendingApprovalsFor("bob", { after: p1.next as string });
    expect(p2.items).toEqual([]);
    const p3 = await pendingApprovalsFor("bob", { after: p2.next as string });
    expect(p3.items.map((i) => i.approvalId)).toEqual(["appr_2501"]);
    expect(p3.next).toBeUndefined();
  });

  it("refuses crafted cursors that Date.parse would accept", async () => {
    for (const at of [
      "1",
      "Oct 1",
      "2026-10-11",
      "x",
      "2026-13-45 99:99:99Z",
      "2026-02-31T00:00:00Z",
    ]) {
      const after = Buffer.from(JSON.stringify({ at, id: "appr_1" })).toString("base64url");
      await expect(pendingApprovalsFor("bob", { after })).rejects.toMatchObject({ status: 400 });
    }
    const badId = Buffer.from(
      JSON.stringify({ at: "2026-10-11 00:00:59.123456+00", id: "a'b" })
    ).toString("base64url");
    await expect(pendingApprovalsFor("bob", { after: badId })).rejects.toMatchObject({
      status: 400,
    });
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
