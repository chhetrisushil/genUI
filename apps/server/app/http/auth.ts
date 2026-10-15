import {
  createHmac,
  randomBytes,
  randomUUID,
  scrypt,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type * as http from "node:http";
import type { UserInfo } from "@genui/shared";
import { UserFacingError } from "../errors";
import { appDb } from "../store/db";
import { getPasswordHash, getUser, setPasswordHash } from "../store/users";
import { publish } from "./bus";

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

/**
 * The signing secret. Production (NODE_ENV=production) REFUSES to start without a configured
 * GENUI_AUTH_SECRET (>= 16 chars): every key derived from it (tokens, revisions, the loom-ui
 * placeholder alias key) would otherwise be a random per-process value, which makes the
 * "require a placeholder key in prod" guard vacuous and differs per replica. Dev falls back to an
 * ephemeral per-boot secret and warns once. Exported for tests.
 */
export function resolveAuthSecret(
  env: NodeJS.ProcessEnv,
  warn: (msg: string) => void = console.warn
): string {
  const fromEnv = env.GENUI_AUTH_SECRET;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  if (env.NODE_ENV === "production") {
    throw new Error(
      "[auth] GENUI_AUTH_SECRET is required in production (>= 16 chars): tokens, handle revisions " +
        "and the placeholder alias key are derived from it and must agree across restarts and replicas."
    );
  }
  warn(
    "[auth] GENUI_AUTH_SECRET not set (or too short) — using an ephemeral secret; " +
      "tokens will not survive a restart. Set GENUI_AUTH_SECRET in production."
  );
  return randomBytes(32).toString("hex");
}

const SECRET = resolveAuthSecret(process.env);

// The key a handle inventory's revisions are HMACed under (`services/experience.ts` revisionOf):
// derived from SECRET under its own label, so it never doubles as a token-signing key. An
// ephemeral SECRET means revisions change on restart and clients re-ask every handle once —
// the same class as tokens not surviving a restart.
const HYDRATION_REVISION_KEY = createHmac("sha256", SECRET)
  .update("genui.hydration.revision")
  .digest();

// loom-ui U10c: a restricted placeholder (and a collapsed container) is emitted under an opaque alias
// keyed by a HOST secret, so a node's lexical id never leaks and aliases/fingerprints agree across
// replicas and restarts. Its own label, so it never doubles as the revision or token-signing key.
const PLACEHOLDER_KEY = createHmac("sha256", SECRET).update("genui.compile.placeholder").digest();

/** The `compile({ placeholderKey })` secret (stable across replicas when GENUI_AUTH_SECRET is set). */
export function placeholderAliasKey(): Buffer {
  return PLACEHOLDER_KEY;
}

// The shared secret between genUI's own McpClient and its in-process domain MCP server
// (`domain/mcpServer.ts`), derived under its own label so it never doubles as a token-signing key.
// Client and server derive it from the same SECRET, so they agree whether it is configured or the
// per-boot ephemeral one. A second process borrowing the server (boot-tools, a dev server) needs
// GENUI_AUTH_SECRET set so both derive the same value.
const DOMAIN_MCP_SECRET = createHmac("sha256", SECRET).update("genui.domain-mcp").digest("hex");

/** The header secret genUI's McpClient presents to the domain MCP server. */
export function domainMcpSecret(): string {
  return DOMAIN_MCP_SECRET;
}

/** The keyed-hash key for handle revisions (a client cannot confirm a guessed provider offline). */
export function hydrationRevisionKey(): Buffer {
  return HYDRATION_REVISION_KEY;
}

// Revoked token ids → their expiry (epoch seconds). Durable (app.revoked_tokens)
// so revocations survive a restart, cached in memory for O(1) verify (no DB hit
// per request), and — when clustered — synced across replicas over the bus.
const revoked = new Map<string, number>();

/** Load unexpired revocations into the cache and prune the table. Call at boot. */
export async function initAuth(): Promise<void> {
  try {
    await appDb.query("DELETE FROM app.revoked_tokens WHERE expires_at <= now()");
    const { rows } = await appDb.query(
      "SELECT jti, extract(epoch FROM expires_at)::bigint AS exp FROM app.revoked_tokens"
    );
    for (const r of rows) revoked.set(r.jti as string, Number(r.exp));
  } catch (err) {
    console.error("[auth] failed to load revoked tokens:", err);
  }
  await bootstrapAdminPassword();
}

// Password mode has a cold-start problem: with no passwords set, nobody can log
// in to set them. GENUI_BOOTSTRAP_ADMIN="userId:password" seeds one admin's
// password at boot (only if that user has none yet), breaking the cycle.
async function bootstrapAdminPassword(): Promise<void> {
  if (AUTH_MODE !== "password") return;
  const spec = process.env.GENUI_BOOTSTRAP_ADMIN;
  if (!spec) return;
  const idx = spec.indexOf(":");
  if (idx <= 0) return;
  const userId = spec.slice(0, idx);
  const password = spec.slice(idx + 1);
  if (password.length < 8) return;
  try {
    if ((await getPasswordHash(userId)) === undefined) {
      await setPasswordHash(userId, await hashPassword(password));
      console.log(`[auth] bootstrapped password for admin user "${userId}"`);
    }
  } catch (err) {
    console.error("[auth] bootstrap admin password failed:", err);
  }
}

/** Apply a revocation received from another replica (bus). */
export function applyRevocation(jti: string, exp: number): void {
  revoked.set(jti, exp);
}

function pruneRevoked(): void {
  const now = nowSec();
  for (const [jti, exp] of revoked) if (exp <= now) revoked.delete(jti);
}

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

// Credential verification seam. Default "open" mode issues a token for any known
// userId (dev/demo). "password" mode verifies a scrypt-hashed password. A real
// IdP integration replaces `verifyCredential` (verify the provider's assertion)
// without touching token issuance or anything downstream.
export const AUTH_MODE = process.env.GENUI_AUTH_MODE === "password" ? "password" : "open";

type Scrypt = (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

// Async scrypt runs on the libuv threadpool, so it never blocks the event loop (the sync variant
// stalled every API call and SSE stream for ~27 ms per attempt).
const scryptAsync: Scrypt = (password, salt, keylen) =>
  new Promise((resolve, reject) =>
    scrypt(password, salt, keylen, (err, key) => (err ? reject(err) : resolve(key)))
  );

/**
 * A global admission gate for login hashing: at most `maxInFlight` scrypt runs at once (default 4,
 * the libuv threadpool size, so login hashing cannot starve the pool's other users), at most
 * `maxQueue` waiting, and an immediate 429 beyond that. It keys on nothing about the request (no
 * user id, no client IP), so an unauthenticated caller can neither learn user existence from it nor
 * dodge it. A per-userId / per-IP token bucket is a follow-up; keep rate limiting at the proxy.
 */
export interface HashGate {
  scrypt: Scrypt;
}
export function createHashGate(opts: {
  maxInFlight: number;
  maxQueue: number;
  scrypt?: Scrypt;
}): HashGate {
  const hasher = opts.scrypt ?? scryptAsync;
  let inFlight = 0;
  const waiting: Array<() => void> = [];
  const release = () => {
    const next = waiting.shift();
    if (next)
      next(); // hand the slot straight to the next waiter (inFlight unchanged)
    else inFlight--;
  };
  return {
    async scrypt(password, salt, keylen) {
      if (inFlight < opts.maxInFlight) {
        inFlight++;
      } else if (waiting.length < opts.maxQueue) {
        await new Promise<void>((resolve) => waiting.push(resolve));
      } else {
        throw new UserFacingError("too many sign-in attempts, try again shortly", 429);
      }
      try {
        return await hasher(password, salt, keylen);
      } finally {
        release();
      }
    },
  };
}

function envInt(name: string, dflt: number, min: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min ? n : dflt;
}
const defaultGate = createHashGate({
  maxInFlight: envInt("GENUI_AUTH_LOGIN_CONCURRENCY", 4, 1),
  maxQueue: envInt("GENUI_AUTH_LOGIN_QUEUE", 16, 0),
});

/** Hash a password for storage: `scrypt$<saltHex>$<hashHex>`. Async; admin-initiated, not gated. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

async function verifyPassword(password: string, stored: string, gate: HashGate): Promise<boolean> {
  const [alg, saltHex, hashHex] = stored.split("$");
  if (alg !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await gate.scrypt(password, Buffer.from(saltHex, "hex"), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// A fixed, never-matching stored hash. Password mode verifies against it when the user is unknown
// or has no password set, so every failed attempt pays the same scrypt cost and a caller cannot tell
// "no such user" from "wrong password" by response time. Computed once at module load (the only
// synchronous scrypt left, at boot, never per request).
const DUMMY_SALT = randomBytes(16);
const DUMMY_HASH = `scrypt$${DUMMY_SALT.toString("hex")}$${scryptSync(
  randomBytes(16).toString("hex"),
  DUMMY_SALT,
  64
).toString("hex")}`;

async function verifyCredential(
  userId: string,
  password: string | undefined,
  mode: "open" | "password",
  gate: HashGate
): Promise<boolean> {
  if (mode === "open") return true; // dev/demo: known userId is sufficient
  const stored = await getPasswordHash(userId);
  // Always run exactly one scrypt + constant-time compare, whatever is missing.
  const matches = await verifyPassword(password ?? "", stored ?? DUMMY_HASH, gate);
  return matches && stored !== undefined && password !== undefined;
}

/**
 * Exchange credentials for a token. Returns undefined for every failure (unknown user, no password
 * set, wrong password, missing password) so the route answers one identical 401. In password mode
 * the password check runs even for an unknown user (see DUMMY_HASH). Throws a 429 UserFacingError when
 * the global hashing gate is full. `mode` and `gate` are injectable for tests.
 */
export async function login(
  userId: string,
  password?: string,
  mode: "open" | "password" = AUTH_MODE,
  gate: HashGate = defaultGate
): Promise<{ token: string; user: UserInfo } | undefined> {
  const user = await getUser(userId);
  const ok = await verifyCredential(userId, password, mode, gate);
  if (!user || !ok) return undefined;
  return { token: mint(userId), user };
}

/** Revoke the presented token (logout): durable, cached, and — when clustered —
 * broadcast so every replica drops it. No-op for a malformed token. */
export async function revoke(token: string): Promise<void> {
  const dot = token.indexOf(".");
  if (dot <= 0) return;
  let payload: TokenPayload;
  try {
    payload = JSON.parse(
      Buffer.from(token.slice(0, dot), "base64url").toString("utf-8")
    ) as TokenPayload;
  } catch {
    return; // malformed — nothing to revoke
  }
  if (typeof payload.jti !== "string" || typeof payload.exp !== "number") return;
  revoked.set(payload.jti, payload.exp);
  pruneRevoked();
  try {
    await appDb.query(
      `INSERT INTO app.revoked_tokens (jti, expires_at) VALUES ($1, to_timestamp($2))
       ON CONFLICT (jti) DO NOTHING`,
      [payload.jti, payload.exp]
    );
  } catch (err) {
    console.error("[auth] failed to persist revocation:", err);
  }
  void publish({ t: "revoke", jti: payload.jti, exp: payload.exp });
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
