import type * as http from "node:http";
import type { AccessLevel, ServerEvent } from "@genui/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A dashboard's live frames reach ITS audience, each at its level, in push order — and one
// dashboard's slow (or hung) audience lookup never holds back another dashboard's frames.

vi.mock("../store/shareVisits", () => ({ audienceOf: vi.fn() }));
vi.mock("./bus", () => ({ publish: vi.fn(async () => {}) }));

import { type Seat, audienceOf } from "../store/shareVisits";

const seat = (level: AccessLevel, frozen = false): Seat => ({ level, frozen });
import { publish } from "./bus";
import { AUDIENCE_TIMEOUT_MS, addClient, closeAllClients, pushDashboardEvent } from "./sse";

function fakeRes(): http.ServerResponse & { frames: string[] } {
  const frames: string[] = [];
  return {
    frames,
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    write: (line: string) => {
      frames.push(line);
      return true;
    },
    end: () => {},
    destroy: () => {},
  } as unknown as http.ServerResponse & { frames: string[] };
}

const chat = (dashboardId: string, text: string): ServerEvent => ({
  kind: "chat_message",
  dashboardId,
  message: { id: text, author: "agent", text },
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(audienceOf).mockReset();
  vi.mocked(publish).mockClear();
});
afterEach(() => {
  closeAllClients();
  vi.useRealTimers();
});

describe("pushDashboardEvent", () => {
  it("a hung audience lookup for one dashboard never delays another dashboard's frames", async () => {
    const bob = fakeRes();
    addClient("bob", bob);
    vi.mocked(audienceOf).mockImplementation(async (dashboardId: string) =>
      dashboardId === "dash_hung"
        ? new Promise<Map<string, Seat>>(() => {}) // never settles
        : new Map<string, Seat>([["bob", seat("review")]])
    );
    pushDashboardEvent({
      dashboardId: "dash_hung",
      editor: chat("dash_hung", "a"),
      viewer: chat("dash_hung", "a"),
    });
    pushDashboardEvent({
      dashboardId: "dash_ok",
      editor: chat("dash_ok", "b"),
      viewer: chat("dash_ok", "b"),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(bob.frames.join("")).toContain('"dash_ok"');

    // The hung lookup is abandoned after the bound, and that dashboard's NEXT frame flows.
    await vi.advanceTimersByTimeAsync(AUDIENCE_TIMEOUT_MS + 1);
    vi.mocked(audienceOf).mockImplementation(async () => new Map([["bob", seat("review")]]));
    pushDashboardEvent({
      dashboardId: "dash_hung",
      editor: chat("dash_hung", "c"),
      viewer: chat("dash_hung", "c"),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(bob.frames.join("")).toContain('"id":"c"');
    expect(bob.frames.join("")).not.toContain('"id":"a"');
  });

  it("keeps one dashboard's frames in push order, each reader at its level", async () => {
    const alice = fakeRes();
    const bob = fakeRes();
    addClient("alice", alice);
    addClient("bob", bob);
    let release: () => void = () => {};
    const slow = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    vi.mocked(audienceOf).mockImplementation(async () => {
      calls += 1;
      if (calls === 1) await slow; // the FIRST lookup is the slow one
      return new Map<string, Seat>([
        ["alice", seat("owner")],
        ["bob", seat("review")],
      ]);
    });
    pushDashboardEvent({
      dashboardId: "d",
      editor: chat("d", "q-editor"),
      viewer: chat("d", "q-viewer"),
    });
    pushDashboardEvent({
      dashboardId: "d",
      editor: chat("d", "a-editor"),
      viewer: chat("d", "a-viewer"),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(alice.frames).toHaveLength(0); // the second waits for the first
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(alice.frames.map((f) => /"id":"(\w+-\w+)"/.exec(f)?.[1])).toEqual([
      "q-editor",
      "a-editor",
    ]);
    expect(bob.frames.map((f) => /"id":"(\w+-\w+)"/.exec(f)?.[1])).toEqual([
      "q-viewer",
      "a-viewer",
    ]);
  });

  it("a delivery that throws is logged, never an unhandled rejection, and the dashboard's next frame flows", async () => {
    const bob = fakeRes();
    addClient("bob", bob);
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // An audience whose iteration throws: the throw escapes the lookup's own try/catch.
      const poisoned = new Map<string, Seat>([["bob", seat("review")]]);
      poisoned[Symbol.iterator] = () => {
        throw new Error("boom");
      };
      vi.mocked(audienceOf).mockResolvedValueOnce(poisoned);
      vi.mocked(audienceOf).mockResolvedValue(new Map([["bob", seat("review")]]));
      pushDashboardEvent({ dashboardId: "t", editor: chat("t", "x1"), viewer: chat("t", "x1") });
      pushDashboardEvent({ dashboardId: "t", editor: chat("t", "x2"), viewer: chat("t", "x2") });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toEqual([]);
      expect(error).toHaveBeenCalled();
      expect(bob.frames.join("")).toContain('"id":"x2"');
    } finally {
      process.off("unhandledRejection", onUnhandled);
      error.mockRestore();
    }
  });

  it("a snapshot seat receives only the allowlisted frame kinds (comment_added); a live review seat all", async () => {
    const snap = fakeRes();
    const live = fakeRes();
    addClient("snap", snap);
    addClient("live", live);
    vi.mocked(audienceOf).mockImplementation(
      async () =>
        new Map([
          ["snap", seat("review", true)],
          ["live", seat("review")],
        ])
    );
    const comment: ServerEvent = {
      kind: "comment_added",
      dashboardId: "d",
      comment: { id: "c1", body: "hi" } as never,
    };
    pushDashboardEvent({ dashboardId: "d", editor: chat("d", "m"), viewer: chat("d", "m") });
    pushDashboardEvent({ dashboardId: "d", editor: comment, viewer: comment });
    await vi.advanceTimersByTimeAsync(0);
    expect(snap.frames.map((f) => /"kind":"(\w+)"/.exec(f)?.[1])).toEqual(["comment_added"]);
    expect(live.frames.map((f) => /"kind":"(\w+)"/.exec(f)?.[1])).toEqual([
      "chat_message",
      "comment_added",
    ]);
  });

  it("the bus frame carries `viewer` only when it differs from `editor`", () => {
    const same = chat("d", "x");
    pushDashboardEvent({ dashboardId: "d", editor: same, viewer: same });
    pushDashboardEvent({ dashboardId: "d", editor: chat("d", "e"), viewer: chat("d", "v") });
    const frames = vi.mocked(publish).mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(frames[0]).not.toHaveProperty("viewer");
    expect(frames[1]).toHaveProperty("viewer");
  });
});
