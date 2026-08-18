import fs from "node:fs";
import path from "node:path";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import { describe, expect, it } from "vitest";
import { AGENT_EFFECT_IDS } from "../agents/loop";
import * as LLM from "../llm/effects";
import { FLOW_GRANTS, TRANSIENT_PRINCIPAL } from "./grants";

// ── The grant table must equal what each flow can statically reach ───────────
// FLOW_GRANTS is the K2 ceiling AND the delegated subset conferred on a child, so
// a stale entry is a live authorization defect in both directions: too little
// breaks a flow in production (a capability denial is TERMINAL for an agent
// turn), too much silently re-widens the ring.
//
// This deliberately does NOT read loom's `runnerReach` (nor the checked-in
// manifest). That analysis reads the runner SOURCE REGION, which is a lower bound
// for genUI — a `ctx.run` inside a helper the runner calls is invisible to it,
// and trusting it produced a table that broke generate-dashboard and tool-watch
// on first boot. See the note in grants.ts. This walks the transitive import
// closure instead, which is sound (over-approximating) for a ceiling.

const APP = path.resolve(__dirname, "..");

/** Step factories → the effect each dispatches to. */
const FACTORY: Record<string, string> = {
  mcpInvoke$: MCP_INVOKE_TOOL_ID,
  sandboxEval$: SANDBOX_TOOL_ID,
};

const LLM_IDS = Object.entries(LLM).filter(
  ([k, v]) => k.startsWith("LLM_") && typeof v === "string"
) as [string, string][];

const isFlowEntry = (f: string): boolean => /\/flows\/[^/]+\/flow\.ts$/.test(f);

function resolveImport(from: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [`${base}.ts`, path.join(base, "index.ts")]) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

/** Effect ids a single module can dispatch to. */
function effectsIn(src: string): Set<string> {
  const out = new Set<string>();
  // ADR 0087 — the ReAct loop dispatches by TOOL NAME through ctx.execute, and
  // those names live in a data table (AGENT_TOOL_SPECS), not in a step$ call, so
  // no amount of source scanning finds them. A module that runs the loop reaches
  // the whole menu. AGENT_EFFECT_IDS is the single declaration both this check and
  // the grant row read, so the two move together by construction — the drift that
  // IS possible (registered but undeclared, or the reverse) is caught in
  // agents/taint.test.ts against the real registration.
  if (/\brunAgentLoop\s*\(/.test(src)) for (const id of AGENT_EFFECT_IDS) out.add(id);
  for (const [factory, id] of Object.entries(FACTORY)) {
    if (new RegExp(`\\b${factory.replace("$", "\\$")}\\s*[(<]`).test(src)) out.add(id);
  }
  for (const m of src.matchAll(/llmStep\$[^(]*\(\s*[^,]+,\s*(LLM_[A-Z_]+)\s*\)/g)) {
    const hit = LLM_IDS.find(([name]) => name === m[1]);
    // An LLM_* constant we cannot resolve means a new effect exists that this
    // derivation does not know about — a failure, not something to skip.
    expect(hit, `unknown LLM effect constant ${m[1]}`).toBeDefined();
    if (hit) out.add(hit[1]);
  }
  // `step$({ … })` — loom resolves a step's effect as `toolId ?? id`, so a
  // handler$ step with no toolId is gated under its own id.
  for (const m of src.matchAll(/step\$\(\{([\s\S]{0,400}?)\}\)/g)) {
    const toolId = /toolId:\s*"([^"]+)"/.exec(m[1])?.[1];
    const id = /id:\s*(?:"([^"]+)"|([A-Z_]+))/.exec(m[1]);
    if (toolId) out.add(toolId);
    else if (id?.[1]) out.add(id[1]);
    else if (id?.[2]) {
      // `id: SOME_CONST` — resolve it from the same module.
      const val = new RegExp(`${id[2]}\\s*=\\s*"([^"]+)"`).exec(src)?.[1];
      expect(val, `unresolvable step id constant ${id[2]}`).toBeDefined();
      if (val) out.add(val);
    }
  }
  return out;
}

/** Every effect reachable from a flow module through relative imports. */
function closure(entry: string): Set<string> {
  const seen = new Set<string>();
  const effects = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (seen.has(file) || !fs.existsSync(file)) continue;
    seen.add(file);
    // Another flow's module: those effects run in ITS execution under ITS
    // workflowId, so they are not this flow's authority. run-workflow imports the
    // capability registry, which imports all four capability flows.
    if (file !== entry && isFlowEntry(file)) continue;
    const src = fs.readFileSync(file, "utf-8");
    for (const e of effectsIn(src)) effects.add(e);
    for (const m of src.matchAll(/from\s+"([^"]+)"/g)) {
      const r = resolveImport(file, m[1]);
      if (r !== undefined) stack.push(r);
    }
  }
  return effects;
}

/** flowId → statically reachable effects, for every flow on disk. */
function reachByFlow(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const dir of fs.readdirSync(path.join(APP, "flows"))) {
    const entry = path.join(APP, "flows", dir, "flow.ts");
    if (!fs.existsSync(entry)) continue;
    const src = fs.readFileSync(entry, "utf-8");
    // The flow's declared id, which is the workflowId the ring authorizes under.
    const flowId = /flow\$\(\{[\s\S]{0,200}?id:\s*"([^"]+)"/.exec(src)?.[1] ?? dir;
    out.set(flowId, closure(entry));
  }
  return out;
}

describe("FLOW_GRANTS", () => {
  const reach = reachByFlow();

  it("found every flow on disk", () => {
    // Guards the whole suite against going vacuous if the layout changes.
    expect(reach.size).toBeGreaterThanOrEqual(12);
  });

  it("has an entry for every flow", () => {
    // A flow missing from the table is denied every effect at runtime.
    for (const flowId of reach.keys()) {
      expect(FLOW_GRANTS, `flow "${flowId}" has no grant entry`).toHaveProperty(flowId);
    }
  });

  it("grants exactly what each flow can reach", () => {
    for (const [flowId, needed] of reach) {
      expect([...(FLOW_GRANTS[flowId] ?? [])].sort(), `grants for "${flowId}"`).toEqual(
        [...needed].sort()
      );
    }
  });

  it("declares no grants for a flow that no longer exists", () => {
    const known = new Set([...reach.keys(), TRANSIENT_PRINCIPAL]);
    expect(Object.keys(FLOW_GRANTS).filter((k) => !known.has(k))).toEqual([]);
  });

  it("grants the transient read path its two effects", () => {
    // Not a flow, so no closure covers it — hydration invokes these through
    // invokeTransient, which the authorizer gates identically.
    expect(FLOW_GRANTS[TRANSIENT_PRINCIPAL]).toEqual([MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID]);
  });

  it("keeps the spine narrower than the children it spawns", () => {
    // The point of delegation: run-workflow can start a generate-dashboard child
    // without itself holding llm.generate.
    expect(FLOW_GRANTS["run-workflow"]).not.toContain(LLM.LLM_GENERATE);
    expect(FLOW_GRANTS["generate-dashboard"]).toContain(LLM.LLM_GENERATE);
  });
});
