import { agentLoop$, createAgentModelEffect } from "@loomwork/agent";
import { createSurfaceEmitter } from "@loomwork/agent-surface";
import { tainted } from "@loomwork/classify";
import { ToolEffect } from "@loomwork/effect-runtime";
import type { EffectContext, EffectRuntime } from "@loomwork/effect-runtime";
import type { LlmProvider } from "@loomwork/llm";
import { declareReach } from "@loomwork/verify";
import type { ExecutionContext } from "@loomwork/workflow-runtime";
import { resolveTimeToken } from "../hydrate/timeTokens";
import { agentSurfaceId, answerToView } from "../surface/agentSurface";
import { mcpClient } from "../wiring";
import { type AgentRunInput, agentById, agentResultText, compactObservation } from "./execute";
import { AGENT_EFFECT_IDS, AGENT_MODEL_TOOL_ID } from "./ids";
import { AGENT_TOOL_SPECS } from "./tools";

export { AGENT_EFFECT_IDS, AGENT_MODEL_TOOL_ID };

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
// That is also the answer on `@loomwork/learning`: its substrate evaluates recorded
// DECISION_RECORDED facts off-policy, and genUI has zero `ctx.decide` call sites
// — there is no decision to learn from yet. Adopting the substrate first would be
// machinery ahead of the thing it measures. Wiring `reasoning` here is what would
// change that, and it is a product decision, not an upgrade step.

/**
 * executionId → the viewer this run's MCP calls are scoped to.
 *
 * WHY A MAP AND NOT ONLY THE PRINCIPAL. `agentLoop$` dispatches tools through the
 * APP's runtime, so the effect has no per-request registry to close over and the
 * viewer has to reach it some other way. Before loom 252cf914 the K12.1 principal
 * rode `RunOptions` per CALL and was not persisted, so an execution that parked on
 * a gate and was RESUMED arrived with none. Every genUI agent turn is preceded by
 * a clarification gate, so that was the normal path: it failed closed in
 * production with "ran with no principal".
 *
 * loom now records the principal on EXECUTION_STARTED and rehydrates it on every
 * resume (ADR 0111; pinned by "the principal recorded at start survives a gate
 * resume on its own" in run-workflow/agent.test.ts). This map is kept ONLY as a
 * bridge for runs that started under the older loom and are still parked on a
 * gate: their log holds no principal, and a gate can wait days for a human. Remove
 * it once no such run can remain; `ctx.principal.actor` alone is then sufficient.
 *
 * The runner body re-runs from the top on every resume and re-drive (completed
 * frames are served from the log, but the runner still executes), so populating
 * this here is guaranteed to happen before any tool call dispatches — on the
 * first pass and on every subsequent one. That also covers resumes genUI does not
 * initiate, such as the child supervisor waking a parent after `awaitChild`.
 *
 * Bounded by the `finally` in {@link runAgentLoop}; a crash takes the process and
 * the map with it.
 */
const viewerByExecution = new Map<string, string>();

/**
 * The viewer an agent's MCP calls are scoped to (RBAC).
 *
 * FAILS CLOSED. An unscoped MCP call would return another tenant's rows, so an
 * unknown viewer is refused rather than defaulted. The principal is still
 * consulted as a second source — it is correct whenever loom supplies one — but
 * nothing here silently proceeds without an identity.
 */
function viewerOf(ctx: EffectContext, toolId: string): string {
  const actor = viewerByExecution.get(ctx.executionId) ?? ctx.principal?.actor;
  if (typeof actor !== "string" || actor.length === 0) {
    throw new Error(
      `agent tool "${toolId}" ran with no viewer — refusing an unscoped MCP call for execution "${ctx.executionId}".`
    );
  }
  return actor;
}

/**
 * Resolve the relative-time tokens the tool descriptions invite the model to use.
 *
 * The agent tool schemas (agents/tools.ts) describe `from` / `to` as "ISO or relative like $now-30d", and
 * nothing on the agent path ever resolved them — the old `agent.run` adapter
 * forwarded the model's arguments verbatim too. So a model that took the hint
 * sent `$now-30d` to Postgres and got
 * `invalid input syntax for type timestamp with time zone`. It surfaced only
 * under a live model: the stub providers in the test suite emit ISO dates.
 *
 * The hydrate path has resolved these all along (hydrate/timeTokens.ts); this
 * reuses that exact resolver so the two cannot drift on what `$now-1w` means.
 *
 * Reading the clock here is safe despite living inside a durable step: the
 * step's OUTPUT is journaled, so a replay serves the recorded rows rather than
 * re-resolving against a later `now`.
 */
function resolveAgentParams(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null) return {};
  const now = new Date();
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    // Never let the model set the RBAC key; viewerOf supplies it below.
    if (k === "__user") continue;
    // "" / null on an optional argument means "not set" (validation accepts them as
    // absent); don't forward them for the server to interpret.
    if (v === "" || v === null) continue;
    out[k] = resolveTimeToken(v, now);
  }
  return out;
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
          ...resolveAgentParams(input),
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

  // Register the viewer BEFORE the loop can dispatch a tool, and on every pass —
  // see viewerByExecution for why the principal alone is not enough.
  const viewer = typeof input.context?.userId === "string" ? input.context.userId : undefined;
  if (viewer !== undefined) viewerByExecution.set(ctx.executionId, viewer);

  let result: unknown;
  try {
    result = await agentLoop$(
      ctx,
      {
        definition: agent,
        modelToolId: AGENT_MODEL_TOOL_ID,
        maxIterations,
      },
      { prompt: input.prompt, context: input.context }
    );
  } finally {
    // Includes the SuspendError path: a parked run re-enters this function on
    // resume and re-registers, so dropping the entry here cannot strand it.
    viewerByExecution.delete(ctx.executionId);
  }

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

// Declared reach (loom L32): `runAgentLoop(ctx, …)` runs the ReAct loop with the flow's ctx. The
// model call and every agent tool are `ctx.execute` frames, dispatched by NAME from the agent's
// tool menu (a data table, which no source scan sees) — so the declaration is the same
// `AGENT_EFFECT_IDS` the run-workflow grant row is built from. It declares `run`, not
// `transient`: nothing here goes through a decide scope. Pinned in `verifyReach.test.ts`.
declareReach(runAgentLoop, { run: AGENT_EFFECT_IDS });
