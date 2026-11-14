import type { AgentDefinition } from "@loomwork/core";
import { DataAnalystAgent } from "./analyst";

// ── Agent helpers shared by the ReAct loop ──────────────────────────────────
// The loop itself lives in agents/loop.ts and runs in run-workflow's RUNNER body
// (ADR 0087). What remains here is what both the loop and its callers need:
// resolving an agent by id, bounding an observation, and reading the answer out
// of a turn's result.
//
// The old `agent.run` effect — AgentRunner on a private, per-request
// EffectRuntime — is gone rather than kept beside it. loom retains `agentStep$`
// for apps that want one opaque frame, but keeping a second live path here would
// have meant a second `__user` injection site and a grant row for an effect
// nothing dispatches.

const AGENTS: AgentDefinition[] = [DataAnalystAgent];
const byId = new Map(AGENTS.map((a) => [a.id, a]));

export function agentById(id: string): AgentDefinition | undefined {
  return byId.get(id);
}

/** The prose answer of a finished agent turn (`{ content }`), or undefined when
 * the turn produced none — matches how the ask service reads the step output. */
/** What a run-workflow "agent" step asks for. */
export interface AgentRunInput {
  agentId: string;
  prompt: string;
  context: Record<string, unknown>;
}

export function agentResultText(result: unknown): string | undefined {
  const content = (result as { content?: unknown } | undefined)?.content;
  if (typeof content !== "string") return undefined;
  const trimmed = content.trim();
  return trimmed === "" ? undefined : trimmed;
}

// Head+tail sample size for long result arrays. Generous enough that typical
// analyses see the full picture; the `_truncated` marker tells the model to
// narrow via tool params (limit/low_stock_only/skus) rather than guess.
const ARRAY_HEAD = 30;
const ARRAY_TAIL = 5;

/** Compact a tool observation for feedback to the model: cap long arrays to a
 * head+tail sample with a `{ _truncated: N }` marker, recursing into objects.
 * Scalars and short arrays pass through verbatim, so summary KPIs are untouched. */
export function compactObservation(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(compactObservation);
    if (items.length <= ARRAY_HEAD + ARRAY_TAIL) return items;
    return [
      ...items.slice(0, ARRAY_HEAD),
      { _truncated: items.length - ARRAY_HEAD - ARRAY_TAIL },
      ...items.slice(items.length - ARRAY_TAIL),
    ];
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, compactObservation(v)])
    );
  }
  return value;
}
