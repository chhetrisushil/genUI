import type { TransientInvoker } from "@loomwork/ui-hydration";
import { type DriftReviser, scopeInvoker } from "@loomwork/ui-planner";
import { activeModelLabel, scripts } from "../wiring";
import { type DashboardRevision, GenuiPlanner } from "./genuiPlanner";
import { transientModel } from "./model";

// The process's planner. Its own module, not part of `wiring.ts`: `genuiPlanner.ts` imports
// `formatToolDocs` from `wiring.ts`, so a singleton there would be an import cycle, and
// `effectRuntime` is only set inside `config.ts`'s `defineConfig` (pre-flight P30).
//
// This module does NOT import `config.ts` (the plan's sketch did): `config.ts` runs
// `defineConfig` — Postgres migrations — at import, so a flow that imported it would need a
// database in every unit test. `config.ts` hands the runtime over instead (`bindPlannerRuntime`).

let bound = false;
let override: GenuiPlanner | undefined;
let shared: GenuiPlanner | undefined;

/**
 * Called once from `config.ts`'s `registerEffects`. The planner's calls no longer go through the
 * runtime handed over here: they go through the DECIDER'S SCOPE (loom L30), so they run as the
 * deciding execution. The binding survives only as the boot-order guard `planner()` enforces.
 */
export function bindPlannerRuntime(_fx: TransientInvoker): void {
  bound = true;
  shared = undefined;
}

/**
 * The planner a flow runs. Every model call, tool sample and sandbox proof is made through the
 * `ctx.decide` scope (`scopeInvoker`), so it is authorised, delegated and metered as the flow that
 * asked: no principal is stamped here, and the scope is the only identity.
 *
 * `_flowId` names the flow that owns the call site. It has no runtime effect (the scope carries
 * the real workflowId); it is the static anchor `capabilities/grants.test.ts` derives each flow's
 * reach and ownership from.
 */
export function planner(_flowId: string): GenuiPlanner {
  if (override !== undefined) return override;
  if (!bound) throw new Error("planner() called before the effect runtime was configured");
  shared ??= new GenuiPlanner({
    // PER DECIDER: a wrapper built over one scope is never shared with another execution.
    model: (scope) => transientModel(scopeInvoker(scope)),
    invoker: (scope) => scopeInvoker(scope),
    scripts,
    modelId: activeModelLabel(),
  });
  return shared;
}

/** Test seam: serve `p` from `planner()` (undefined restores). Flow unit tests run their own EffectRuntime, not the app's. */
export function setPlannerForTests(p: GenuiPlanner | undefined): void {
  override = p;
}

/**
 * `reviseForDrift`'s reviser over the planner. It resolves to genUI's own revision (the scripts
 * and fields the repair introduced), not the narrowed `PlanResult` that `Planner.revise`
 * returns — loom-ui G10.
 */
export function driftReviser(flowId: string): DriftReviser<DashboardRevision> {
  return { revise: (input, ctx) => planner(flowId).reviseDashboard(input, ctx) };
}
