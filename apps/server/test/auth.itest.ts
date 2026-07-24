import type { IncomingMessage } from "node:http";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { login, revoke, userIdFor } from "../app/http/auth";
import { migrateLoomDb } from "./db";

// Auth round-trip against the real app.users + revocation table (open mode): mint
// → verify → revoke. login/getUser and revoke's durable insert use the appDb
// singleton, so the loom+app schema (seeded alice/bob) must exist first.

const bearer = (token: string) =>
  ({ headers: { authorization: `Bearer ${token}` }, url: "/api/x" }) as IncomingMessage;

let pool: Pool;
beforeAll(async () => {
  pool = await migrateLoomDb();
});
afterAll(async () => {
  await pool?.end();
});

describe("auth round-trip (open mode)", () => {
  it("mints a token for a known user that verifies back to their id", async () => {
    const res = await login("alice");
    expect(res?.token).toBeTruthy();
    expect(userIdFor(bearer(res!.token))).toBe("alice");
  });

  it("returns undefined for an unknown user (no token minted)", async () => {
    expect(await login("nobody-xyz")).toBeUndefined();
  });

  it("stops verifying a token once it is revoked", async () => {
    const res = await login("bob");
    expect(userIdFor(bearer(res!.token))).toBe("bob");
    await revoke(res!.token);
    expect(userIdFor(bearer(res!.token))).toBeUndefined();
  });

  it("rejects a token with a tampered signature", () => {
    expect(userIdFor(bearer("eyJzdWIiOiJhbGljZSJ9.tampered"))).toBeUndefined();
  });
});
