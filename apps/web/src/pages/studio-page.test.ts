import type { DashboardDetail } from "@genui/shared";
import { WriteTimeoutError } from "@genui/ui-sdk";
import { type Blueprint, blueprint$, cell, grid } from "@loom/blueprint-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { client, toast } from "../state.js";
import type { StudioPage } from "./studio-page.js";
import "./studio-page.js";

class FakeIO {
  observe(): void {}
  disconnect(): void {}
  unobserve(): void {}
}

const HYD = "loom-ui.hydration";
const table = {
  _tag: "Widget",
  id: "t",
  kind: "Table",
  title: "T",
  props: {},
  binding: { projectionId: HYD, path: "values.h-t", status: { path: "status.h-t" } },
} as never;
const bp = (version: string): Blueprint =>
  blueprint$({
    id: `d@${version}`,
    title: "Dash",
    projections: [HYD],
    layout: grid({ columns: 12, children: [cell(12, table, { row: 1, column: 1, rowSpan: 2 })] }),
  });
const detail = (version: string, extra: Partial<DashboardDetail> = {}): DashboardDetail =>
  ({
    layout: { blueprintId: "d", title: version, components: [] },
    meta: { title: "Dash", published: false, hasUnpublishedChanges: false },
    access: "owner",
    blueprint: bp(version),
    inventory: { handles: [{ handle: "h-t", priority: "P0" }] },
    dashboard: { title: "Dash" },
    ...extra,
  }) as never;

let sse: ((e: unknown) => void) | undefined;
let getDashboard: ReturnType<typeof vi.fn>;

const mount = async (): Promise<StudioPage> => {
  const page = document.createElement("studio-page") as StudioPage;
  page.dashboardId = "d";
  document.body.append(page);
  await vi.waitFor(() =>
    expect(page.shadowRoot?.querySelector("dashboard-canvas, legacy-notice")).not.toBeNull()
  );
  return page;
};
const canvasOf = (page: StudioPage) =>
  page.shadowRoot?.querySelector("dashboard-canvas") as HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", FakeIO);
  sse = undefined;
  toast.set(null);
  getDashboard = vi.fn(async () => detail("v1"));
  vi.spyOn(client, "getDashboard").mockImplementation(getDashboard as never);
  vi.spyOn(client, "listCheckpoints").mockResolvedValue({ checkpoints: [] });
  vi.spyOn(client, "getChat").mockResolvedValue({ messages: [] });
  vi.spyOn(client, "getAgentSurface").mockResolvedValue({ surface: { panels: {} } } as never);
  vi.spyOn(client, "listComments").mockResolvedValue({ comments: [] });
  vi.spyOn(client, "authoring").mockResolvedValue({ components: [], catalog: [] } as never);
  vi.spyOn(client, "listNotifications").mockResolvedValue({ notifications: [] });
  vi.spyOn(client, "hydrate").mockImplementation((async (req: {
    batchId: string;
    requests: { componentId: string; opaqueHandle: string }[];
  }) => ({
    batchId: req.batchId,
    results: req.requests.map((r) => ({
      componentId: r.componentId,
      opaqueHandle: r.opaqueHandle,
      status: "SUCCESS",
      data: { type: "table", columns: ["a", "b"], rows: [[1, 2]] },
    })),
  })) as never);
  vi.spyOn(client, "onEvent").mockImplementation(((l: (e: unknown) => void) => {
    sse = l;
    return () => {};
  }) as never);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("studio-page write feedback", () => {
  it("a refused Operation toasts the refusal as an error", async () => {
    vi.spyOn(client, "patchLayout").mockRejectedValue(new Error("not allowed"));
    const page = await mount();
    canvasOf(page).dispatchEvent(
      new CustomEvent("layout-op", { detail: { type: "removeNode", nodeId: "t" } })
    );
    await vi.waitFor(() => expect(toast.get()).toEqual({ text: "not allowed", error: true }));
  });

  it("a timed-out Operation toasts a friendly line, never the raw request path", async () => {
    vi.spyOn(client, "patchLayout").mockRejectedValue(
      new WriteTimeoutError("PATCH", "/api/dashboards/d/layout", 100)
    );
    const page = await mount();
    canvasOf(page).dispatchEvent(
      new CustomEvent("layout-op", { detail: { type: "removeNode", nodeId: "t" } })
    );
    await vi.waitFor(() =>
      expect(toast.get()).toEqual({
        text: "Saving took too long — reloaded the latest version",
        error: true,
      })
    );
    expect(toast.get()?.text).not.toContain("/api/");
  });
});

