import { describe, expect, it } from "vitest";
import type { LineageRecord } from "../store/blueprintLineage";
import { type AccessDeps, createAuthoringAccess } from "./authoringAccess";

// The ownership / ancestry model against a fake store. Versions: g (a fork barrier owned by P's
// lineage), a1 (alice's first edit on top of g, parents [g]), b1 (bob's, an unrelated lineage).

const lin = (id: string, owner: string, head: string): LineageRecord => ({
  id,
  title: `title-${id}`,
  ownerId: owner,
  genesisVersion: head,
  headVersion: head,
  sourceKind: "prompt",
  createdAt: "",
  updatedAt: "",
});
const LINEAGES = new Map<string, LineageRecord>([
  ["P", lin("P", "alice", "g")],
  ["A", lin("A", "alice", "a1")],
  ["B", lin("B", "bob", "b1")],
]);
const PARENTS = new Map<string, string[]>([
  ["g", []],
  ["a1", ["g"]],
  ["b1", []],
  ["orphan", []], // stored, but in no lineage's history
]);

function ancestry(h: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const stack = [h];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    if (out.has(cur) || !PARENTS.has(cur)) continue;
    out.set(cur, PARENTS.get(cur) as string[]);
    stack.push(...(PARENTS.get(cur) as string[]));
  }
  return out;
}

const deps: AccessDeps = {
  getLineage: async (id) => LINEAGES.get(id),
  inHistory: async (_o, head, h) => ancestry(head).has(h),
  versionReadableBy: async (owner, h) =>
    [...LINEAGES.values()].some((l) => l.ownerId === owner && ancestry(l.headVersion).has(h)),
};
const access = createAuthoringAccess(deps);

describe("ownedLineage", () => {
  it("returns an owned lineage", async () => {
    expect((await access.ownedLineage("alice", "A")).id).toBe("A");
  });
  it("answers a foreign and an unknown lineage with the SAME 404", async () => {
    const foreign = await access.ownedLineage("alice", "B").catch((e) => e);
    const unknown = await access.ownedLineage("alice", "nope").catch((e) => e);
    expect(foreign).toMatchObject({ status: 404, message: "blueprint not found" });
    expect(unknown).toMatchObject({ status: 404, message: foreign.message });
  });
});

describe("readableVersion (merge operands, rebase target)", () => {
  it("accepts a version in the ancestry of the head of an owned lineage", async () => {
    await expect(access.readableVersion("alice", "a1")).resolves.toBeUndefined();
    // g is filed under P, but it is also in A's history: reachable either way
    await expect(access.readableVersion("alice", "g")).resolves.toBeUndefined();
  });
  it("refuses a hash that is merely STORED, another owner's, or unknown: the same 404", async () => {
    for (const h of ["b1", "orphan", "sha256:nope", ""]) {
      await expect(access.readableVersion("alice", h)).rejects.toMatchObject({
        status: 404,
        message: "version not found",
      });
    }
    await expect(access.readableVersion("bob", "a1")).rejects.toMatchObject({ status: 404 });
    // bob owns nothing that reaches g: the fork barrier is not his
    await expect(access.readableVersion("bob", "g")).rejects.toMatchObject({ status: 404 });
  });
  it("is not fooled by a non-string", async () => {
    await expect(
      access.readableVersion("alice", undefined as unknown as string)
    ).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("versionOfOwned (presubmit / approvals / promote / rollback / hydrate)", () => {
  it("accepts the head and its ancestors of THAT lineage", async () => {
    await expect(access.versionOfOwned("alice", "A", "a1")).resolves.toMatchObject({ id: "A" });
    await expect(access.versionOfOwned("alice", "A", "g")).resolves.toMatchObject({ id: "A" });
  });
  it("refuses an owned hash that is not in this lineage's history, and a foreign lineage", async () => {
    // alice owns P, but a1 is not in P's history (P is the parent)
    await expect(access.versionOfOwned("alice", "P", "a1")).rejects.toMatchObject({
      status: 404,
      message: "version not found",
    });
    await expect(access.versionOfOwned("alice", "B", "b1")).rejects.toMatchObject({
      status: 404,
      message: "blueprint not found",
    });
    await expect(access.versionOfOwned("alice", "A", "b1")).rejects.toMatchObject({ status: 404 });
  });
});
