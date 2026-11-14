import type { ExperienceWire, NotificationInfo } from "@genui/shared";
import { blueprint$, flex } from "@loomwork/blueprint-runtime";
import { describe, expect, it, vi } from "vitest";
import { DashboardStore } from "./DashboardStore.js";
import { GenUIClient, WriteTimeoutError } from "./GenUIClient.js";

// The studio's store holds the served WIRE only. Every response below still carries the legacy
// `layout` compat field, with a value no assertion may depend on: proof that nothing reads it.
const LEGACY = { blueprintId: "legacy", title: "never read", components: [] };

type Client = ConstructorParameters<typeof DashboardStore>[0];
const asClient = (c: unknown): Client => c as Client;

/** A minimally valid served wire: a real (empty) Blueprint, a real inventory, a titled dashboard. */
const wf = (v: string): ExperienceWire => ({
  blueprint: blueprint$({
    id: `d@${v}`,
    title: v,
    projections: [],
    layout: flex({ direction: "column", children: [] }),
  }),
  inventory: { experienceId: "d", versionHash: v, handles: [] },
  dashboard: { title: v },
});
const wireFields = wf("v2");
const ok = (v: string) => ({ layout: LEGACY, checkpointId: "c", ...wf(v) });
const detail = (v: string) => ({ layout: LEGACY, meta: {}, access: "owner", ...wf(v) });

const notif = (id: string): NotificationInfo => ({
  id,
  type: "tool_discovered",
  payload: {},
  createdAt: new Date().toISOString(),
  read: false,
});

const makeStore = () => new DashboardStore(asClient({}));

describe("DashboardStore — has no legacy layout", () => {
  it("exposes no layout signal and no optimistic layout write", () => {
    const store = makeStore() as unknown as Record<string, unknown>;
    expect(store.layout).toBeUndefined();
    expect(store.applyOps).toBeUndefined();
    expect(store.currentLayout).toBeUndefined();
  });
});

describe("DashboardStore — notification bell", () => {
  it("dedups a notification delivered twice (SSE + fetch) by id", () => {
    const store = makeStore();
    store.handleServerEvent({ kind: "notification", notification: notif("n1") });
    store.handleServerEvent({ kind: "notification", notification: notif("n1") });
    expect(store.notifications.get().filter((n) => n.id === "n1")).toHaveLength(1);
  });

  it("caps the notification list", () => {
    const store = makeStore();
    for (let i = 0; i < 150; i++) {
      store.handleServerEvent({ kind: "notification", notification: notif(`n${i}`) });
    }
    expect(store.notifications.get().length).toBeLessThanOrEqual(100);
  });
});

describe("DashboardStore — progress lifecycle", () => {
  it("clears a lingering progress entry when the agent reply lands (late-SSE race)", () => {
    const store = makeStore();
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
    const store = makeStore();
    store.replaceProgress("Thinking");
    store.appendServerMessage({ id: "u1", author: "user", text: "make it blue" });
    expect(store.chat.get().filter((e) => e.kind === "progress")).toHaveLength(1);
  });

  it("clears progress on generation_settled (failure path — no agent reply arrives)", () => {
    const store = makeStore();
    store.handleServerEvent({ kind: "generation_progress", requestId: "r1", stage: "Composing" });
    expect(store.chat.get().filter((e) => e.kind === "progress")).toHaveLength(1);
    store.handleServerEvent({ kind: "generation_settled", requestId: "r1" });
    expect(store.chat.get().filter((e) => e.kind === "progress")).toHaveLength(0);
  });
});

describe("DashboardStore — repair cards belong to the dashboard they repaired", () => {
  const client = asClient({});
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
    const store = new DashboardStore(client, "dash_here");
    store.replayNotifications([
      repair("r1", { dashboardId: "dash_here", checkpointId: "c1" }),
      repair("r2", { dashboardId: "dash_elsewhere", checkpointId: "c2" }),
      repair("r3", { checkpointId: "c3" }),
    ]);
    expect(cards(store)).toHaveLength(1);
  });

  it("a live repair on another dashboard reaches the bell but not this chat", () => {
    const store = new DashboardStore(client, "dash_here");
    store.handleServerEvent({
      kind: "notification",
      notification: repair("r4", { dashboardId: "dash_elsewhere" }),
    });
    expect(store.notifications.get().map((n) => n.id)).toContain("r4");
    expect(cards(store)).toHaveLength(0);
  });

  it("a store viewing no dashboard surfaces no repair card", () => {
    const store = new DashboardStore(client);
    store.replayNotifications([repair("r5", { dashboardId: "dash_here" })]);
    expect(cards(store)).toHaveLength(0);
  });
});

