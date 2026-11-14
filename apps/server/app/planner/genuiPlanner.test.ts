import * as path from "node:path";
import type { TransientInvokeOptions } from "@loomwork/effect-runtime";
import type { LlmRequest, LlmResponse } from "@loomwork/llm";
import { genesis, replay, validateExperience } from "@loomwork/ui-core";
import type { TransientInvoker } from "@loomwork/ui-hydration";
import { describe, expect, it } from "vitest";
import { offlineTools } from "../../test/fixtures";
import { registerUserWidget, unregisterUserWidget } from "../compose/catalogue";
import { catalogFor } from "../experience/catalog";
import { CorpusLlmProvider } from "../llm/corpus";
import { OfflineLlmProvider } from "../llm/offline";
import { scripts } from "../wiring";
import { capabilitiesFromTools } from "./context";
import { GenuiPlanner } from "./genuiPlanner";
import { transientModel } from "./model";
import { failSandbox, namedError, offlinePlanner, recordingContext } from "./testing.test-support";

const INTENT = { objective: "sales & inventory overview", source: "user" as const };
const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" };
const CONTEXT = { dashboardId: "dash_1", ownerId: "alice", nowIso: "2026-01-15T00:00:00.000Z" };
const CORPUS_DIR = path.resolve(__dirname, "../../test/corpus/plans");

