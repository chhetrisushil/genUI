import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The studio shell in GENUI_AUTH_MODE=password: it learns the mode from the public probe, shows a
// user + password form (no picker, no directory call), handles a 401 with one generic message,
// and keeps the password out of storage, the URL and the form after submit.

const PASSWORD = "hunter2-secret";
let seen: { method: string; url: string; body?: unknown }[];
let loginBodies: unknown[];

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  seen = [];
  loginBodies = [];
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      seen.push({ method: init?.method ?? "GET", url });
      const path = url.split("?")[0] as string;
      if (path === "/api/auth/mode") return json({ authMode: "password" });
      if (path === "/api/users") return json({ error: "not authenticated" }, 401);
      if (path === "/api/auth/login") {
        const body = JSON.parse(init?.body ?? "{}") as { userId: string; password?: string };
        loginBodies.push(body);
        return body.userId === "alice" && body.password === PASSWORD
          ? json({ token: "t", user: { id: "alice", name: "Alice", allowedRegions: [] } })
          : json({ error: "invalid credentials" }, 401);
      }
      if (path.startsWith("/locales/")) return json({ locales: ["en"], source: "en" }, 200);
      // Whatever the home page loads after sign-in: empty lists.
      return json({ dashboards: [], applications: [], notifications: [], items: [] });
    })
  );
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function mount(): Promise<ShadowRoot> {
  await import("./app-shell.js");
  const app = document.createElement("genui-app");
  document.body.append(app);
  return app.shadowRoot as ShadowRoot;
}

async function submit(root: ShadowRoot, user: string, pw: string): Promise<HTMLInputElement> {
  await vi.waitFor(() => expect(root.querySelector('input[type="password"]')).not.toBeNull());
  (root.querySelector('input[name="username"]') as HTMLInputElement).value = user;
  const pwInput = root.querySelector('input[name="password"]') as HTMLInputElement;
  pwInput.value = pw;
  (root.querySelector("form") as HTMLFormElement).requestSubmit();
  return pwInput;
}

describe("studio — password sign-in", () => {
  it("a mode-probe failure shows an error with Retry (never the empty picker), and Retry recovers", async () => {
    const base = globalThis.fetch as unknown as (u: string, i?: unknown) => Promise<Response>;
    let up = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: unknown) =>
        url.split("?")[0] === "/api/auth/mode" && !up
          ? json({ error: "bad gateway" }, 502)
          : base(url, init)
      )
    );
    const root = await mount();
    await vi.waitFor(() => expect(root.textContent).toContain("Could not reach the server"));
    expect(root.querySelector(".who")).toBeNull();
    up = true;
    const retry = [...root.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Retry")
    );
    (retry as HTMLElement).click();
    await vi.waitFor(() => expect(root.querySelector('input[type="password"]')).not.toBeNull());
  });

  it("shows the form instead of the user picker and never calls /api/users", async () => {
    const root = await mount();
    await vi.waitFor(() => expect(root.querySelector('input[type="password"]')).not.toBeNull());
    expect(root.querySelector(".login-card button:not([type=submit])")).toBeNull();
    expect(seen.some((s) => s.url === "/api/users")).toBe(false);
  });

  it("a wrong password shows one generic message and clears the field", async () => {
    const root = await mount();
    const pw = await submit(root, "alice", "nope");
    await vi.waitFor(() => expect(root.textContent).toContain("Invalid user or password."));
    expect(pw.value).toBe("");
    expect(root.textContent).not.toContain("invalid credentials"); // the server's text is not echoed
    expect(sessionStorage.length + localStorage.length).toBe(0);
  });

  it("the right password signs in; the password is only in the login body, never stored", async () => {
    const root = await mount();
    const pw = await submit(root, "alice", PASSWORD);
    await vi.waitFor(() => expect(root.querySelector("header")).not.toBeNull());
    expect(loginBodies).toEqual([{ userId: "alice", password: PASSWORD }]);
    expect(pw.value).toBe("");
    expect(seen.some((s) => s.url.includes(PASSWORD))).toBe(false);
    expect(location.href).not.toContain(PASSWORD);
    expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain(PASSWORD);
    expect(sessionStorage.getItem("genui.user")).toBeNull(); // nothing to restore from on reload
  });
});