describe("DashboardStore — applyOperations", () => {
  const storeWith = (patchLayout: (...a: unknown[]) => Promise<unknown>) =>
    new DashboardStore(
      asClient({ patchLayout, listCheckpoints: async () => ({ checkpoints: [] }) })
    );

  it("lands the served wire from the response, passing ops and label unchanged", async () => {
    const seen: unknown[] = [];
    const store = storeWith(async (...a) => {
      seen.push(a);
      return ok("v2");
    });
    const ops = [{ op: "remove", nodeId: "a" }] as never;
    await store.applyOperations("d", ops, "drop a");
    expect(seen[0]).toEqual(["d", { ops, label: "drop a" }]);
    expect(store.wire.get()).toEqual(wireFields);
  });

  it("sets wire to null when a successful response carries no wire fields (legacy-only row)", async () => {
    let legacy = false;
    const store = storeWith(async () =>
      legacy ? { layout: LEGACY, checkpointId: "c2" } : ok("v2")
    );
    await store.applyOperations("d", [], "first");
    expect(store.wire.get()).toEqual(wireFields);
    legacy = true;
    await store.applyOperations("d", [], "noop");
    expect(store.wire.get()).toBeNull();
  });

  it("ignores a late response for a dashboard this store is not showing", async () => {
    const noop = (_v: unknown) => {};
    let release: (v: unknown) => void = noop;
    const client = asClient({
      patchLayout: () => new Promise((r) => (release = r)),
      listCheckpoints: async () => ({ checkpoints: [] }),
    });
    const store = new DashboardStore(client, "current");
    const p = store.applyOperations("other", [], "late");
    await vi.waitFor(() => expect(release).not.toBe(noop));
    release(ok("v9"));
    await p;
    expect(store.wire.get()).toBeNull();
  });

  it("a failing checkpoint refresh after the ops landed does not reject or undo them", async () => {
    const client = asClient({
      patchLayout: async () => ok("v2"),
      listCheckpoints: async () => {
        throw new Error("history down");
      },
    });
    const store = new DashboardStore(client);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(store.applyOperations("d", [], "x")).resolves.toBeUndefined();
    expect(store.wire.get()).toEqual(wireFields);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("is NOT optimistic: a refusal leaves the wire as it was, and rethrows", async () => {
    let fail = false;
    const store = storeWith(async () => {
      if (fail) throw new Error("refused");
      return ok("v2");
    });
    await store.applyOperations("d", [], "first");
    const wire = store.wire.get();
    fail = true;
    await expect(store.applyOperations("d", [], "second")).rejects.toThrow("refused");
    expect(store.wire.get()).toBe(wire);
  });

  it("shows nothing while the write is in flight (no local application)", async () => {
    const { store, gate } = gated();
    const p = store.applyOperations("d", [], "x");
    (await gate(0)).resolve(ok("v2"));
    expect(store.wire.get()).toBeNull();
    await p;
    expect(store.wire.get()).toEqual(wireFields);
  });

  // A patchLayout whose every call is held open until the test settles it. Because writes are
  // serialized, gate N only exists once write N-1 has settled.
  function gated() {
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
    return { store, gates, gate };
  }

  it("serializes: the second patchLayout is not invoked until the first settles", async () => {
    const { store, gates, gate } = gated();
    const first = store.applyOperations("d", [], "one");
    const second = store.applyOperations("d", [], "two");
    await gate(0);
    // Give the queue every chance to (wrongly) send the second early.
    await new Promise((r) => setTimeout(r, 10));
    expect(gates).toHaveLength(1);
    (await gate(0)).resolve(ok("v1"));
    await first;
    (await gate(1)).resolve(ok("v2"));
    await second;
    expect(gates).toHaveLength(2);
  });

  it("three concurrent successes: every one is shown in order and the last one wins", async () => {
    const { store, gate } = gated();
    const shown: string[] = [];
    store.wire.subscribe?.((w) => {
      if (w) shown.push(w.inventory.versionHash);
    });
    const calls = ["a", "b", "c"].map((t) => store.applyOperations("d", [], t));
    for (const [i, t] of ["a", "b", "c"].entries()) (await gate(i)).resolve(ok(t));
    await Promise.all(calls);
    expect(store.wire.get()).toEqual(wf("c"));
    expect(shown.filter((t, i, arr) => arr.indexOf(t) === i)).toEqual(["a", "b", "c"]);
  });

  it("succeed / refuse / succeed: the third success is final and only the refused call rejects", async () => {
    const { store, gate } = gated();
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
    expect(store.wire.get()).toEqual(wf("third"));
  });

  it("refuse-first: the refusal rejects its caller and the later success is shown", async () => {
    const { store, gate } = gated();
    const p1 = store.applyOperations("d", [], "1");
    const p2 = store.applyOperations("d", [], "2");
    const r1 = expect(p1).rejects.toThrow("refused");
    (await gate(0)).reject(new Error("refused"));
    await r1;
    expect(store.wire.get()).toBeNull();
    (await gate(1)).resolve(ok("second"));
    await p2;
    expect(store.wire.get()).toEqual(wf("second"));
  });

  it("a refusal after an earlier success leaves the prior wire, and a queued call still runs", async () => {
    const { store, gate } = gated();
    const p1 = store.applyOperations("d", [], "1");
    const p2 = store.applyOperations("d", [], "2");
    const p3 = store.applyOperations("d", [], "3");
    const r2 = expect(p2).rejects.toThrow("refused");
    (await gate(0)).resolve(ok("first"));
    await p1;
    const wire = store.wire.get();
    (await gate(1)).reject(new Error("refused"));
    await r2;
    expect(store.wire.get()).toBe(wire);
    (await gate(2)).resolve(ok("third"));
    await p3;
    expect(store.wire.get()).toEqual(wf("third"));
  });

  it("dashboard guard: a queued response for another dashboard is not shown, later ones still are", async () => {
    const gates: ((v: unknown) => void)[] = [];
    const client = asClient({
      patchLayout: () => new Promise((r) => gates.push(r)),
      listCheckpoints: async () => ({ checkpoints: [] }),
    });
    const store = new DashboardStore(client, "current");
    const other = store.applyOperations("other", [], "x");
    const mine = store.applyOperations("current", [], "y");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    gates[0]?.(ok("stale"));
    await other;
    expect(store.wire.get()).toBeNull();
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1]?.(ok("mine"));
    await mine;
    expect(store.wire.get()).toEqual(wf("mine"));
  });

  it("refreshes checkpoints after every shown success", async () => {
    const listCheckpoints = vi.fn(async () => ({ checkpoints: [] }));
    const client = asClient({ patchLayout: async () => ok("v2"), listCheckpoints });
    const store = new DashboardStore(client);
    await Promise.all([store.applyOperations("d", [], "1"), store.applyOperations("d", [], "2")]);
    expect(listCheckpoints).toHaveBeenCalledTimes(2);
  });
});

describe("DashboardStore — applyDisplayEdit", () => {
  const remove = { op: "remove", componentId: "z" } as never;

  it("shares the write queue with applyOperations and shows no wire itself", async () => {
    const order: string[] = [];
    const gates: ((v: unknown) => void)[] = [];
    const client = asClient({
      patchLayout: () => {
        order.push("patch");
        return new Promise((r) => gates.push(r));
      },
      deterministicEdit: async () => {
        order.push("edit");
        return { layout: LEGACY, checkpointId: "c" };
      },
      listCheckpoints: async () => ({ checkpoints: [] }),
    });
    const store = new DashboardStore(client, "d1");
    const ops = store.applyOperations("d1", [], "ops");
    const edit = store.applyDisplayEdit("d1", "i", remove, "s");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["patch"]); // the edit waits behind the op
    gates[0]?.(ok("v2"));
    await ops;
    await edit;
    expect(order).toEqual(["patch", "edit"]);
    expect(store.wire.get()).toEqual(wireFields); // the edit's response changed nothing
  });

  it("a refusal rethrows and leaves the wire alone", async () => {
    const client = asClient({
      deterministicEdit: async () => {
        throw new Error("no");
      },
      listCheckpoints: async () => ({ checkpoints: [] }),
    });
    const store = new DashboardStore(client, "d1");
    store.wire.set(wf("v1"));
    await expect(store.applyDisplayEdit("d1", "i", remove, "s")).rejects.toThrow("no");
    expect(store.wire.get()).toEqual(wf("v1"));
  });

  it("for another dashboard neither shows anything nor refreshes checkpoints", async () => {
    const listCheckpoints = vi.fn(async () => ({ checkpoints: [] }));
    const client = asClient({
      patchLayout: async () => ok("other"),
      deterministicEdit: async () => ({ layout: LEGACY, checkpointId: "c" }),
      listCheckpoints,
    });
    const store = new DashboardStore(client, "d1");
    store.wire.set(wf("mine"));
    await store.applyOperations("d2", [], "x");
    await store.applyDisplayEdit("d2", "i", remove, "s");
    expect(store.wire.get()).toEqual(wf("mine"));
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
        return Promise.resolve({ ok: true, json: async () => ok("second") });
      });
      vi.stubGlobal("fetch", fetchMock);
      const client = new GenUIClient("");
      client.writeTimeoutMs = 1000;
      const store = new DashboardStore(client, "d1");
      (client as unknown as { listCheckpoints: () => Promise<unknown> }).listCheckpoints =
        async () => ({ checkpoints: [] });
      const p1 = expect(store.applyOperations("d1", [], "one")).rejects.toBeInstanceOf(
        WriteTimeoutError
      );
      const p2 = store.applyOperations("d1", [], "two");
      await vi.advanceTimersByTimeAsync(1000);
      await p1;
      await p2;
      // two writes + the reconciling re-fetch of the timed-out one
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(store.wire.get()).toEqual(wf("second"));
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("a stalled body after headers rejects with WriteTimeoutError and leaves the wire intact", async () => {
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
      const store = new DashboardStore(client, "d1");
      store.wire.set(wf("base"));
      const base = store.wire.get();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const p = expect(store.applyOperations("d1", [], "x")).rejects.toBeInstanceOf(
        WriteTimeoutError
      );
      await vi.advanceTimersByTimeAsync(1000);
      await p;
      expect(store.wire.get()).toBe(base);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe("DashboardStore — timeout is an unknown outcome", () => {
  const timeoutClient = (getDashboard: (...a: unknown[]) => Promise<unknown>) =>
    asClient({
      patchLayout: async () => {
        throw new WriteTimeoutError("PATCH", "/x", 1);
      },
      deterministicEdit: async () => {
        throw new WriteTimeoutError("POST", "/x", 1);
      },
      getDashboard,
      writeTimeoutMs: 5,
    });

  it("re-fetches and shows the server's head wire, bounding the GET", async () => {
    const calls: unknown[][] = [];
    const store = new DashboardStore(
      timeoutClient(async (...a) => {
        calls.push(a);
        return detail("v2");
      }),
      "d1"
    );
    store.wire.set(wf("v1"));
    await expect(store.applyOperations("d1", [], "x")).rejects.toBeInstanceOf(WriteTimeoutError);
    expect(store.wire.get()).toEqual(wireFields);
    expect(calls[0]).toEqual(["d1", { timeoutMs: 5 }]);
  });

  it("a display edit that times out reconciles the wire the same way", async () => {
    const store = new DashboardStore(
      timeoutClient(async () => detail("v2")),
      "d1"
    );
    store.wire.set(wf("v1"));
    await expect(
      store.applyDisplayEdit("d1", "i", { op: "remove", componentId: "z" } as never, "s")
    ).rejects.toBeInstanceOf(WriteTimeoutError);
    expect(store.wire.get()).toEqual(wireFields);
  });

  it("keeps the shown wire when the re-fetch fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new DashboardStore(
      timeoutClient(async () => {
        throw new Error("offline");
      }),
      "d1"
    );
    try {
      store.wire.set(wf("v1"));
      await expect(store.applyOperations("d1", [], "x")).rejects.toBeInstanceOf(WriteTimeoutError);
      expect(store.wire.get()).toEqual(wf("v1"));
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("a re-fetch with no wire fields clears the wire (legacy-only head)", async () => {
    const store = new DashboardStore(
      timeoutClient(async () => ({ layout: LEGACY, meta: {}, access: "owner" })),
      "d1"
    );
    store.wire.set(wf("v1"));
    await expect(store.applyOperations("d1", [], "x")).rejects.toBeInstanceOf(WriteTimeoutError);
    expect(store.wire.get()).toBeNull();
  });
});

describe("DashboardStore — pending count balance", () => {
  it("a refusal does not leak the pending count: a later head re-read is not treated as superseded", async () => {
    const client = asClient({
      patchLayout: async () => {
        throw new Error("no");
      },
      getDashboard: async () => detail("v3"),
    });
    const store = new DashboardStore(client, "d1");
    await expect(store.applyOperations("d1", [], "x")).rejects.toThrow("no");
    await expect(store.applyOperations("d1", [], "y")).rejects.toThrow("no");
    await expect(store.reloadHead("d1")).resolves.toBe(true);
    expect(store.wire.get()).toEqual(wf("v3"));
  });
});

describe("DashboardStore — reloadHead (queued head re-read)", () => {
  /** Every patchLayout and getDashboard is held open until the test settles it. */
  const held = (dashboardId?: string) => {
    const patches: ((v: unknown) => void)[] = [];
    const gets: ((v: unknown) => void)[] = [];
    const order: string[] = [];
    const client = asClient({
      patchLayout: () => {
        order.push("patch");
        return new Promise((r) => patches.push(r));
      },
      getDashboard: () => {
        order.push("get");
        return new Promise((r) => gets.push(r));
      },
      listCheckpoints: async () => ({ checkpoints: [] }),
    });
    return { store: new DashboardStore(client, dashboardId), patches, gets, order };
  };

  it("does not even send the GET until the in-flight write has settled, and lands the head after it", async () => {
    const { store, patches, gets, order } = held();
    const write = store.applyOperations("d", [], "edit");
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    const reload = store.reloadHead("d");
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["patch"]); // the re-read is queued behind the write
    patches[0]?.(ok("v2"));
    await write;
    await vi.waitFor(() => expect(gets).toHaveLength(1));
    gets[0]?.(detail("v3"));
    await expect(reload).resolves.toBe(true);
    expect(store.wire.get()).toEqual(wf("v3"));
  });

  it("a re-read cannot overwrite a NEWER op result: a write queued behind it wins", async () => {
    const { store, patches, gets } = held();
    const reload = store.reloadHead("d");
    await vi.waitFor(() => expect(gets).toHaveLength(1));
    const write = store.applyOperations("d", [], "newer"); // queued after the GET
    gets[0]?.(detail("v1"));
    await new Promise((r) => setTimeout(r, 10));
    expect(store.wire.get()).toBeNull(); // superseded: the stale GET is not shown
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    patches[0]?.(ok("v2"));
    await write;
    await expect(reload).resolves.toBe(true); // the write landed a newer wire: nothing to re-read
    expect(gets).toHaveLength(1);
    expect(store.wire.get()).toEqual(wf("v2"));
  });

  it("a legacy-only head clears the wire, a refused GET rejects and shows nothing, ifChanged skips the same version", async () => {
    let call = 0;
    const client = asClient({
      getDashboard: async () => {
        call++;
        if (call === 1 || call === 2) return detail("v1");
        if (call === 3) return { layout: LEGACY, meta: {}, access: "owner" };
        throw new Error("down");
      },
      listCheckpoints: async () => ({ checkpoints: [] }),
    });
    const store = new DashboardStore(client, "d");
    await expect(store.reloadHead("d")).resolves.toBe(true);
    // The very version already shown: nothing to repaint.
    await expect(store.reloadHead("d", { ifChanged: true })).resolves.toBe(false);
    expect(store.wire.get()).toEqual(wf("v1"));
    await expect(store.reloadHead("d")).resolves.toBe(true);
    expect(store.wire.get()).toBeNull();
    await expect(store.reloadHead("d")).rejects.toThrow("down");
    expect(store.wire.get()).toBeNull();
  });

  it("never shows another dashboard's head", async () => {
    const { store, gets } = held("current");
    const reload = store.reloadHead("other");
    await vi.waitFor(() => expect(gets).toHaveLength(1));
    gets[0]?.(detail("v1"));
    await expect(reload).resolves.toBe(false);
    expect(store.wire.get()).toBeNull();
  });

  it("a reload that failed does not wedge the queue", async () => {
    let fail = true;
    const client = asClient({
      getDashboard: async () => {
        if (fail) throw new Error("down");
        return detail("v1");
      },
    });
    const store = new DashboardStore(client);
    await expect(store.reloadHead("d")).rejects.toThrow("down");
    fail = false;
    await expect(store.reloadHead("d")).resolves.toBe(true);
  });
});

describe("DashboardStore — reloadHead resilience", () => {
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
        return Promise.resolve({ ok: true, json: async () => ok("w") });
      });
      vi.stubGlobal("fetch", fetchMock);
      const client = new GenUIClient("");
      client.writeTimeoutMs = 1000;
      (client as unknown as { listCheckpoints: () => Promise<unknown> }).listCheckpoints =
        async () => ({ checkpoints: [] });
      const store = new DashboardStore(client, "d");
      const reload = expect(store.reloadHead("d")).rejects.toBeInstanceOf(WriteTimeoutError);
      const write = store.applyOperations("d", [], "next");
      await vi.advanceTimersByTimeAsync(1000);
      await reload;
      await write;
      expect(store.wire.get()).toEqual(wf("w"));
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("a re-read superseded by a REFUSED write is re-issued after the queue drains", async () => {
    const gets: unknown[] = [];
    let n = 0;
    const client = asClient({
      patchLayout: async () => {
        throw new Error("refused");
      },
      getDashboard: async () => {
        n++;
        gets.push(n);
        return detail(n === 1 ? "stale" : "fresh");
      },
      listCheckpoints: async () => ({ checkpoints: [] }),
    });
    const store = new DashboardStore(client, "d");
    const reload = store.reloadHead("d");
    const write = store.applyOperations("d", [], "x"); // queued behind the GET, then refused
    await expect(write).rejects.toThrow("refused");
    await expect(reload).resolves.toBe(true);
    expect(gets).toHaveLength(2);
    expect(store.wire.get()).toEqual(wf("fresh"));
  });

  it("a re-read superseded by a write that carries NO wire (display edit) ends with the fresh wire", async () => {
    let n = 0;
    const client = asClient({
      deterministicEdit: async () => ({ layout: LEGACY }),
      getDashboard: async () => detail(++n === 1 ? "stale" : "fresh"),
      listCheckpoints: async () => ({ checkpoints: [] }),
    });
    const store = new DashboardStore(client, "d");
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
    const client = asClient({
      getDashboard: () => {
        const v = ++n;
        return new Promise((r) => releases.push(() => r(detail(`v${v}`))));
      },
    });
    const store = new DashboardStore(client, "d");
    const first = store.reloadHead("d", { ifChanged: true });
    await vi.waitFor(() => expect(releases).toHaveLength(1)); // in flight
    const burst = [1, 2, 3, 4].map(() => store.reloadHead("d", { ifChanged: true }));
    releases[0]?.();
    await first;
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]?.();
    await Promise.all(burst);
    expect(n).toBe(2);
    expect(store.wire.get()).toEqual(wf("v2"));
  });

  it("a legacy head already shown as legacy is not re-landed under ifChanged", async () => {
    const client = asClient({
      getDashboard: async () => ({ layout: LEGACY, meta: {}, access: "owner" }),
    });
    const store = new DashboardStore(client, "d");
    await expect(store.reloadHead("d")).resolves.toBe(true);
    await expect(store.reloadHead("d", { ifChanged: true })).resolves.toBe(false);
    expect(store.wire.get()).toBeNull();
  });
});
