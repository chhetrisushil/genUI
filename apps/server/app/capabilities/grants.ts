import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import { AGENT_EFFECT_IDS } from "../agents/ids";
import { SCAN_TOOLS_STEP_ID } from "../flows/tool-watch/ids";
import {
  LLM_GENERATE,
  LLM_INGEST,
  LLM_REFINE,
  LLM_REFINE_BP,
  LLM_REPAIR,
  LLM_RESHAPE,
} from "../llm/effects";

// ── K2 — the grant table, derived rather than guessed ────────────────────────
// genUI ran with NO CapabilityAuthorizer: every registered effect was reachable
// from every flow, and `awaitChild` started capability children with no principal
// at all, so K12.4's DelegatedGrant had nothing to check. This is the table that
// gives both of them something to enforce.
//
// The unit of authority is the FLOW (loom's `GrantTable` default principal is
// `req.workflowId`), which is the right grain here: a flow is what a capability
// resolves to, and what `awaitChild` spawns.
//
// HOW THIS LIST WAS PRODUCED — and why it is not a guess. Grepping for effect
// ids does not work: every genUI flow reaches its effects through a step FACTORY
// (`llmStep$(id, toolId)`, `mcpInvoke$(id)`, …) invoked via `ctx.run`, so the
// call sites are invisible to both grep and loom's declared-`steps` analysis.
//
// ADR 0086's runner-body reach analysis (`pnpm loom:analyze`) reads the runner
// SOURCE REGION and was the starting point — but it is a LOWER bound for how
// genUI is built, and trusting it as complete broke the app on first boot. Two
// call paths it cannot see, both caught by running the prober against a live
// server rather than by the 326 green tests:
//
//   • `generate-dashboard` reaches `mcp.invoke`/`sandbox.eval` through
//     `compose/validatePlan.ts`, a shared helper the runner CALLS. A `ctx.run`
//     inside a callee is outside the runner body, so it is not in the region.
//   • `tool-watch` reaches `scan-tools`. Loom resolves a step's effect as
//     `toolId ?? id`, so a `handler$` step with no toolId is still gated — under
//     its own id, which no factory call site mentions.
//
// So the table is derived from a TRANSITIVE IMPORT CLOSURE instead, computed in
// `grants.test.ts`: from each flow module, follow relative imports and collect
// every step-factory call and `step$` id found along the way. Traversal stops at
// another flow's module — `run-workflow` imports the capability registry, which
// imports all five capability flows, but those effects run in the CHILD's own
// execution under its own workflowId, so they are not this flow's authority.
//
// That closure over-approximates (a module may be imported for one export while
// containing an unrelated factory call), which is the correct direction to err:
// the ceiling stays sound, and the delegated subset below is what actually
// confines a child. The test asserts this table EQUALS the closure, so a new
// `ctx.run` anywhere in a flow's reachable source fails the build.

// WHY THIS DERIVATION STAYS now that `checks.verify.reach` exists (verifyReach.ts): loom's
// capability-compat checks that what a flow reaches is GRANTED (needed ⊆ granted) — including the
// planner's declared tools. It cannot see an EXCESS grant, a step factory with a template id
// (still "unresolved"), or a planner call that is not keyed. This table is asserted EQUAL to the
// closure, and `grants.test.ts` cross-checks the planner half against the verify declarations, so
// each side is the other's negative control.

// A NOTE ON `checks.verify.effectClasses` (ADR 0084), which would be the natural
// static companion to this table: it is a NO-OP for genUI and is deliberately not
// wired. loom builds a flow's effect list from `FlowDefinition.steps`, and eleven
// of our twelve flows declare `steps: []` because they dispatch through `ctx.run`
// with step factories. Declaring an effect-class vocabulary would therefore make
// `effect-class` report clean over flows it never examined — the vacuous-pass
// shape, and worse than leaving it off, because it would read as coverage. The
// import-closure check in grants.test.ts is what actually covers this ground.

/**
 * The principal loom stamps on `EffectRuntime.invokeTransient` — genUI's read
 * path (hydration outside a durable execution, ADR 0066). It is not a flow, so it
 * cannot appear in the manifest; it is granted here explicitly because the
 * authorizer gates the ambient seam exactly as it gates the journaled one.
 */
export const TRANSIENT_PRINCIPAL = "transient";

/**
 * flowId → the effect ids that flow may invoke. A flow absent from this table is
 * denied every effect, so every flow appears, including the three that reach none.
 */
export const FLOW_GRANTS: Record<string, readonly string[]> = {
  // Capability flows — the four `awaitChild` spawns, and the only entries also
  // conferred on a child as a delegated subset.
  "generate-dashboard": [LLM_GENERATE, MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID],
  "refine-dashboard": [LLM_REFINE, MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID],
  "remap-component": [LLM_RESHAPE, MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID],
  "repair-manifest": [LLM_REPAIR, SANDBOX_TOOL_ID],
  // The planner's repair: the model call, its sample/proof calls and the script proofs run
  // transiently inside one ctx.decide, AS this flow (loom L30: the decide scope carries the real
  // workflowId), so THIS row applies — not as journaled steps.
  "repair-experience": [LLM_REPAIR, MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID],

  // The spine: dispatches tool steps directly, and runs the ReAct loop in its own
  // runner body (ADR 0087) — so the model call and every agent tool are ITS
  // effects now. That row growth is not new authority: under the old `agent.run`
  // effect these ran on a private EffectRuntime built per request, outside K2,
  // metering and retry entirely. Making them visible is the point.
  //
  // It still holds NEITHER llm.* nor sandbox.eval — those belong to the capability
  // children it spawns, each confined to its own row by the delegated token.
  "run-workflow": [MCP_INVOKE_TOOL_ID, ...AGENT_EFFECT_IDS],

  // Authoring / hydration.
  "hydrate-blueprint": [MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID],
  "ingest-blueprint": [LLM_INGEST],
  "refine-blueprint": [LLM_REFINE_BP],

  // The scheduled tool-drift scan. Its one step is a `handler$` with no toolId,
  // so the ring gates it under the step id.
  "tool-watch": [SCAN_TOOLS_STEP_ID],

  // Pure computation — no `ctx.run` anywhere in their import closure. Present so
  // they are granted-nothing deliberately rather than by omission, which reads
  // identically at runtime but not to a reader.
  "apply-operation": [],
  "apply-authoring-operation": [],
  "approval-gate": [],
  presubmit: [],

  [TRANSIENT_PRINCIPAL]: [MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID],
};

/**
 * The capability subset to confer on a child spawned for `flowId` (K12.4).
 *
 * A child gets exactly its own flow's authority, so the delegated token can only
 * ever NARROW — the parent (`run-workflow`) holds the agent effects + `mcp.invoke`, and a
 * `remap-component` child receives neither. `DelegationAuthorizer` then admits an
 * effect only in the INTERSECTION of this set and the callee's own grants, so a
 * widened token cannot escalate: the table above is still the ceiling.
 *
 * Returns undefined for an unknown flow, which `awaitChild` treats as "confer
 * nothing" — the child then starts with no delegation and falls through to its
 * own row, which is the pre-delegation behaviour.
 */
export function delegatedGrantsFor(flowId: string): readonly string[] | undefined {
  return FLOW_GRANTS[flowId];
}
