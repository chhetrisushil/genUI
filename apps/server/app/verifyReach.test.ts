import fs from "node:fs";
import path from "node:path";
import { genesis } from "@loom-ui/core";
import { executeProvider } from "@loom-ui/hydration";
import { reviseForDrift } from "@loom-ui/planner";
import { EffectRuntime } from "@loom/effect-runtime";
import type { LlmProvider, LlmResponse } from "@loom/llm";
import { awaitChild, fanout$ } from "@loom/orchestration";
import { MCP_INVOKE_TOOL_ID, mcpInvoke$ } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID, sandboxEval$ } from "@loom/plugin-sandbox";
import { assertReachMatches, readReachDeclaration, recordReach } from "@loom/verify";
import type { ExecutionContext } from "@loom/workflow-runtime";
import { describe, expect, it } from "vitest";
import { offlineTools } from "../test/fixtures";
import { AGENT_EFFECT_IDS, AGENT_MODEL_TOOL_ID } from "./agents/ids";
import { registerAgentLoopEffects, runAgentLoop } from "./agents/loop";
import { AGENT_TOOL_SPECS } from "./agents/tools";
import { durableExecutor } from "./compose/executor";
import { catalogFor } from "./experience/catalog";
import { artifactsToExperience, blockingFindings } from "./experience/convert";
import { legacyFixtures } from "./experience/fixtures.test-support";
import { namedReshapers } from "./experience/reshapers";
import { LLM_GENERATE, LLM_REFINE, LLM_REPAIR } from "./llm/effects";
import { OfflineLlmProvider } from "./llm/offline";
import { foldAndRecord } from "./planner/composed";
import { capabilitiesFromTools } from "./planner/context";
import { recordingContext, scopedPlanner, stampingScope } from "./planner/testing.test-support";
import { VERIFY_REACH } from "./verifyReach";
import { scripts } from "./wiring";

// ── The reach declarations are CLAIMS; these run the real code against them ──
// `checks.verify.reach` (verifyReach.ts) tells @loom/verify what each ctx hand-off reaches so
// capability-compat can check it against FLOW_GRANTS. A declaration nothing checks is the
// vacuous-pass shape: it would keep verify green while the code reached a tool it never named.
// Each test records what the real code ran (`recordReach`) and fails on an UNDER-declaration;
// every one also asserts the recorder saw something, so an empty recording cannot pass.

const decl = (key: string) => {
  const d = readReachDeclaration(VERIFY_REACH[key]);
  if (d === undefined) throw new Error(`verify.reach["${key}"] carries no declaration`);
  return d;
};

const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" };
const INTENT = { objective: "sales & inventory overview", source: "user" as const };
const NOW = "2026-01-15T00:00:00.000Z";

async function head(mutate?: (nodes: { componentId: string }[]) => unknown) {
  const row = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
  const manifest = mutate ? { nodes: mutate(row.manifest.nodes as never) as never } : row.manifest;
  const conv = artifactsToExperience({
    dashboardId: "dash_1",
    ownerId: "alice",
    layout: row.layout,
    manifest: manifest as typeof row.manifest,
    intent: INTENT,
    meta: META,
  });
  if (conv.experience === undefined || blockingFindings(conv.findings).length > 0)
    throw new Error(`fixture "offline-plan" did not convert: ${JSON.stringify(conv.findings)}`);
  for (const [, src] of conv.scripts) await scripts.put(new TextEncoder().encode(src));
  return { row, conv, exp: conv.experience };
}

/** A recording decide context over a real scoped planner. */
function recorded() {
  const provider = new OfflineLlmProvider();
  const { planner, fx } = scopedPlanner(provider);
  const rec = recordReach();
  const ctx = recordingContext(rec.scope(stampingScope(fx, "exec-1")));
  return { planner, fx, rec, ctx };
}

