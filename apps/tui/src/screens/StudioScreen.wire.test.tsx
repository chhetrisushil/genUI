import type {
  CheckpointDetail,
  DashboardDetail,
  ExperienceWire,
  HydrateRequest,
  PublicLayoutSchema,
  ServerEvent,
  UserInfo,
} from "@genui/shared";
import { type GenUIClient, WriteTimeoutError } from "@genui/ui-sdk";
import type { Widget } from "@loom/blueprint-runtime";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { App } from "../app.js";
import { widgetOf } from "../studio/wire.test-support.js";

// The studio reading a SERVED EXPERIENCE: cells from the Blueprint, bodies from loom-ui, hydration
// through the split facade, edits as loom-ui Operations.

const BOB: UserInfo = { id: "bob", name: "Bob", allowedRegions: ["EMEA"] };
const layout = {
  blueprintId: "d1",
  title: "Board",
  components: [],
} as unknown as PublicLayoutSchema;
const note = (id: string, text: string): Widget =>
  widgetOf({ id, title: id, kind: "Note", props: { text } });

function wireOf(versionHash = "v1", withWizard = false, title = "Board"): ExperienceWire {
  return {
    blueprint: {
      _tag: "Blueprint",
      id: "d1",
      title: "Board",
      projections: [],
      layout: {
        type: "grid",
        columns: 12,
        children: [
          ...(withWizard
            ? []
            : [
                {
                  span: 12,
                  node: {
                    type: "grid" as const,
                    id: "view:main",
                    columns: 12,
                    title: "Overview",
                    children: [
                      {
                        column: 1,
                        row: 1,
                        span: 4,
                        node: widgetOf({ id: "a", title: "Alpha", handle: "A" }),
                      },
                      {
                        column: 5,
                        row: 1,
                        span: 4,
                        node: widgetOf({ id: "b", title: "Beta", handle: "B" }),
                      },
                    ],
                  },
                },
              ]),
          ...(withWizard
            ? [
                {
                  span: 12,
                  node: {
                    type: "flex" as const,
                    id: "view:wiz",
                    direction: "column" as const,
                    title: "Onboarding",
                    role: "wizard",
                    children: [
                      note("s1", "step-one"),
                      note("s2", "step-two"),
                      note("s3", "step-three"),
                    ],
                  },
                },
              ]
            : []),
        ],
      },
    },
    inventory: {
      experienceId: "d1",
      versionHash,
      handles: [
        { handle: "A", priority: "P0", params: [], revision: "1" },
        { handle: "B", priority: "P0", params: [], revision: "1" },
      ],
    },
    dashboard: { title },
  };
}

const ckpt = (seq: number): CheckpointDetail =>
  ({
    id: `c${seq}`,
    seq,
    kind: "prompt",
    label: `v${seq}`,
    createdAt: new Date().toISOString(),
    layout,
  }) as CheckpointDetail;

function stub(
  opts: {
    legacy?: boolean;
    legacyCheckpoint?: boolean;
    wizard?: boolean;
    patch?: () => Promise<unknown>;
    headTitle?: () => string;
  } = {}
) {
  const listeners = new Set<(e: ServerEvent) => void>();
  const hydrate = vi.fn(async (req: HydrateRequest) => ({
    batchId: req.batchId,
    results: req.requests.map((r) => ({
      componentId: r.componentId,
      opaqueHandle: r.opaqueHandle,
      status: "SUCCESS" as const,
      data: { type: "metric" as const, value: r.opaqueHandle === "A" ? 111 : 222 },
    })),
  }));
  const getDashboard = vi.fn(
    async (_id: string, o?: { checkpointId?: string }): Promise<DashboardDetail> => {
      const head = {
        layout,
        meta: { title: "Board" },
        access: "owner",
      } as unknown as DashboardDetail;
      if (opts.legacy) return head;
      // A checkpoint id serves THAT checkpoint's wire; the head otherwise.
      if (o?.checkpointId !== undefined && opts.legacyCheckpoint) return head;
      return {
        ...head,
        ...wireOf(
          o?.checkpointId === "c0" ? "old" : "v1",
          opts.wizard,
          o?.checkpointId === undefined ? (opts.headTitle?.() ?? "Board") : "Board"
        ),
      };
    }
  );
  const patchLayout = vi.fn(
    opts.patch ?? (async () => ({ layout, checkpointId: "c9", ...wireOf("v2") }))
  );
  const client = {
    closeEvents: () => {},
    onEvent: (l: (e: ServerEvent) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getDashboard,
    listCheckpoints: async () => ({ checkpoints: [ckpt(0), ckpt(1)] }),
    getChat: async () => ({ messages: [] }),
    listNotifications: async () => ({ notifications: [] }),
    markNotificationsRead: async () => ({ ok: true }),
    hydrate,
    patchLayout,
  } as unknown as GenUIClient;
  const emit = (e: ServerEvent): void => {
    for (const l of listeners) l(e);
  };
  return { client, hydrate, getDashboard, patchLayout, emit };
}

let lastRef: (() => string) | undefined;
async function until(pred: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`not met within timeout: ${what}\n${lastRef?.()}`);
}
const tick = () => new Promise((r) => setTimeout(r, 60));

function mount(s: ReturnType<typeof stub>) {
  const out = render(<App client={s.client} user={BOB} initialDashboardId="d1" />);
  const frame = () => out.lastFrame() ?? "";
  lastRef = frame;
  return { ...out, frame };
}

