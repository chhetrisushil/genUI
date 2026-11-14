import { Operation } from "@loomwork/ui-core";
import { UserFacingError } from "../errors";

/** The refusal a legacy layout op gets: the message is an English catalogue key, translated at the route.
 * The throw below spells the same literal inline: the i18n extractor only reads literals at a
 * `new UserFacingError("...")` site (wireOperations.test.ts pins the two together). */
export const LEGACY_OPS_REFUSED =
  "legacy layout ops are no longer accepted - send loom-ui Operations";

/**
 * A wire body's `ops` as loom-ui `Operation`s, or a refusal. Since 6.3 D1b `PATCH /layout` takes
 * `Operation[]` ONLY: the old `{ op: "move" | "resize" | "configure" | "remove", componentId, ... }`
 * spelling has no fold behind it any more, so it is refused outright - 422 - rather than mapped
 * (a mapped op would also skip the display-key admission an `Operation` gets). Anything else that
 * does not parse as an `Operation` is the client's 400. Nothing is written for either.
 */
export function parseWireOperations(raw: readonly unknown[]): Operation[] {
  const out: Operation[] = [];
  for (const o of raw) {
    if (o === null || typeof o !== "object" || Array.isArray(o))
      throw new UserFacingError("invalid layout ops", 400);
    const rec = o as Record<string, unknown>;
    if (typeof rec.op === "string" && !("type" in rec))
      throw new UserFacingError(
        "legacy layout ops are no longer accepted - send loom-ui Operations",
        422
      );
    const parsed = Operation.safeParse(o);
    if (!parsed.success) throw new UserFacingError("invalid layout ops", 400);
    out.push(parsed.data);
  }
  return out;
}
