import type { TransientInvoker } from "@loom-ui/hydration";
import { EffectRuntime, ToolEffect } from "@loom/effect-runtime";
import type { EffectContext } from "@loom/effect-runtime";
import { signDelegation } from "@loom/effect-runtime";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import { describe, expect, it } from "vitest";
import { LLM_GENERATE, LLM_REPAIR } from "../llm/effects";
import { bindPlannerRuntime, planner } from "../planner/instance";
import { DELEGATION_SECRET, capabilityAuthorizer } from "./authz";
import { GRANT_SET, TRANSIENT_PRINCIPAL } from "./grants";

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

describe("a planner's transient calls spend their flow's grants", () => {
  // A planner runs inside ctx.decide, on loom's transient seam, which stamps workflowId
  // "transient". Each flow's planner names itself in the principal chain (GRANT_SET).
  const as = (flow: string) => ctx(TRANSIENT_PRINCIPAL, { [GRANT_SET]: flow });

  it("admits the model effect the named flow holds", async () => {
    await expect(invoke(ring(), LLM_GENERATE, as("generate-dashboard"))).resolves.toBe("ok");
    await expect(invoke(ring(), MCP_INVOKE_TOOL_ID, as("generate-dashboard"))).resolves.toBe("ok");
  });

  it("refuses an effect the named flow does not hold", async () => {
    await expect(invoke(ring(), LLM_REPAIR, as("generate-dashboard"))).rejects.toThrow(
      /not granted to "generate-dashboard"/
    );
  });

  it("refuses a name that is no flow", async () => {
    await expect(invoke(ring(), LLM_GENERATE, as("not-a-flow"))).rejects.toThrow(/no grants/);
  });

  it("leaves the read path as narrow as it was when a call names nothing", async () => {
    await expect(invoke(ring(), LLM_GENERATE, ctx(TRANSIENT_PRINCIPAL))).rejects.toThrow(
      /Capability denied/
    );
    await expect(invoke(ring(), LLM_GENERATE, as(TRANSIENT_PRINCIPAL))).rejects.toThrow(
      /Capability denied/
    );
  });

  it("is honoured on the transient seam only: a durable flow cannot borrow another's row", async () => {
    await expect(
      invoke(ring(), LLM_GENERATE, ctx("repair-manifest", { [GRANT_SET]: "generate-dashboard" }))
    ).rejects.toThrow(/not granted to "repair-manifest"/);
  });

  it("is what planner() stamps on every call it makes", async () => {
    const seen: unknown[] = [];
    bindPlannerRuntime({
      invokeTransient: (async (_id: string, _in: unknown, opts?: { principal?: unknown }) => {
        seen.push(opts?.principal);
        return {};
      }) as TransientInvoker["invokeTransient"],
    });
    const p = planner("refine-dashboard") as unknown as {
      opts: { invoker: TransientInvoker };
    };
    await p.opts.invoker.invokeTransient(LLM_GENERATE, {}, { principal: { actor: "alice" } });
    expect(seen).toEqual([{ actor: "alice", [GRANT_SET]: "refine-dashboard" }]);
  });

  it("KNOWN LIMITATION: a narrower delegation is NOT applied to planner calls", async () => {
    // planner() stamps only GRANT_SET: it carries no actor and no delegation token, because the
    // transient seam has no decider attribution (loom follow-up: decider-attributed transient
    // invocation). So DelegationAuthorizer falls through to the flow's FULL row. Harmless today
    // (the delegated set equals FLOW_GRANTS); this pins the gap so a narrower conferred set is not
    // assumed to bind a planner. Contrast: the same child, calling directly, IS narrowed.
    const narrow = signDelegation(DELEGATION_SECRET, "child-exec-1", [SANDBOX_TOOL_ID]);
    const fx = ring();
    await expect(
      invoke(
        fx,
        LLM_GENERATE,
        ctx("generate-dashboard", { actor: "child-exec-1", delegation: narrow })
      )
    ).rejects.toThrow(/not in the delegated grant set/);
    // The planner's call for that same flow carries no token, so llm.generate is admitted.
    await expect(
      invoke(fx, LLM_GENERATE, ctx(TRANSIENT_PRINCIPAL, { [GRANT_SET]: "generate-dashboard" }))
    ).resolves.toBe("ok");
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
      invoke(ring(), LLM_REPAIR, ctx("repair-manifest", held([LLM_REPAIR, SANDBOX_TOOL_ID])))
    ).resolves.toBe("ok");
  });

  it("refuses an effect the parent did not confer", async () => {
    // The attenuation itself: repair-manifest's row allows sandbox.eval, but this
    // child was handed only llm.repair.
    await expect(
      invoke(ring(), SANDBOX_TOOL_ID, ctx("repair-manifest", held([LLM_REPAIR])))
    ).rejects.toThrow(/not in the delegated grant set/);
  });

  it("refuses a WIDENED token — the row is still the ceiling", async () => {
    // A token naming more than the callee's own authority must not escalate. This
    // is the property that makes delegation safe to mint at all.
    await expect(
      invoke(ring(), LLM_GENERATE, ctx("repair-manifest", held([LLM_GENERATE])))
    ).rejects.toThrow(/the callee itself lacks/);
  });

  it("refuses a forged token", async () => {
    await expect(
      invoke(
        ring(),
        LLM_REPAIR,
        ctx("repair-manifest", {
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
        ctx("repair-manifest", { ...held([LLM_REPAIR]), actor: "someone-else" })
      )
    ).rejects.toThrow(/issued to/);
  });
});
