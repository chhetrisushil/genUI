import { AgentRunner } from "@loom/agent";
import { createSurfaceEmitter } from "@loom/agent-surface";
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
      new ToolEffect(async (input: unknown) =>
        mcpClient.callTool(tool.id, { ...(input as Record<string, unknown>), __user: userId })
      )
    );
  }
  return fx;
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
  maxIterations?: number;
}

/** Register the "agent.run" effect on an EffectRuntime. Called at boot with the
 * app's tool-calling provider; the test harness calls it with a stub provider. */
export function registerAgentRunEffect(
  fx: EffectRuntime,
  provider: LlmProvider,
  opts: AgentRunEffectOptions = {}
): void {
  const buildToolRuntime = opts.buildToolRuntime ?? buildMcpAgentEffectRuntime;
  const maxIterations = opts.maxIterations ?? 8;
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
      });
      const result = await runner.run({ prompt, context }, ctx);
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
