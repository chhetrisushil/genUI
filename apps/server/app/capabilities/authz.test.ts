import { EffectRuntime, ToolEffect } from "@loomwork/effect-runtime";
import type { EffectContext } from "@loomwork/effect-runtime";
import { signDelegation } from "@loomwork/effect-runtime";
import { orchestrationPrincipalCodec } from "@loomwork/orchestration";
import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loomwork/plugin-sandbox";
import type { TransientInvoker } from "@loomwork/ui-hydration";
import type { DecideScope } from "@loomwork/ui-planner";
import { describe, expect, it, vi } from "vitest";
import { LLM_GENERATE, LLM_REPAIR } from "../llm/effects";
import { bindPlannerRuntime, planner } from "../planner/instance";
import { DELEGATION_SECRET, capabilityAuthorizer, resolveDelegationSecret } from "./authz";
import { TRANSIENT_PRINCIPAL } from "./grants";

// ── The ring, exercised through a real EffectRuntime ─────────────────────────
// grants.test.ts proves the TABLE matches the flows. This proves the table is
// actually WIRED and enforced — a distinction worth drawing, because the shared
// test harness (test/loomHarness.ts) builds its own unauthorized EffectRuntime,
// so a green flow suite says nothing about the protection ring.

/** An EffectRuntime carrying the real app authorizer and a few no-op effects. */
function ring() {
  // NOTE the positional shape: `EffectRuntime(middleware, options)`. Passing
  // `{ authorizer }` as the FIRST argument type-checks (it is read as a
  // middleware list) and silently installs no ring at all — which is exactly how
  // the first draft of this file passed while asserting nothing.
  const fx = new EffectRuntime([], { authorizer: capabilityAuthorizer() });
  for (const id of [MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID, LLM_GENERATE, LLM_REPAIR]) {
    fx.register(id, new ToolEffect(async () => "ok"));
  }
  return fx;
}

const ctx = (workflowId: string, principal?: EffectContext["principal"]): EffectContext => ({
  executionId: `x-${workflowId}`,
  stepId: "s1",
  workflowId,
  attempt: 1,
  emit: () => {},
  ...(principal !== undefined && { principal }),
});

/** The journaled seam — the same entry point a `ctx.run` step goes through. K2
 * is checked identically on the ambient seam, so one path exercises both. */
const invoke = (fx: EffectRuntime, toolId: string, c: EffectContext) => fx.execute(toolId, {}, c);

describe("the capability ring", () => {
  it("admits an effect a flow's own row grants", async () => {
    await expect(invoke(ring(), LLM_GENERATE, ctx("generate-dashboard"))).resolves.toBe("ok");
  });

  it("refuses an effect the flow does not hold", async () => {
    // generate-dashboard holds llm.generate + mcp.invoke + sandbox.eval; it has no
    // business reaching another capability's model effect. Before the ring existed
    // every flow could invoke every registered effect.
    await expect(invoke(ring(), LLM_REPAIR, ctx("generate-dashboard"))).rejects.toThrow(
      /not granted to "generate-dashboard"/
    );
  });

  it("refuses every effect to a flow with no row", async () => {
    await expect(invoke(ring(), LLM_GENERATE, ctx("not-a-flow"))).rejects.toThrow(/no grants/);
  });

  it("admits the transient read path its two effects", async () => {
    // Hydration runs outside a durable execution; loom stamps workflowId
    // "transient" and the authorizer gates that seam identically. Content
    // localization needs no grant at all now — it is a catalogue lookup.
    const fx = ring();
    await expect(invoke(fx, MCP_INVOKE_TOOL_ID, ctx(TRANSIENT_PRINCIPAL))).resolves.toBe("ok");
    await expect(invoke(fx, SANDBOX_TOOL_ID, ctx(TRANSIENT_PRINCIPAL))).resolves.toBe("ok");
    await expect(invoke(fx, LLM_GENERATE, ctx(TRANSIENT_PRINCIPAL))).rejects.toThrow(
      /Capability denied/
    );
  });
});

