import type { HydrateRequest, HydrationResponse } from "@genui/shared";
import { describe, expect, it, vi } from "vitest";
import { BATCH_WINDOW_MS, HydrationController } from "./HydrationController.js";

function okTransport(calls: HydrateRequest[]) {
  return async (req: HydrateRequest): Promise<HydrationResponse> => {
    calls.push(req);
    return {
      batchId: req.batchId,
      results: req.requests.map((r) => ({
        componentId: r.componentId,
        opaqueHandle: r.opaqueHandle,
        status: "SUCCESS" as const,
        data: { type: "metric" as const, value: 1 },
      })),
    };
  };
}

describe("HydrationController priority batching", () => {
  it("collects P1 requests inside the debounce window into ONE batch", async () => {
    vi.useFakeTimers();
    const calls: HydrateRequest[] = [];
    const hc = new HydrationController(okTransport(calls), "dash1");

    for (let i = 1; i <= 5; i++) hc.request(`c${i}`, `OPQ_00${i}`, "P1");
    expect(calls).toHaveLength(0); // still inside the window

    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 5);
    expect(calls).toHaveLength(1);
    expect(calls[0].requests).toHaveLength(5);
    expect(hc.stateFor("OPQ_003").get().status).toBe("ready");
    vi.useRealTimers();
  });

  it("bypasses the window for P0", async () => {
    vi.useFakeTimers();
    const calls: HydrateRequest[] = [];
    const hc = new HydrationController(okTransport(calls), "dash1");

    hc.request("hero", "OPQ_001", "P0");
    hc.request("side", "OPQ_002", "P1");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1); // P0 went immediately
    expect(calls[0].requests[0].opaqueHandle).toBe("OPQ_001");

    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 5);
    expect(calls).toHaveLength(2); // P1 batch followed after the window
    vi.useRealTimers();
  });

  it("defers P2 until markVisible", async () => {
    vi.useFakeTimers();
    const calls: HydrateRequest[] = [];
    const hc = new HydrationController(okTransport(calls), "dash1");

    hc.request("lazy", "OPQ_009", "P2");
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 3);
    expect(calls).toHaveLength(0);
    expect(hc.stateFor("OPQ_009").get().status).toBe("idle");

    hc.markVisible("OPQ_009");
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 5);
    expect(calls).toHaveLength(1);
    expect(hc.stateFor("OPQ_009").get().status).toBe("ready");
    vi.useRealTimers();
  });

  it("does not re-request handles that are already ready", async () => {
    vi.useFakeTimers();
    const calls: HydrateRequest[] = [];
    const hc = new HydrationController(okTransport(calls), "dash1");
    hc.seed({ OPQ_001: { type: "metric", value: 42 } });

    hc.request("c1", "OPQ_001", "P1");
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 5);
    expect(calls).toHaveLength(0);
    vi.useRealTimers();
  });

  it("marks handles as error when the transport fails", async () => {
    vi.useFakeTimers();
    const hc = new HydrationController(async () => {
      throw new Error("boom");
    }, "dash1");
    hc.request("c1", "OPQ_001", "P1");
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 5);
    const state = hc.stateFor("OPQ_001").get();
    expect(state.status).toBe("error");
    vi.useRealTimers();
  });
});

describe("HydrationController.setParams (control-panel filters)", () => {
  it("sends the filters with every subsequent request and re-hydrates in place", async () => {
    vi.useFakeTimers();
    const calls: HydrateRequest[] = [];
    const hc = new HydrationController(okTransport(calls), "dash1");

    // First paint — no filters.
    hc.request("c1", "OPQ_001", "P0");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[0].params).toBeUndefined();

    // Apply a filter → the ready handle is invalidated and re-requested WITH params.
    hc.setParams({ region: "EMEA", category: ["Lighting", "Kitchen"] });
    hc.request("c1", "OPQ_001", "P0");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[1].params).toEqual({ region: "EMEA", category: ["Lighting", "Kitchen"] });

    // Clearing filters (empty map) drops them from the wire again.
    hc.setParams({});
    hc.request("c1", "OPQ_001", "P0");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[2].params).toBeUndefined();
    vi.useRealTimers();
  });
});

