import * as fs from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { makeSigningWorld, signWaiver } from "./waiverSigning.test-support";
import {
  WaiverFileError,
  canonicalWaiver,
  checkSignatures,
  evaluateWaivers,
  parseWaivers,
  sshKeygenAvailable,
  waiverKey,
} from "./waivers";

const good = {
  kind: "checkpoint-archive" as const,
  id: "cp_1",
  reason: "legacy row, owner left the company",
  signedBy: "ops-1",
  signedAt: "2026-10-11T00:00:00Z",
  contentSha256: "a".repeat(64),
};
const SIG = "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n";
const entry = (w: unknown) => ({ waiver: w, signature: SIG });
const parse = (v: unknown) => parseWaivers(JSON.stringify(v));

describe("waiver file", () => {
  it("accepts a well-formed waiver and hashes the file", () => {
    const r = parse([entry(good)]);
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
      expect(() => parse([entry(bad)])).toThrow(WaiverFileError);
      expect(() => parse([entry(bad)])).toThrow(msg);
    });
  it("rejects non-JSON, a non-array, and a duplicate subject", () => {
    expect(() => parseWaivers("{")).toThrow(/not JSON/);
    expect(() => parse({ kind: "x" })).toThrow(WaiverFileError);
    expect(() => parse([entry(good), entry(good)])).toThrow(/duplicate/);
    expect(() => parse([good])).toThrow(WaiverFileError); // an unwrapped waiver has no signature
  });
});

describe("evaluateWaivers", () => {
  const live = new Map([[waiverKey("checkpoint-archive", "cp_1"), "a".repeat(64)]]);
  const w = parse([entry(good)]).waivers;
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

it("rejects a waiver with no signature (the old unsigned format is gone)", () => {
  expect(() => parse([{ waiver: good }])).toThrow(/signature/);
  expect(() => parse([{ waiver: good, signature: "" }])).toThrow(/signature/);
});

if (!sshKeygenAvailable())
  console.warn("[waivers.test] ssh-keygen not found on PATH: the signature tests are SKIPPED");

// ── Real approver signatures (ssh-keygen, throwaway ed25519 keys) ─────────────
describe.skipIf(!sshKeygenAvailable())(
  "waiver signatures (ssh-keygen -Y sign/verify -n genui-waiver)",
  () => {
    const world = makeSigningWorld(["approver-1", "stranger-1", "op-1"], ["approver-1", "op-1"]);
    afterAll(() => fs.rmSync(world.dir, { recursive: true, force: true }));
    const signing = { allowedSigners: world.allowedSigners, operator: "ops-9" };
    const w = { ...good, signedBy: "approver-1" };
    const load = (entries: unknown[]) => parse(entries);
    const check = (entries: unknown[], opts = signing) => checkSignatures(load(entries), opts);

    it("a valid signature by a listed approver is accepted", () => {
      const e = signWaiver(w, world.approvers["approver-1"] as never, world.dir);
      const r = check([e]);
      expect(r.errors).toEqual([]);
      expect(r.valid).toHaveLength(1);
    });
    it("the signed message is the CANONICAL json: key order and file formatting do not matter", () => {
      const e = signWaiver(w, world.approvers["approver-1"] as never, world.dir);
      const reordered = {
        waiver: Object.fromEntries(Object.entries(e.waiver).reverse()),
        signature: e.signature,
      };
      expect(check([reordered]).errors).toEqual([]);
      expect(canonicalWaiver(reordered.waiver as never)).toBe(canonicalWaiver(w));
    });
    it("tampered waiver JSON is rejected", () => {
      const e = signWaiver(w, world.approvers["approver-1"] as never, world.dir);
      const r = check([{ ...e, waiver: { ...e.waiver, id: "cp_other" } }]);
      expect(r.valid).toEqual([]);
      expect(r.errors.join()).toMatch(/signature rejected/);
    });
    it("a signature from a key that is not in allowed_signers (unknown signer) is rejected", () => {
      const e = signWaiver(
        { ...w, signedBy: "stranger-1" },
        world.approvers["stranger-1"] as never,
        world.dir
      );
      const r = check([e]);
      expect(r.valid).toEqual([]);
      expect(r.errors.join()).toMatch(/stranger-1/);
    });
    it("claiming a listed identity with someone else's key is rejected", () => {
      const e = signWaiver(
        { ...w, signedBy: "approver-1" },
        world.approvers["stranger-1"] as never,
        world.dir
      );
      expect(check([e]).valid).toEqual([]);
    });
    it("signer == operator is refused even with a valid signature", () => {
      const e = signWaiver({ ...w, signedBy: "op-1" }, world.approvers["op-1"] as never, world.dir);
      expect(check([e], { ...signing, operator: "op-1" }).errors.join()).toMatch(
        /also the operator/
      );
      expect(check([e], { ...signing, operator: "op-1" }).valid).toEqual([]);
      expect(check([e]).errors).toEqual([]); // a different operator: fine
    });
    it("with no signing options (no operator / allowed_signers) nothing is honoured", () => {
      const e = signWaiver(w, world.approvers["approver-1"] as never, world.dir);
      const r = checkSignatures(load([e]), undefined);
      expect(r.valid).toEqual([]);
      expect(r.errors.join()).toMatch(/no --operator/);
    });
  }
);

it("the committed allowed_signers ships with NO keys (an operator adds approvers by PR)", () => {
  const text = fs.readFileSync(
    new URL("../../../../../ops/waiver-allowed-signers", `file://${__filename}`),
    "utf8"
  );
  expect(text.split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith("#"))).toEqual([]);
});