describe("studio-page head re-reads", () => {
  const refineHide = async (page: StudioPage) => {
    // The Table's data must be ready before the deterministic edit can match: seed it as the
    // generation hop does (a full inventory needs provider fingerprints this test has no use for).
    (page as unknown as { hydration: { seed(d: Record<string, unknown>): void } }).hydration.seed({
      "h-t": { type: "table", columns: ["a", "b"], rows: [[1, 2]] },
    });
    page.shadowRoot
      ?.querySelector("chat-panel")
      ?.dispatchEvent(new CustomEvent("refine", { detail: { prompt: "hide the b column" } }));
  };

  it("a display edit that LANDED but whose re-read failed is a stale-view notice, not a failed edit", async () => {
    const edit = vi
      .spyOn(client, "deterministicEdit")
      .mockResolvedValue({ layout: detail("v2").layout as never, checkpointId: "c2" });
    const page = await mount();
    getDashboard.mockRejectedValue(new Error("GET /api/dashboards/d failed"));
    await refineHide(page);
    await vi.waitFor(() => expect(edit).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(toast.get()?.text).toMatch(/saved, but this view could not refresh/)
    );
    // Not reported as a failure of the edit: no raw error, no error entry in the chat.
    expect(toast.get()?.text).not.toContain("GET /api");
    const store = (page as unknown as { store: { chat: { get(): { kind?: string }[] } } }).store;
    expect(store.chat.get().some((e) => e.kind === "error")).toBe(false);
  });

  it("a display edit that landed shows the re-read head", async () => {
    vi.spyOn(client, "deterministicEdit").mockResolvedValue({
      layout: detail("v2").layout as never,
      checkpointId: "c2",
    });
    const page = await mount();
    getDashboard.mockResolvedValue(detail("v2"));
    await refineHide(page);
    await vi.waitFor(() => {
      const store = (
        page as unknown as { store: { wire: { get(): { blueprint: { id: string } } } } }
      ).store;
      expect(store.wire.get().blueprint.id).toBe("d@v2");
    });
    expect(toast.get()).toBeNull();
  });

  it("restore reports a refused restore instead of rejecting unhandled", async () => {
    vi.spyOn(client, "restoreCheckpoint").mockRejectedValue(new Error("checkpoint not found"));
    const page = await mount();
    await (page as unknown as { restore(c: unknown): Promise<void> }).restore({ id: "x", seq: 2 });
    expect(toast.get()).toEqual({ text: "checkpoint not found", error: true });
  });

  it("restore whose re-read fails says the view is stale rather than confirming it", async () => {
    vi.spyOn(client, "restoreCheckpoint").mockResolvedValue({
      layout: detail("v2").layout as never,
      checkpointId: "c3",
    });
    const page = await mount();
    getDashboard.mockRejectedValue(new Error("down"));
    await (page as unknown as { restore(c: unknown): Promise<void> }).restore({ id: "x", seq: 2 });
    // The restore landed: the stale-view notice stays up (not replaced by a success line).
    expect(toast.get()?.text).toMatch(/saved, but this view could not refresh/);
  });

  it("an SSE checkpoint_created for the version already shown repaints nothing", async () => {
    const page = await mount();
    const store = (page as unknown as { store: { wire: { get(): unknown } } }).store;
    const before = store.wire.get();
    sse?.({ kind: "checkpoint_created", dashboardId: "d" });
    await vi.waitFor(() => expect(getDashboard).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 10));
    expect(store.wire.get()).toBe(before);
  });

  it("a burst of 5 checkpoint_created events costs at most 2 GETs and ends on the fresh head", async () => {
    const page = await mount();
    const store = (page as unknown as { store: { wire: { get(): { blueprint: { id: string } } } } })
      .store;
    getDashboard.mockClear();
    getDashboard.mockImplementation(async () => detail("v9"));
    for (let i = 0; i < 5; i++) sse?.({ kind: "checkpoint_created", dashboardId: "d" });
    await vi.waitFor(() => expect(store.wire.get().blueprint.id).toBe("d@v9"));
    await new Promise((r) => setTimeout(r, 20));
    expect(getDashboard.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("a legacy head already shown as legacy does not refresh the history list on every event", async () => {
    getDashboard.mockResolvedValue(
      detail("v1", { blueprint: undefined, inventory: undefined, dashboard: undefined })
    );
    const page = await mount();
    await vi.waitFor(() => expect(client.listCheckpoints).toHaveBeenCalled());
    (client.listCheckpoints as unknown as ReturnType<typeof vi.fn>).mockClear();
    sse?.({ kind: "checkpoint_created", dashboardId: "d" });
    await new Promise((r) => setTimeout(r, 20));
    expect(client.listCheckpoints).not.toHaveBeenCalled();
    expect(page.shadowRoot?.querySelector("legacy-notice")).not.toBeNull();
  });

  it("an SSE re-read queues behind an in-flight Operation and cannot land over its result", async () => {
    let release: (v: unknown) => void = () => {};
    vi.spyOn(client, "patchLayout").mockImplementation(
      () => new Promise((r) => (release = r)) as never
    );
    const page = await mount();
    const store = (page as unknown as { store: { wire: { get(): { blueprint: { id: string } } } } })
      .store;
    canvasOf(page).dispatchEvent(
      new CustomEvent("layout-op", { detail: { type: "removeNode", nodeId: "t" } })
    );
    await vi.waitFor(() => expect(client.patchLayout).toHaveBeenCalled());
    // A server answers a GET with its CURRENT head: the op's result once the op has landed.
    let serverHead = "v1";
    getDashboard.mockImplementation(async () => detail(serverHead));
    sse?.({ kind: "checkpoint_created", dashboardId: "d" });
    await new Promise((r) => setTimeout(r, 10));
    expect(getDashboard).toHaveBeenCalledTimes(1); // only the initial load: the GET waits its turn
    serverHead = "v3";
    release({ ...detail("v3"), checkpointId: "c3" });
    await vi.waitFor(() => expect(store.wire.get().blueprint.id).toBe("d@v3"));
    await new Promise((r) => setTimeout(r, 20));
    expect(getDashboard).toHaveBeenCalledTimes(2); // the queued GET ran after the op, and agreed
    expect(store.wire.get().blueprint.id).toBe("d@v3");
  });
});

describe("studio-page legacy rows", () => {
  const noticeText = async (page: StudioPage) => {
    const n = await vi.waitFor(() => {
      const el = page.shadowRoot?.querySelector("legacy-notice");
      expect(el).not.toBeNull();
      return el as HTMLElement & { updateComplete: Promise<unknown> };
    });
    await n.updateComplete;
    return n.shadowRoot?.textContent ?? "";
  };

  it("an unconverted head shows the not-converted notice", async () => {
    getDashboard.mockResolvedValue(
      detail("v1", { blueprint: undefined, inventory: undefined, dashboard: undefined })
    );
    const page = await mount();
    expect(await noticeText(page)).toContain("has not been upgraded yet");
  });

  it("previewing an unconverted CHECKPOINT shows the same notice, not a blank canvas", async () => {
    const legacy = detail("v0", {
      blueprint: undefined,
      inventory: undefined,
      dashboard: undefined,
    });
    // The history preview reads the checkpoint through the client's own checkpoint query.
    getDashboard.mockImplementation(async (_id: string, opts?: { checkpointId?: string }) =>
      opts?.checkpointId === "c0" ? legacy : detail("v1")
    );
    const page = await mount();
    expect(page.shadowRoot?.querySelector("legacy-notice")).toBeNull(); // the head is fine
    (page as unknown as { viewCheckpoint(c: unknown): void }).viewCheckpoint({ id: "c0", seq: 1 });
    expect(await noticeText(page)).toContain("has not been upgraded yet");
  });
});
