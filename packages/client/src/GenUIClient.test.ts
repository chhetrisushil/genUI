import { afterEach, describe, expect, it, vi } from "vitest";
import { GenUIClient, isInvalidCredentials } from "./GenUIClient.js";

function stubFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(
    async () => new Response(JSON.stringify({ layout: {} }), { status: 200 })
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("GenUIClient.getDashboard", () => {
  it("reads the head by default", async () => {
    const f = stubFetch();
    await new GenUIClient("http://x").getDashboard("d1");
    expect(f.mock.calls[0]?.[0]).toBe("http://x/api/dashboards/d1");
  });

  it("reads a checkpoint's Experience through ?checkpointId=", async () => {
    const f = stubFetch();
    await new GenUIClient("http://x").getDashboard("d1", { checkpointId: "c0" });
    expect(f.mock.calls[0]?.[0]).toBe("http://x/api/dashboards/d1?checkpointId=c0");
  });

  it("encodes an id and a checkpoint id that need it, so neither can add a query or a path", async () => {
    const f = stubFetch();
    await new GenUIClient("http://x").getDashboard("a/b?c=1#x", { checkpointId: "p&q=1 2" });
    expect(f.mock.calls[0]?.[0]).toBe(
      "http://x/api/dashboards/a%2Fb%3Fc%3D1%23x?checkpointId=p%26q%3D1%202"
    );
  });

  it("still carries timeoutMs beside a checkpoint id", async () => {
    const f = stubFetch();
    await new GenUIClient("http://x").getDashboard("d1", { checkpointId: "c0", timeoutMs: 5000 });
    expect(f.mock.calls[0]?.[0]).toBe("http://x/api/dashboards/d1?checkpointId=c0");
    expect((f.mock.calls[0]?.[1] as { signal?: AbortSignal }).signal).toBeDefined();
  });
});

describe("GenUIClient — reads", () => {
  it("carry no abort signal (only writes are bounded)", async () => {
    const fetchMock = vi.fn(async (_u: string, _i: { signal?: AbortSignal }) => ({
      ok: true,
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);
    await new GenUIClient("").listDashboards();
    expect(fetchMock.mock.calls[0]?.[1].signal).toBeUndefined();
  });
});

describe("GenUIClient — password sign-in", () => {
  const user = { id: "alice", name: "Alice", allowedRegions: [] };

  it("authMode() is a plain unauthenticated GET", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ authMode: "password" })));
    vi.stubGlobal("fetch", f);
    const c = new GenUIClient("http://x");
    expect(await c.authMode()).toEqual({ authMode: "password" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://x/api/auth/mode");
    expect(init.method).toBe("GET");
    expect(JSON.stringify(init.headers ?? {})).not.toMatch(/authorization/i);
  });

  it("authMode() falls back to open ONLY on a 404; a 5xx or network error is surfaced", async () => {
    const c = new GenUIClient("http://x");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 404 }))
    );
    expect(await c.authMode()).toEqual({ authMode: "open" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 503 }))
    );
    await expect(c.authMode()).rejects.toMatchObject({ status: 503 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new TypeError("network")))
    );
    await expect(c.authMode()).rejects.toThrow("network");
  });

  it("logout does not wipe a newer token from a re-login that finished first", async () => {
    let releaseLogout!: () => void;
    const gate = new Promise<void>((r) => {
      releaseLogout = r;
    });
    const sent: (string | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
        if (url.endsWith("/api/auth/logout")) {
          sent.push(init.headers.authorization);
          await gate;
          return new Response(JSON.stringify({ ok: true }));
        }
        return new Response(JSON.stringify({ token: `t${++logins}`, user }));
      })
    );
    let logins = 0;
    const c = new GenUIClient("http://x");
    await c.login("alice", "pw"); // token t1
    const out = c.logout(); // revoking t1, response held
    await c.login("alice", "pw"); // re-login completes first and stores t2
    releaseLogout();
    await out;
    expect(sent).toEqual(["Bearer t1"]); // the revoke carried the OLD token
    expect(c.authToken).toBe("t2"); // and did not clear the new one
  });

  it("logout clears the token when it is still the one revoked", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ token: "t1", user, ok: true })))
    );
    const c = new GenUIClient("http://x");
    await c.login("alice", "pw");
    await c.logout();
    expect(c.authToken).toBeUndefined();
  });

  it("login sends the password in the body when given, and keeps the token", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ token: "t1", user })));
    vi.stubGlobal("fetch", f);
    const c = new GenUIClient("http://x");
    await c.login("alice", "s3cret-pass");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://x/api/auth/login");
    expect(JSON.parse(String(init.body))).toEqual({ userId: "alice", password: "s3cret-pass" });
    expect(JSON.stringify(c)).not.toContain("s3cret-pass"); // the client never retains it
  });

  it("login without a password (demo mode) sends only the userId, exactly as before", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ token: "t1", user })));
    vi.stubGlobal("fetch", f);
    await new GenUIClient("http://x").login("alice");
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ userId: "alice" });
  });

  it("a 401 surfaces as an ApiError that isInvalidCredentials recognises", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify({ error: "invalid credentials" }), { status: 401 })
      )
    );
    const err = await new GenUIClient("http://x").login("alice", "nope").catch((e: unknown) => e);
    expect(isInvalidCredentials(err)).toBe(true);
    expect(isInvalidCredentials(new Error("boom"))).toBe(false);
    expect(isInvalidCredentials(null)).toBe(false);
  });
});