describe("the planner's declared reach matches what the real planner calls", () => {
  const COMPOSE = 'planner("generate-dashboard").composeDashboard';
  const REFINE = 'planner("refine-dashboard").reviseDashboard';

  it("composeDashboard: llm.generate + mcp.invoke + sandbox.eval", async () => {
    const { planner, rec, ctx } = recorded();
    await planner.composeDashboard(
      {
        intent: INTENT,
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        surface: "web",
      },
      ctx
    );
    expect(rec.recorded.transient).toContain(LLM_GENERATE);
    expect(rec.recorded.transient).toContain(MCP_INVOKE_TOOL_ID);
    assertReachMatches(decl(COMPOSE), rec.recorded);
    // The point of one entry per entry point: compose must NOT claim the refine/repair models.
    expect(decl(COMPOSE).transient).not.toContain(LLM_REFINE);
    expect(decl(COMPOSE).transient).not.toContain(LLM_REPAIR);
  });

  it("an under-declaration is caught (the check is live)", async () => {
    const { planner, rec, ctx } = recorded();
    await planner.composeDashboard(
      {
        intent: INTENT,
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        surface: "web",
      },
      ctx
    );
    expect(() => assertReachMatches({ transient: [LLM_GENERATE] }, rec.recorded)).toThrow(
      /not declared/
    );
  });

  it("reviseDashboard (plain refine): llm.refine, never llm.repair", async () => {
    const { planner, rec, ctx } = recorded();
    const { conv, exp } = await head();
    await planner.reviseDashboard(
      {
        experience: exp,
        request: { text: "filter everything to EMEA" },
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: {
          dashboardId: "dash_1",
          ownerId: "alice",
          nowIso: NOW,
          fields: conv.fields,
          scripts: Object.fromEntries(conv.scripts),
        },
      },
      ctx
    );
    expect(rec.recorded.transient).toContain(LLM_REFINE);
    expect(rec.recorded.transient).not.toContain(LLM_REPAIR);
    assertReachMatches(decl(REFINE), rec.recorded);
  });

  it("reviseForDrift: llm.repair + the tool/sandbox calls of the repair", async () => {
    const { planner, fx, rec, ctx } = recorded();
    const WRONG_SHAPE =
      '(() => ({ type: "bars", unit: "USD", bars: [ { label: "Gross", value: input.gross_cents / 100 } ] }))()';
    const { row, conv, exp } = await head((nodes) =>
      (nodes as { componentId: string; reshape?: unknown }[]).map((n) =>
        n.componentId === "revenue_summary" ? { ...n, reshape: { script: WRONG_SHAPE } } : n
      )
    );
    const handle = row.manifest.nodes.find(
      (n) => n.componentId === "revenue_summary"
    )!.outputHandle;
    const outcome = await executeProvider(exp.providers[handle], {
      invoker: fx,
      kinds: ["Kpi"],
      reshapers: namedReshapers,
      captureSample: true,
    });
    if (outcome.ok) throw new Error("fixture no longer drifts");
    await reviseForDrift(
      planner,
      {
        experience: exp,
        drift: outcome.drift,
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: {
          dashboardId: "dash_1",
          ownerId: "alice",
          nowIso: NOW,
          fields: conv.fields,
          scripts: Object.fromEntries(conv.scripts),
        },
      },
      ctx
    );
    expect(rec.recorded.transient).toContain(LLM_REPAIR);
    expect(rec.recorded.transient).toContain(SANDBOX_TOOL_ID);
    assertReachMatches(decl("reviseForDrift"), rec.recorded);
  });
});

describe("genUI-owned helpers declare what they really reach", () => {
  it("foldAndRecord reaches nothing (it only emits)", () => {
    const rec = recordReach();
    const emitted: string[] = [];
    const ctx = rec.ctx({ emit: (t: string) => void emitted.push(t) });
    const base = genesis({ experienceId: "e1", intent: INTENT, meta: META });
    const out = foldAndRecord(ctx, base, [], { modelId: "m" }, NOW);
    expect(out.ok).toBe(true);
    expect(emitted).toHaveLength(1); // not vacuous: the helper really ran against the ctx
    expect(rec.recorded).toEqual({ run: [], transient: [] });
    expect(decl("foldAndRecord")).toEqual({ run: [], transient: [] });
  });

  it("durableExecutor runs mcp.invoke and sandbox.eval, exactly", async () => {
    const rec = recordReach();
    const ctx = rec.ctx({
      run: async () => ({}),
      parallel: async (pairs: unknown[]) => pairs.map(() => ({})),
    });
    const ex = durableExecutor(ctx as unknown as ExecutionContext);
    await ex.mcpMany([{ toolName: "t", args: {}, expectedSchemaHash: "h" }], "t");
    await ex.sandboxMany([{ scriptRef: { __loomContent: "x" }, input: 1 }], "s");
    await ex.sandboxOne({ scriptRef: { __loomContent: "x" }, input: 1 }, "s1");
    assertReachMatches(decl("durableExecutor"), rec.recorded, { exact: true });
  });

  it("runAgentLoop runs the model and agent tools through ctx.execute", async () => {
    const fx = new EffectRuntime();
    const tool = AGENT_TOOL_SPECS[0].id;
    let turn = 0;
    const provider: LlmProvider = {
      async complete(): Promise<LlmResponse> {
        turn += 1;
        return turn === 1
          ? {
              content: "calling",
              toolCalls: [{ id: "c1", name: tool, input: {} }],
              stopReason: "tool_use",
            }
          : { content: "done", stopReason: "end_turn" };
      },
    };
    registerAgentLoopEffects(fx, provider, { toolCall: async () => ({ ok: true }) });
    const rec = recordReach();
    const effectCtx = {
      executionId: "x1",
      stepId: "s",
      workflowId: "run-workflow",
      attempt: 1,
      emit: () => {},
      principal: { actor: "alice" },
    };
    const ctx = rec.ctx({
      executionId: "x1",
      emit: () => {},
      decide: async (_id: string, f: () => unknown) => f(),
      execute: (task: { toolId: string }, input: unknown) =>
        fx.execute(task.toolId, input, effectCtx),
    });
    await runAgentLoop(ctx as unknown as ExecutionContext, {
      agentId: "data-analyst",
      prompt: "p",
      context: { userId: "alice" },
    });
    expect(rec.recorded.run).toContain(AGENT_MODEL_TOOL_ID);
    expect(rec.recorded.run).toContain(tool);
    assertReachMatches(decl("runAgentLoop"), rec.recorded);
    expect(decl("runAgentLoop").run).toEqual([...AGENT_EFFECT_IDS]);
  });
});