describe("tui studio over a served Experience", () => {
  it("draws a view from the Blueprint with live values under its heading", async () => {
    const s = stub();
    const { frame } = mount(s);
    await until(() => frame().includes("111") && frame().includes("222"), "live values");
    expect(frame()).toContain("Overview");
    expect(frame()).toContain("Alpha");
  });

  it("a wizard-roled view prints its three steps in order under the view title", async () => {
    const s = stub({ wizard: true });
    const { frame } = mount(s);
    await until(() => frame().includes("step-three"), "the wizard's last step");
    const f = frame();
    expect(f).toContain("Onboarding");
    const at = ["step-one", "step-two", "step-three"].map((t) => f.indexOf(t));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((p, q) => p - q));
    expect(f.indexOf("Onboarding")).toBeLessThan(at[0] as number);
  });

  it("t cycles the time range and re-asks the handles with the window", async () => {
    const s = stub();
    const { frame, stdin } = mount(s);
    await until(() => frame().includes("111"), "first paint");
    s.hydrate.mockClear();
    stdin.write("t");
    await until(
      () => s.hydrate.mock.calls.some(([req]) => req.timeRange?.preset === "24h"),
      "re-fetch with the window"
    );
  });

  it("r refreshes: every handle is asked again", async () => {
    const s = stub();
    const { frame, stdin } = mount(s);
    await until(() => frame().includes("111"), "first paint");
    s.hydrate.mockClear();
    stdin.write("r");
    await until(() => s.hydrate.mock.calls.length > 0, "refresh request");
  });

  it("a move in edit mode sends a setPlacement Operation and lands the answered wire", async () => {
    const s = stub();
    const { frame, stdin } = mount(s);
    await until(() => frame().includes("111"), "first paint");
    stdin.write("e");
    await tick();
    stdin.write("\u001B[C"); // → moves the focused cell (a) one column right
    await until(() => s.patchLayout.mock.calls.length === 1, "patchLayout call");
    expect(s.patchLayout.mock.calls[0]).toEqual([
      "d1",
      {
        ops: [{ type: "setPlacement", nodeId: "a", column: 2, row: 1 }],
        label: "Moved a widget",
      },
    ]);
  });

  it("a timed-out write keeps Part S's friendly message", async () => {
    const s = stub({
      patch: async () => {
        throw new WriteTimeoutError("PATCH", "/api/dashboards/d1/layout", 30000);
      },
    });
    const { frame, stdin } = mount(s);
    await until(() => frame().includes("111"), "first paint");
    stdin.write("e");
    await tick();
    stdin.write("\u001B[C");
    await until(
      () => frame().includes("Saving took too long"),
      "the friendly timeout message in the chat"
    );
  });

  it("previewing a checkpoint reads THAT checkpoint's wire and hydrates it by id", async () => {
    const s = stub();
    const { frame, stdin } = mount(s);
    await until(() => frame().includes("111"), "first paint");
    stdin.write("h");
    await until(() => frame().includes("⏎ preview"), "history rail");
    stdin.write("\u001B[A"); // ↑ to the older checkpoint
    await tick();
    stdin.write("\r");
    await until(
      () => s.hydrate.mock.calls.some(([req]) => req.checkpointId === "c0"),
      "hydrate with checkpointId"
    );
    // The client builds the query itself: the id is passed raw, the checkpoint as an option.
    expect(s.getDashboard.mock.calls).toContainEqual(["d1", { checkpointId: "c0" }]);
  });

  it("a legacy row (no Blueprint yet) says so instead of drawing nothing silently", async () => {
    const s = stub({ legacy: true });
    const { frame } = mount(s);
    await until(() => frame().includes("Not converted"), "legacy notice");
    expect(s.hydrate).not.toHaveBeenCalled();
    // The canvas says so too, rather than sitting on "Loading dashboard…" forever.
    await tick();
    expect(frame()).not.toContain("Loading dashboard…");
  });

  it("a legacy checkpoint says 'Old version — no preview' and keeps the head on screen", async () => {
    const s = stub({ legacyCheckpoint: true });
    const { frame, stdin } = mount(s);
    await until(() => frame().includes("111"), "first paint");
    stdin.write("h");
    await until(() => frame().includes("⏎ preview"), "history rail");
    stdin.write("\u001B[A");
    await tick();
    stdin.write("\r");
    await until(() => frame().includes("Old version — no preview"), "the no-preview notice");
    expect(frame()).toContain("111");
    expect(s.hydrate.mock.calls.some(([req]) => req.checkpointId === "c0")).toBe(false);
  });

  it("a refused edit shows the server's refusal in the chat", async () => {
    const s = stub({
      patch: async () => {
        throw new Error("placement refused: no such cell");
      },
    });
    const { frame, stdin } = mount(s);
    await until(() => frame().includes("111"), "first paint");
    stdin.write("e");
    await tick();
    stdin.write("\u001B[C");
    await until(() => frame().includes("placement refused"), "the refusal in the chat");
  });

  it("a move on a cell outside a grid says why nothing happened, and sends nothing", async () => {
    const s = stub({ wizard: true });
    const { frame, stdin } = mount(s);
    await until(() => frame().includes("step-three"), "the wizard");
    stdin.write("e");
    await tick();
    stdin.write("\u001B[C");
    await until(() => frame().includes("not in a grid"), "the hint");
    expect(s.patchLayout).not.toHaveBeenCalled();
  });

  it("follows a head whose dashboard fields moved though its version did not", async () => {
    let title = "Board";
    const s = stub({ headTitle: () => title });
    const { frame } = mount(s);
    await until(() => frame().includes("Board"), "first paint");
    title = "Renamed board";
    s.emit({
      kind: "checkpoint_created",
      dashboardId: "d1",
      checkpoint: ckpt(2),
    } as unknown as ServerEvent);
    await until(() => frame().includes("Renamed board"), "the new title");
  });
});
