import { AGENT_TOOL_SPECS } from "./tools";

// ── Agent effect ids, as a LEAF ─────────────────────────────────────────────
// Split from `loop.ts` so the grant table (capabilities/grants.ts) and the
// effect-class map (flows/declare.ts) can name these without importing the loop.
//
// That is not tidiness. `grants.test.ts` derives what a flow reaches by walking
// its transitive imports, so a module that pulls in `loop.ts` inherits the entire
// agent menu — and once every flow imported `declare.ts`, every flow looked like
// it reached `agent.model`. Keeping the ids reachable without the implementation
// is what keeps that derivation meaningful.

/** The effect id `agentLoop$` resolves its model call to. */
export const AGENT_MODEL_TOOL_ID = "agent.model";

/**
 * Every effect id an agent turn can reach — the model plus the tool menu.
 *
 * This IS the grant row: `capabilities/grants.ts` includes it for run-workflow,
 * `flows/run-workflow/flow.ts` declares it as reach, and `grants.test.ts` checks
 * all three against the source. Adding a tool to `AGENT_TOOL_SPECS` carries
 * through to each automatically.
 */
export const AGENT_EFFECT_IDS: readonly string[] = [
  AGENT_MODEL_TOOL_ID,
  ...AGENT_TOOL_SPECS.map((t) => t.id),
];
