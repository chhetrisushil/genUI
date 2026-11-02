import { beforeEach, describe, expect, it, vi } from "vitest";

const versions = vi.hoisted(() => new Map<string, { versionHash: string }>());
const lineage = vi.hoisted(() => ({
  row: { id: "bp-1", ownerId: "carol", title: "Board" } as
    | { id: string; ownerId: string; title: string }
    | undefined,
  components: [{ type: "kpi", spec: "a" }] as { type: string; spec: string }[],
}));
vi.mock("../store/authoringVersions", () => ({
  getAuthoringVersion: async (h: string) => versions.get(h),
}));
vi.mock("../store/blueprintLineage", () => ({ getLineage: async () => lineage.row }));
vi.mock("./userComponents", () => ({ getUserComponents: async () => lineage.components }));

import type { ApprovalRecord } from "../store/governance";
import {
  currentReviewDigest,
  renderingDigest,
  reviewDigest,
  subjectOfApproval,
} from "./reviewDigest";

const base = {
  approvalId: "appr-1",
  blueprintId: "bp-1",
  versionHash: "ver-1",
  reportHash: "rep-1",
  requiredQuorum: 2,
  approvers: ["bo", "ana"],
  rendering: "r1",
};

const record = (over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  id: "appr-1",
  blueprintId: "bp-1",
  versionHash: "ver-1",
  reportHash: "rep-1",
  status: "pending",
  requiredQuorum: 2,
  approvers: ["ana", "bo"],
  executionId: "approval-appr-1",
  createdBy: "carol",
  createdAt: "2026-01-01T00:00:00Z",
  ...over,
});

describe("reviewDigest", () => {
  it("is deterministic and versioned", () => {
    expect(reviewDigest(base)).toBe(reviewDigest({ ...base }));
    expect(reviewDigest(base)).toMatch(/^v2:[0-9a-f]{64}$/);
  });

  it("changes when ANY reviewed fact changes", () => {
    const d = reviewDigest(base);
    for (const change of [
      { versionHash: "ver-2" },
      { reportHash: "rep-2" },
      { approvalId: "appr-2" },
      { blueprintId: "bp-2" },
      { requiredQuorum: 1 },
      { approvers: ["ana", "bo", "eve"] },
      { rendering: "r2" },
    ])
      expect(reviewDigest({ ...base, ...change })).not.toBe(d);
  });

  it("does not depend on the roster's order", () => {
    expect(reviewDigest({ ...base, approvers: ["ana", "bo"] })).toBe(reviewDigest(base));
  });

  it("submit-time and vote-time computations agree", () => {
    expect(reviewDigest(subjectOfApproval(record(), "r1"))).toBe(reviewDigest(base));
  });
});

describe("currentReviewDigest", () => {
  beforeEach(() => {
    versions.clear();
    lineage.row = { id: "bp-1", ownerId: "carol", title: "Board" };
    lineage.components = [{ type: "kpi", spec: "a" }];
  });

  const digest = async () => {
    versions.set("ver-1", { versionHash: "ver-1" });
    return currentReviewDigest(record());
  };

  it("changes when the creator edits the lineage title or a user component, not otherwise", async () => {
    const before = await digest();
    expect(await digest()).toBe(before);
    lineage.row = { id: "bp-1", ownerId: "carol", title: "Board v2" };
    expect(await digest()).not.toBe(before);
    lineage.row = { id: "bp-1", ownerId: "carol", title: "Board" };
    lineage.components = [{ type: "kpi", spec: "b" }];
    expect(await digest()).not.toBe(before);
    lineage.components = [
      { type: "z", spec: "1" },
      { type: "kpi", spec: "a" },
    ];
    const two = await digest();
    lineage.components = [
      { type: "kpi", spec: "a" },
      { type: "z", spec: "1" },
    ];
    expect(await digest()).toBe(two); // order of the owner's components carries no meaning
  });

  it("fails closed (409) when the blueprint is gone", async () => {
    versions.set("ver-1", { versionHash: "ver-1" });
    lineage.row = undefined;
    await expect(currentReviewDigest(record())).rejects.toMatchObject({ status: 409 });
  });

  it("is the digest of the stored approval when its version resolves", async () => {
    versions.set("ver-1", { versionHash: "ver-1" });
    expect(await currentReviewDigest(record())).toBe(
      reviewDigest({
        ...base,
        rendering: await renderingDigest({ ownerId: "carol", title: "Board" }),
      })
    );
  });

  it("follows the stored artifact: a re-pointed approval yields a different digest", async () => {
    versions.set("ver-1", { versionHash: "ver-1" });
    versions.set("ver-2", { versionHash: "ver-2" });
    expect(await currentReviewDigest(record({ versionHash: "ver-2" }))).not.toBe(
      await currentReviewDigest(record())
    );
  });

  it("fails closed (409) when the version is gone or resolves to another hash", async () => {
    await expect(currentReviewDigest(record())).rejects.toMatchObject({ status: 409 });
    versions.set("ver-1", { versionHash: "ver-other" });
    await expect(currentReviewDigest(record())).rejects.toMatchObject({ status: 409 });
  });
});
