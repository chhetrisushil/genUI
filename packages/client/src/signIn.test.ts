import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./GenUIClient.js";
import { signInWithPassword } from "./signIn.js";

describe("signInWithPassword", () => {
  it("returns the user and passes the trimmed id and the password through", async () => {
    const login = vi.fn(async () => ({ id: "alice" }));
    const out = await signInWithPassword(login, "  alice ", "pw12345678");
    expect(out).toEqual({ ok: true, user: { id: "alice" } });
    expect(login).toHaveBeenCalledWith("alice", "pw12345678");
  });

  it("refuses an empty id or password locally, without a request", async () => {
    const login = vi.fn();
    expect(await signInWithPassword(login, "", "x")).toEqual({ ok: false, reason: "missing" });
    expect(await signInWithPassword(login, "alice", "")).toEqual({ ok: false, reason: "missing" });
    expect(login).not.toHaveBeenCalled();
  });

  it("maps a 401 to one generic outcome with no detail (no user-existence oracle)", async () => {
    const unknownUser = await signInWithPassword(
      async () => {
        throw new ApiError("invalid credentials", 401);
      },
      "ghost",
      "pw"
    );
    const wrongPassword = await signInWithPassword(
      async () => {
        throw new ApiError("whatever the server said", 401);
      },
      "alice",
      "pw"
    );
    expect(unknownUser).toEqual({ ok: false, reason: "invalid" });
    expect(wrongPassword).toEqual(unknownUser);
  });

  it("reports any other failure as an error, and the outcome never carries the password", async () => {
    const out = await signInWithPassword(
      async () => {
        throw new Error("fetch failed");
      },
      "alice",
      "hunter2-secret"
    );
    expect(out).toEqual({ ok: false, reason: "error", detail: "fetch failed" });
    expect(JSON.stringify(out)).not.toContain("hunter2-secret");
  });
});
