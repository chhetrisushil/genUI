import { describe, expect, it } from "vitest";
import { WaiverFileError, evaluateWaivers, parseWaivers, waiverKey } from "./waivers";

const good = {
  kind: "checkpoint-archive",
  id: "cp_1",
  reason: "legacy row, owner left the company",
  signedBy: "ops-1",
  signedAt: "2026-10-11T00:00:00Z",
  contentSha256: "a".repeat(64),
};
const parse = (v: unknown) => parseWaivers(JSON.stringify(v));

describe("waiver file", () => {
  it("accepts a well-formed waiver and hashes the file", () => {
    const r = parse([good]);
    expect(r.waivers).toHaveLength(1);
    expect(r.fileSha256).toMatch(/^[0-9a-f]{64}$/);
  });
  for (const [name, bad, msg] of [
    ["a short reason", { ...good, reason: "too short" }, /reason/],
    ["an unknown kind (no blanket waiver exists)", { ...good, kind: "waive-all" }, /kind/],
    ["an unknown field", { ...good, all: true }, /Unrecognized|all/],
    ["a bad digest", { ...good, contentSha256: "xyz" }, /contentSha256/],
    ["a bad date", { ...good, signedAt: "yesterday" }, /signedAt/],
    ["a missing signer", { ...good, signedBy: "" }, /signedBy/],
  ] as const)
    it(`rejects ${name}`, () => {
      expect(() => parse([bad])).toThrow(WaiverFileError);
      expect(() => parse([bad])).toThrow(msg);
    });
  it("rejects non-JSON, a non-array, and a duplicate subject", () => {
    expect(() => parseWaivers("{")).toThrow(/not JSON/);
    expect(() => parse({ kind: "x" })).toThrow(WaiverFileError);
    expect(() => parse([good, good])).toThrow(/duplicate/);
  });
});

describe("evaluateWaivers", () => {
  const live = new Map([[waiverKey("checkpoint-archive", "cp_1"), "a".repeat(64)]]);
  const w = parse([good]).waivers;
  it("a matching waiver covers its subject", () => {
    const r = evaluateWaivers(w, live);
    expect(r.errors).toEqual([]);
    expect(r.covering.has(waiverKey("checkpoint-archive", "cp_1"))).toBe(true);
  });
  it("a waiver for something that is NOT a current blocker is an error and covers nothing", () => {
    const r = evaluateWaivers(w, new Map());
    expect(r.errors.join()).toMatch(/stale waiver checkpoint-archive:cp_1/);
    expect(r.covering.size).toBe(0);
  });
  it("a waiver whose digest no longer matches is VOID (error, covers nothing)", () => {
    const r = evaluateWaivers(
      w,
      new Map([[waiverKey("checkpoint-archive", "cp_1"), "b".repeat(64)]])
    );
    expect(r.errors.join()).toMatch(/void waiver/);
    expect(r.covering.size).toBe(0);
  });
});
