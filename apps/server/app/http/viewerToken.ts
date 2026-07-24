import { createHmac, timingSafeEqual } from "node:crypto";

// ── Per-viewer scoping for published pages (NFR3) ────────────────────────────
// A published page normally hydrates under the PUBLISHER's identity. When an
// application opts into per-viewer auth, its embedding app's backend mints a
// short-lived token asserting the end-user's identity + allowed regions, signed
// (HMAC-SHA256) with the application's viewer_auth_secret. genUI verifies it and
// scopes the hydrate to those regions instead of the publisher's.
//
// The wire format mirrors the internal auth token (http/auth.ts) so an integrator
// can reuse the same signing recipe: base64url(JSON payload).base64url(HMAC-SHA256).
// The SECRET is per-application (multi-tenant) — a token is only verifiable by the
// one application whose secret signed it.

const ALL_REGIONS = ["NA", "EMEA", "APAC", "LATAM"];

export interface ViewerClaims {
  /** The external end-user id (opaque to genUI). */
  sub: string;
  /** The end-user's allowed regions (already intersected with the known set). */
  regions: string[];
}

interface ViewerTokenPayload {
  sub: string;
  regions: string[];
  exp: number; // epoch seconds
  /** The application id this token is for — binds a token to one app. */
  aud?: string;
}

const b64url = (buf: Buffer): string => buf.toString("base64url");
const nowSec = (): number => Math.floor(Date.now() / 1000);

function sign(body: string, secret: string): string {
  return b64url(createHmac("sha256", secret).update(body).digest());
}

/** Reference minting for the embedding app's backend (and tests). The app signs
 * with its own viewer_auth_secret; genUI verifies with the same secret. */
export function mintViewerToken(
  secret: string,
  claims: { sub: string; regions: string[]; ttlSeconds?: number; aud?: string }
): string {
  const payload: ViewerTokenPayload = {
    sub: claims.sub,
    regions: claims.regions,
    exp: nowSec() + (claims.ttlSeconds ?? 300),
    ...(claims.aud !== undefined && { aud: claims.aud }),
  };
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  return `${body}.${sign(body, secret)}`;
}

/** Verify signature (constant-time) + expiry + audience, and return the viewer's
 * claims. Regions are intersected with the known set, so a token can NEVER widen
 * scope to an unknown region. Returns undefined on any failure (bad signature,
 * expired, wrong audience, malformed) — the caller then rejects the request. */
export function verifyViewerToken(
  token: string,
  secret: string,
  expectedAud: string
): ViewerClaims | undefined {
  const dot = token.indexOf(".");
  if (dot <= 0) return undefined;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(body, secret);
  // Constant-time compare with an equal-length guard (timingSafeEqual throws otherwise).
  if (sig.length !== expected.length) return undefined;
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return undefined;

  let payload: ViewerTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf-8")) as ViewerTokenPayload;
  } catch {
    return undefined;
  }
  if (typeof payload.sub !== "string" || payload.sub.length === 0) return undefined;
  if (typeof payload.exp !== "number" || payload.exp < nowSec()) return undefined;
  // Bind the token to this application (defense in depth beyond the per-app secret).
  if (payload.aud !== expectedAud) return undefined;

  const regions = Array.isArray(payload.regions)
    ? payload.regions.filter((r): r is string => typeof r === "string" && ALL_REGIONS.includes(r))
    : [];
  return { sub: payload.sub, regions };
}
