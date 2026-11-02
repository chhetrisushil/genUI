import { EffectRuntime } from "@loom/effect-runtime";
import { InMemoryAsyncEventStore } from "@loom/event-runtime";
import type { LlmProvider, LlmRequest, LlmResponse } from "@loom/llm";
import { type ChildSupervisor, superviseChildren } from "@loom/orchestration";
import { InMemoryAsyncSnapshotStore } from "@loom/snapshot-runtime";
import { type RegisteredFlow, WorkflowRuntime } from "@loom/workflow-runtime";
import { describe, expect, it } from "vitest";
import { makeDomainTools } from "../domain/tools";
import { RunWorkflowFlow } from "../flows/run-workflow/flow";
import type { RunWorkflowOutput } from "../flows/run-workflow/flow";
import { registerAgentLoopEffects } from "./loop";
import { AGENT_TOOLS, AGENT_TOOL_SPECS, agentInputSchema } from "./tools";

// The agent tools' input schemas are DERIVED from the domain MCP server's, so the
// model is shown real arguments and loom rejects bad calls before they reach the
// server. These tests drive the real loop with a scripted provider.

/** Plays the given tool calls on turns 1..n, then answers; records every request. */
class ScriptedProvider implements LlmProvider {
  requests: LlmRequest[] = [];
  constructor(private readonly calls: { name: string; input: unknown }[]) {}
  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(req);
    const i = this.requests.length - 1;
    const c = this.calls[i];
    if (c === undefined) return { content: "done", stopReason: "end_turn" };
    return {
      content: "",
      stopReason: "tool_use",
      toolCalls: [{ id: `t${i}`, name: c.name, input: c.input }],
    };
  }
}

