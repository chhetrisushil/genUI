import { describe, expect, it } from "vitest";
import { DROP_MIGRATION_ID as AUTHORING_SIDE_ID } from "../authoringVersions";
import { NEW_HASH_TABLES } from "../newHashChecks";
import { MIGRATION_LOCK_KEY as DASHBOARDS_KEY } from "./2026-09-23-dashboards-experience";
import { MIGRATION_LOCK_KEY as AUTHORING_KEY } from "./2026-10-authoring-experience";
import {
  DROP_SQL,
  LOCKED_TABLES,
  MIGRATION_ID,
  MIGRATION_LOCK_KEY,
  NEW_HASH_CHECKS,
  NEW_HASH_REGEX,
  archiveRowProblem,
} from "./2026-10-drop-legacy";
import { archiveDigestSql } from "./archive";

describe("2026-10-drop-legacy (pure parts)", () => {
  it("the id the live app checks (authoringReady, which may not import migrations) is the migration's id", () => {
    expect(AUTHORING_SIDE_ID).toBe(MIGRATION_ID);
  });

  it("its advisory lock key collides with neither earlier migration", () => {
    expect(new Set([MIGRATION_LOCK_KEY, AUTHORING_KEY, DASHBOARDS_KEY]).size).toBe(3);
  });

  it("locks are taken in one deterministic (alphabetical) order, so two runs cannot deadlock", () => {
    expect([...LOCKED_TABLES]).toEqual([...LOCKED_TABLES].sort());
  });

  it("the CHECK accepts a sha256 address and rejects a v_ hash, an empty string and a short hash", () => {
    const re = new RegExp(NEW_HASH_REGEX);
    expect(re.test(`sha256:${"a".repeat(64)}`)).toBe(true);
    expect(re.test(`v_${"a".repeat(40)}`)).toBe(false);
    expect(re.test("")).toBe(false);
    expect(re.test(`sha256:${"a".repeat(63)}`)).toBe(false);
    expect(DROP_SQL.filter((s) => s.includes("CHECK"))).toHaveLength(NEW_HASH_CHECKS.length);
  });

  it("every table a CHECK is added to is in the lock list (ALTER TABLE takes ACCESS EXCLUSIVE anyway; deterministic order)", () => {
    for (const t of NEW_HASH_TABLES) expect(LOCKED_TABLES as readonly string[]).toContain(t);
    // the three columns the review found unchecked, and the two retired-address columns that must stay unchecked
    const cols = NEW_HASH_CHECKS.map((c) => `${c.table}.${c.column}`);
    for (const c of [
      "authoring_versions.version_hash",
      "authoring_versions.parents",
      "authoring_report_map.new_version",
    ])
      expect(cols).toContain(c);
    for (const c of ["authoring_hash_map.old_hash", "authoring_report_map.old_version"])
      expect(cols).not.toContain(c);
  });

  describe("archiveRowProblem (the integrity every archive row must pass before a delete relies on it)", () => {
    const base = {
      kind: "authoring-unproven-version",
      subject_id: "v_x",
      payload_sha256: "a".repeat(64),
      digest_ok: true,
      waiver: null as Record<string, unknown> | null,
    };
    it("an unproven-version row needs only a matching digest (Postgres' verdict) and no waiver", () => {
      expect(archiveRowProblem(base, undefined)).toBeUndefined();
      expect(archiveRowProblem({ ...base, digest_ok: false }, undefined)).toMatch(
        /payload_sha256 does not match/
      );
      expect(archiveRowProblem({ ...base, waiver: { kind: "x" } }, undefined)).toMatch(
        /carries no waiver/
      );
    });
    it("a waived row needs its embedded waiver naming exactly this subject, with a signature that verifies", () => {
      const w = { ...base, kind: "checkpoint-archive", subject_id: "c1" };
      expect(archiveRowProblem(w, undefined)).toMatch(/no embedded waiver signature/);
      const waiver = (over: Record<string, unknown> = {}) => ({
        kind: "checkpoint-archive",
        id: "c1",
        reason: "twenty characters at least",
        signedBy: "a",
        signedAt: "2026-10-11T00:00:00Z",
        contentSha256: "1".repeat(64),
        signature: "x",
        ...over,
      });
      expect(archiveRowProblem({ ...w, waiver: waiver({ id: "other" }) }, undefined)).toMatch(
        /its waiver names/
      );
      // everything binds; with no signers given the signature cannot be verified -> a problem, never a pass
      expect(archiveRowProblem({ ...w, waiver: waiver() }, undefined)).toMatch(
        /cannot be verified/
      );
      expect(archiveRowProblem({ ...base, kind: "bogus" }, undefined)).toMatch(/unknown kind/);
    });
  });

  describe("the archive digest has ONE definition, evaluated by Postgres", () => {
    it("is sha256 of the jsonb's text, hex, over the column given", () => {
      expect(archiveDigestSql("a.payload")).toBe(
        "encode(sha256(convert_to(a.payload::text, 'UTF8')), 'hex')"
      );
    });
  });
});
