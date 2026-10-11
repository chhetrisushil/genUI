import { describe, expect, it } from "vitest";
import { BASE, publicPagePath, tokenFromPath } from "./base";

// Under vitest nothing is bundled, so BASE is "/"; the app's published link and the token read back
// from it are two halves of one round trip that must agree whatever the base is.
describe("base", () => {
  it("round-trips a token through the published path", () => {
    expect(BASE.endsWith("/")).toBe(true);
    expect(publicPagePath("tok_1")).toBe(`${BASE}a/tok_1`);
    expect(tokenFromPath(publicPagePath("tok_1"))).toBe("tok_1");
  });

  it("reads no token from a path that is not a published page", () => {
    expect(tokenFromPath(BASE)).toBe("");
    expect(tokenFromPath(`${BASE}blueprints/b1`)).toBe("");
    expect(tokenFromPath("/elsewhere/a/tok")).toBe("");
  });
});
