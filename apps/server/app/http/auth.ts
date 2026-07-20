import type * as http from "node:http";
import type { UserInfo } from "@genui/shared";
import { getUser } from "../store/users";

// Demo auth: opaque bearer tokens minted at login, kept in memory. Stands in
// for real SSO/OAuth — everything downstream only sees a userId, so swapping
// in a real identity provider touches only this file.

const tokens = new Map<string, string>(); // token → userId

export async function login(userId: string): Promise<{ token: string; user: UserInfo } | undefined> {
  const user = await getUser(userId);
  if (!user) return undefined;
  const token = `tok_${crypto.randomUUID().replaceAll("-", "")}`;
  tokens.set(token, userId);
  return { token, user };
}

export function userIdFor(req: http.IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    return tokens.get(header.slice(7));
  }
  // EventSource can't set headers — allow ?token= for the SSE endpoint.
  const url = new URL(req.url ?? "/", "http://localhost");
  const qp = url.searchParams.get("token");
  return qp !== null ? tokens.get(qp) : undefined;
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