describe("GenuiPlanner.compose", () => {
  it("composes the offline plan as ops that replay to a valid Experience, in one decision", async () => {
    const { planner, provider } = offlinePlanner();
    const ctx = recordingContext();
    const input = {
      intent: INTENT,
      catalog: catalogFor("alice"),
      capabilities: capabilitiesFromTools(offlineTools()),
      context: CONTEXT,
    };
    const plan = await planner.composeDashboard(input, ctx);
    expect(plan.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(ctx.decisions.size).toBe(1);
    const exp = replay(genesis({ experienceId: "dash_1", intent: INTENT, meta: META }), plan.ops);
    expect(exp.ok).toBe(true);
    if (!exp.ok) return;
    expect(validateExperience(exp.value, catalogFor("alice"), "web").ok).toBe(true);
    expect(Object.keys(exp.value.providers)).toHaveLength(6);
    expect(Object.keys(plan.data)).toHaveLength(6); // the sample pass doubles as first paint
    expect(plan.title).toBe("Sales & Inventory Overview");
    expect(plan.fields.timeRange).toEqual({ preset: "30d" });
    expect(plan.outcome.result).toBe("clean");
    expect(plan.report.modelId).toBe("offline");
    expect(plan.report.firstAttemptValid).toBe(true);
    expect(plan.report.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
    expect(Object.keys(plan.scripts)).toHaveLength(1); // stock_status's script, content-addressed
    expect(provider.calls).toBe(1);
  });

  it("replays from the decision without calling the model or the tools again", async () => {
    const { provider, fx } = offlinePlanner();
    let mcpCalls = 0;
    const counting: TransientInvoker = {
      invokeTransient<TIn = unknown, TOut = unknown>(
        id: string,
        input: TIn,
        o?: TransientInvokeOptions
      ): Promise<TOut> {
        if (id === "mcp.invoke") mcpCalls += 1;
        return fx.invokeTransient<TIn, TOut>(id, input, o);
      },
    };
    const p = new GenuiPlanner({
      model: transientModel(fx),
      invoker: counting,
      scripts,
      modelId: "offline",
    });
    const ctx = recordingContext();
    const input = {
      intent: INTENT,
      catalog: catalogFor("alice"),
      capabilities: capabilitiesFromTools(offlineTools()),
      context: CONTEXT,
    };
    const first = await p.compose(input, ctx);
    const calls = { model: provider.calls, mcp: mcpCalls };
    expect(calls.mcp).toBeGreaterThan(0); // sampling happened INSIDE the decision
    const second = await p.compose(input, ctx);
    expect(second.ops).toEqual(first.ops);
    expect(second.report.usage).toEqual(first.report.usage);
    expect(provider.calls).toBe(calls.model);
    expect(mcpCalls).toBe(calls.mcp);
  });

  it("a thrown model call rejects compose and records nothing (a transient outage is never a replayed plan)", async () => {
    const { fx } = offlinePlanner();
    const inner = transientModel(fx);
    const model = {
      ...inner,
      generate: async (): Promise<never> => {
        throw new Error("provider down");
      },
    };
    const p = new GenuiPlanner({ model, invoker: fx, scripts, modelId: "offline" });
    const ctx = recordingContext();
    const input = {
      intent: INTENT,
      catalog: catalogFor("alice"),
      capabilities: capabilitiesFromTools(offlineTools()),
      context: CONTEXT,
    };
    await expect(p.compose(input, ctx)).rejects.toThrow("provider down");
    expect(ctx.decisions.size).toBe(0);
  });

  it("is per owner: alice's user component reaches alice's prompt and ops, never bob's", async () => {
    registerUserWidget("alice", {
      type: "alice_banner",
      canonicalShape: "",
      shape: "",
      goodFor: "alice's own banner",
      defaultSize: { w: 12, h: 2 },
      static: true,
      render: { kind: "declarative", view: { nodes: [] } } as never,
    });
    try {
      const run = async (ownerId: string) => {
        const { fx } = offlinePlanner();
        const inner = transientModel(fx);
        const prompts: string[] = [];
        // A model that uses what it is offered: it places the banner iff the catalogue names it.
        const model = {
          ...inner,
          generate: async (i: Parameters<typeof inner.generate>[0]) => {
            prompts.push(i.catalogue);
            const r = await inner.generate(i);
            if (!r.ok || !i.catalogue.includes("alice_banner")) return r;
            const banner = {
              id: "banner",
              type: "alice_banner",
              title: "Banner",
              role: "what",
              position: { x: 0, y: 40, w: 12, h: 2 },
              priority: "P2",
              config: {},
            };
            return {
              ...r,
              value: {
                ...r.value,
                components: [...r.value.components, banner as (typeof r.value.components)[number]],
              },
            };
          },
        };
        const p = new GenuiPlanner({ model, invoker: fx, scripts, modelId: "offline" });
        const plan = await p.composeDashboard(
          {
            intent: INTENT,
            catalog: catalogFor(ownerId),
            capabilities: capabilitiesFromTools(offlineTools()),
            context: { ...CONTEXT, ownerId },
          },
          recordingContext()
        );
        const kinds = plan.ops.flatMap((o) =>
          o.type === "insertNode" && o.node.kind === "semantic" ? [o.node.type] : []
        );
        return { prompts, kinds, plan };
      };
      const alice = await run("alice");
      expect(alice.prompts.every((t) => t.includes("alice_banner"))).toBe(true);
      expect(alice.plan.findings.filter((f) => f.severity === "error")).toEqual([]);
      expect(alice.kinds).toContain("alice_banner");
      const bob = await run("bob");
      expect(bob.prompts.length).toBeGreaterThan(0);
      expect(bob.prompts.some((t) => t.includes("alice_banner"))).toBe(false);
      expect(bob.kinds.length).toBeGreaterThan(0);
      expect(bob.kinds).not.toContain("alice_banner");
    } finally {
      unregisterUserWidget("alice", "alice_banner");
    }
  });

  it("re-keys the decision when the offered tools change", async () => {
    const { planner } = offlinePlanner();
    const ctx = recordingContext();
    const caps = capabilitiesFromTools(offlineTools());
    await planner.compose(
      { intent: INTENT, catalog: catalogFor("alice"), capabilities: caps, context: CONTEXT },
      ctx
    );
    await planner.compose(
      {
        intent: INTENT,
        catalog: catalogFor("alice"),
        capabilities: caps.slice(1),
        context: CONTEXT,
      },
      ctx
    );
    expect(ctx.decisions.size).toBe(2);
  });

  it("keeps what validated when a widget's wiring fails on the final attempt (partial success stays genUI policy)", async () => {
    // corpus `partial-drop`: `headline`'s script returns "bars" for a metric_card on EVERY attempt,
    // past the static gate (a per-component failure — an unknown tool would abort the whole plan).
    const { planner, provider } = offlinePlanner(CorpusLlmProvider.fromDir(CORPUS_DIR));
    const plan = await planner.composeDashboard(
      {
        intent: { objective: "corpus:partial-drop", source: "user" },
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: CONTEXT,
      },
      recordingContext()
    );
    expect(plan.outcome.result).toBe("partial");
    const inserted = plan.ops.flatMap((o) => (o.type === "insertNode" ? [o.node.id] : []));
    expect(inserted).not.toContain("headline");
    expect(inserted).toEqual(expect.arrayContaining(["revenue_trend", "by_region", "caveat"]));
    expect(plan.summary).toMatch(/dropped 1 widget/);
    expect(provider.calls).toBe(2);
    expect(plan.report.attempts).toHaveLength(2);
    expect(plan.report.firstAttemptValid).toBe(false);
    expect(plan.report.attempts[0].findings.some((f) => f.nodeId === "headline")).toBe(true);
  });

  it("a parse retry is its own attempt: firstAttemptValid is false even when the retry parses", async () => {
    const { planner } = offlinePlanner(new ParseFailsOnce());
    const plan = await planner.composeDashboard(
      {
        intent: INTENT,
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: CONTEXT,
      },
      recordingContext()
    );
    expect(plan.ops.length).toBeGreaterThan(0);
    expect(plan.report.attempts.map((a) => a.parsed)).toEqual([false, true]);
    expect(plan.report.firstAttemptValid).toBe(false);
    expect(plan.outcome.parseRetries).toBe(1);
  });

  it("a provider's hostile usage never reaches the report: refused with a warning, never summed", async () => {
    for (const bad of [
      { inputTokens: Number.NaN, outputTokens: 20 },
      { inputTokens: -1, outputTokens: 20 },
      { inputTokens: 1.5, outputTokens: 20 },
      { inputTokens: "100", outputTokens: 20 },
      {
        get inputTokens(): number {
          throw new Error("boom");
        },
        outputTokens: 20,
      },
      42,
    ]) {
      const { fx } = offlinePlanner();
      const inner = transientModel(fx);
      const model = {
        ...inner,
        generate: async (i: Parameters<typeof inner.generate>[0]) => ({
          ...(await inner.generate(i)),
          usage: bad as never,
        }),
      };
      const p = new GenuiPlanner({ model, invoker: fx, scripts, modelId: "offline" });
      const plan = await p.composeDashboard(
        {
          intent: INTENT,
          catalog: catalogFor("alice"),
          capabilities: capabilitiesFromTools(offlineTools()),
          context: CONTEXT,
        },
        recordingContext()
      );
      expect(plan.ops.length).toBeGreaterThan(0);
      expect(plan.report.usage).toBeUndefined();
      expect(plan.report.attempts[0].usage).toBeUndefined();
      expect(plan.report.attempts[0].findings.map((f) => [f.code, f.severity])).toEqual([
        ["usage-invalid", "warn"],
      ]);
      // loom-ui's readReportedUsage names the KIND of what was wrong, never the value (G7).
      const message = plan.report.attempts[0].findings[0].message;
      expect(message).toMatch(/\((inputTokens is|usage is|reading usage threw)[^)]*\)/);
      expect(message).not.toContain("boom");
      expect(plan.outcome.result).toBe("clean");
    }
  });

  it("usage that would overflow the plan total is refused, so the total stays the exact sum of what was recorded", async () => {
    const { fx } = offlinePlanner(new ParseFailsOnce());
    const inner = transientModel(fx);
    let n = 0;
    const model = {
      ...inner,
      generate: async (i: Parameters<typeof inner.generate>[0]) => {
        n += 1;
        return {
          ...(await inner.generate(i)),
          usage: { inputTokens: n === 1 ? Number.MAX_SAFE_INTEGER : 5, outputTokens: 1 },
        };
      },
    };
    const p = new GenuiPlanner({ model, invoker: fx, scripts, modelId: "offline" });
    const plan = await p.composeDashboard(
      {
        intent: INTENT,
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: CONTEXT,
      },
      recordingContext()
    );
    expect(plan.report.attempts.map((a) => a.usage)).toEqual([
      { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 },
      undefined,
    ]);
    expect(plan.report.attempts[1].findings.some((f) => f.code === "usage-invalid")).toBe(true);
    expect(plan.report.usage).toEqual({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 });
  });

  it("ops that do not validate against the caller's catalogue are never shipped (the blockingFindings gate)", async () => {
    const { planner } = offlinePlanner();
    const full = catalogFor("alice");
    const catalog = { ...full, entries: full.entries.filter((e) => e.name === "note") };
    const plan = await planner.composeDashboard(
      {
        intent: INTENT,
        catalog,
        capabilities: capabilitiesFromTools(offlineTools()),
        context: CONTEXT,
      },
      recordingContext()
    );
    expect(plan.ops).toEqual([]);
    expect(plan.findings.some((f) => f.severity === "error")).toBe(true);
    expect(plan.outcome.result).toBe("failed");
    expect(plan.report.attempts).toHaveLength(1);
    expect(plan.report.attempts[0].findings.some((f) => f.severity === "error")).toBe(true);
  });

  it("with no context (the conformance kit's call) the defaults apply and the plan still composes", async () => {
    const { planner } = offlinePlanner();
    const plan = await planner.compose(
      {
        intent: INTENT,
        catalog: catalogFor("builtins"),
        capabilities: capabilitiesFromTools(offlineTools()),
      },
      recordingContext()
    );
    expect(plan.ops.length).toBeGreaterThan(0);
    expect(plan.report.attempts).toHaveLength(1);
  });

  it("a context that does not parse is a failed plan with its attempt recorded, never a model call", async () => {
    const { planner, provider } = offlinePlanner();
    const plan = await planner.compose(
      {
        intent: INTENT,
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: { ownerId: "" },
      },
      recordingContext()
    );
    expect(plan.ops).toEqual([]);
    expect(plan.findings.map((f) => f.code)).toEqual(["context-invalid"]);
    expect(plan.report.attempts).toHaveLength(1);
    expect(plan.report.firstAttemptValid).toBe(false);
    expect(provider.calls).toBe(0);
  });
});

/** The offline provider, but its FIRST answer is not JSON (the parse-retry path). */
class ParseFailsOnce extends OfflineLlmProvider {
  private first = true;
  override async complete(req: LlmRequest): Promise<LlmResponse> {
    if (this.first) {
      this.first = false;
      return { content: "not json", stopReason: "end_turn" };
    }
    return super.complete(req);
  }
}

// A control-plane refusal inside a decider must propagate (loom-ui `isControlPlaneError`): no retry,
// no recorded failed plan. The flow fails with the real error and a re-run after the fix re-decides.
describe("GenuiPlanner.compose: a control-plane refusal during the sandbox proof", () => {
  const input = {
    intent: INTENT,
    catalog: catalogFor("alice"),
    capabilities: capabilitiesFromTools(offlineTools()),
    context: CONTEXT,
  };

  it.each([
    ["CapabilityDeniedError", (_n: number) => namedError("CapabilityDeniedError")],
    ["ExecutionCancelledError", (_n: number) => namedError("ExecutionCancelledError")],
    // the batch fails plainly; the per-script re-run is the one that is refused
    [
      "CapabilityDeniedError on the per-script re-run",
      (n: number) =>
        n === 0 ? new Error("batch crash") : namedError("CapabilityDeniedError", "per-script"),
    ],
  ])("%s rejects compose and records no decision", async (_label, fail) => {
    const { planner, fx } = offlinePlanner();
    failSandbox(fx, fail);
    const ctx = recordingContext();
    await expect(planner.composeDashboard(input, ctx)).rejects.toMatchObject({
      name: expect.stringMatching(/CapabilityDeniedError|ExecutionCancelledError/),
    });
    expect(ctx.decisions.size).toBe(0);
  });

  it("a plain sandbox crash keeps degrading to a per-component reshapeCrashed (not a refusal)", async () => {
    const { planner, fx } = offlinePlanner();
    failSandbox(fx, () => new Error("script bug"));
    const ctx = recordingContext();
    const plan = await planner.composeDashboard(input, ctx);
    expect(ctx.decisions.size).toBe(1);
    expect(plan.outcome.failureKinds).toContain("reshapeCrashed");
    expect(plan.outcome.result).toBe("partial");
  });
});
