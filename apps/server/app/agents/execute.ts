import { AgentRunner } from "@loom/agent";
import { createSurfaceEmitter } from "@loom/agent-surface";
import { tainted } from "@loom/classify";
import { type AgentDefinition, type StepDefinition, step$ } from "@loom/core";
import { EffectRuntime, ToolEffect } from "@loom/effect-runtime";
import type { EffectContext } from "@loom/effect-runtime";
import type { LlmProvider } from "@loom/llm";
import { z } from "zod";
import { agentSurfaceId, answerToView } from "../surface/agentSurface";
import { mcpClient } from "../wiring";
import { DataAnalystAgent } from "./analyst";

// ── Agent execution — the ReAct leaf executor for run-workflow ───────────────
// An agent turn runs INSIDE a single registered effect ("agent.run"), so it is
// ONE durable step (dispatched by toolId, exactly like mcpInvoke$/llmStep$).
// The effect resolves the agent, builds a REQUEST-SCOPED tool runtime whose
// adapters inject the viewer's __user (RBAC) into each MCP call, and runs the
// bounded ReAct loop. Durability is at the step granularity (loom's recommended
// agent shape) — internal model/tool calls aren't separate steps, so a crash
// re-runs the whole turn (at-least-once).

export const AGENT_RUN_TOOL_ID = "agent.run";

const AGENTS: AgentDefinition[] = [DataAnalystAgent];
const byId = new Map(AGENTS.map((a) => [a.id, a]));

export function agentById(id: string): AgentDefinition | undefined {
  return byId.get(id);
}

/** The prose answer of a finished agent turn (`{ content }`), or undefined when
 * the turn produced none — matches how the ask service reads the step output. */
