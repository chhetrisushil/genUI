import { describe, expect, it } from "vitest";
import { mintViewerToken, verifyViewerToken } from "./viewerToken";

// The per-viewer token is the trust boundary for NFR3: only a token signed with
// the application's secret, unexpired, and bound to that application, yields
// viewer claims. Everything else must return undefined (→ the route 401s).

const SECRET = "app-secret-abcdefghijklmnop";
const APP = "app_123";

describe("verifyViewerToken", () => {
  it("round-trips a valid token and returns its claims", () => {
    const t = mintViewerToken(SECRET, { sub: "u1", regions: ["EMEA"], aud: APP });
    expect(verifyViewerToken(t, SECRET, APP)).toEqual({ sub: "u1", regions: ["EMEA"] });
  });

  it("rejects a token signed with a different secret", () => {
    const t = mintViewerToken(SECRET, { sub: "u1", regions: ["EMEA"], aud: APP });
    expect(verifyViewerToken(t, "some-other-secret-value", APP)).toBeUndefined();
  });

  it("rejects a token bound to a different application (aud mismatch)", () => {
    const t = mintViewerToken(SECRET, { sub: "u1", regions: ["EMEA"], aud: "app_other" });
    expect(verifyViewerToken(t, SECRET, APP)).toBeUndefined();
  });

  it("rejects an expired token", () => {
    const t = mintViewerToken(SECRET, { sub: "u1", regions: ["EMEA"], aud: APP, ttlSeconds: -1 });
    expect(verifyViewerToken(t, SECRET, APP)).toBeUndefined();
  });

  it("rejects a tampered payload (signature no longer matches)", () => {
    const t = mintViewerToken(SECRET, { sub: "u1", regions: ["EMEA"], aud: APP });
    const [body, sig] = t.split(".");
    const forged = Buffer.from(
      JSON.stringify({ sub: "u1", regions: ["NA", "EMEA", "APAC", "LATAM"], exp: 9e9, aud: APP })
    ).toString("base64url");
    expect(verifyViewerToken(`${forged}.${sig}`, SECRET, APP)).toBeUndefined();
    void body;
  });

  it("never widens scope: unknown regions in the claim are dropped", () => {
    const t = mintViewerToken(SECRET, {
      sub: "u1",
      regions: ["EMEA", "MARS", "NA"],
      aud: APP,
    });
    expect(verifyViewerToken(t, SECRET, APP)?.regions).toEqual(["EMEA", "NA"]);
  });

  it("rejects a malformed token", () => {
    expect(verifyViewerToken("not-a-token", SECRET, APP)).toBeUndefined();
    expect(verifyViewerToken("", SECRET, APP)).toBeUndefined();
  });
});
