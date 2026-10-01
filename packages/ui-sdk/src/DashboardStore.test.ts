import type { NotificationInfo, PublicLayoutSchema } from "@genui/shared";
import { describe, expect, it, vi } from "vitest";
import { DashboardStore } from "./DashboardStore.js";
import { GenUIClient, WriteTimeoutError } from "./GenUIClient.js";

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
    const noop = (_v: unknown) => {};
    let release: (v: unknown) => void = noop;
    const client = {
      patchLayout: () => new Promise((r) => (release = r)),
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "current");
    const p = store.applyOperations("other", [], "late");
    await vi.waitFor(() => expect(release).not.toBe(noop));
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

  // A patchLayout whose every call is held open until the test settles it. Because writes are
  // serialized, gate N only exists once write N-1 has settled.
  const gated = () => {
    const gates: { resolve: (v: unknown) => void; reject: (e: Error) => void }[] = [];
    const store = storeWith(
      () =>
        new Promise((resolve, reject) => {
          gates.push({ resolve: resolve as never, reject });
        }) as never
    );
    const gate = async (i: number) => {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(i));
      return gates[i] as (typeof gates)[number];
    };
    const ok = (title: string) => ({ layout: layout(title), checkpointId: "c", ...wireFields });
    return { store, gates, gate, ok };
  };

  it("serializes: the second patchLayout is not invoked until the first settles", async () => {
    const { store, gates, gate, ok } = gated();
    const first = store.applyOperations("d", [], "one");
    const second = store.applyOperations("d", [], "two");
    await gate(0);
    // Give the queue every chance to (wrongly) send the second early.
    await new Promise((r) => setTimeout(r, 10));
    expect(gates).toHaveLength(1);
    (await gate(0)).resolve(ok("one"));
    await first;
    (await gate(1)).resolve(ok("two"));
    await second;
    expect(gates).toHaveLength(2);
  });

  it("three concurrent successes: every one is shown in order and the last one wins", async () => {
    const { store, gate, ok } = gated();
    const shown: string[] = [];
    store.layout.subscribe?.((l: PublicLayoutSchema | null) => {
      if (l) shown.push(l.title as string);
    });
    const calls = ["a", "b", "c"].map((t) => store.applyOperations("d", [], t));
    for (const [i, t] of ["a", "b", "c"].entries()) (await gate(i)).resolve(ok(t));
    await Promise.all(calls);
    expect(store.layout.get()).toMatchObject({ title: "c" });
    expect(shown.filter((t, i, arr) => arr.indexOf(t) === i)).toEqual(["a", "b", "c"]);
  });

  it("succeed / refuse / succeed: the third success is final and only the refused call rejects", async () => {
    const { store, gate, ok } = gated();
    const p1 = store.applyOperations("d", [], "1");
    const p2 = store.applyOperations("d", [], "2");
    const p3 = store.applyOperations("d", [], "3");
    const r2 = expect(p2).rejects.toThrow("refused");
    (await gate(0)).resolve(ok("first"));
    (await gate(1)).reject(new Error("refused"));
    (await gate(2)).resolve(ok("third"));
    await p1;
    await r2;
    await p3;
    expect(store.layout.get()).toMatchObject({ title: "third" });
    expect(store.wire.get()).toEqual(wireFields);
  });

  it("refuse-first: the refusal rejects its caller and the later success is shown", async () => {
    const { store, gate, ok } = gated();
    const p1 = store.applyOperations("d", [], "1");
    const p2 = store.applyOperations("d", [], "2");
    const r1 = expect(p1).rejects.toThrow("refused");
    (await gate(0)).reject(new Error("refused"));
    await r1;
    expect(store.layout.get()).toBeNull();
    (await gate(1)).resolve(ok("second"));
    await p2;
    expect(store.layout.get()).toMatchObject({ title: "second" });
  });

  it("a refusal after an earlier success leaves the prior state, and a queued call still runs", async () => {
    const { store, gate, ok } = gated();
    const p1 = store.applyOperations("d", [], "1");
    const p2 = store.applyOperations("d", [], "2");
    const p3 = store.applyOperations("d", [], "3");
    const r2 = expect(p2).rejects.toThrow("refused");
    (await gate(0)).resolve(ok("first"));
    await p1;
    const wire = store.wire.get();
    const lay = store.layout.get();
    (await gate(1)).reject(new Error("refused"));
    await r2;
    expect(store.layout.get()).toBe(lay);
    expect(store.wire.get()).toBe(wire);
    (await gate(2)).resolve(ok("third"));
    await p3;
    expect(store.layout.get()).toMatchObject({ title: "third" });
  });

  it("dashboard guard: a queued response for another dashboard is not shown, later ones still are", async () => {
    const gates: ((v: unknown) => void)[] = [];
    const client = {
      patchLayout: () => new Promise((r) => gates.push(r)),
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "current");
    const other = store.applyOperations("other", [], "x");
    const mine = store.applyOperations("current", [], "y");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    gates[0]?.({ layout: layout("stale"), checkpointId: "c", ...wireFields });
    await other;
    expect(store.layout.get()).toBeNull();
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1]?.({ layout: layout("mine"), checkpointId: "c", ...wireFields });
    await mine;
    expect(store.layout.get()).toMatchObject({ title: "mine" });
  });

  it("refreshes checkpoints after every shown success", async () => {
    const listCheckpoints = vi.fn(async () => ({ checkpoints: [] }));
    const client = {
      patchLayout: async () => ({ layout: layout("x"), checkpointId: "c", ...wireFields }),
      listCheckpoints,
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never);
    await Promise.all([store.applyOperations("d", [], "1"), store.applyOperations("d", [], "2")]);
    expect(listCheckpoints).toHaveBeenCalledTimes(2);
  });

  it("the optimistic path shares the queue: a queued applyOperations cannot overwrite a newer applyOps result", async () => {
    const { store, gate, ok } = gated();
    store.layout.set(layout("base"));
    const ops = store.applyOperations("d", [], "ops");
    const edit = store.applyOps("d", [], "visual");
    (await gate(0)).resolve(ok("from-ops"));
    await ops;
    expect(store.layout.get()).toMatchObject({ title: "from-ops" });
    (await gate(1)).resolve(ok("from-edit"));
    await edit;
    // Server order == call order == display order: the later write is final.
    expect(store.layout.get()).toMatchObject({ title: "from-edit" });
  });
});

