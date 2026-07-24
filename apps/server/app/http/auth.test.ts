import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { hashPassword, tokenOf } from "./auth";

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
  it("produces a scrypt$salt$hash triple that is salted (unique per call)", () => {
    const a = hashPassword("hunter2");
    const b = hashPassword("hunter2");
    expect(a.split("$")).toHaveLength(3);
    expect(a.startsWith("scrypt$")).toBe(true);
    expect(a).not.toEqual(b); // random salt → different stored hash for the same password
  });
});