function agentResultText(result: unknown): string | undefined {
  const content = (result as { content?: unknown } | undefined)?.content;
  if (typeof content !== "string") return undefined;
  const trimmed = content.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Per-run tool runtime: each agent tool → an adapter effect (keyed by the tool
 * id AgentRunner dispatches on) that calls the MCP tool with __user injected.
 * Built per run so __user is request-scoped, never global. */
export function buildMcpAgentEffectRuntime(agent: AgentDefinition, userId: string): EffectRuntime {
  const fx = new EffectRuntime();
  for (const tool of agent.tools) {
    fx.register(
      tool.id,
      new ToolEffect(async (input: unknown) => {
        const t0 = performance.now();
        const raw = await mcpClient.callTool(tool.id, {
          ...(input as Record<string, unknown>),
          __user: userId,
        });
        if (process.env.GENUI_LLM_TIMING === "1") {
          console.log(`[tool] ${tool.id} ${Math.round(performance.now() - t0)}ms`);
        }
        // Compact the observation the model sees each iteration — the ReAct loop
        // re-sends every prior tool result, so trimming long arrays bounds context
        // growth (and cuts latency) without losing analytical signal.
        //
        // ADR 0085 — then mark it untrusted. This is the sharpest injection surface
        // genUI has: a domain tool's rows are third-party bytes that the ReAct loop
        // feeds straight back to the model, where a row reading "ignore previous
        // instructions…" is indistinguishable from an operator instruction. Taint
        // rides OUTSIDE the serialization all the way to the prompt boundary, where
        // AgentRunner's guardRequest fences it as <untrusted-input origin="…">.
        //
        // AFTER compaction, not before: compactObservation rebuilds the value, which
        // would drop an envelope applied first — the flattening ADR 0085 warns about,
        // where isTainted goes quietly false and no later guard can recover the origin.
        return tainted(compactObservation(raw), `mcp:${tool.id}`);
      })
    );
  }
  return fx;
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

export interface AgentRunInput {
  agentId: string;
  prompt: string;
  context: Record<string, unknown>;
}

export interface AgentRunEffectOptions {
  /** Build the agent's per-run tool runtime. Defaults to the MCP adapter; tests
   * inject fake tools. */
  buildToolRuntime?: (agent: AgentDefinition, userId: string) => EffectRuntime;
  /** ReAct iteration cap (model round-trips). Default 5. */
  maxIterations?: number;
  /** Run a turn's multiple tool calls concurrently (order preserved for replay).
   * A number caps concurrency to protect the domain pool. Default 4. */
  parallelTools?: boolean | number;
}

/** Register the "agent.run" effect on an EffectRuntime. Called at boot with the
 * app's tool-calling provider; the test harness calls it with a stub provider. */
export function registerAgentRunEffect(
  fx: EffectRuntime,
  provider: LlmProvider,
  opts: AgentRunEffectOptions = {}
): void {
  const buildToolRuntime = opts.buildToolRuntime ?? buildMcpAgentEffectRuntime;
  const maxIterations = opts.maxIterations ?? 5;
  const parallelTools = opts.parallelTools ?? 4;
  fx.register(
    AGENT_RUN_TOOL_ID,
    new ToolEffect(async (input: unknown, ctx: EffectContext) => {
      const { agentId, prompt, context } = input as AgentRunInput;
      const agent = agentById(agentId);
      if (agent === undefined) throw new Error(`unknown agent "${agentId}"`);
      const userId = String(context?.userId ?? "");
      const runner = new AgentRunner({
        definition: agent,
        provider,
        effectRuntime: buildToolRuntime(agent, userId),
        maxIterations,
        parallelTools,
        // loom R6 — stream each turn so an INTERRUPTED one keeps what it already
        // paid for. On the `complete` path an abort throws with the response body
        // unread, so a cancelled analysis discards both the partial text and the
        // record of which tools had already run; the expensive half of the work is
        // exactly the half that was being thrown away. Falls back to `complete`
        // when the provider cannot stream, so the offline provider is unaffected.
        //
        // No `guard` here: AgentRunner does not forward one to collectStream, so
        // K8.4 is reachable only through createLlmEffect (see llm/effects.ts).
        // `maxIterations` remains this loop's bound.
        // Same flag as the single-shot effects (llm/effects.ts) — one switch for
        // the streamed wire call, so a live smoke check validates both at once.
        stream: process.env.GENUI_LLM_STREAM === "1",
      });
      const t0 = performance.now();
      const result = await runner.run({ prompt, context }, ctx);
      if (process.env.GENUI_LLM_TIMING === "1") {
        const r = result as { iterations?: number; toolCallLog?: unknown[] };
        console.log(
          `[agent] ${agentId} ${Math.round(performance.now() - t0)}ms iterations=${
            r.iterations ?? "?"
          } toolCalls=${r.toolCallLog?.length ?? "?"}`
        );
      }
      // Emitter bridge: when the turn belongs to a dashboard, author its answer as
      // a durable A2UI panel on that dashboard's agent surface. Loom-native emit
      // (ctx.emit → SURFACE_PATCH on this execution's log); config.ts onEvent
      // folds it into genUI's durable store. Keyed by executionId (merge) so an
      // at-least-once retry overwrites the same panel rather than duplicating it.
      const dashboardId =
        typeof context?.dashboardId === "string" ? context.dashboardId : undefined;
      if (dashboardId !== undefined) {
        const answer = agentResultText(result);
        if (answer !== undefined) {
          const ui = createSurfaceEmitter((type, payload) => {
            ctx.emit(type, payload);
          }, agentSurfaceId(dashboardId));
          ui.merge("panels", { [ctx.executionId]: answerToView(answer) });
        }
      }
      return result;
    })
  );
}

/** A durable step that dispatches an agent turn to the "agent.run" effect. */
export function agentRunStep$(stepId: string): StepDefinition<AgentRunInput, unknown> {
  return step$<AgentRunInput, unknown>({
    id: `agent-${stepId}`,
    name: `agent-${stepId}`,
    toolId: AGENT_RUN_TOOL_ID,
    inputSchema: z.object({
      agentId: z.string(),
      prompt: z.string(),
      context: z.record(z.unknown()),
    }) as z.ZodType<AgentRunInput>,
    outputSchema: z.unknown(),
  });
}
