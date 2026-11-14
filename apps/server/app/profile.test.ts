import type { WriteProfile } from "@loomwork/event-runtime";
import type { EffectProfile } from "@loomwork/middleware";
import { describe, expect, it } from "vitest";
import { verdictFor } from "./profile";

// The point of the profiler is the DECISION it supports (ADR 0065 gate 1): batching or
// partitioning the event log can only pay if durable writes dominate. Getting that call
// backwards would send someone off wrapping stores for no gain, so the rule is tested
// directly rather than inferred from a running server.

const effects = (over: Partial<EffectProfile> = {}): EffectProfile => ({
  calls: 10,
  totalEffectMs: 1_000,
  maxEffectMs: 400,
  peakConcurrentEffects: 4,
  byTool: {},
  ...over,
});

const writes = (over: Partial<WriteProfile> = {}): WriteProfile => ({
  envelopes: 40,
  roundTrips: 40,
  totalWriteMs: 20,
  maxWriteMs: 3,
  peakConcurrentWrites: 2,
  spanMs: 900,
  envelopesPerSec: 44,
  ...over,
});

describe("verdictFor — the ADR 0065 gate-1 call", () => {
  it("calls it for effects when they dominate, and says not to reach for batching", () => {
    const v = verdictFor(effects(), writes()); // 1000ms effects vs 20ms writes
    expect(v.bound).toBe("effects");
    expect(v.ratio).toBeCloseTo(50, 5);
    expect(v.summary).toMatch(/would not help/);
  });

  it("calls it for writes when they dominate, and names the decorator to try", () => {
    const v = verdictFor(effects({ totalEffectMs: 50 }), writes({ totalWriteMs: 500 }));
    expect(v.bound).toBe("writes");
    expect(v.summary).toMatch(/CoalescingEventStore/);
    expect(v.summary).toMatch(/10\.0× effect time/);
  });

  it("refuses to divide by a zero write total instead of reporting Infinity", () => {
    // Reachable in practice: at genUI's volume a fast loopback store can round to 0ms.
    const v = verdictFor(effects(), writes({ totalWriteMs: 0 }));
    expect(v.bound).toBe("effects");
    expect(v.ratio).toBeNull();
    expect(v.summary).toMatch(/too fast to measure/);
    expect(v.summary).not.toMatch(/Infinity|NaN/);
  });

  it("withholds a verdict until BOTH sides have samples", () => {
    // A ratio computed off zero writes is not a small number, it is no number — saying
    // "effects dominate" from an idle server would be a fabricated finding.
    expect(verdictFor(effects({ calls: 0 }), writes()).bound).toBe("insufficient-data");
    expect(verdictFor(effects(), writes({ envelopes: 0 })).bound).toBe("insufficient-data");
    expect(verdictFor(effects({ calls: 0 }), writes()).ratio).toBeNull();
  });

  it("does not flip the call on an exact tie", () => {
    // Equal totals mean writes are not the constraint; the tie must not read as "writes".
    const v = verdictFor(effects({ totalEffectMs: 100 }), writes({ totalWriteMs: 100 }));
    expect(v.bound).toBe("effects");
  });
});
