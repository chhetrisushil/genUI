import { beforeEach, describe, expect, it, vi } from "vitest";

const versions = vi.hoisted(() => new Map<string, { versionHash: string }>());
vi.mock("../store/authoringVersions", () => ({
  getAuthoringVersion: async (h: string) => versions.get(h),
}));

import type { ApprovalRecord } from "../store/governance";
import { currentReviewDigest, reviewDigest, subjectOfApproval } from "./reviewDigest";

const base = {
  approvalId: "appr-1",
  blueprintId: "bp-1",
  versionHash: "ver-1",
  reportHash: "rep-1",
  requiredQuorum: 2,
  approvers: ["bo", "ana"],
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
    ])
      expect(reviewDigest({ ...base, ...change })).not.toBe(d);
  });

  it("does not depend on the roster's order", () => {
    expect(reviewDigest({ ...base, approvers: ["ana", "bo"] })).toBe(reviewDigest(base));
  });

  it("submit-time and vote-time computations agree", () => {
    expect(reviewDigest(subjectOfApproval(record()))).toBe(reviewDigest(base));
  });
});

describe("currentReviewDigest", () => {
  beforeEach(() => versions.clear());

  it("is the digest of the stored approval when its version resolves", async () => {
    versions.set("ver-1", { versionHash: "ver-1" });
    expect(await currentReviewDigest(record())).toBe(reviewDigest(base));
  });

  it("follows the stored artifact: a re-pointed approval yields a different digest", async () => {
    versions.set("ver-1", { versionHash: "ver-1" });
    versions.set("ver-2", { versionHash: "ver-2" });
    expect(await currentReviewDigest(record({ versionHash: "ver-2" }))).not.toBe(
      reviewDigest(base)
    );
  });

  it("fails closed (409) when the version is gone or resolves to another hash", async () => {
    await expect(currentReviewDigest(record())).rejects.toMatchObject({ status: 409 });
    versions.set("ver-1", { versionHash: "ver-other" });
    await expect(currentReviewDigest(record())).rejects.toMatchObject({ status: 409 });
  });
});