async function runAgent(
  provider: LlmProvider,
  onTool: (id: string, a: Record<string, unknown>) => void
) {
  const holder: { supervisor?: ChildSupervisor } = {};
  const fx = new EffectRuntime();
  registerAgentLoopEffects(fx, provider, {
    toolCall: async (id, args) => {
      onTool(id, args);
      return { ok: true };
    },
  });
  const runtime = new WorkflowRuntime({
    eventStore: new InMemoryAsyncEventStore(),
    snapshotStore: new InMemoryAsyncSnapshotStore(),
    effectRuntime: fx,
    onEvent: (e) => holder.supervisor?.onEvent(e),
  });
  runtime.registerFlow(RunWorkflowFlow.definition, RunWorkflowFlow.runner);
  holder.supervisor = superviseChildren({ runtime, flows: {} as Record<string, RegisteredFlow> });
  const executionId = `wf-${Math.random().toString(36).slice(2)}`;
  await runtime.start(
    RunWorkflowFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
    {
      spec: {
        goal: "g",
        steps: [{ id: "a", kind: "agent", ref: "data-analyst", inputs: { prompt: "q" } }],
      },
      context: { userId: "u_alice" },
    },
    { executionId, principal: { actor: "u_alice" } }
  );
  for (let i = 0; i < 400; i++) {
    const s = await runtime.loadState(executionId);
    if (s?.status === "completed" || s?.status === "failed" || s?.status === "cancelled")
      return s.variables._output as RunWorkflowOutput;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("did not settle");
}

function toolResultsSeenBy(req: LlmRequest): string {
  return JSON.stringify(req.messages);
}

describe("agent tool input schemas", () => {
  it("(a) the model-facing declaration carries the real properties and required fields", async () => {
    const provider = new ScriptedProvider([]);
    await runAgent(provider, () => {});
    const tools = provider.requests[0].tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));
    const sales = byName.get("sales.revenue_timeseries")?.inputSchema as {
      properties: Record<string, { enum?: string[]; description?: string }>;
      required: string[];
    };
    expect(Object.keys(sales.properties).sort()).toEqual([
      "category",
      "from",
      "granularity",
      "region",
      "to",
    ]);
    expect(sales.required.sort()).toEqual(["from", "granularity", "to"]);
    expect(sales.properties.granularity.enum).toEqual(["hour", "day", "week"]);
    // First-party text is kept: the model is told relative tokens are accepted.
    expect(sales.properties.from.description).toMatch(/\$now-30d/);
    // The RBAC key is not offered, and unknown keys are refused.
    expect(JSON.stringify(tools)).not.toContain("__user");
    expect(
      (byName.get("sales.summary")?.inputSchema as { additionalProperties?: unknown })
        .additionalProperties
    ).toBe(false);
    for (const spec of AGENT_TOOL_SPECS) expect(byName.has(spec.id)).toBe(true);
  });

  it("(b) an invalid call is fed back as an error and never reaches the tool", async () => {
    const provider = new ScriptedProvider([
      { name: "sales.revenue_timeseries", input: { from: "$now-7d", to: "$now" } }, // granularity missing
      { name: "sales.top_products", input: { from: "$now-7d", to: "$now", limit: "ten" } }, // wrong type
    ]);
    const called: string[] = [];
    const out = await runAgent(provider, (id) => called.push(id));
    expect(out.ok).toBe(true);
    expect(called).toEqual([]);
    expect(toolResultsSeenBy(provider.requests[1])).toContain("invalid_tool_input");
    expect(toolResultsSeenBy(provider.requests[1])).toContain("granularity");
    expect(toolResultsSeenBy(provider.requests[2])).toContain("limit");
  });

  it("(c) a valid call with relative tokens still runs, and the tokens are resolved", async () => {
    const provider = new ScriptedProvider([
      { name: "sales.summary", input: { from: "$now-30d", to: "$now", region: "EMEA" } },
    ]);
    const seen: Record<string, unknown>[] = [];
    const out = await runAgent(provider, (_id, a) => seen.push(a));
    expect(out.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].region).toBe("EMEA");
    expect(seen[0].from).not.toBe("$now-30d");
    expect(Number.isNaN(Date.parse(String(seen[0].from)))).toBe(false);
  });

  it("(d) the model cannot supply __user", async () => {
    const provider = new ScriptedProvider([
      { name: "sales.summary", input: { from: "$now-30d", to: "$now", __user: "u_admin" } },
    ]);
    const called: string[] = [];
    const out = await runAgent(provider, (id) => called.push(id));
    expect(out.ok).toBe(true);
    expect(called).toEqual([]); // refused before dispatch
    expect(toolResultsSeenBy(provider.requests[1])).toContain("invalid_tool_input");
  });

  it("an off-menu tool name is refused", async () => {
    const provider = new ScriptedProvider([{ name: "products.list", input: {} }]);
    const called: string[] = [];
    await runAgent(provider, (id) => called.push(id));
    expect(called).toEqual([]);
    expect(toolResultsSeenBy(provider.requests[1])).toContain("tool_not_on_menu");
  });
});

describe("agent tool schemas stay in step with the domain server", () => {
  const domain = new Map(makeDomainTools().map((t) => [t.name, t.inputSchema]));

  it("every agent tool names a real domain tool", () => {
    for (const spec of AGENT_TOOL_SPECS) expect(domain.has(spec.id), spec.id).toBe(true);
  });

  it("each agent schema has exactly the domain tool's properties (minus __user) and required set", () => {
    for (const tool of AGENT_TOOLS) {
      const server = domain.get(tool.id) as {
        properties: Record<string, unknown>;
        required?: string[];
      };
      const shape = agentInputSchema(tool.id).shape;
      const serverKeys = Object.keys(server.properties)
        .filter((k) => k !== "__user")
        .sort();
      expect(Object.keys(shape).sort(), tool.id).toEqual(serverKeys);
      const required = Object.entries(shape)
        .filter(([, v]) => !v.isOptional())
        .map(([k]) => k)
        .sort();
      expect(required, tool.id).toEqual([...(server.required ?? [])].sort());
    }
  });
});
