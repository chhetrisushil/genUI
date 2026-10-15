import type { GenUIClient } from "@genui/client";
import type { UserInfo } from "@genui/shared";
import { render } from "ink-testing-library";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "./app.js";

// Headless smoke for the Ink/React app shell: mount App with a stub client and
// assert it boots and renders the login picker from client data (the same SDK the
// web app uses; the API↔SDK contract is covered by the server integration tests).

const USERS: UserInfo[] = [
  { id: "alice", name: "Alice", allowedRegions: [] }, // all regions
  { id: "bob", name: "Bob", allowedRegions: ["EMEA"] },
];

const stubClient = (over: Partial<GenUIClient> = {}): GenUIClient =>
  ({
    listUsers: async () => ({ users: USERS }),
    closeEvents: () => {},
    authMode: async () => ({ authMode: "open" as const }),
    ...over,
  }) as unknown as GenUIClient;

/** Poll the rendered frame until a predicate holds (async listUsers → re-render). */
async function until(pred: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("condition not met within timeout");
}

describe("tui App — login screen smoke", () => {
  it("renders the sign-in picker with the seeded users once listUsers resolves", async () => {
    const { lastFrame } = render(
      <App client={stubClient()} user={null} initialDashboardId={null} />
    );

    expect(lastFrame()).toContain("GenUI"); // title renders immediately

    await until(() => (lastFrame() ?? "").includes("Alice"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Alice");
    expect(frame).toContain("Bob");
    expect(frame).toContain("EMEA"); // bob's region label (RBAC lever)
    expect(frame).toContain("all regions"); // alice's label
  });

  it("shows the seed hint when the directory is empty", async () => {
    const client = stubClient({ listUsers: async () => ({ users: [] }) });
    const { lastFrame } = render(<App client={client} user={null} initialDashboardId={null} />);

    await until(() => (lastFrame() ?? "").includes("No users found"));
    expect(lastFrame()).toContain("db:setup");
  });
});

describe("tui App — password-mode sign-in", () => {
  let listUsersCalls = 0;
  beforeEach(() => {
    listUsersCalls = 0;
  });
  const pwClient = (login: GenUIClient["login"]): GenUIClient =>
    stubClient({
      authMode: async () => ({ authMode: "password" as const }),
      listUsers: async () => {
        listUsersCalls++;
        throw new Error("401: /api/users needs auth in password mode");
      },
      login,
    });

  it("shows a user + password prompt instead of the picker, and never lists users", async () => {
    const { lastFrame } = render(
      <App
        client={pwClient(async () => ({ token: "t", user: USERS[0] as UserInfo }))}
        user={null}
        initialDashboardId={null}
      />
    );
    await until(() => (lastFrame() ?? "").includes("Password"));
    expect(lastFrame()).toContain("User");
    await new Promise((r) => setTimeout(r, 50)); // let any stray directory fetch land
    expect(listUsersCalls).toBe(0);
  });

  it("a mode-probe failure shows an error with Retry (not the picker); Enter retries", async () => {
    let up = false;
    let probes = 0;
    const client = stubClient({
      authMode: async () => {
        probes++;
        if (!up) throw new Error("503");
        return { authMode: "password" as const };
      },
    });
    const { lastFrame, stdin } = render(
      <App client={client} user={null} initialDashboardId={null} />
    );
    await until(() => (lastFrame() ?? "").includes("Could not reach the server"));
    expect(lastFrame()).not.toContain("Alice");
    up = true;
    await until(() => {
      stdin.write("\r"); // Ink attaches its listener after the first commit: probe until it lands
      return probes > 1;
    });
    await until(() => (lastFrame() ?? "").includes("Password"));
  });

  it("masks the password, sends it once, and shows one generic line on a 401", async () => {
    const { ApiError } = await import("@genui/client");
    const calls: unknown[][] = [];
    const login = (async (...a: unknown[]) => {
      calls.push(a);
      throw new ApiError("invalid credentials", 401);
    }) as unknown as GenUIClient["login"];
    const { lastFrame, stdin } = render(
      <App client={pwClient(login)} user={null} initialDashboardId={null} />
    );
    await until(() => (lastFrame() ?? "").includes("Password"));
    // Ink attaches its stdin listener after the first commit: probe with one key until it lands.
    await until(() => {
      if (!(lastFrame() ?? "").includes("User: z")) stdin.write("z");
      return (lastFrame() ?? "").includes("User: z");
    });
    await until(() => {
      if ((lastFrame() ?? "").includes("User: z")) stdin.write("\x7f"); // erase the probe(s)
      return !(lastFrame() ?? "").includes("User: z");
    });
    stdin.write("alice");
    await until(() => (lastFrame() ?? "").includes("alice"));
    stdin.write("\r");
    await until(() => (lastFrame() ?? "").includes("› Password")); // focus moved to the password
    stdin.write("hunter2-secret");
    await until(() => (lastFrame() ?? "").includes("**************"));
    expect(lastFrame()).not.toContain("hunter2-secret"); // echo is masked
    stdin.write("\r");
    await until(() => (lastFrame() ?? "").includes("Invalid user or password."));
    expect(calls).toEqual([["alice", "hunter2-secret"]]);
    expect(lastFrame()).not.toContain("hunter2-secret");
    expect(lastFrame()).not.toContain("**************"); // the field was cleared after submit
  });
});

describe("tui App — switch user revokes the previous token", () => {
  it("Home 'u' calls client.logout() before returning to the login screen", async () => {
    let logouts = 0;
    const client = stubClient({
      listDashboards: async () => ({ dashboards: [] }),
      onEvent: () => () => {},
      logout: async () => {
        logouts++;
      },
    });
    const { lastFrame, stdin } = render(
      <App client={client} user={USERS[0] as UserInfo} initialDashboardId={null} />
    );
    await until(() => {
      stdin.write("\u001b"); // harmless probe until the input listener is attached
      return (lastFrame() ?? "").length > 0;
    });
    // 'u' is only an action when the dashboard list (not the prompt) has focus: tab there first.
    await until(() => {
      stdin.write("\t");
      stdin.write("u");
      return logouts > 0;
    });
    expect(logouts).toBeGreaterThanOrEqual(1);
    await until(() => (lastFrame() ?? "").includes("Alice") && (lastFrame() ?? "").includes("Bob"));
  });
});
