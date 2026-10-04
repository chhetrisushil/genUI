import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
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

  // LOOM 1P libraries that have not declared their own reach yet (loom L34). These two entries are
  // genUI's reading of how genUI CALLS them, not a claim on loom's behalf — each is pinned by a
  // test that runs the real library and by a scan of every call site.
  //
  // fanout$ over a step runs the step it is handed once per item. Every genUI call site hands
  // it `mcpInvoke$(…)` or `sandboxEval$(…)` (scanned in verifyReach.test.ts), so those are the
  // `ctx.parallel` tools it reaches HERE.
  fanout$: { run: [MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID] },
  // awaitChild(ctx, spec) = `ctx.decide` (a closure with no scope call: it only records the spawn
  // intent) + `ctx.suspend`. It runs no tool in THIS execution; the child's effects run in the
  // child's own execution under the child's own grants (K12.4).
  awaitChild: { run: [], transient: [] },
};
