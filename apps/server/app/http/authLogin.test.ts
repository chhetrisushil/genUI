import { scryptSync } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Count scrypt runs so "an unknown user costs the same as a wrong password" is asserted by a
// deterministic call count, never by wall-clock timing.
vi.mock("node:crypto", async (orig) => {
  const m = await orig<typeof import("node:crypto")>();
  return { ...m, scryptSync: vi.fn(m.scryptSync) };
});
vi.mock("../store/db", () => ({ appDb: { query: vi.fn() } }));
const users = new Map([
  ["alice", { id: "alice", name: "Alice", allowedRegions: [] as string[] }],
  ["nopass", { id: "nopass", name: "No Password", allowedRegions: [] as string[] }],
]);
const hashes = new Map<string, string>();
vi.mock("../store/users", () => ({
  getUser: vi.fn(async (id: string) => users.get(id)),
  getPasswordHash: vi.fn(async (id: string) => hashes.get(id)),
  setPasswordHash: vi.fn(),
}));

let hashPassword: typeof import("./auth").hashPassword;
let login: typeof import("./auth").login;
const scrypt = vi.mocked(scryptSync);

beforeAll(async () => {
  ({ hashPassword, login } = await import("./auth"));
});

beforeEach(() => {
  hashes.set("alice", hashPassword("correct-horse-battery"));
  scrypt.mockClear();
});

describe("login — password mode", () => {
  it("accepts the right password and returns a token + the user", async () => {
    const r = await login("alice", "correct-horse-battery", "password");
    expect(r?.user.id).toBe("alice");
    expect(r?.token).toMatch(/\./);
  });

  it("refuses a missing, empty and wrong password", async () => {
    expect(await login("alice", undefined, "password")).toBeUndefined();
    expect(await login("alice", "", "password")).toBeUndefined();
    expect(await login("alice", "wrong", "password")).toBeUndefined();
  });

  it("refuses a user with no password set, even with a guess, and an unknown user", async () => {
    expect(await login("nopass", "anything", "password")).toBeUndefined();
    expect(await login("ghost", "anything", "password")).toBeUndefined();
  });

  it("does the same work for every failure, so response time is no user-existence oracle", async () => {
    const counts: number[] = [];
    for (const [id, pw] of [
      ["alice", "wrong"], // known user, wrong password
      ["ghost", "wrong"], // unknown user
      ["nopass", "wrong"], // known user, no password set
      ["alice", undefined], // known user, no password sent
    ] as const) {
      scrypt.mockClear();
      expect(await login(id, pw, "password")).toBeUndefined();
      counts.push(scrypt.mock.calls.length);
    }
    expect(counts).toEqual([1, 1, 1, 1]);
  });

  it("open mode still needs no password for a known user (demo unchanged)", async () => {
    expect((await login("alice", undefined, "open"))?.user.id).toBe("alice");
    expect(await login("ghost", undefined, "open")).toBeUndefined();
  });
});
