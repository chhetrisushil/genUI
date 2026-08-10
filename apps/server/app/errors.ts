import { SuspendError, TypedFailure } from "@loom/core";

// Errors that are safe to surface to the client verbatim (with their HTTP
// status). Everything else is logged server-side and returned as a generic 500.
// Kept in its own module so the store layer can throw it without importing the
// services layer (which would create an import cycle).
export class UserFacingError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
    this.name = "UserFacingError";
  }
}

/**
 * Re-throw loom's suspension signal. Call this FIRST in any `catch` around
 * `ctx.run` / `fanout$` inside a durable flow.
 *
 * `SuspendError` is control flow, not failure: the runtime throws it to PARK an
 * execution — most surprisingly from `ctx.run` itself, when a prior attempt's effect
 * is IN DOUBT after a crash and an operator has to resolve whether it took place
 * (`EFFECT_INDOUBT_RESOLVED`). A `catch` broad enough to turn an ordinary script bug
 * into a per-node error is also broad enough to eat that, and the execution would
 * then carry on with `undefined` where the runtime meant to suspend and wait.
 *
 * So the rule for these handlers is not "catch typed failures" — which drops real
 * bugs on the floor of the whole execution — nor "catch everything", but "catch
 * everything except the signal that is not an error at all".
 */
export function rethrowIfSuspension(err: unknown): void {
  if (err instanceof SuspendError) throw err;
}

/** One-line description of an effect failure, typed channel or plain crash. */
export function describeEffectFailure(err: unknown): string {
  return err instanceof TypedFailure
    ? `${err.channel}: ${JSON.stringify(err.payload)}`
    : String(err);
}
