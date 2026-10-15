import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestServer } from "./server";

// GENUI_AUTH_MODE=password, end to end over HTTP: the public mode probe, the sign-in contract the
// bundled UIs rely on, and the no-oracle rule (an unknown user and a wrong password are
// indistinguishable). A second server on its own ports, beside the open-mode one the other suites use.

const PASSWORD = "correct-horse-battery";
let baseUrl: string;
let close: () => Promise<void>;

const post = (path: string, body: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  const server = await startTestServer({
    ports: { http: 18797, mcp: 18798, mcpApps: 18799 },
    env: { GENUI_AUTH_MODE: "password", GENUI_BOOTSTRAP_ADMIN: `alice:${PASSWORD}` },
  });
  baseUrl = server.baseUrl;
  close = server.close;
}, 120_000);

afterAll(async () => {
  await close?.();
});

describe("GET /api/auth/mode (public)", () => {
  it("answers without a token and returns ONLY the mode", async () => {
    const res = await fetch(`${baseUrl}/api/auth/mode`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authMode: "password" });
  });
});

describe("POST /api/auth/login in password mode", () => {
  it("signs in with the right password and the token works", async () => {
    const res = await post("/api/auth/login", { userId: "alice", password: PASSWORD });
    expect(res.status).toBe(200);
    const { token, user } = (await res.json()) as { token: string; user: { id: string } };
    expect(user.id).toBe("alice");
    const me = await fetch(`${baseUrl}/api/users`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.status).toBe(200);
  });

  it("refuses no password, an empty one and a wrong one with the same 401 body", async () => {
    const bodies: string[] = [];
    for (const body of [
      { userId: "alice" },
      { userId: "alice", password: "" },
      { userId: "alice", password: "wrong-password" },
      { userId: "bob", password: "anything" }, // a real user with no password set
      { userId: "no-such-user", password: "anything" },
    ]) {
      const res = await post("/api/auth/login", body);
      expect(res.status).toBe(401);
      bodies.push(await res.text());
    }
    expect(new Set(bodies).size).toBe(1); // no user-existence oracle in the body
    expect(bodies[0]).not.toContain(PASSWORD);
  });

  it("keeps the user directory behind authentication", async () => {
    expect((await fetch(`${baseUrl}/api/users`)).status).toBe(401);
  });
});