/**
 * A `DecideScope` shaped exactly like loom's `WorkflowContext.decide` builds it (L30): the call
 * runs AS the deciding execution — its real workflowId/executionId and full principal.
 */
function scopeOf(
  fx: EffectRuntime,
  workflowId: string,
  principal?: EffectContext["principal"]
): DecideScope {
  return {
    invokeTransient: (toolId, input, o) =>
      fx.invokeTransient(toolId, input, {
        as: { workflowId, executionId: `x-${workflowId}`, callKey: "decide:d:0" },
        ...(o?.signal !== undefined && { signal: o.signal }),
        ...(principal !== undefined && { principal }),
      }),
  };
}

describe("a planner's calls run as the deciding flow (L30), not as the read path", () => {
  /** The invoker `planner()` builds for a decider running under `scope`. */
  function plannerInvoker(fx: EffectRuntime, scope: DecideScope): TransientInvoker {
    bindPlannerRuntime(fx);
    const p = planner("generate-dashboard") as unknown as {
      opts: { invoker: (s: DecideScope) => TransientInvoker };
    };
    return p.opts.invoker(scope);
  }

  it("admits the effects the deciding flow's own row holds, under its real workflowId", async () => {
    const fx = ring();
    const inv = plannerInvoker(fx, scopeOf(fx, "generate-dashboard"));
    await expect(inv.invokeTransient(LLM_GENERATE, {})).resolves.toBe("ok");
    await expect(inv.invokeTransient(MCP_INVOKE_TOOL_ID, {})).resolves.toBe("ok");
  });

  it("DENIES a planner call from a flow lacking the grant, naming that flow", async () => {
    const fx = ring();
    const inv = plannerInvoker(fx, scopeOf(fx, "repair-experience"));
    await expect(inv.invokeTransient(LLM_GENERATE, {})).rejects.toThrow(
      /not granted to "repair-experience"/
    );
  });

  it("denies a flow with no row, and leaves the read path as narrow as it was", async () => {
    const fx = ring();
    await expect(
      plannerInvoker(fx, scopeOf(fx, "not-a-flow")).invokeTransient(LLM_GENERATE, {})
    ).rejects.toThrow(/no grants/);
    await expect(invoke(fx, LLM_GENERATE, ctx(TRANSIENT_PRINCIPAL))).rejects.toThrow(
      /Capability denied/
    );
  });

  it("refuses a caller-supplied identity: the scope IS the identity", async () => {
    const fx = ring();
    const inv = plannerInvoker(fx, scopeOf(fx, "generate-dashboard"));
    await expect(
      inv.invokeTransient(LLM_GENERATE, {}, { principal: { actor: "mallory" } })
    ).rejects.toThrow(/option "principal" is fixed by the decide scope/);
  });

  it("applies a NARROWER delegation to a planner call (was: dropped, issue #182)", async () => {
    // The planner's call now carries the deciding execution's actor + delegation token, so
    // DelegationAuthorizer intersects the conferred subset with the row — exactly as it does for
    // the same child calling directly.
    const narrow = signDelegation(DELEGATION_SECRET, "child-exec-1", [SANDBOX_TOOL_ID]);
    const held = { actor: "child-exec-1", delegation: narrow };
    const fx = ring();
    await expect(invoke(fx, LLM_GENERATE, ctx("generate-dashboard", held))).rejects.toThrow(
      /not in the delegated grant set/
    );
    const inv = plannerInvoker(fx, scopeOf(fx, "generate-dashboard", held));
    await expect(inv.invokeTransient(LLM_GENERATE, {})).rejects.toThrow(
      /not in the delegated grant set/
    );
    // ...and an effect inside the token AND the row is still admitted.
    await expect(inv.invokeTransient(SANDBOX_TOOL_ID, {})).resolves.toBe("ok");
  });

  it("refuses a forged delegation token on a planner call", async () => {
    const forged = signDelegation("a-secret-we-did-not-issue", "child-exec-1", [LLM_GENERATE]);
    const fx = ring();
    const inv = plannerInvoker(
      fx,
      scopeOf(fx, "generate-dashboard", { actor: "child-exec-1", delegation: forged })
    );
    await expect(inv.invokeTransient(LLM_GENERATE, {})).rejects.toThrow(/signature invalid/);
  });
});

