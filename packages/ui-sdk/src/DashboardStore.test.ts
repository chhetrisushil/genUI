import type { NotificationInfo, PublicLayoutSchema } from "@genui/shared";
import { describe, expect, it } from "vitest";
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
