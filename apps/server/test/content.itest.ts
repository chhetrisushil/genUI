import { contentAddress } from "@loom/plugin-content";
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
});