describe("delegation (K12.4)", () => {
  const child = "child-exec-1";
  const held = (grants: string[]) => ({
    actor: child,
    delegation: signDelegation(DELEGATION_SECRET, child, grants),
  });

  it("admits an effect inside both the token and the flow's row", async () => {
    await expect(
      invoke(ring(), LLM_REPAIR, ctx("repair-experience", held([LLM_REPAIR, SANDBOX_TOOL_ID])))
    ).resolves.toBe("ok");
  });

  it("refuses an effect the parent did not confer", async () => {
    // The attenuation itself: repair-experience's row allows sandbox.eval, but this
    // child was handed only llm.repair.
    await expect(
      invoke(ring(), SANDBOX_TOOL_ID, ctx("repair-experience", held([LLM_REPAIR])))
    ).rejects.toThrow(/not in the delegated grant set/);
  });

  it("refuses a WIDENED token — the row is still the ceiling", async () => {
    // A token naming more than the callee's own authority must not escalate. This
    // is the property that makes delegation safe to mint at all.
    await expect(
      invoke(ring(), LLM_GENERATE, ctx("repair-experience", held([LLM_GENERATE])))
    ).rejects.toThrow(/the callee itself lacks/);
  });

  it("refuses a forged token", async () => {
    await expect(
      invoke(
        ring(),
        LLM_REPAIR,
        ctx("repair-experience", {
          actor: child,
          delegation: signDelegation("a-secret-we-did-not-issue", child, [LLM_REPAIR]),
        })
      )
    ).rejects.toThrow(/signature invalid/);
  });

  it("refuses a token presented by someone other than its holder", async () => {
    // Holder binding: a captured token is otherwise a confused deputy.
    await expect(
      invoke(
        ring(),
        LLM_REPAIR,
        ctx("repair-experience", { ...held([LLM_REPAIR]), actor: "someone-else" })
      )
    ).rejects.toThrow(/issued to/);
  });
});

describe("resolveDelegationSecret", () => {
  const good = "0123456789abcdef0123";
  it("uses a configured secret in any mode", () => {
    expect(resolveDelegationSecret({ GENUI_DELEGATION_SECRET: good, NODE_ENV: "production" })).toBe(
      good
    );
  });
  it("production refuses to start without (or with a short) secret", () => {
    expect(() => resolveDelegationSecret({ NODE_ENV: "production" })).toThrow(
      /GENUI_DELEGATION_SECRET/
    );
    expect(() =>
      resolveDelegationSecret({ NODE_ENV: "production", GENUI_DELEGATION_SECRET: "short" })
    ).toThrow(/GENUI_DELEGATION_SECRET/);
  });
  it("dev falls back to a random secret and warns", () => {
    const warn = vi.fn();
    expect(resolveDelegationSecret({}, warn)).toMatch(/^[0-9a-f]{64}$/);
    expect(warn).toHaveBeenCalledOnce();
  });

  // WHY production must pin it: loom restores a recovered child's delegated grants from a
  // ref MACed under this secret. A ref written by one boot does not verify under another
  // boot's secret, so the child comes back with no grants at all.
  it("a child's principal ref restores under the same secret and not under a fresh one", async () => {
    const token = signDelegation(good, "child-1", ["llm.generate"]);
    const ref = orchestrationPrincipalCodec(good).toRef({ actor: "child-1", delegation: token });
    expect(ref).toBeTypeOf("string");
    const at = { executionId: "child-1" };
    const sameBoot = await orchestrationPrincipalCodec(good).fromRef(ref as string, at);
    expect(sameBoot).toMatchObject({ actor: "child-1" });
    const nextBoot = orchestrationPrincipalCodec(resolveDelegationSecret({}, () => {}));
    expect(await nextBoot.fromRef(ref as string, at)).toBeUndefined();
  });
});
