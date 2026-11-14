import type { WriteProfile } from "@loomwork/event-runtime";
import type { ProfilingEventStore } from "@loomwork/event-runtime";
import { effectTimingMiddleware } from "@loomwork/middleware";
import type { EffectProfile } from "@loomwork/middleware";
import { env } from "./store/db";

// ── Where does the time actually go? ─────────────────────────────────────────
//
// Loom's ADR 0065 gate 1 asks a question that is easy to answer wrongly from
// intuition: is a workload bound by DURABLE WRITE throughput, or by EFFECT latency?
// It matters because the two have completely different remedies — batching and
// partitioning the event log can only help if writes dominate, and loom ships both as
// decorators that are cheap to reach for and wrong to reach for blindly.
//
// The gate requires the question be settled by measurement. This module is genUI's
// answer to it: `effectTimingMiddleware` times every effect, `ProfilingEventStore`
// times every append, and `profileReport` puts the two totals side by side with the
// verdict spelled out rather than left to the reader.
//
// We expect "effect-dominated" by a wide margin — a genUI generation is several live
// Gemini round-trips against ~20 durable events. The point is to have measured it, and
// to notice if that ever stops being true.
//
// ON by default: the cost is a pair of `Date.now()` calls and some counters per
// effect/append, which is nothing next to an LLM call, and a profiler that is off is a
// profiler nobody reads. GENUI_PROFILE=0 removes both wrappers entirely — not just the
// reporting, the instrumentation.

export const PROFILE_ENABLED = env("GENUI_PROFILE", "1") !== "0";

/** Effect-side timer. Its `.middleware` goes in the effect middleware chain. */
export const effectProfiler = effectTimingMiddleware();

// Set by config.ts once it has wrapped the event store — the store is built there, so
// this is the same late-binding pattern `effectRuntime` uses.
let writeStore: ProfilingEventStore | undefined;

export function bindWriteProfiler(store: ProfilingEventStore): void {
  writeStore = store;
}

export interface ProfileReport {
  enabled: boolean;
  /** Effect timings, or null when profiling is off. */
  effects: EffectProfile | null;
  /** Durable-write timings, or null when profiling is off. */
  writes: WriteProfile | null;
  /**
   * Which side dominates, and by how much — the ADR 0065 gate-1 answer in one line.
   * `ratio` is effect-ms per write-ms; "insufficient-data" until both have samples,
   * because a ratio computed off zero writes says nothing.
   */
  verdict: {
    bound: "effects" | "writes" | "insufficient-data";
    ratio: number | null;
    summary: string;
  };
}

/**
 * The gate-1 call, as a pure function of the two profiles — so the decision rule can be
 * tested without standing up a runtime, which is the only way it gets tested at all.
 */
export function verdictFor(effects: EffectProfile, writes: WriteProfile): ProfileReport["verdict"] {
  if (effects.calls === 0 || writes.envelopes === 0) {
    return {
      bound: "insufficient-data",
      ratio: null,
      summary: `not enough traffic yet (${effects.calls} effects, ${writes.envelopes} envelopes) — exercise the app first`,
    };
  }
  // Guard the divide: a fast store can legitimately total 0ms at low volume, and
  // Infinity is a worse answer than "effects, overwhelmingly".
  const ratio = writes.totalWriteMs > 0 ? effects.totalEffectMs / writes.totalWriteMs : null;
  if (effects.totalEffectMs >= writes.totalWriteMs) {
    return {
      bound: "effects",
      ratio,
      summary: `effect latency dominates${
        ratio === null ? " (writes too fast to measure)" : ` by ${ratio.toFixed(1)}×`
      } — batching or partitioning the event log would not help; look at effect concurrency and provider latency`,
    };
  }
  return {
    bound: "writes",
    ratio,
    summary: `durable writes dominate (${(1 / (ratio ?? 1)).toFixed(
      1
    )}× effect time) — CoalescingEventStore (ADR 0074 D2) is the first thing to try, then re-measure`,
  };
}

export function profileReport(): ProfileReport {
  if (!PROFILE_ENABLED || writeStore === undefined) {
    return {
      enabled: false,
      effects: null,
      writes: null,
      verdict: {
        bound: "insufficient-data",
        ratio: null,
        summary: "profiling is disabled (GENUI_PROFILE=0)",
      },
    };
  }
  const effects = effectProfiler.profile();
  const writes = writeStore.writeProfile();
  return { enabled: true, effects, writes, verdict: verdictFor(effects, writes) };
}

export function resetProfile(): void {
  effectProfiler.reset();
  writeStore?.resetProfile();
}
