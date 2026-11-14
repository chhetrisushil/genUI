import { type StepDefinition, step$ } from "@loomwork/core";
import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loomwork/plugin-sandbox";
import { z } from "zod";
import { AGENT_MODEL_TOOL_ID } from "../agents/ids";
import { SCAN_TOOLS_STEP_ID } from "./tool-watch/ids";

// ── Declaring what a flow reaches ────────────────────────────────────────────
// Every genUI flow used to declare `steps: []`, because its steps are built by
// FACTORIES with runtime ids (`generate@a${attempt}`, `fetch#w${w}#${i}`) and
// there is no static list to write. The cost was not cosmetic: loom's verify tier
// derives a flow's effect set from `FlowDefinition.steps`, so `capability-compat`
// and `effect-class` examined NOTHING and reported clean over all twelve flows.
// A rule that passes because it was handed an empty set is worse than one that is
// off — it reads as coverage. (Same root cause as the K12 suspension-safety error
// that sat unnoticed until loom's reach analysis gave it a producer.)
//
// `steps` is a DECLARATION of reach, not a schedule: nothing dispatches from it.
// So a flow declares one entry per effect id it can reach, and keeps building its
// real steps exactly as before. Three runtime consumers read `steps`, and all
// three are safe here:
//   • `registerFlow` auto-registers a LazyEffect for a step with a `handler` —
//     these declare a `toolId` and no handler, so it registers nothing.
//   • `warmFlow` warms `steps[0]` — advisory, and genUI never calls it.
//   • `resumeAs({ strategy: "replay-check" })` compares recorded frame ids to
//     declared ids — genUI runs no migrations. THIS is the one to remember if that
//     ever changes: declared ids are effect ids, not frame ids.
// Declaring reach is also what makes `checks.validate` worth enabling (config.ts):
// `validateFlowGraph` errors on a declared toolId with no registered effect, and
// with `steps: []` everywhere it had nothing to inspect.

/**
 * The app's effect-class vocabulary, ASCENDING severity (ADR 0083 — loom owns the
 * mechanism, the taxonomy is ours).
 *
 * The ladder is about what an effect can cost or leak, which is what we actually
 * want a flow to be unable to drift across:
 *   pure  — deterministic compute in a sandbox with no egress and no I/O.
 *   read  — reads third-party data over MCP. Leaves the process, returns rows.
 *   model — a paid, non-deterministic external model call over unbounded content.
 *
 * A flow declares the ceiling it intends; `effect-class` errors when it reaches
 * past it. Declaring the max of what a flow reaches would make the rule
 * tautological, so these are written by hand as intent.
 */
export const EFFECT_CLASSES = ["pure", "read", "model"] as const;
export type EffectClass = (typeof EFFECT_CLASSES)[number];

/**
 * The class of each effect genUI registers. One table, so a flow cannot disagree
 * with another about what an effect costs.
 *
 * Agent tool ids are NOT listed individually: they are read-only MCP calls like
 * any other, and `agentClassOf` maps the whole menu to `read`.
 */
const CLASS_BY_TOOL: Record<string, EffectClass> = {
  [SANDBOX_TOOL_ID]: "pure",
  [MCP_INVOKE_TOOL_ID]: "read",
  [SCAN_TOOLS_STEP_ID]: "read",
  [AGENT_MODEL_TOOL_ID]: "model",
};

/** LLM effect ids all share a prefix and are all model calls. */
const classOf = (toolId: string): EffectClass =>
  CLASS_BY_TOOL[toolId] ?? (toolId.startsWith("llm.") ? "model" : "read");

/**
 * Declare that this flow can reach `toolId`.
 *
 * The step id IS the effect id — these are declarations, and giving them a
 * plausible-looking step name would invite reading them as the frames the runner
 * actually mints, which they are not.
 */
export function reaches$(toolId: string): StepDefinition<unknown, unknown> {
  return step$<unknown, unknown>({
    id: toolId,
    name: `reaches ${toolId}`,
    toolId,
    effectClass: classOf(toolId),
    inputSchema: z.unknown(),
    outputSchema: z.unknown(),
  });
}

/** Declare a whole set at once — the agent menu, mostly. */
export function reachesAll$(toolIds: readonly string[]): StepDefinition<unknown, unknown>[] {
  return toolIds.map(reaches$);
}