describe("genUI's readings of loom 1P hand-offs (loom L34 not yet adopted)", () => {
  it("fanout$ runs exactly the steps it is handed", async () => {
    const rec = recordReach();
    const ctx = rec.ctx({ parallel: async (pairs: unknown[]) => pairs.map(() => ({})) });
    await fanout$(ctx as never, mcpInvoke$("a"), [{} as never], { limit: 4 });
    await fanout$(ctx as never, sandboxEval$("b"), [{} as never], { limit: 4 });
    assertReachMatches(decl("fanout$"), rec.recorded, { exact: true });
  });

  it("every genUI fanout$ call site hands it mcpInvoke$ or sandboxEval$", () => {
    const seen: string[] = [];
    for (const f of appSources()) {
      for (const m of fs.readFileSync(f, "utf-8").matchAll(/\bfanout\$\(\s*\w+,\s*(\w+\$?)/g)) {
        seen.push(m[1]);
      }
    }
    expect(seen.length).toBeGreaterThanOrEqual(3); // not vacuous: hydrate-blueprint x2 + executor x2
    for (const factory of seen) expect(["mcpInvoke$", "sandboxEval$"]).toContain(factory);
  });

  it("awaitChild runs no tool in the parent: it only decides a spawn and suspends", async () => {
    const rec = recordReach();
    let decided = 0;
    const ctx = rec.ctx({
      executionId: "parent",
      decide: async (_id: string, f: () => unknown) => {
        decided += 1;
        return f();
      },
      suspend: async () => ({ output: "child-out" }),
    });
    const out = await awaitChild(ctx as never, { key: "k", flowId: "child", input: {} } as never);
    expect(out).toBe("child-out");
    expect(decided).toBe(1);
    expect(rec.recorded).toEqual({ run: [], transient: [] });
    expect(decl("awaitChild")).toEqual({ run: [], transient: [] });
  });
});

describe("every ctx hand-off in a flow has a declaration", () => {
  it("keys each planner call site and each named hand-off helper", () => {
    const flowsDir = path.join(__dirname, "flows");
    const files = fs
      .readdirSync(flowsDir)
      .map((d) => path.join(flowsDir, d, "flow.ts"))
      .filter((f) => fs.existsSync(f));
    const need = new Set<string>();
    for (const f of files) {
      const src = fs.readFileSync(f, "utf-8");
      for (const m of src.matchAll(/\bplanner\(\s*"[^"]+"\s*\)\s*\.(\w+)\s*\(/g)) {
        need.add(m[0].replace(/\s*\($/, "").replace(/\s+/g, ""));
      }
      for (const name of [
        "reviseForDrift",
        "foldAndRecord",
        "durableExecutor",
        "runAgentLoop",
        "awaitChild",
        "fanout\\$",
      ]) {
        if (new RegExp(`(?<!function )\\b${name}\\(`).test(src)) need.add(name.replace("\\", ""));
      }
    }
    expect(need.size).toBeGreaterThanOrEqual(8); // not vacuous
    for (const key of need) {
      expect(Object.hasOwn(VERIFY_REACH, key), `verify.reach has no entry for "${key}"`).toBe(true);
      expect(
        readReachDeclaration(VERIFY_REACH[key]),
        `"${key}" carries no declaration`
      ).toBeDefined();
    }
  });
});

function appSources(dir = __dirname): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : appSources(f);
    return f.endsWith(".ts") && !/\.test(-support)?\.ts$/.test(f) ? [f] : [];
  });
}
