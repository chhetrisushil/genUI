import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loomwork/plugin-sandbox";
import { declarePlannerReach } from "@loomwork/ui-planner";
import { LLM_GENERATE, LLM_REFINE, LLM_REPAIR } from "../llm/effects";

// ── The planner's declared reach (loom L32 / loom-ui G23) ────────────────────
// A flow that calls the planner factory's `composeDashboard(input, ctx)` hands its ctx to a planner whose
// decider calls tools through the decide scope (`transientModel` → one llm.* effect;
// `transientExecutor` → mcp.invoke / sandbox.eval). None of it is in the flow's own source, so
// without a declaration `@loomwork/verify` can only say "unresolved".
//
// ONE DECLARATION PER CALL SHAPE, NOT ONE UNION ON THE FACTORY. The factory `planner(flowId)` is
// shared, but its three entry points spend three DIFFERENT model effects, and K2 grants one model
// effect per flow (grants.ts). A union on the factory would make `generate-dashboard` "reach"
// llm.refine and llm.repair, and capability-compat would demand grants that flow must not hold —
// an over-declaration that pushes the fix toward WIDENING the ring. So `verify.reach` keys the
// exact callee text of each call site (the compiler records `planner(<flow>)` plus the method,
// and the app's key is tried before the bare `planner`), and each key maps
// here. There is deliberately NO bare `planner` key: a new, unlisted planner call stays an
// unresolved warn naming it, rather than silently inheriting a guess.
//
// HOW TO KEY A NEW CALL SITE: loom's unresolved-warn hint for an unkeyed planner call says
// `add verify.reach["planner"]`. Do NOT do that here — a bare `planner` key would silently cover
// every entry point and flow. Key the EXACT call-site text the compiler reports (the escape's
// `callee`, i.e. the factory call plus the method name) in verifyReach.ts, and declare it with
// one of the constants below (or a new one).
//
// Every list is an UPPER BOUND (a tool never called is allowed); only an under-declaration is a
// finding, and `verifyReach.test.ts` records the real planner against each one.

const TOOLS = [MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID];

/** `composeDashboard`: one llm.generate decision; samples tools and proves scripts. */
export const COMPOSE_REACH = declarePlannerReach({}, { transient: [LLM_GENERATE, ...TOOLS] });

/**
 * `reviseDashboard` as a plain refine (the user's instruction): llm.refine. The same method
 * takes a repair path when its context carries `drift` — that is `reviseForDrift`'s, below, and
 * a flow that passes drift to `reviseDashboard` directly must be keyed with `REPAIR_REACH`.
 */
export const REFINE_REACH = declarePlannerReach({}, { transient: [LLM_REFINE, ...TOOLS] });

/** `reviseForDrift` over `driftReviser(…)`: `reviseDashboard` on its drift path — llm.repair. */
export const REPAIR_REACH = declarePlannerReach({}, { transient: [LLM_REPAIR, ...TOOLS] });