describe("HydrationController.setComponentParams (widget-scoped filters)", () => {
  it("rides on that component's request entry only", async () => {
    vi.useFakeTimers();
    const calls: HydrateRequest[] = [];
    const hc = new HydrationController(okTransport(calls), "dash1");

    hc.setComponentParams("c1", "OPQ_001", { low_stock_only: true, limit: 25 });
    hc.request("c1", "OPQ_001", "P1");
    hc.request("c2", "OPQ_002", "P1");
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 5);

    const [batch] = calls;
    expect(batch.params).toBeUndefined(); // never promoted to the dashboard level
    expect(batch.requests.find((r) => r.componentId === "c1")?.params).toEqual({
      low_stock_only: true,
      limit: 25,
    });
    // The sibling that happens to be in the same batch is untouched by it.
    expect(batch.requests.find((r) => r.componentId === "c2")?.params).toBeUndefined();
    vi.useRealTimers();
  });

  it("re-hydrates only that widget, leaving its siblings' data alone", async () => {
    vi.useFakeTimers();
    const calls: HydrateRequest[] = [];
    const hc = new HydrationController(okTransport(calls), "dash1");

    hc.request("c1", "OPQ_001", "P1");
    hc.request("c2", "OPQ_002", "P1");
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 5);
    expect(hc.stateFor("OPQ_002").get().status).toBe("ready");

    hc.setComponentParams("c1", "OPQ_001", { limit: 5 });
    expect(hc.stateFor("OPQ_001").get().status).toBe("idle"); // will be re-requested
    expect(hc.stateFor("OPQ_002").get().status).toBe("ready"); // no wasted refetch
    vi.useRealTimers();
  });

  it("clears on an empty map, and does not refetch when there was nothing to clear", async () => {
    vi.useFakeTimers();
    const calls: HydrateRequest[] = [];
    const hc = new HydrationController(okTransport(calls), "dash1");

    hc.request("c1", "OPQ_001", "P0");
    await vi.advanceTimersByTimeAsync(0);

    // Nothing was ever set for this component — clearing must not invalidate it.
    hc.setComponentParams("c1", "OPQ_001", {});
    expect(hc.stateFor("OPQ_001").get().status).toBe("ready");

    hc.setComponentParams("c1", "OPQ_001", { limit: 5 });
    expect(hc.componentParamsFor("c1")).toEqual({ limit: 5 });
    hc.request("c1", "OPQ_001", "P0");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[1].requests[0].params).toEqual({ limit: 5 });

    hc.setComponentParams("c1", "OPQ_001", undefined);
    expect(hc.componentParamsFor("c1")).toEqual({});
    hc.request("c1", "OPQ_001", "P0");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[2].requests[0].params).toBeUndefined();
    vi.useRealTimers();
  });

  it("is dropped when the controller retargets to another dashboard", async () => {
    vi.useFakeTimers();
    const calls: HydrateRequest[] = [];
    const hc = new HydrationController(okTransport(calls), "dash1");

    hc.setComponentParams("c1", "OPQ_001", { limit: 5 });
    hc.retarget("dash2");
    hc.request("c1", "OPQ_001", "P0");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[0].requests[0].params).toBeUndefined();
    vi.useRealTimers();
  });
});

describe("HydrationController.seed (targeted refine update)", () => {
  const shape = (v: number) => ({ type: "metric" as const, value: v });

  it("seeds an idle handle straight to ready (no skeleton)", () => {
    const hc = new HydrationController(okTransport([]), "d");
    hc.seed({ OPQ_001: shape(1) });
    const s = hc.stateFor("OPQ_001").get();
    expect(s.status).toBe("ready");
    expect(s.status === "ready" && s.data).toEqual(shape(1));
  });

  it("SKIPS a handle whose data is unchanged (widget must not re-render)", () => {
    const hc = new HydrationController(okTransport([]), "d");
    hc.seed({ OPQ_001: shape(1) });
    const before = hc.stateFor("OPQ_001").get();
    hc.seed({ OPQ_001: shape(1) }); // same data
    // Reference-identical: no set happened, so no subscriber would fire.
    expect(hc.stateFor("OPQ_001").get()).toBe(before);
  });

  it("UPDATES a handle whose data changed", () => {
    const hc = new HydrationController(okTransport([]), "d");
    hc.seed({ OPQ_001: shape(1) });
    const before = hc.stateFor("OPQ_001").get();
    hc.seed({ OPQ_001: shape(2) });
    const after = hc.stateFor("OPQ_001").get();
    expect(after).not.toBe(before);
    expect(after.status === "ready" && after.data).toEqual(shape(2));
  });

  it("only touches the changed handle in a multi-widget seed", () => {
    const hc = new HydrationController(okTransport([]), "d");
    hc.seed({ OPQ_001: shape(1), OPQ_002: shape(9) });
    const a0 = hc.stateFor("OPQ_001").get();
    const b0 = hc.stateFor("OPQ_002").get();
    hc.seed({ OPQ_001: shape(1), OPQ_002: shape(10) }); // only OPQ_002 changed
    expect(hc.stateFor("OPQ_001").get()).toBe(a0); // untouched
    expect(hc.stateFor("OPQ_002").get()).not.toBe(b0); // updated
  });
});

