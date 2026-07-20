import { describe, expect, it, vi } from "vitest";
import { HydrationProjection } from "./hydrationProjection.js";

describe("HydrationProjection (loom subscribeSelector-backed)", () => {
  it("round-trips per-handle state via get/set", () => {
    const p = new HydrationProjection("dash1");
    expect(p.get("A")).toEqual({ status: "idle" });
    p.set("A", { status: "ready", data: { type: "metric", value: 7 } });
    expect(p.get("A")).toEqual({ status: "ready", data: { type: "metric", value: 7 } });
  });

  it("fires a handle's subscriber only when THAT handle changes", () => {
    const p = new HydrationProjection("dash1");
    const onA = vi.fn();
    p.subscribe("A", onA);

    p.set("A", { status: "loading" });
    p.set("A", { status: "ready", data: { type: "metric", value: 1 } });
    expect(onA).toHaveBeenCalledTimes(2);
    expect(onA).toHaveBeenLastCalledWith({ status: "ready", data: { type: "metric", value: 1 } });
  });

  it("does NOT wake a handle's subscriber when a DIFFERENT handle changes (slice isolation)", () => {
    const p = new HydrationProjection("dash1");
    const onA = vi.fn();
    const onB = vi.fn();
    p.subscribe("A", onA);
    p.subscribe("B", onB);

    // Drive handle B only — A's subscriber must never fire.
    p.set("B", { status: "loading" });
    p.set("B", { status: "ready", data: { type: "metric", value: 2 } });

    expect(onB).toHaveBeenCalledTimes(2);
    expect(onA).not.toHaveBeenCalled();
  });

  it("is change-only and stops after unsubscribe", () => {
    const p = new HydrationProjection("dash1");
    const onA = vi.fn();
    const unsub = p.subscribe("A", onA);
    expect(onA).not.toHaveBeenCalled(); // no call on subscribe

    p.set("A", { status: "loading" });
    unsub();
    p.set("A", { status: "ready", data: { type: "metric", value: 3 } });
    expect(onA).toHaveBeenCalledTimes(1);
  });

  it("retarget drops prior state and subscribers", () => {
    const p = new HydrationProjection("dash1");
    const onA = vi.fn();
    p.subscribe("A", onA);
    p.set("A", { status: "ready", data: { type: "metric", value: 4 } });
    onA.mockClear();

    p.retarget("dash2");
    expect(p.get("A")).toEqual({ status: "idle" }); // fresh execution context
    p.set("A", { status: "loading" });
    expect(onA).not.toHaveBeenCalled(); // old subscription is gone
    expect(p.handles()).toEqual(["A"]); // now tracked under dash2
  });
});
