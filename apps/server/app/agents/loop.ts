import { agentLoop$, createAgentModelEffect } from "@loom/agent";
import { createSurfaceEmitter } from "@loom/agent-surface";
import { tainted } from "@loom/classify";
import { ToolEffect } from "@loom/effect-runtime";
import type { EffectContext, EffectRuntime } from "@loom/effect-runtime";
import type { LlmProvider } from "@loom/llm";
import type { ExecutionContext } from "@loom/workflow-runtime";
import { agentSurfaceId, answerToView } from "../surface/agentSurface";
import { mcpClient } from "../wiring";
import { type AgentRunInput, agentById, agentResultText, compactObservation } from "./execute";
import { AGENT_TOOL_SPECS } from "./tools";

// ── The ReAct loop as a RUNNER BODY (loom ADR 0087) ──────────────────────────
// The old shape wrapped the whole loop in ONE effect (`agent.run`), and an effect
// handler holds an `EffectContext`: `emit`, and nothing else. Five model calls
// plus their tool calls were a single durable frame, so a crash on the last turn
// re-ran every earlier one — including every tool call already paid for.
//
// `agentLoop$` is the same loop on the other side of that boundary: an ordinary
// function over `ExecutionContext`, called from run-workflow's runner, issuing
// `ctx.execute` per turn with ids minted `#turn:<i>` / `#turn:<i>:tool:<j>`. Both
// indices are pure functions of logged inputs, so a re-drive re-derives the same
// id sequence and every completed turn is served from the log.
//
// WHAT MOVES INTO THE PROTECTION RING. Under `agent.run`, the model call and the
// tool calls ran on a private, unauthorized EffectRuntime built per request —
// outside K2, outside metering, outside retry. Now both resolve through the app's
// EffectRuntime: the model under {@link AGENT_MODEL_TOOL_ID}, each tool under its
// own id. That is why run-workflow's grant row grows (capabilities/grants.ts) —
// it is not new authority, it is authority that was previously unaccounted for.

// NOT WIRED, and why — so it is not re-proposed. `agentLoop$` also accepts
// `skills`, `memory`, `requireApproval`, `compaction` and a `reasoning` runtime,
// and routes each through `ctx.decide` so the choice is a recorded fact rather
// than one a replay would re-make. genUI has no skill registry, no tiered memory
// and no reasoning routes, so every one of those seams would record nothing.
//
// That is also the answer on `@loom/learning`: its substrate evaluates recorded
// DECISION_RECORDED facts off-policy, and genUI has zero `ctx.decide` call sites
// — there is no decision to learn from yet. Adopting the substrate first would be
// machinery ahead of the thing it measures. Wiring `reasoning` here is what would
// change that, and it is a product decision, not an upgrade step.

/** The effect id `agentLoop$` resolves its model call to. */
export const AGENT_MODEL_TOOL_ID = "agent.model";

/**
 * Every effect id an agent turn can reach — the model plus the tool menu.
 *
 * Exported because it IS the grant row: `capabilities/grants.ts` includes it for
 * run-workflow, and `grants.test.ts` cross-checks the two, so adding a tool to
 * `AGENT_TOOL_SPECS` cannot silently outrun its authorization.
 */
export const AGENT_EFFECT_IDS: readonly string[] = [
  AGENT_MODEL_TOOL_ID,
  ...AGENT_TOOL_SPECS.map((t) => t.id),
];

/**
 * The viewer an agent's MCP calls are scoped to (RBAC).
 *
 * Under `agent.run` this was a closure variable in a per-request EffectRuntime.
 * `agentLoop$` dispatches tools through the APP's runtime, so there is no
 * per-request registry to close over and the identity has to travel with the
 * execution instead — which is what loom's K12.1 principal is: established at the
 * trust boundary and threaded into every effect. `services/dashboards.ts` sets it
 * when it starts run-workflow.
 *
 * FAILS CLOSED. An unscoped MCP call would return another tenant's rows, so a
 * missing principal is refused rather than defaulted. The alternative — falling
 * back to `context.userId` — would silently re-open the hole the moment the
 * principal stopped being threaded.
 */
function viewerOf(ctx: EffectContext, toolId: string): string {
  const actor = ctx.principal?.actor;
  if (typeof actor !== "string" || actor.length === 0) {
    throw new Error(
      `agent tool "${toolId}" ran with no principal — refusing an unscoped MCP call. Start the execution with { principal: { actor: <userId> } }.`
    );
  }
  return actor;
}

/**
 * Register the model effect and one effect per agent tool.
 *
 * `provider` is the agent-tuned model; tests pass a stub. `toolCall` is injectable
 * so the suite can drive the loop without MCP.
 */
export function registerAgentLoopEffects(
  fx: EffectRuntime,
  provider: LlmProvider,
  opts: {
    toolCall?: (toolId: string, args: Record<string, unknown>) => Promise<unknown>;
    stream?: boolean;
  } = {}
): void {
  const call =
    opts.toolCall ??
    ((toolId: string, args: Record<string, unknown>) => mcpClient.callTool(toolId, args));

  fx.register(
    AGENT_MODEL_TOOL_ID,
    createAgentModelEffect(provider, { stream: opts.stream ?? false })
  );

  for (const spec of AGENT_TOOL_SPECS) {
    fx.register(
      spec.id,
      new ToolEffect(async (input: unknown, ctx: EffectContext) => {
        const raw = await call(spec.id, {
          ...(input as Record<string, unknown>),
          __user: viewerOf(ctx, spec.id),
        });
        // Compact first, then taint — compaction rebuilds the value, so a mark
        // applied first would be rebuilt away (see execute.ts for the full note).
        return tainted(compactObservation(raw), `mcp:${spec.id}`);
      })
    );
  }
}

/**
 * Run one agent turn from a runner body, and author its answer onto the
 * dashboard's surface.
 *
 * The surface bridge is unchanged from `agent.run`: same surface id, same
 * executionId key, so an at-least-once re-drive overwrites the same panel rather
 * than duplicating it.
 */
export async function runAgentLoop(
  ctx: ExecutionContext,
  input: AgentRunInput,
  opts: { maxIterations?: number } = {}
): Promise<unknown> {
  // Env-tunable, same knob the `agent.run` effect read at registration. Read here
  // because the loop now lives in the runner, so there is no registration site to
  // carry it.
  const maxIterations = opts.maxIterations ?? Number(process.env.GENUI_AGENT_MAX_ITERATIONS ?? "5");
  const agent = agentById(input.agentId);
  if (agent === undefined) throw new Error(`unknown agent "${input.agentId}"`);

  const result = await agentLoop$(
    ctx,
    {
      definition: agent,
      modelToolId: AGENT_MODEL_TOOL_ID,
      maxIterations,
    },
    { prompt: input.prompt, context: input.context }
  );

  const dashboardId =
    typeof input.context?.dashboardId === "string" ? input.context.dashboardId : undefined;
  if (dashboardId !== undefined) {
    const answer = agentResultText(result);
    if (answer !== undefined) {
      const ui = createSurfaceEmitter(
        (type, payload) => ctx.emit(type, payload),
        agentSurfaceId(dashboardId)
      );
      ui.merge("panels", { [ctx.executionId]: answerToView(answer) });
    }
  }
  return result;
}
