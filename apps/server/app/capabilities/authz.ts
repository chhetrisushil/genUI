import { randomBytes } from "node:crypto";
import { DelegationAuthorizer, GrantTable } from "@loomwork/effect-runtime";
import type { CapabilityAuthorizer } from "@loomwork/effect-runtime";
import { FLOW_GRANTS } from "./grants";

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

/**
 * The delegation secret. Production (NODE_ENV=production) REFUSES to start without a
 * configured GENUI_DELEGATION_SECRET (>= 16 chars), same shape as `resolveAuthSecret`.
 *
 * Why it is load-bearing: a capability child is a durable execution that can outlive a
 * restart. The kernel never logs its delegation token; on resume/recovery loom's
 * `orchestrationPrincipalCodec` re-mints it from a ref the log DOES hold, and that ref is
 * MACed under a key derived from THIS secret (loom R3k / ADR 0111). A per-boot secret
 * cannot verify the ref the previous boot wrote, so the recovered child's principal is
 * unrestorable and every effect it attempts is denied: fail-closed, but the work is lost.
 * Across a fleet, the minting replica and the running one must agree for the same reason.
 * Dev falls back to an ephemeral per-boot secret and warns once. Exported for tests.
 */
export function resolveDelegationSecret(
  env: NodeJS.ProcessEnv,
  warn: (msg: string) => void = console.warn
): string {
  const fromEnv = env.GENUI_DELEGATION_SECRET;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  if (env.NODE_ENV === "production") {
    throw new Error(
      "[authz] GENUI_DELEGATION_SECRET is required in production (>= 16 chars): a capability " +
        "child that outlives a restart restores its delegated grants from a ref MACed under it."
    );
  }
  warn(
    "[authz] GENUI_DELEGATION_SECRET not set (or too short) — using an ephemeral per-boot " +
      "secret; a capability child that outlives a restart loses its grants. Set it in production."
  );
  return randomBytes(32).toString("hex");
}

export const DELEGATION_SECRET = resolveDelegationSecret(process.env);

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
    super(grants);
    this.delegating = new DelegationAuthorizer({
      secret,
      base: new GrantTable(grants),
    });
  }

  override authorize(req: Parameters<CapabilityAuthorizer["authorize"]>[0]) {
    return this.delegating.authorize(req);
  }
}

export function capabilityAuthorizer(): CapabilityAuthorizer {
  return new GenuiCapabilityAuthorizer(FLOW_GRANTS, DELEGATION_SECRET);
}
