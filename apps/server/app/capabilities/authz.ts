import { randomBytes } from "node:crypto";
import { DelegationAuthorizer, GrantTable } from "@loom/effect-runtime";
import type { CapabilityAuthorizer } from "@loom/effect-runtime";
import { FLOW_GRANTS, GRANT_SET, TRANSIENT_PRINCIPAL } from "./grants";

// ── K2 + K12.4 — the protection ring, and delegation on top of it ────────────
// Two layers, one authorizer:
//
//   GrantTable          the CEILING. flowId → effects, from grants.ts. Consulted
//                       for every effect, delegated or not.
//   DelegationAuthorizer the ATTENUATION. A capability child spawned by
//                       `awaitChild({ grants })` carries a signed token naming the
//                       subset its parent conferred; an effect is admitted only in
//                       the INTERSECTION of that subset and the ceiling above.
//
// A call with no delegation — every top-level flow, and the transient read path —
// falls through to the ceiling alone, which is the behaviour genUI needs for the
// paths that were never delegated to begin with.

export const DELEGATION_SECRET = (() => {
  const fromEnv = process.env.GENUI_DELEGATION_SECRET;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  // Dev fallback, same shape as http/auth.ts. A delegation is minted when a child
  // starts and verified while it runs, so an ephemeral secret is coherent within
  // one process — but a child that OUTLIVES a restart (these are durable
  // executions, so that is normal, not exotic) would present a token minted under
  // the old secret. loom re-derives the mint on recovery, so this stays correct;
  // set the env var in production anyway, and across a fleet, where two replicas
  // must agree.
  console.warn(
    "[authz] GENUI_DELEGATION_SECRET not set (or too short) — using an ephemeral " +
      "per-boot secret. Set GENUI_DELEGATION_SECRET in production."
  );
  return randomBytes(32).toString("hex");
})();

/**
 * Whose grants a request spends. A flow is the unit of authority (`workflowId`), with ONE
 * exception: a planner's calls run inside a `ctx.decide` on loom's transient seam, which stamps
 * `workflowId: "transient"` whatever flow is deciding. They name their flow in the principal
 * chain (`GRANT_SET`, set by `planner/instance.ts`) and spend THAT flow's row. Honoured only on the
 * transient seam, so a durable flow's own steps can never borrow another flow's row, and a
 * transient call that names nothing (hydration) keeps the read path's two effects. An unknown
 * name resolves to a row nobody holds, so it is refused like any unlisted principal.
 *
 * KNOWN LIMITATION — delegation is not applied to planner calls. A planner's transient calls carry
 * `GRANT_SET` but no actor and no delegation token (the transient seam attributes no decider), so
 * `DelegationAuthorizer` falls through to the flow's FULL row. Today that is exact, because the
 * delegated grants equal `FLOW_GRANTS`; a NARROWER conferred set would be bypassed by a planner
 * call. Pinned by a test in authz.test.ts. Not worked around here: the fix is a loom feature,
 * decider-attributed transient invocation (follow-up filed separately).
 */
function principalOf(req: {
  workflowId: string;
  principal?: { [key: string]: unknown };
}): string {
  if (req.workflowId !== TRANSIENT_PRINCIPAL) return req.workflowId;
  const named = req.principal?.[GRANT_SET];
  return typeof named === "string" && named !== TRANSIENT_PRINCIPAL ? named : req.workflowId;
}

/**
 * The app's capability authorizer: delegation-aware at runtime, and INSPECTABLE
 * as a grant table at build time.
 *
 * `GrantTable`'s default principal is `req.workflowId`, which is the grain
 * `FLOW_GRANTS` is keyed by — including loom's own `"transient"` workflowId for
 * the ambient (non-durable) hydrate seam.
 *
 * WHY IT EXTENDS `GrantTable` RATHER THAN WRAPPING ONE. loom's verify adapter
 * reads the grant table via `authorizer instanceof GrantTable ? authorizer.view()`,
 * and treats anything else as opaque — so `capability-compat`, the rule that
 * checks every effect a flow reaches against its grants, was SKIPPED entirely for
 * genUI. A plain `DelegationAuthorizer` is not a `GrantTable`, and that was the
 * second reason the verify tier was inert (the first being `steps: []`).
 *
 * Exposing the CEILING to a static checker is the correct projection, not a
 * convenient one: delegation only ever narrows, and it narrows per execution, so
 * the ceiling is the only thing a build-time rule could meaningfully check.
 *
 * The delegating authorizer's `base` is a SEPARATE `GrantTable` over the same
 * rows, not `this` — `authorize` below is the delegating one, so passing `this`
 * would recurse.
 */
class GenuiCapabilityAuthorizer extends GrantTable {
  private readonly delegating: DelegationAuthorizer;

  constructor(grants: Record<string, readonly string[]>, secret: string) {
    super(grants, { principal: principalOf });
    this.delegating = new DelegationAuthorizer({
      secret,
      base: new GrantTable(grants, { principal: principalOf }),
    });
  }

  override authorize(req: Parameters<CapabilityAuthorizer["authorize"]>[0]) {
    return this.delegating.authorize(req);
  }
}

export function capabilityAuthorizer(): CapabilityAuthorizer {
  return new GenuiCapabilityAuthorizer(FLOW_GRANTS, DELEGATION_SECRET);
}
