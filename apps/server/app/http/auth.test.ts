import type { IncomingMessage } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { hashPassword, resolveAuthSecret, tokenOf } from "./auth";

const req = (over: Partial<IncomingMessage>) => over as IncomingMessage;

describe("tokenOf — bearer extraction", () => {
  it("reads a Bearer token from the Authorization header", () => {
    expect(tokenOf(req({ headers: { authorization: "Bearer abc.def" }, url: "/api/x" }))).toBe(
      "abc.def"
    );
  });

  it("falls back to ?token= (EventSource can't set headers)", () => {
    expect(tokenOf(req({ headers: {}, url: "/api/events?token=xyz" }))).toBe("xyz");
  });

  it("returns undefined when neither header nor query token is present", () => {
    expect(tokenOf(req({ headers: {}, url: "/api/x" }))).toBeUndefined();
  });

  it("ignores a non-Bearer Authorization scheme", () => {
    expect(
      tokenOf(req({ headers: { authorization: "Basic abc" }, url: "/api/x" }))
    ).toBeUndefined();
  });
});

describe("hashPassword", () => {
  it("produces a scrypt$salt$hash triple that is salted (unique per call)", async () => {
    const a = await hashPassword("hunter2");
    const b = await hashPassword("hunter2");
    expect(a.split("$")).toHaveLength(3);
    expect(a.startsWith("scrypt$")).toBe(true);
    expect(a).not.toEqual(b); // random salt → different stored hash for the same password
  });
});

describe("resolveAuthSecret", () => {
  const good = "0123456789abcdef0123";
  it("uses a configured secret in any mode", () => {
    expect(resolveAuthSecret({ GENUI_AUTH_SECRET: good, NODE_ENV: "production" })).toBe(good);
  });
  it("production refuses to start without (or with a short) secret", () => {
    expect(() => resolveAuthSecret({ NODE_ENV: "production" })).toThrow(/GENUI_AUTH_SECRET/);
    expect(() => resolveAuthSecret({ NODE_ENV: "production", GENUI_AUTH_SECRET: "short" })).toThrow(
      /GENUI_AUTH_SECRET/
    );
  });
  it("dev falls back to a random secret and warns on each resolution", () => {
    const warn = vi.fn();
    const a = resolveAuthSecret({ NODE_ENV: "development" }, warn);
    const b = resolveAuthSecret({}, warn);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toMatch(/ephemeral/);
  });
});