describe("DashboardStore — optimistic reconciliation after refusals", () => {
  const comp = (id: string, x: number) => ({
    id,
    type: "t",
    position: { x, y: 0, w: 1, h: 1 },
    config: {},
  });
  const base = {
    blueprintId: "d1",
    title: "base",
    components: [comp("a", 0), comp("b", 0)],
  } as unknown as PublicLayoutSchema;
  const move = (componentId: string, x: number) => ({ op: "move", componentId, x, y: 0 }) as never;
  const xs = (l: PublicLayoutSchema | null) => l?.components.map((c) => c.position.x);

  function gatedStore() {
    const gates: { resolve: (v: unknown) => void; reject: (e: Error) => void }[] = [];
    const client = {
      patchLayout: () =>
        new Promise((resolve, reject) => gates.push({ resolve: resolve as never, reject })),
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "d1");
    store.layout.set(base);
    const gate = async (i: number) => {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(i));
      return gates[i] as (typeof gates)[number];
    };
    return { store, gate };
  }

  it("refuse / refuse: the refused optimistic op does not stay on screen", async () => {
    const { store, gate } = gatedStore();
    const p1 = expect(store.applyOps("d1", [move("a", 5)], "A")).rejects.toThrow("no");
    const p2 = expect(store.applyOps("d1", [move("b", 7)], "B")).rejects.toThrow("no");
    expect(xs(store.layout.get())).toEqual([5, 7]);
    (await gate(0)).reject(new Error("no"));
    await p1;
    (await gate(1)).reject(new Error("no"));
    await p2;
    expect(store.layout.get()).toBe(base); // == the server state
  });

  it("refuse / succeed: the display equals the server's answer", async () => {
    const { store, gate } = gatedStore();
    const p1 = expect(store.applyOps("d1", [move("a", 5)], "A")).rejects.toThrow("no");
    const p2 = store.applyOps("d1", [move("b", 7)], "B");
    (await gate(0)).reject(new Error("no"));
    await p1;
    const server = { ...base, components: [comp("a", 0), comp("b", 7)] } as PublicLayoutSchema;
    (await gate(1)).resolve({ layout: server });
    await p2;
    expect(store.layout.get()).toBe(server);
  });

  it("succeed / refuse: the display equals the server's answer", async () => {
    const { store, gate } = gatedStore();
    const p1 = store.applyOps("d1", [move("a", 5)], "A");
    const p2 = expect(store.applyOps("d1", [move("b", 7)], "B")).rejects.toThrow("no");
    const server = { ...base, components: [comp("a", 5), comp("b", 0)] } as PublicLayoutSchema;
    (await gate(0)).resolve({ layout: server });
    await p1;
    (await gate(1)).reject(new Error("no"));
    await p2;
    expect(store.layout.get()).toBe(server);
  });

  it("applyDisplayEdit refuse / refuse restores the confirmed layout too", async () => {
    const gates: { reject: (e: Error) => void }[] = [];
    const client = {
      deterministicEdit: () => new Promise((_r, reject) => gates.push({ reject })),
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "d1");
    store.layout.set(base);
    const p1 = expect(store.applyDisplayEdit("d1", "i", move("a", 5), "s")).rejects.toThrow("no");
    const p2 = expect(store.applyDisplayEdit("d1", "i", move("b", 7), "s")).rejects.toThrow("no");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    gates[0]?.reject(new Error("no"));
    await p1;
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1]?.reject(new Error("no"));
    await p2;
    expect(store.layout.get()).toBe(base);
  });
});

