import type { AccessLevel, CheckpointDetail, PublicLayoutSchema, UserInfo } from "@genui/shared";
import type { GenUIClient } from "@genui/ui-sdk";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { App } from "../app.js";

// Restore and fork need edit rights (a fork copies the providers into a dashboard the forker
// owns; the server answers a viewer's fork with 403): the history rail's R / F keys and their
// hint follow the caller's access from the dashboard response.

const layout = {
  blueprintId: "d1",
  title: "Board",
  components: [],
} as unknown as PublicLayoutSchema;
const ckpt = (seq: number): CheckpointDetail =>
  ({
    id: `c${seq}`,
    seq,
    kind: seq === 0 ? "generate" : "prompt",
    label: seq === 0 ? "Generated dashboard" : "Refined dashboard",
    createdAt: new Date().toISOString(),
    layout,
  }) as CheckpointDetail;
const BOB: UserInfo = { id: "bob", name: "Bob", allowedRegions: ["EMEA"] };

function stub(access: AccessLevel) {
  const forkCheckpoint = vi.fn(async () => ({ dashboardId: "d2" }));
  const restoreCheckpoint = vi.fn(async () => ({ layout, checkpointId: "c2" }));
  const client = {
    closeEvents: () => {},
    onEvent: () => () => {},
    getDashboard: async () => ({ layout, meta: { title: "Board" }, access }),
    listCheckpoints: async () => ({ checkpoints: [ckpt(0), ckpt(1)] }),
    getChat: async () => ({ messages: [] }),
    listNotifications: async () => ({ notifications: [] }),
    markNotificationsRead: async () => ({ ok: true }),
    hydrate: async () => ({ batchId: "b", results: [] }),
    forkCheckpoint,
    restoreCheckpoint,
  } as unknown as GenUIClient;
  return { client, forkCheckpoint, restoreCheckpoint };
}

async function until(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("condition not met within timeout");
}
const tick = () => new Promise((r) => setTimeout(r, 50));

describe("tui studio — the history rail's restore/fork keys follow edit rights", () => {
  for (const [access, allowed] of [
    ["review", false],
    ["owner", true],
  ] as const) {
    it(`${access}: R/F ${allowed ? "act" : "do nothing"} and the hint ${allowed ? "offers" : "omits"} them`, async () => {
      const { client, forkCheckpoint, restoreCheckpoint } = stub(access);
      const { lastFrame, stdin } = render(
        <App client={client} user={BOB} initialDashboardId="d1" />
      );
      await until(() => (lastFrame() ?? "").includes("CHAT"));
      await tick();
      stdin.write("h"); // open the history rail (selects the head)
      await until(() => (lastFrame() ?? "").includes("⏎ preview"));
      stdin.write("\u001B[A"); // ↑ to the older checkpoint
      await tick();
      expect((lastFrame() ?? "").includes("F fork")).toBe(allowed);
      stdin.write("F");
      stdin.write("R");
      await tick();
      expect(forkCheckpoint).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(restoreCheckpoint).toHaveBeenCalledTimes(allowed ? 1 : 0);
    });
  }
});
