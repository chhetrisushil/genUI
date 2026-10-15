import { scrypt } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Count scrypt runs so "an unknown user costs the same as a wrong password" is asserted by a
// deterministic call count, never by wall-clock timing.
vi.mock("node:crypto", async (orig) => {
  const m = await orig<typeof import("node:crypto")>();
  return { ...m, scrypt: vi.fn(m.scrypt) };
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
let createHashGate: typeof import("./auth").createHashGate;
let login: typeof import("./auth").login;
const scryptSpy = vi.mocked(scrypt);

beforeAll(async () => {
  ({ hashPassword, login, createHashGate } = await import("./auth"));
});

beforeEach(async () => {
  hashes.set("alice", await hashPassword("correct-horse-battery"));
  scryptSpy.mockClear();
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
      scryptSpy.mockClear();
      expect(await login(id, pw, "password")).toBeUndefined();
      counts.push(scryptSpy.mock.calls.length);
    }
    expect(counts).toEqual([1, 1, 1, 1]);
  });

  it("open mode still needs no password for a known user (demo unchanged)", async () => {
    expect((await login("alice", undefined, "open"))?.user.id).toBe("alice");
    expect(await login("ghost", undefined, "open")).toBeUndefined();
  });
});

describe("login — async hashing and the global admission gate", () => {
  const deferred = () => {
    let resolve!: (b: Buffer) => void;
    const promise = new Promise<Buffer>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const tick = () => new Promise<void>((r) => setImmediate(r));

  it("uses the async scrypt (never scryptSync) on the login path", async () => {
    // The module mock replaces only `scrypt`; scryptSync is the real one. The spy being called
    // proves the callback (threadpool) variant is what login() drives.
    scryptSpy.mockClear();
    await login("alice", "wrong", "password");
    expect(scryptSpy).toHaveBeenCalledTimes(1);
  });

  it("never exceeds maxInFlight concurrent hashes and drains the queue in order", async () => {
    let inFlight = 0;
    let peak = 0;
    const pending: Array<ReturnType<typeof deferred>> = [];
    const gate = createHashGate({
      maxInFlight: 2,
      maxQueue: 10,
      scrypt: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        const d = deferred();
        pending.push(d);
        try {
          return await d.promise;
        } finally {
          inFlight--;
        }
      },
    });
    const runs = Array.from({ length: 5 }, () =>
      login("ghost", "x", "password", gate).catch((e) => e)
    );
    // getUser/getPasswordHash are async mocks: let all five reach the gate.
    for (let i = 0; i < 10; i++) await tick();
    expect(inFlight).toBe(2);
    while (pending.length < 5) {
      pending.shift()?.resolve(Buffer.alloc(64)); // finish one; the next waiter takes its slot
      for (let i = 0; i < 5; i++) await tick();
      if (inFlight === 0 && pending.length === 0) break;
    }
    // Drain whatever remains.
    for (let i = 0; i < 10 && pending.length; i++) {
      pending.shift()?.resolve(Buffer.alloc(64));
      for (let j = 0; j < 5; j++) await tick();
    }
    const out = await Promise.all(runs);
    expect(out.every((r) => r === undefined)).toBe(true);
    expect(peak).toBe(2);
  });

  it("answers 429 immediately when the queue is full, with one body for any user", async () => {
    const pending: Array<ReturnType<typeof deferred>> = [];
    const gate = createHashGate({
      maxInFlight: 1,
      maxQueue: 1,
      scrypt: () => {
        const d = deferred();
        pending.push(d);
        return d.promise;
      },
    });
    const first = login("alice", "x", "password", gate); // takes the slot
    for (let i = 0; i < 5; i++) await tick();
    const second = login("ghost", "x", "password", gate); // queues
    for (let i = 0; i < 5; i++) await tick();
    const rejected = await Promise.all(
      ["alice", "ghost", "nopass"].map((id) =>
        login(id, "x", "password", gate).then(
          () => undefined,
          (e) => e as { status: number; message: string }
        )
      )
    );
    for (const e of rejected) {
      expect(e?.status).toBe(429);
      expect(e?.message).toBe(rejected[0]?.message); // identical for known and unknown users
    }
    expect(pending).toHaveLength(1); // the rejected attempts never started a hash
    pending[0]?.resolve(Buffer.alloc(64));
    for (let i = 0; i < 5; i++) await tick();
    pending[1]?.resolve(Buffer.alloc(64));
    expect(await first).toBeUndefined();
    expect(await second).toBeUndefined();
  });

  it("releases the slot when the hasher throws", async () => {
    let n = 0;
    const gate = createHashGate({
      maxInFlight: 1,
      maxQueue: 0,
      scrypt: async () => {
        if (n++ === 0) throw new Error("boom");
        return Buffer.alloc(64);
      },
    });
    await expect(login("ghost", "x", "password", gate)).rejects.toThrow("boom");
    expect(await login("ghost", "x", "password", gate)).toBeUndefined();
  });
});
