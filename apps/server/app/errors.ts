import { SuspendError, TypedFailure } from "@loomwork/core";
import { isControlPlaneError } from "@loomwork/ui-planner";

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
 * The checkpoint is ARCHIVED: a row from before the Experience model that was never converted and
 * was waived by an operator (6.3 D1b - there is no lazy conversion any more, and the boot guard
 * refuses to start on an unwaived one). It has no Blueprint, so no viewer can be served it: 410,
 * body `{ error, archived: true }` - never a 500, and never bytes of the legacy columns.
 */
export class ArchivedCheckpoint extends UserFacingError {
  readonly archived = true;
  constructor() {
    super("this dashboard version is archived", 410);
    this.name = "ArchivedCheckpoint";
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

/**
 * `rethrowIfSuspension` plus the control plane: a refusal by loom itself (capability or
 * delegation denied, quota, cancel/deadline, closed decide scope, egress, safety, tainted
 * content) is not a fault of the script or model call it interrupted. A `catch` that degrades
 * a SANDBOX failure into a per-component reshapeCrashed would turn it into a recorded
 * partial/failed plan; instead it must reach the flow, which fails with the real error and
 * re-decides on a re-run after the fix. Call this FIRST in any `catch` around a decider effect.
 */
export function rethrowIfControl(err: unknown): void {
  rethrowIfSuspension(err);
  if (isControlPlaneError(err)) throw err;
}

/** One-line description of an effect failure, typed channel or plain crash. */
export function describeEffectFailure(err: unknown): string {
  return err instanceof TypedFailure
    ? `${err.channel}: ${JSON.stringify(err.payload)}`
    : String(err);
}