describe("HydrationController.refresh (cross-surface silent re-fetch)", () => {
  const shape = (v: number) => ({ type: "metric" as const, value: v });
  // A transport that returns caller-chosen data per handle, and records calls.
  const dataTransport = (byHandle: Record<string, number>, calls: HydrateRequest[] = []) => ({
    calls,
    transport: async (req: HydrateRequest): Promise<HydrationResponse> => {
      calls.push(req);
      return {
        batchId: req.batchId,
        results: req.requests.map((r) => ({
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          status: "SUCCESS" as const,
          data: shape(byHandle[r.opaqueHandle] ?? 0),
        })),
      };
    },
  });

  const reqs = (...handles: string[]) =>
    handles.map((h) => ({ componentId: h, opaqueHandle: h, priority: "P1" as const }));

  it("re-fetches and updates a handle whose data changed on the server", async () => {
    const t = dataTransport({ OPQ_001: 2 });
    const hc = new HydrationController(t.transport, "d");
    hc.seed({ OPQ_001: shape(1) }); // currently showing 1
    await hc.refresh(reqs("OPQ_001"));
    const s = hc.stateFor("OPQ_001").get();
    expect(s.status === "ready" && s.data).toEqual(shape(2));
  });

  it("does NOT drop a handle to a skeleton — data stays ready throughout", async () => {
    let resolveFetch: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      resolveFetch = r;
    });
    const hc = new HydrationController(async (req: HydrateRequest): Promise<HydrationResponse> => {
      await gate;
      return {
        batchId: req.batchId,
        results: req.requests.map((r) => ({
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          status: "SUCCESS" as const,
          data: shape(2),
        })),
      };
    }, "d");
    hc.seed({ OPQ_001: shape(1) });
    const pending = hc.refresh(reqs("OPQ_001"));
    // Mid-flight: still ready with the OLD data (no idle/loading flash).
    expect(hc.stateFor("OPQ_001").get().status).toBe("ready");
    resolveFetch?.();
    await pending;
    expect(hc.stateFor("OPQ_001").get().status).toBe("ready");
  });

  it("SKIPS a handle whose data is unchanged (widget must not re-render)", async () => {
    const t = dataTransport({ OPQ_001: 1 });
    const hc = new HydrationController(t.transport, "d");
    hc.seed({ OPQ_001: shape(1) });
    const before = hc.stateFor("OPQ_001").get();
    await hc.refresh(reqs("OPQ_001")); // server returns the same value
    expect(hc.stateFor("OPQ_001").get()).toBe(before); // reference-identical: no set
  });

  it("only repaints the changed handle across a multi-widget refresh", async () => {
    const t = dataTransport({ OPQ_001: 1, OPQ_002: 10 });
    const hc = new HydrationController(t.transport, "d");
    hc.seed({ OPQ_001: shape(1), OPQ_002: shape(9) });
    const a0 = hc.stateFor("OPQ_001").get();
    const b0 = hc.stateFor("OPQ_002").get();
    await hc.refresh(reqs("OPQ_001", "OPQ_002"));
    expect(hc.stateFor("OPQ_001").get()).toBe(a0); // unchanged → untouched
    expect(hc.stateFor("OPQ_002").get()).not.toBe(b0); // changed → repainted
  });

  it("keeps stale data on a transient fetch failure (no error flash)", async () => {
    const hc = new HydrationController(async () => {
      throw new Error("network down");
    }, "d");
    hc.seed({ OPQ_001: shape(1) });
    const before = hc.stateFor("OPQ_001").get();
    await hc.refresh(reqs("OPQ_001"));
    expect(hc.stateFor("OPQ_001").get()).toBe(before); // still showing good data
  });

  it("does not surface an error over a handle that already has good data", async () => {
    const hc = new HydrationController(
      async (req: HydrateRequest): Promise<HydrationResponse> => ({
        batchId: req.batchId,
        results: req.requests.map((r) => ({
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          status: "ERROR" as const,
          error: "boom",
        })),
      }),
      "d"
    );
    hc.seed({ OPQ_001: shape(1) });
    await hc.refresh(reqs("OPQ_001"));
    expect(hc.stateFor("OPQ_001").get().status).toBe("ready"); // kept, not error
  });

  it("no-ops on an empty request list", async () => {
    const calls: HydrateRequest[] = [];
    const t = dataTransport({}, calls);
    const hc = new HydrationController(t.transport, "d");
    await hc.refresh([]);
    expect(calls).toHaveLength(0);
  });
});