describe("DashboardStore — dashboard-switch guard on the optimistic paths", () => {
  it("applyOps / applyDisplayEdit for another dashboard neither show the response nor refresh checkpoints", async () => {
    const other = layout("other");
    const listCheckpoints = vi.fn(async () => ({ checkpoints: [] }));
    const client = {
      patchLayout: async () => ({ layout: other }),
      deterministicEdit: async () => ({ layout: other, checkpointId: "c" }),
      listCheckpoints,
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "d1");
    const mine = layout("mine");
    store.layout.set(mine);
    await store.applyOps("d2", [], "x");
    await store.applyDisplayEdit("d2", "i", { op: "remove", componentId: "z" } as never, "s");
    expect(store.layout.get()).toBe(mine);
    expect(listCheckpoints).not.toHaveBeenCalled();
  });
});

describe("GenUIClient — write timeout", () => {
  it("a never-settling patchLayout times out with a typed error and the next queued write still runs", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetchMock = vi.fn((_url: string, init: { signal?: AbortSignal }) => {
        calls++;
        if (calls === 1) {
          return new Promise((_res, rej) => {
            init.signal?.addEventListener("abort", () =>
              rej(new DOMException("aborted", "AbortError"))
            );
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ layout: layout("second") }) });
      });
      vi.stubGlobal("fetch", fetchMock);
      const client = new GenUIClient("");
      client.writeTimeoutMs = 1000;
      const store = new DashboardStore(client, {} as never, "d1");
      store.layout.set(layout("base"));
      (client as unknown as { listCheckpoints: () => Promise<unknown> }).listCheckpoints =
        async () => ({
          checkpoints: [],
        });
      const p1 = expect(store.applyOps("d1", [], "one")).rejects.toBeInstanceOf(WriteTimeoutError);
      const p2 = store.applyOps("d1", [], "two");
      await vi.advanceTimersByTimeAsync(1000);
      await p1;
      await p2;
      // two writes + the reconciling re-fetch of the timed-out one
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(store.layout.get()).toMatchObject({ title: "second" });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("reads carry no abort signal", async () => {
    const fetchMock = vi.fn(async (_u: string, _i: { signal?: AbortSignal }) => ({
      ok: true,
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await new GenUIClient("").listDashboards();
      expect(fetchMock.mock.calls[0]?.[1].signal).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("GenUIClient — body-read timeout", () => {
  it("a stalled body after headers rejects with WriteTimeoutError and leaves the layout intact", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_u: string, init: { signal?: AbortSignal }) => ({
          ok: true,
          json: () =>
            new Promise((_res, rej) => {
              init.signal?.addEventListener("abort", () =>
                rej(new DOMException("aborted", "AbortError"))
              );
            }),
        }))
      );
      const client = new GenUIClient("");
      client.writeTimeoutMs = 1000;
      client.getDashboard = vi.fn(async () => {
        throw new Error("offline");
      }) as never;
      const store = new DashboardStore(client, {} as never, "d1");
      const base = layout("base");
      store.layout.set(base);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const p = expect(store.applyOps("d1", [], "x")).rejects.toBeInstanceOf(WriteTimeoutError);
      await vi.advanceTimersByTimeAsync(1000);
      await p;
      expect(store.layout.get()).toBe(base);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe("DashboardStore — timeout is an unknown outcome", () => {
  const timeoutClient = (getDashboard: (...a: unknown[]) => Promise<unknown>) =>
    ({
      patchLayout: async () => {
        throw new WriteTimeoutError("PATCH", "/x", 1);
      },
      getDashboard,
      writeTimeoutMs: 5,
    }) as unknown as ConstructorParameters<typeof DashboardStore>[0];
  const wireFields = {
    blueprint: { id: "d@v2" },
    inventory: { experienceId: "d", versionHash: "v2", handles: [] },
    dashboard: { title: "T" },
  };

  it("re-fetches and shows the server's layout (not the rolled-back one)", async () => {
    const server = layout("server");
    const store = new DashboardStore(
      timeoutClient(async () => ({ layout: server })),
      {} as never,
      "d1"
    );
    store.layout.set(layout("base"));
    await expect(
      store.applyOps("d1", [{ op: "remove", componentId: "z" }], "x")
    ).rejects.toBeInstanceOf(WriteTimeoutError);
    expect(store.layout.get()).toBe(server);
  });

  it("falls back to rollback when the re-fetch fails", async () => {
    const base = layout("base");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new DashboardStore(
      timeoutClient(async () => {
        throw new Error("offline");
      }),
      {} as never,
      "d1"
    );
    try {
      store.layout.set(base);
      await expect(
        store.applyOps("d1", [{ op: "configure", componentId: "a", config: {} }], "x")
      ).rejects.toBeInstanceOf(WriteTimeoutError);
      expect(store.layout.get()).toBe(base);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("an Operations write that times out reconciles `wire` with the re-fetched head, and bounds the GET", async () => {
    const server = layout("server");
    const calls: unknown[][] = [];
    const store = new DashboardStore(
      timeoutClient(async (...a) => {
        calls.push(a);
        return { layout: server, ...wireFields };
      }),
      {} as never,
      "d1"
    );
    store.layout.set(layout("base"));
    store.wire.set({ blueprint: { id: "d@v1" }, inventory: {}, dashboard: {} } as never);
    await expect(store.applyOperations("d1", [], "x")).rejects.toBeInstanceOf(WriteTimeoutError);
    expect(store.layout.get()).toBe(server);
    expect(store.wire.get()).toEqual(wireFields);
    expect(calls[0]).toEqual(["d1", { timeoutMs: 5 }]);
  });

  it("an Operations timeout whose re-fetch has no wire fields clears `wire`; a LayoutOp timeout leaves it alone", async () => {
    const server = layout("server");
    const store = new DashboardStore(
      timeoutClient(async () => ({ layout: server })),
      {} as never,
      "d1"
    );
    const old = { blueprint: { id: "d@v1" }, inventory: {}, dashboard: {} } as never;
    store.layout.set(layout("base"));
    store.wire.set(old);
    await expect(
      store.applyOps("d1", [{ op: "remove", componentId: "z" }], "x")
    ).rejects.toBeInstanceOf(WriteTimeoutError);
    expect(store.wire.get()).toBe(old);
    await expect(store.applyOperations("d1", [], "x")).rejects.toBeInstanceOf(WriteTimeoutError);
    expect(store.wire.get()).toBeNull();
  });
});

describe("DashboardStore — a success without a layout", () => {
  it("never lands `undefined` into the display (keeps what is shown)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const base = layout("base");
      const client = {
        patchLayout: async () => ({ checkpointId: "c1" }),
        listCheckpoints: async () => ({ checkpoints: [] }),
      } as unknown as ConstructorParameters<typeof DashboardStore>[0];
      const store = new DashboardStore(client, {} as never, "d1");
      store.layout.set(base);
      await store.applyOperations("d1", [], "x");
      expect(store.layout.get()).toBe(base);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("DashboardStore — pending count balance", () => {
  it("a throwing local apply does not leak the pending count; a later refusal still rolls back", async () => {
    const base = {
      blueprintId: "d1",
      title: "base",
      components: [{ id: "a", type: "t", title: "a", config: {} }],
    } as unknown as PublicLayoutSchema;
    const client = {
      patchLayout: async () => {
        throw new Error("no");
      },
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "d1");
    store.layout.set(base);
    // A malformed op makes the local apply throw (null ops).
    await expect(store.applyOps("d1", null as never, "x")).rejects.toThrow();
    await expect(
      store.applyOps("d1", [{ op: "configure", componentId: "a", config: { k: 1 } }], "x")
    ).rejects.toThrow("no");
    expect(store.layout.get()).toBe(base);
  });
});

describe("DashboardStore — no legacy HydrationController", () => {
  it("is built without one (an Experience-wire surface owns its own hydration) and still writes", async () => {
    const server = layout("server");
    const client = {
      patchLayout: async () => ({ layout: server }),
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, undefined, "d1");
    expect(store.hydration).toBeUndefined();
    store.layout.set(layout("base"));
    await store.applyOps("d1", [{ op: "remove", componentId: "z" }], "x");
    expect(store.layout.get()).toBe(server);
    store.addChat({ author: "system", text: "hi" });
    expect(store.chat.get()).toHaveLength(1);
  });
});

describe("DashboardStore — reloadHead (queued head re-read)", () => {
  const wf = (v: string) => ({
    blueprint: { id: `d@${v}` },
    inventory: { experienceId: "d", versionHash: v, handles: [] },
    dashboard: { title: v },
  });
  /** Every patchLayout and getDashboard is held open until the test settles it. */
  const held = (dashboardId?: string) => {
    const patches: ((v: unknown) => void)[] = [];
    const gets: ((v: unknown) => void)[] = [];
    const order: string[] = [];
    const client = {
      patchLayout: () => {
        order.push("patch");
        return new Promise((r) => patches.push(r));
      },
      getDashboard: () => {
        order.push("get");
        return new Promise((r) => gets.push(r));
      },
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    return { store: new DashboardStore(client, {} as never, dashboardId), patches, gets, order };
  };

  it("does not even send the GET until the in-flight write has settled, and lands the head after it", async () => {
    const { store, patches, gets, order } = held();
    const write = store.applyOperations("d", [], "edit");
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    const reload = store.reloadHead("d");
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["patch"]); // the re-read is queued behind the write
    patches[0]({ layout: layout("op"), checkpointId: "c1", ...wf("v2") });
    await write;
    await vi.waitFor(() => expect(gets).toHaveLength(1));
    gets[0]({ layout: layout("head"), meta: {}, access: "owner", ...wf("v3") });
    await expect(reload).resolves.toBe(true);
    expect(store.wire.get()).toEqual(wf("v3"));
    expect(store.layout.get()).toMatchObject({ title: "head" });
  });

  it("a re-read cannot overwrite a NEWER op result: a write queued behind it wins", async () => {
    const { store, patches, gets } = held();
    const reload = store.reloadHead("d");
    await vi.waitFor(() => expect(gets).toHaveLength(1));
    const write = store.applyOperations("d", [], "newer"); // queued after the GET
    gets[0]({ layout: layout("stale"), meta: {}, access: "owner", ...wf("v1") });
    await new Promise((r) => setTimeout(r, 10));
    expect(store.wire.get()).toBeNull(); // superseded: the stale GET is not shown
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    patches[0]({ layout: layout("newer"), checkpointId: "c2", ...wf("v2") });
    await write;
    await expect(reload).resolves.toBe(true); // the write landed a newer wire: nothing to re-read
    expect(gets).toHaveLength(1);
    expect(store.wire.get()).toEqual(wf("v2"));
    expect(store.layout.get()).toMatchObject({ title: "newer" });
  });

  it("a legacy-only head clears the wire, a refused GET rejects and shows nothing, ifChanged skips the same version", async () => {
    let call = 0;
    const client = {
      getDashboard: async () => {
        call++;
        if (call === 1) return { layout: layout("a"), meta: {}, access: "owner", ...wf("v1") };
        if (call === 2) return { layout: layout("a2"), meta: {}, access: "owner", ...wf("v1") };
        if (call === 3) return { layout: layout("legacy"), meta: {}, access: "owner" };
        throw new Error("down");
      },
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "d");
    await expect(store.reloadHead("d")).resolves.toBe(true);
    // The very version already shown: nothing to repaint.
    await expect(store.reloadHead("d", { ifChanged: true })).resolves.toBe(false);
    expect(store.layout.get()).toMatchObject({ title: "a" });
    await expect(store.reloadHead("d")).resolves.toBe(true);
    expect(store.wire.get()).toBeNull();
    await expect(store.reloadHead("d")).rejects.toThrow("down");
    expect(store.layout.get()).toMatchObject({ title: "legacy" });
  });

  it("never shows another dashboard's head", async () => {
    const { store, gets } = held("current");
    const reload = store.reloadHead("other");
    await vi.waitFor(() => expect(gets).toHaveLength(1));
    gets[0]({ layout: layout("x"), meta: {}, access: "owner", ...wf("v1") });
    await expect(reload).resolves.toBe(false);
    expect(store.layout.get()).toBeNull();
  });

  it("a reload that failed does not wedge the queue", async () => {
    let fail = true;
    const client = {
      getDashboard: async () => {
        if (fail) throw new Error("down");
        return { layout: layout("ok"), meta: {}, access: "owner", ...wf("v1") };
      },
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never);
    await expect(store.reloadHead("d")).rejects.toThrow("down");
    fail = false;
    await expect(store.reloadHead("d")).resolves.toBe(true);
  });
});

describe("DashboardStore — reloadHead resilience", () => {
  const wf = (v: string) => ({
    blueprint: { id: `d@${v}` },
    inventory: { experienceId: "d", versionHash: v, handles: [] },
    dashboard: { title: v },
  });
  const detail = (v: string) => ({ layout: layout(v), meta: {}, access: "owner", ...wf(v) });

  it("a never-settling re-read GET times out and the next queued write still runs", async () => {
    vi.useFakeTimers();
    try {
      let gets = 0;
      const fetchMock = vi.fn((_url: string, init: { signal?: AbortSignal }) => {
        gets++;
        if (gets === 1) {
          return new Promise((_res, rej) =>
            init.signal?.addEventListener("abort", () =>
              rej(new DOMException("aborted", "AbortError"))
            )
          );
        }
        return Promise.resolve({ ok: true, json: async () => ({ layout: layout("w") }) });
      });
      vi.stubGlobal("fetch", fetchMock);
      const client = new GenUIClient("");
      client.writeTimeoutMs = 1000;
      (client as unknown as { listCheckpoints: () => Promise<unknown> }).listCheckpoints =
        async () => ({ checkpoints: [] });
      const store = new DashboardStore(client, {} as never, "d");
      const reload = expect(store.reloadHead("d")).rejects.toBeInstanceOf(WriteTimeoutError);
      const write = store.applyOperations("d", [], "next");
      await vi.advanceTimersByTimeAsync(1000);
      await reload;
      await write;
      expect(store.layout.get()).toMatchObject({ title: "w" });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("a re-read superseded by a REFUSED write is re-issued after the queue drains", async () => {
    const gets: unknown[] = [];
    let n = 0;
    const client = {
      patchLayout: async () => {
        throw new Error("refused");
      },
      getDashboard: async () => {
        n++;
        gets.push(n);
        return detail(n === 1 ? "stale" : "fresh");
      },
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "d");
    const reload = store.reloadHead("d");
    const write = store.applyOperations("d", [], "x"); // queued behind the GET, then refused
    await expect(write).rejects.toThrow("refused");
    await expect(reload).resolves.toBe(true);
    expect(gets).toHaveLength(2);
    expect(store.wire.get()).toEqual(wf("fresh"));
  });

  it("a re-read superseded by a write that carries NO wire (display edit) ends with the fresh wire", async () => {
    let n = 0;
    const client = {
      deterministicEdit: async () => ({ layout: layout("edited") }),
      getDashboard: async () => detail(++n === 1 ? "stale" : "fresh"),
      listCheckpoints: async () => ({ checkpoints: [] }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "d");
    store.layout.set(layout("base"));
    const reload = store.reloadHead("d");
    const edit = store.applyDisplayEdit("d", "i", { op: "remove", componentId: "z" } as never, "s");
    await edit;
    await expect(reload).resolves.toBe(true);
    expect(store.wire.get()).toEqual(wf("fresh"));
    expect(n).toBe(2);
  });

  it("a burst of 5 reloads costs at most 2 GETs and ends fresh; the re-read is not retried forever", async () => {
    let n = 0;
    const releases: (() => void)[] = [];
    const client = {
      getDashboard: () => {
        const v = ++n;
        return new Promise((r) => releases.push(() => r(detail(`v${v}`))));
      },
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "d");
    const first = store.reloadHead("d", { ifChanged: true });
    await vi.waitFor(() => expect(releases).toHaveLength(1)); // in flight
    const burst = [1, 2, 3, 4].map(() => store.reloadHead("d", { ifChanged: true }));
    releases[0]();
    await first;
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]();
    await Promise.all(burst);
    expect(n).toBe(2);
    expect(store.wire.get()).toEqual(wf("v2"));
  });

  it("a legacy head already shown as legacy is not re-landed under ifChanged", async () => {
    const client = {
      getDashboard: async () => ({ layout: layout("l"), meta: {}, access: "owner" }),
    } as unknown as ConstructorParameters<typeof DashboardStore>[0];
    const store = new DashboardStore(client, {} as never, "d");
    await expect(store.reloadHead("d")).resolves.toBe(true);
    const shown = store.layout.get();
    await expect(store.reloadHead("d", { ifChanged: true })).resolves.toBe(false);
    expect(store.layout.get()).toBe(shown);
  });
});
