import { AgentRunner } from "@loom/agent";
import { type AgentDefinition, type StepDefinition, step$ } from "@loom/core";
import { EffectRuntime, ToolEffect } from "@loom/effect-runtime";
import type { EffectContext } from "@loom/effect-runtime";
import type { LlmProvider } from "@loom/llm";
import { z } from "zod";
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
      return runner.run({ prompt, context }, ctx);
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
