import type { TransientInvoker } from "@loom-ui/hydration";
import type { DriftReviser } from "@loom-ui/planner";
import { GRANT_SET } from "../capabilities/grants";
import { activeModelLabel, scripts } from "../wiring";
import { type DashboardRevision, GenuiPlanner } from "./genuiPlanner";
import { transientModel } from "./model";

// The process's planners. Their own module, not part of `wiring.ts`: `genuiPlanner.ts` imports
// `formatToolDocs` from `wiring.ts`, so a singleton there would be an import cycle, and
// `effectRuntime` is only set inside `config.ts`'s `defineConfig` (pre-flight P30).
//
// This module does NOT import `config.ts` (the plan's sketch did): `config.ts` runs
// `defineConfig` — Postgres migrations — at import, so a flow that imported it would need a
// database in every unit test. `config.ts` hands the runtime over instead (`bindPlannerRuntime`).

let runtime: TransientInvoker | undefined;
let override: GenuiPlanner | undefined;
const planners = new Map<string, GenuiPlanner>();

/** Called once from `config.ts`'s `registerEffects`, with the app's EffectRuntime. */
export function bindPlannerRuntime(fx: TransientInvoker): void {
  runtime = fx;
  planners.clear();
}

/** `fx`, with every transient call attributed to `flowId`'s grants (never to the read path's). */
function attributedTo(fx: TransientInvoker, flowId: string): TransientInvoker {
  return {
    invokeTransient: (toolId, input, opts) =>
      fx.invokeTransient(toolId, input, {
        ...opts,
        principal: { ...opts?.principal, [GRANT_SET]: flowId },
      }),
  };
}

/**
 * The planner a flow runs: built on first use (after boot — `effectRuntime` is set inside
 * defineConfig), over an invoker that spends `flowId`'s grants.
 */
export function planner(flowId: string): GenuiPlanner {
  if (override !== undefined) return override;
  let p = planners.get(flowId);
  if (p === undefined) {
    if (runtime === undefined)
      throw new Error("planner() called before the effect runtime was configured");
    const invoker = attributedTo(runtime, flowId);
    p = new GenuiPlanner({
      model: transientModel(invoker),
      invoker,
      scripts,
      modelId: activeModelLabel(),
    });
    planners.set(flowId, p);
  }
  return p;
}

/** Test seam: serve `p` from `planner()` (undefined restores). Flow unit tests run their own EffectRuntime, not the app's. */
export function setPlannerForTests(p: GenuiPlanner | undefined): void {
  override = p;
}

/**
 * `reviseForDrift`'s reviser over `flowId`'s planner. It resolves to genUI's own revision (the
 * scripts and fields the repair introduced), not the narrowed `PlanResult` that `Planner.revise`
 * returns — loom-ui G10.
 */
export function driftReviser(flowId: string): DriftReviser<DashboardRevision> {
  return { revise: (input, ctx) => planner(flowId).reviseDashboard(input, ctx) };
}
