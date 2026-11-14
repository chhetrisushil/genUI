import { SuspendError, TypedFailure } from "@loomwork/core";
import { describe, expect, it } from "vitest";
import { describeEffectFailure, rethrowIfSuspension } from "./errors";

// The handlers around `ctx.run` / `fanout$` in a durable flow have to be broad enough
// to turn a crashed LLM-authored script into ONE widget's problem, and narrow enough
// to let loom's suspension signal through. These pin both edges of that.

describe("rethrowIfSuspension", () => {
  it("re-throws loom's suspension signal", () => {
    // `ctx.run` throws this to PARK an execution — most surprisingly when a prior
    // attempt's effect is in doubt after a crash. Swallowing it would let the run
    // continue with `undefined` where the runtime meant to stop and wait.
    const suspend = new SuspendError({ on: "EFFECT_INDOUBT_RESOLVED", correlationKey: "s1" });
    expect(() => rethrowIfSuspension(suspend)).toThrow(SuspendError);
  });

  it("lets an ordinary crash pass so the caller can degrade it", () => {
    // A ReferenceError from a bad reshape script: the case the old guard re-threw,
    // taking the whole execution down.
    expect(() => rethrowIfSuspension(new ReferenceError("nope is not defined"))).not.toThrow();
  });

  it("lets a declared TYPED failure pass too", () => {
    expect(() =>
      rethrowIfSuspension(new TypedFailure("limitExceeded", { kind: "cpu" }))
    ).not.toThrow();
  });

  it("does not choke on a non-Error throw", () => {
    // JS lets anything be thrown, and a `catch` in a flow will see it.
    expect(() => rethrowIfSuspension("just a string")).not.toThrow();
    expect(() => rethrowIfSuspension(undefined)).not.toThrow();
  });
});

describe("describeEffectFailure", () => {
  it("names the channel and payload of a typed failure", () => {
    const described = describeEffectFailure(new TypedFailure("shapeMismatch", { expected: "a" }));
    expect(described).toContain("shapeMismatch");
    expect(described).toContain("expected");
  });

  it("stringifies an ordinary crash", () => {
    expect(describeEffectFailure(new ReferenceError("nope is not defined"))).toContain("nope");
  });
});
