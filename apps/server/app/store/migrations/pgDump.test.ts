import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { PgDumpError, parseDropStateCopy, parseTocListing, verifyPgDump } from "./pgDump";

const LISTING = `;
; Archive created at 2026-10-12 00:13:37 IST
;     dbname: genui_loom
;     TOC Entries: 7
;     Format: CUSTOM
;
; Selected TOC Entries:
;
6; 2615 1362713 SCHEMA - app genui
218; 1259 1362714 TABLE app blueprint_versions genui
3702; 0 1362714 TABLE DATA app blueprint_versions genui
`;

describe("pg_dump verification (pure parts; the real pg_dump -Fc cases are in migrate-drop-legacy.itest.ts)", () => {
  it("reads the database and the blueprint_versions data entry (and NOT the creation time: it is zone-dependent)", () => {
    const t = parseTocListing(LISTING);
    expect(t.dbname).toBe("genui_loom");
    expect(t).not.toHaveProperty("createdAtSec");
    expect(t.hasBlueprintVersionsData).toBe(true);
  });
  it("reads the nonce rows out of the COPY block (\\N is NULL; other tables' blocks are ignored)", () => {
    const n = "a".repeat(64);
    const sql = `SET x = 1;\nCOPY app.drop_state (nonce, exported_at, manifest_sha256) FROM stdin;\n${n}\t2026-10-12 00:13:37+00\t${"b".repeat(64)}\n${"c".repeat(64)}\t2026-10-12 00:13:38+00\t\\N\n\\.\n`;
    expect(parseDropStateCopy(sql)).toEqual([
      { nonce: n, manifestSha256: "b".repeat(64) },
      { nonce: "c".repeat(64), manifestSha256: null },
    ]);
    expect(parseDropStateCopy("-- nothing\n")).toEqual([]);
    expect(
      parseDropStateCopy(
        "COPY app.drop_state (nonce, exported_at, manifest_sha256) FROM stdin;\n\\.\n"
      )
    ).toEqual([]);
  });
  it("a schema-only dump (TABLE but no TABLE DATA) has no blueprint_versions data", () => {
    expect(
      parseTocListing(
        LISTING.replace("3702; 0 1362714 TABLE DATA app blueprint_versions genui", "")
      ).hasBlueprintVersionsData
    ).toBe(false);
    expect(
      parseTocListing(
        LISTING.replace("TABLE DATA app blueprint_versions", "TABLE DATA app blueprint_versions_x")
      ).hasBlueprintVersionsData
    ).toBe(false);
  });
  it("refuses an empty file, a plain-SQL dump and a missing file before running anything", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genui-dump-"));
    try {
      const want = {
        database: "genui_loom",
        nonce: "a".repeat(64),
        manifestSha256: "b".repeat(64),
      };
      const empty = path.join(dir, "empty.dump");
      fs.writeFileSync(empty, "");
      expect(() => verifyPgDump(empty, want)).toThrow(/empty \(0 bytes\)/);
      const plain = path.join(dir, "plain.sql");
      fs.writeFileSync(plain, "-- PostgreSQL database dump\nSET statement_timeout = 0;\n");
      expect(() => verifyPgDump(plain, want)).toThrow(/pg_dump -Fc/);
      expect(() => verifyPgDump(path.join(dir, "nope"), want)).toThrow(PgDumpError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
