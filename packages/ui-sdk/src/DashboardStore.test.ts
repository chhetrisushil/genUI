import type { NotificationInfo, PublicLayoutSchema } from "@genui/shared";
import { describe, expect, it, vi } from "vitest";
import { DashboardStore } from "./DashboardStore.js";

// Minimal fakes: applyOps only touches client.patchLayout on this path.
function makeStore(patchLayout: () => Promise<{ layout: PublicLayoutSchema }>) {
  const client = {
    patchLayout,
    listCheckpoints: async () => ({ checkpoints: [] }),
  } as unknown as ConstructorParameters<typeof DashboardStore>[0];
  return new DashboardStore(client, {} as ConstructorParameters<typeof DashboardStore>[1]);
}

const layout = (title: string): PublicLayoutSchema =>
  ({ blueprintId: "d1", title, components: [] }) as unknown as PublicLayoutSchema;

const notif = (id: string): NotificationInfo => ({
  id,
  type: "tool_discovered",
  payload: {},
  createdAt: new Date().toISOString(),
  read: false,
});

describe("DashboardStore — notification bell", () => {
  it("dedups a notification delivered twice (SSE + fetch) by id", () => {
    const store = makeStore(async () => ({ layout: layout("x") }));
    store.handleServerEvent({ kind: "notification", notification: notif("n1") });
    store.handleServerEvent({ kind: "notification", notification: notif("n1") });
    expect(store.notifications.get().filter((n) => n.id === "n1")).toHaveLength(1);
  });

  it("caps the notification list", () => {
    const store = makeStore(async () => ({ layout: layout("x") }));
    for (let i = 0; i < 150; i++) {
      store.handleServerEvent({ kind: "notification", notification: notif(`n${i}`) });
    }
    expect(store.notifications.get().length).toBeLessThanOrEqual(100);
  });
});

describe("DashboardStore — progress lifecycle", () => {
  it("clears a lingering progress entry when the agent reply lands (late-SSE race)", () => {
    const store = makeStore(async () => ({ layout: layout("x") }));
    // The initiating surface's clearProgress() ran on the HTTP response...
    store.clearProgress();
    // ...then a buffered generation_progress SSE frame re-adds a progress entry.
    store.handleServerEvent({ kind: "generation_progress", requestId: "r1", stage: "Wiring data" });
    expect(store.chat.get().filter((e) => e.kind === "progress")).toHaveLength(1);
    // The agent's reply is strictly last on the SSE stream — it clears progress.
    store.appendServerMessage({ id: "a1", author: "agent", text: "Updated." });
    const chat = store.chat.get();
    expect(chat.filter((e) => e.kind === "progress")).toHaveLength(0);
    expect(chat.at(-1)).toMatchObject({ id: "a1", author: "agent" });
  });

  it("keeps progress while a user/system message interleaves (not the terminal signal)", () => {
    const store = makeStore(async () => ({ layout: layout("x") }));
    store.replaceProgress("Thinking");
    store.appendServerMessage({ id: "u1", author: "user", text: "make it blue" });
    expect(store.chat.get().filter((e) => e.kind === "progress")).toHaveLength(1);
  });

  it("clears progress on generation_settled (failure path — no agent reply arrives)", () => {
    const store = makeStore(async () => ({ layout: layout("x") }));
    store.handleServerEvent({ kind: "generation_progress", requestId: "r1", stage: "Composing" });
    expect(store.chat.get().filter((e) => e.kind === "progress")).toHaveLength(1);
    store.handleServerEvent({ kind: "generation_settled", requestId: "r1" });
    expect(store.chat.get().filter((e) => e.kind === "progress")).toHaveLength(0);
  });
});

describe("DashboardStore — optimistic applyOps", () => {
  it("rolls back to the prior layout on failure when nothing newer intervened", async () => {
    const store = makeStore(async () => {
      throw new Error("boom");
    });
    store.layout.set(layout("before"));
    const before = store.layout.get();
    await expect(store.applyOps("d1", [], "edit")).rejects.toThrow("boom");
    expect(store.layout.get()).toBe(before);
  });

  it("does NOT clobber a newer layout that landed during the in-flight op", async () => {
    let newer: PublicLayoutSchema | null = null;
    const store = makeStore(async () => {
      // A concurrent success replaces the layout before this op rejects.
      newer = layout("newer");
      store.layout.set(newer);
      throw new Error("boom");
    });
    store.layout.set(layout("before"));
    await expect(store.applyOps("d1", [], "edit")).rejects.toThrow("boom");
    expect(store.layout.get()).toBe(newer); // not rolled back to "before"
  });
});

describe("DashboardStore — repair cards belong to the dashboard they repaired", () => {
  const client = {} as unknown as ConstructorParameters<typeof DashboardStore>[0];
  const hydration = {} as ConstructorParameters<typeof DashboardStore>[1];
  const repair = (id: string, payload: Record<string, unknown>): NotificationInfo => ({
    id,
    type: "drift_repaired",
    payload,
    createdAt: new Date().toISOString(),
    read: false,
  });
  const cards = (store: DashboardStore) =>
    store.chat.get().filter((c) => c.kind === "drift_repaired");

  it("replays only this dashboard's repairs — never another's, never one that names none", () => {
    const store = new DashboardStore(client, hydration, "dash_here");
    store.replayNotifications([
      repair("r1", { dashboardId: "dash_here", checkpointId: "c1" }),
      repair("r2", { dashboardId: "dash_elsewhere", checkpointId: "c2" }),
      repair("r3", { checkpointId: "c3" }),
    ]);
    expect(cards(store)).toHaveLength(1);
  });

  it("a live repair on another dashboard reaches the bell but not this chat", () => {
    const store = new DashboardStore(client, hydration, "dash_here");
    store.handleServerEvent({
      kind: "notification",
      notification: repair("r4", { dashboardId: "dash_elsewhere" }),
    });
    expect(store.notifications.get().map((n) => n.id)).toContain("r4");
    expect(cards(store)).toHaveLength(0);
  });

  it("a store viewing no dashboard surfaces no repair card", () => {
    const store = new DashboardStore(client, hydration);
    store.replayNotifications([repair("r5", { dashboardId: "dash_here" })]);
    expect(cards(store)).toHaveLength(0);
  });
});

