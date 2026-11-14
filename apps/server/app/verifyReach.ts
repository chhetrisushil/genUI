import { awaitChild, fanout$ } from "@loomwork/orchestration";
import { runAgentLoop } from "./agents/loop";
import { durableExecutor } from "./compose/executor";
import { foldAndRecord } from "./planner/composed";
import { COMPOSE_REACH, REFINE_REACH, REPAIR_REACH } from "./planner/reach";

// ── `checks.verify.reach` (loom L32/L36): what each ctx hand-off reaches ─────
// The compiler records every place a flow hands its `ctx` to code outside its own module; this
// map says what that code reaches, so `capability-compat` / `effect-class` / `replay-safety`
// check it against FLOW_GRANTS and the registry instead of reporting "unresolved". Keys are the
// callee TEXT as the flow writes it (tried first) or its leftmost identifier — module-blind.
//
// The map is a CLAIM about each callee; `verifyReach.test.ts` runs each one under `recordReach`
// and fails on an under-declaration, and fails on a flow call site with no key.

// There is deliberately no bare `planner` key (see planner/reach.ts) even though loom's warn hint
// for an unkeyed planner call suggests `verify.reach["planner"]`: key the exact call-site text.
export const VERIFY_REACH: Readonly<Record<string, unknown>> = {
  // The planner — one entry per (flow, entry point). See planner/reach.ts for why not one union.
  'planner("generate-dashboard").composeDashboard': COMPOSE_REACH,
  'planner("refine-dashboard").reviseDashboard': REFINE_REACH,
  reviseForDrift: REPAIR_REACH,

  // genUI-owned helpers: the declaration lives on the function, next to the code.
  foldAndRecord,
  durableExecutor,
  runAgentLoop,

  // LOOM 1P libraries that declare their own reach (loom L34, ADR 0086 amendment 2026-10-10). The
  // library carries the declaration on the function; the app still has to NAME the callee here for
  // verify to read it (loom does not discover declarations through imports).
  // fanout$ declares `stepArgs: [1]`: it runs the step it is handed, so verify reads that step off
  // the hand-off (mcpInvoke$ -> mcp.invoke, sandboxEval$ -> sandbox.eval).
  fanout$,
  // awaitChild declares an empty reach: it records a spawn intent and suspends; the child's effects
  // run in the child's own execution under the child's own grants (K12.4).
  awaitChild,
};
