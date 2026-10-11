import type { GenUIClient } from "@genui/client";
import type { UserInfo } from "@genui/shared";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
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