describe("DashboardStore — applyOperations", () => {
  const wireFields = {
    blueprint: { id: "d@v2" },
    inventory: { experienceId: "d", versionHash: "v2", handles: [] },
    dashboard: { title: "T" },
  };
  const storeWith = (patchLayout: (...a: unknown[]) => Promise<unknown>) => {
    const client = {
      patchLayout,
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    return new DashboardStore(client, {} as ConstructorParameters<typeof DashboardStore>[1]);
  };

  it("lands the served wire from the response, passing ops and label unchanged", async () => {
    const seen: unknown[] = [];
    const store = storeWith(async (...a) => {
      seen.push(a);
      return { layout: layout("x"), checkpointId: "c1", ...wireFields };
    });
    const ops = [{ op: "remove", nodeId: "a" }] as never;
    await store.applyOperations("d", ops, "drop a");
    expect(seen[0]).toEqual(["d", { ops, label: "drop a" }]);
    expect(store.wire.get()).toEqual(wireFields);
    expect(store.layout.get()).toMatchObject({ blueprintId: "d1" });
  });

  it("sets wire to null when a successful response carries no wire fields (legacy-only row)", async () => {
    let legacy = false;
    const store = storeWith(async () =>
      legacy
        ? { layout: layout("y"), checkpointId: "c2" }
        : { layout: layout("x"), checkpointId: "c1", ...wireFields }
    );
    await store.applyOperations("d", [], "first");
    expect(store.wire.get()).toEqual(wireFields);
    legacy = true;
    await store.applyOperations("d", [], "noop");
    expect(store.wire.get()).toBeNull();
    expect(store.layout.get()).toMatchObject({ title: "y" });
  });

  it("ignores a late response for a dashboard this store is not showing", async () => {
    let release: (v: unknown) => void = () => {};
    const client = {
      patchLayout: () => new Promise((r) => (release = r)),
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "current");
    const p = store.applyOperations("other", [], "late");
    release({ layout: layout("stale"), checkpointId: "c", ...wireFields });
    await p;
    expect(store.layout.get()).toBeNull();
    expect(store.wire.get()).toBeNull();
  });

  it("a failing checkpoint refresh after the ops landed does not reject or undo them", async () => {
    const client = {
      patchLayout: async () => ({ layout: layout("x"), checkpointId: "c1", ...wireFields }),
      listCheckpoints: async () => {
        throw new Error("history down");
      },
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(store.applyOperations("d", [], "x")).resolves.toBeUndefined();
    expect(store.wire.get()).toEqual(wireFields);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("is NOT optimistic: a refusal leaves wire and layout as they were, and rethrows", async () => {
    let fail = false;
    const store = storeWith(async () => {
      if (fail) throw new Error("refused");
      return { layout: layout("x"), checkpointId: "c1", ...wireFields };
    });
    await store.applyOperations("d", [], "first");
    const wire = store.wire.get();
    const lay = store.layout.get();
    fail = true;
    await expect(store.applyOperations("d", [], "second")).rejects.toThrow("refused");
    expect(store.wire.get()).toBe(wire);
    expect(store.layout.get()).toBe(lay);
  });

  it("converges on the latest accepted ops when an older call succeeds and the newest is refused", async () => {
    const gates: { resolve: (v: unknown) => void; reject: (e: Error) => void }[] = [];
    const store = storeWith(
      () =>
        new Promise((resolve, reject) => {
          gates.push({ resolve: resolve as never, reject });
        }) as never
    );
    const first = store.applyOperations("d", [], "older");
    const second = store.applyOperations("d", [], "newer");
    const secondResult = expect(second).rejects.toThrow("refused");
    // The older call lands AFTER the newer was issued: superseded, so not shown yet...
    gates[0]?.resolve({ layout: layout("older"), checkpointId: "c1", ...wireFields });
    await first;
    expect(store.layout.get()).toBeNull();
    // ...then the newer is refused: the UI must fall back to what the server accepted.
    gates[1]?.reject(new Error("refused"));
    await secondResult;
    expect(store.layout.get()).toMatchObject({ title: "older" });
    expect(store.wire.get()).toEqual(wireFields);
  });

  it("a newer success still wins over a superseded older success", async () => {
    const gates: { resolve: (v: unknown) => void }[] = [];
    const store = storeWith(
      () => new Promise((resolve) => gates.push({ resolve: resolve as never })) as never
    );
    const first = store.applyOperations("d", [], "older");
    const second = store.applyOperations("d", [], "newer");
    gates[1]?.resolve({ layout: layout("newer"), checkpointId: "c2", ...wireFields });
    await second;
    gates[0]?.resolve({ layout: layout("older"), checkpointId: "c1", ...wireFields });
    await first;
    expect(store.layout.get()).toMatchObject({ title: "newer" });
  });
});
