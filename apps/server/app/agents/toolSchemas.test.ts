import { toolSpecFor } from "@loomwork/agent";
import { EffectRuntime } from "@loomwork/effect-runtime";
import { InMemoryAsyncEventStore } from "@loomwork/event-runtime";
import type { LlmProvider, LlmRequest, LlmResponse } from "@loomwork/llm";
import { type ChildSupervisor, superviseChildren } from "@loomwork/orchestration";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import { type RegisteredFlow, WorkflowRuntime } from "@loomwork/workflow-runtime";
import { describe, expect, it } from "vitest";
import { makeDomainTools } from "../domain/tools";
import { RunWorkflowFlow } from "../flows/run-workflow/flow";
import type { RunWorkflowOutput } from "../flows/run-workflow/flow";
import { registerAgentLoopEffects } from "./loop";
import { AGENT_TOOLS, AGENT_TOOL_SPECS, agentInputSchema, zodFromJsonSchema } from "./tools";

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

  it("blank optional arguments run and are not forwarded", async () => {
    const provider = new ScriptedProvider([
      { name: "sales.summary", input: { from: "$now-30d", to: "$now", region: "" } },
      { name: "sales.top_products", input: { from: "$now-30d", to: "$now", limit: null } },
    ]);
    const seen: Record<string, unknown>[] = [];
    await runAgent(provider, (_id, a) => seen.push(a));
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toHaveProperty("region");
    expect(seen[1]).not.toHaveProperty("limit");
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

  it("the model-facing schema equals the server's: types, enums, array items, required", () => {
    for (const tool of AGENT_TOOLS) {
      const server = JSON.parse(JSON.stringify(domain.get(tool.id))) as {
        properties: Record<string, Record<string, unknown>>;
        required?: string[];
      };
      // Normalise the two intended departures: no __user, and the time-bound wording.
      const { __user: _omitted, ...serverProps } = server.properties;
      server.properties = serverProps;
      for (const k of ["from", "to"]) {
        if (server.properties[k]) server.properties[k].description = "*";
      }
      const seen = toolSpecFor(tool).inputSchema as {
        properties: Record<string, Record<string, unknown>>;
        required?: string[];
        additionalProperties?: unknown;
      };
      expect(seen.additionalProperties, tool.id).toBe(false);
      expect(Object.keys(seen.properties).sort(), tool.id).toEqual(
        Object.keys(server.properties).sort()
      );
      for (const [k, sp] of Object.entries(server.properties)) {
        const mine = seen.properties[k];
        expect(mine.type, `${tool.id}.${k} type`).toBe(sp.type);
        expect(mine.enum, `${tool.id}.${k} enum`).toEqual(sp.enum);
        expect(mine.items, `${tool.id}.${k} items`).toEqual(sp.items);
      }
      expect([...(seen.required ?? [])].sort(), tool.id).toEqual(
        [...(server.required ?? [])].sort()
      );
    }
  });
});

describe("zodFromJsonSchema", () => {
  const obj = (prop: Record<string, unknown>) => ({ type: "object", properties: { p: prop } });

  it("throws on a keyword it does not enforce", () => {
    for (const extra of [
      { minimum: 1 },
      { maximum: 5 },
      { format: "date-time" },
      { pattern: "^a" },
      { default: 3 },
      { nullable: true },
      { minLength: 1 },
    ]) {
      expect(() => zodFromJsonSchema(obj({ type: "string", ...extra }))).toThrow(
        /unsupported JSON Schema keyword/
      );
    }
    expect(() =>
      zodFromJsonSchema(obj({ type: "array", items: { type: "string" }, minItems: 1 }))
    ).toThrow(/minItems/);
    expect(() =>
      zodFromJsonSchema(obj({ type: "array", items: { type: "string", format: "x" } }))
    ).toThrow(/format/);
    expect(() =>
      zodFromJsonSchema({ ...obj({ type: "string" }), additionalProperties: true })
    ).toThrow(/additionalProperties/);
    expect(() => zodFromJsonSchema(obj({ type: "number", enum: [1, 2] }))).toThrow(/string enums/);
  });

  it('treats "" and null on optional properties as absent, still refusing wrong values', () => {
    const s = agentInputSchema("sales.summary");
    const base = { from: "$now-7d", to: "$now" };
    expect(s.safeParse({ ...base, region: "" }).success).toBe(true);
    expect(s.safeParse({ ...base, region: null }).success).toBe(true);
    expect(s.safeParse({ ...base, region: "emea" }).success).toBe(false);
    // Required properties are NOT relaxed.
    expect(s.safeParse({ from: "", to: "$now" }).success).toBe(true); // a string, validity is the server's
    expect(s.safeParse({ from: null, to: "$now" }).success).toBe(false);
    const top = agentInputSchema("sales.top_products");
    expect(top.safeParse({ ...base, limit: null }).success).toBe(true);
    expect(top.safeParse({ ...base, limit: "ten" }).success).toBe(false);
  });
});
