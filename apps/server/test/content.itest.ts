import { contentAddress } from "@loomwork/plugin-content";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgContentStore } from "../app/store/content";
import { migrateLoomDb } from "./db";

let pool: Pool;
beforeAll(async () => {
  pool = await migrateLoomDb();
});
afterAll(async () => {
  await pool?.end();
});

describe("PgContentStore", () => {
  it("puts once per address, gets bytes back, deletes", async () => {
    const store = new PgContentStore(pool);
    const bytes = new TextEncoder().encode(`blob-${Date.now()}`);
    const ref = await store.put(bytes);
    expect(ref.__loomContent).toBe(contentAddress(bytes));
    await store.put(bytes); // idempotent
    expect(await store.get(ref)).toEqual(bytes);
    await store.delete(ref);
    expect(await store.get(ref)).toBeNull();
  });

  it("keeps a blob an experience version still references (reference-aware delete)", async () => {
    const store = new PgContentStore(pool);
    const bytes = new TextEncoder().encode(`referenced-${Date.now()}`);
    const ref = await store.put(bytes);
    const versionHash = `vh-${Date.now()}`;
    await pool.query(
      "INSERT INTO app.experience_versions (version_hash, dashboard_id, content_ref) VALUES ($1, $2, $3)",
      [versionHash, "dash-content-itest", ref.__loomContent]
    );
    try {
      await store.delete(ref); // a referenced blob is kept, never an error mid-delete
      expect(await store.get(ref)).toEqual(bytes);
    } finally {
      await pool.query("DELETE FROM app.experience_versions WHERE version_hash = $1", [
        versionHash,
      ]);
      await store.delete(ref);
    }
  });
});
