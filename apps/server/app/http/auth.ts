import type * as http from "node:http";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { UserInfo } from "@genui/shared";
import { getUser } from "../store/users";

// Auth: stateless, signed, expiring bearer tokens (HMAC-SHA256 over a small
// payload). Verification needs only the shared secret, so tokens survive a
// restart and there is no unbounded in-memory session map. Revocation (logout)
// is tracked by token id (jti).
//
// This is still a demo *login* — it issues a token for any known userId with no
// credential — but the token *lifecycle* (signing, expiry, verification,
// revocation) is production-shaped. Swapping in a real IdP means verifying its
// assertion in `login()` before minting; everything downstream is unchanged.
//
// NOTE (multi-instance): the revocation set is in-process. Running 2+ replicas
// needs a shared store (e.g. Postgres) for revoked jtis — same infra caveat as
// the SSE fan-out.

const TTL_SECONDS = Number(process.env.GENUI_AUTH_TTL_SECONDS ?? 12 * 60 * 60);

const SECRET = (() => {
  const fromEnv = process.env.GENUI_AUTH_SECRET;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  // Dev fallback: an ephemeral per-boot secret (tokens invalidate on restart).
  // Production must set GENUI_AUTH_SECRET so tokens stay valid across restarts
  // and across a fleet.
  console.warn(
    "[auth] GENUI_AUTH_SECRET not set (or too short) — using an ephemeral secret; " +
      "tokens will not survive a restart. Set GENUI_AUTH_SECRET in production."
  );
  return randomBytes(32).toString("hex");
})();

/** Revoked token ids (jti). Cleared entries would let a token live to its exp. */
const revoked = new Set<string>();

const b64url = (buf: Buffer): string => buf.toString("base64url");
const nowSec = (): number => Math.floor(Date.now() / 1000);

function sign(body: string): string {
  return b64url(createHmac("sha256", SECRET).update(body).digest());
}

interface TokenPayload {
  sub: string;
  exp: number;
  jti: string;
}

function mint(userId: string): string {
  const payload: TokenPayload = { sub: userId, exp: nowSec() + TTL_SECONDS, jti: randomUUID() };
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  return `${body}.${sign(body)}`;
}

/** Verify signature + expiry + revocation; returns the userId or undefined. */
function verify(token: string): string | undefined {
  const dot = token.indexOf(".");
  if (dot <= 0) return undefined;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(body);
  // Constant-time compare; equal-length guard (timingSafeEqual throws otherwise).
  if (sig.length !== expected.length) return undefined;
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return undefined;
  let payload: TokenPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf-8")) as TokenPayload;
  } catch {
    return undefined;
  }
  if (typeof payload.sub !== "string" || typeof payload.exp !== "number") return undefined;
  if (payload.exp < nowSec()) return undefined;
  if (revoked.has(payload.jti)) return undefined;
  return payload.sub;
}

export async function login(userId: string): Promise<{ token: string; user: UserInfo } | undefined> {
  const user = await getUser(userId);
  if (!user) return undefined;
  return { token: mint(userId), user };
}

/** Revoke the presented token (logout). No-op for a malformed token. */
export function revoke(token: string): void {
  const dot = token.indexOf(".");
  if (dot <= 0) return;
  try {
    const payload = JSON.parse(
      Buffer.from(token.slice(0, dot), "base64url").toString("utf-8")
    ) as TokenPayload;
    if (typeof payload.jti === "string") revoked.add(payload.jti);
  } catch {
    /* malformed — nothing to revoke */
  }
}

function bearerOf(req: http.IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7);
  // EventSource can't set headers — allow ?token= for the SSE endpoint.
  const url = new URL(req.url ?? "/", "http://localhost");
  return url.searchParams.get("token") ?? undefined;
}

export function tokenOf(req: http.IncomingMessage): string | undefined {
  return bearerOf(req);
}

export function userIdFor(req: http.IncomingMessage): string | undefined {
  const token = bearerOf(req);
  return token !== undefined ? verify(token) : undefined;
}

// Admin allowlist for operational endpoints (tool add/drift). Set
// GENUI_ADMIN_USERS to a comma-separated list of user ids in production; the
// dev default trusts only the seeded "alice" account so these endpoints are
// never anonymously reachable.
const adminUsers = new Set(
  (process.env.GENUI_ADMIN_USERS ?? "alice")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

export function isAdmin(userId: string): boolean {
  return adminUsers.has(userId);
}