describe("HydrationController EMPTY (the server's no-data answer)", () => {
  function scripted(statuses: ("SUCCESS" | "EMPTY")[]) {
    let n = 0;
    return async (req: HydrateRequest): Promise<HydrationResponse> => {
      const status = statuses[Math.min(n++, statuses.length - 1)];
      return {
        batchId: req.batchId,
        results: req.requests.map((r) => ({
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          status,
          ...(status === "SUCCESS" && { data: { type: "metric" as const, value: 1 } }),
        })),
      };
    };
  }

  it("draws EMPTY as an empty state, never an error, and replaces a prior ready (no stale value)", async () => {
    const hc = new HydrationController(scripted(["EMPTY"]), "dash1");
    hc.request("c", "OPQ_001", "P0");
    await vi.waitFor(() => expect(hc.stateFor("OPQ_001").get()).toEqual({ status: "empty" }));

    const again = new HydrationController(scripted(["SUCCESS", "EMPTY"]), "dash1");
    again.request("c", "OPQ_001", "P0");
    await vi.waitFor(() => expect(again.stateFor("OPQ_001").get().status).toBe("ready"));
    await again.refresh([{ componentId: "c", opaqueHandle: "OPQ_001", priority: "P0" }]);
    expect(again.stateFor("OPQ_001").get()).toEqual({ status: "empty" });
  });

  it("does not re-request an empty handle (it is an answer, like ready)", async () => {
    const calls: HydrateRequest[] = [];
    const inner = scripted(["EMPTY"]);
    const hc = new HydrationController(async (req) => {
      calls.push(req);
      return inner(req);
    }, "dash1");
    hc.request("c", "OPQ_001", "P0");
    await vi.waitFor(() => expect(hc.stateFor("OPQ_001").get().status).toBe("empty"));
    hc.request("c", "OPQ_001", "P0");
    expect(calls).toHaveLength(1);
  });
  it("re-requests an empty handle after setParams, setTimeRange or setComponentParams", async () => {
    for (const change of [
      (hc: HydrationController) => hc.setParams({ region: "EMEA" }),
      (hc: HydrationController) => hc.setTimeRange({ preset: "7d" }),
      (hc: HydrationController) => hc.setComponentParams("c", "OPQ_001", { region: "EMEA" }),
    ]) {
      const calls: HydrateRequest[] = [];
      const inner = scripted(["EMPTY"]);
      const hc = new HydrationController(async (req) => {
        calls.push(req);
        return inner(req);
      }, "dash1");
      hc.request("c", "OPQ_001", "P0");
      await vi.waitFor(() => expect(hc.stateFor("OPQ_001").get().status).toBe("empty"));
      change(hc);
      expect(hc.stateFor("OPQ_001").get().status).toBe("idle");
      hc.request("c", "OPQ_001", "P0");
      await vi.waitFor(() => expect(calls).toHaveLength(2));
    }
  });

  it("refresh keeps an answered empty over a transient error, as it keeps a ready value", async () => {
    let answer: "EMPTY" | "ERROR" = "EMPTY";
    const hc = new HydrationController(
      async (req) => ({
        batchId: req.batchId,
        results: req.requests.map((r) => ({
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          status: answer,
          ...(answer === "ERROR" && { error: "upstream down" }),
        })),
      }),
      "dash1"
    );
    hc.request("c", "OPQ_001", "P0");
    await vi.waitFor(() => expect(hc.stateFor("OPQ_001").get().status).toBe("empty"));
    answer = "ERROR";
    await hc.refresh([{ componentId: "c", opaqueHandle: "OPQ_001", priority: "P0" }]);
    expect(hc.stateFor("OPQ_001").get()).toEqual({ status: "empty" });
  });
});

describe("HydrationController — an ERROR keeps its public code", () => {
  it("carries errorCode into the error state, so a frame renders it through its catalogue", async () => {
    vi.useFakeTimers();
    const hc = new HydrationController(
      async (req) => ({
        batchId: req.batchId,
        results: req.requests.map((r) => ({
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          status: "ERROR" as const,
          errorCode: "schema-drift",
          error: "This widget's data is temporarily unavailable",
        })),
      }),
      "dash1"
    );
    hc.request("c1", "OPQ_001", "P0");
    await vi.advanceTimersByTimeAsync(5);
    expect(hc.stateFor("OPQ_001").get()).toEqual({
      status: "error",
      error: "This widget's data is temporarily unavailable",
      errorCode: "schema-drift",
    });
    vi.useRealTimers();
  });
});
