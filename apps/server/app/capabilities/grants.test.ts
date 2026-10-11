import fs from "node:fs";
import path from "node:path";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import { readReachDeclaration } from "@loom/verify";
import { describe, expect, it } from "vitest";
import { AGENT_EFFECT_IDS } from "../agents/ids";
import { SCAN_TOOLS_STEP_ID } from "../flows/tool-watch/ids";
import * as LLM from "../llm/effects";
import { flowModules } from "../loom.gen";
import { VERIFY_REACH } from "../verifyReach";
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

/** Every registered flow, by its declared id — the same set defineConfig gets. */
const FLOWS_BY_ID = new Map(
  flowModules
    .flatMap((m) => Object.values(m as Record<string, unknown>))
    .filter(
      (
        v
      ): v is {
        definition: {
          id: string;
          effectClass?: string;
          steps: readonly { id: string; toolId?: string; effectClass?: string }[];
        };
      } => typeof v === "object" && v !== null && "definition" in v
    )
    .map((f) => [f.definition.id, f])
);

/** Step factories → the effect each dispatches to. */
const FACTORY: Record<string, string> = {
  mcpInvoke$: MCP_INVOKE_TOOL_ID,
  sandboxEval$: SANDBOX_TOOL_ID,
};

/** Step-id constants that live in their own leaf module (see flows/tool-watch/ids.ts). */
const KNOWN_IDS: Record<string, string> = { SCAN_TOOLS_STEP_ID };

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
  if (/(?<!function )\brunAgentLoop\s*\(/.test(src)) for (const id of AGENT_EFFECT_IDS) out.add(id);
  for (const [factory, id] of Object.entries(FACTORY)) {
    if (new RegExp(`\\b${factory.replace("$", "\\$")}\\s*[(<]`).test(src)) out.add(id);
  }
  // A planner call (planner/instance.ts): the planner's model effect AND its tool samples / sandbox
  // proofs all run TRANSIENTLY inside a ctx.decide, AS the calling flow (the decide scope carries its
  // real workflowId, loom L30), so
  // no `llmStep$` / `mcpInvoke$` / `sandboxEval$` names them. The call sites are the declaration:
  // `planner("<flow>").composeDashboard(` spends llm.generate, `.reviseDashboard(` llm.refine,
  // `reviseForDrift(` llm.repair — and EVERY planner call reaches mcp.invoke and sandbox.eval,
  // credited here explicitly. They must NOT be left to ride on a legacy executor that happens to
  // sit in the same import closure: when that is deleted, the "tidy" fix would strip them from
  // FLOW_GRANTS and deny the planner's tool samples and sandbox proofs in production.
  // Only a call that NAMES its flow counts — the planner module's own definitions are not call
  // sites, and every flow imports them.
  const plannerReach = [MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID];
  if (/\bplanner\(\s*"[^"]+"\s*\)\s*\.composeDashboard\s*\(/.test(src)) {
    out.add(LLM.LLM_GENERATE);
    for (const id of plannerReach) out.add(id);
  }
  if (/\bplanner\(\s*"[^"]+"\s*\)\s*\.reviseDashboard\s*\(/.test(src)) {
    out.add(LLM.LLM_REFINE);
    for (const id of plannerReach) out.add(id);
  }
  if (/(?<!function )\breviseForDrift\s*\(/.test(src)) {
    out.add(LLM.LLM_REPAIR);
    for (const id of plannerReach) out.add(id);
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
      // `id: SOME_CONST` — from this module, or from the small set of id
      // constants that are deliberately exported as leaves so the grant table and
      // the effect-class map can name them without importing a flow.
      const val = new RegExp(`${id[2]}\\s*=\\s*"([^"]+)"`).exec(src)?.[1] ?? KNOWN_IDS[id[2]];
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
    // capability registry, which imports all five capability flows.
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

/** Every file in a flow's import closure (stopping at other flows' entries), the entry included. */
function closureFiles(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (seen.has(file) || !fs.existsSync(file)) continue;
    seen.add(file);
    if (file !== entry && isFlowEntry(file)) continue;
    const src = fs.readFileSync(file, "utf-8");
    for (const m of src.matchAll(/from\s+"([^"]+)"/g)) {
      const r = resolveImport(file, m[1]);
      if (r !== undefined) stack.push(r);
    }
  }
  return seen;
}

/** Every non-test .ts file under the app. */
function appSources(dir = APP): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : appSources(f);
    return f.endsWith(".ts") && !/\.test(-support)?\.ts$/.test(f) ? [f] : [];
  });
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
    expect(reach.size).toBeGreaterThanOrEqual(11); // was 12; 6.3 D1b deleted hydrate-blueprint and repair-manifest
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

  it("grants the transient read path exactly its two effects", () => {
    // Not a flow, so no closure covers it — hydration invokes these through
    // invokeTransient, which the authorizer gates identically.
    //
    // Asserted as an exact list on purpose: this row is the one place authority can
    // be widened without a flow to justify it, so growth has to be deliberate.
    expect(FLOW_GRANTS[TRANSIENT_PRINCIPAL]).toEqual([MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID]);
  });

  it("gives the read path no model access at all", () => {
    // A read renders; it does not compose, refine, translate or author a script.
    // Those are flows, with durable logs behind them.
    const transient = FLOW_GRANTS[TRANSIENT_PRINCIPAL];
    for (const id of [LLM.LLM_GENERATE, LLM.LLM_REFINE, LLM.LLM_RESHAPE, LLM.LLM_REPAIR]) {
      expect(transient).not.toContain(id);
    }
  });

  it("keeps the spine narrower than the children it spawns", () => {
    // The point of delegation: run-workflow can start a generate-dashboard child
    // without itself holding llm.generate.
    expect(FLOW_GRANTS["run-workflow"]).not.toContain(LLM.LLM_GENERATE);
    expect(FLOW_GRANTS["generate-dashboard"]).toContain(LLM.LLM_GENERATE);
  });

  it("matches what each flow DECLARES it reaches (flow$ steps)", () => {
    // Three artifacts now describe the same set, and all three must agree:
    //   • the import closure — what the source actually reaches (this file)
    //   • FLOW_GRANTS       — what K2 permits at runtime
    //   • flow$({ steps })  — what loom's verify tier examines
    // loom's own `capability-compat` compares the last two, so it cannot catch a
    // `ctx.run` that nobody declared: both sides would be equally wrong. The
    // closure is the only one derived from reality, which is why it anchors this.
    for (const [flowId, needed] of reach) {
      const declared = new Set(
        (FLOWS_BY_ID.get(flowId)?.definition.steps ?? []).map((s) => s.toolId ?? s.id)
      );
      expect([...declared].sort(), `flow$({ steps }) for "${flowId}"`).toEqual([...needed].sort());
    }
  });

  it("declares an effect class for every flow and every declared step", () => {
    // An unclassified effect makes `effect-class` report "partially verified"
    // rather than clean — honest, but it is coverage we can simply have.
    for (const [flowId, flow] of FLOWS_BY_ID) {
      expect(flow.definition.effectClass, `flow "${flowId}" declares no effectClass`).toBeDefined();
      for (const step of flow.definition.steps) {
        expect(step.effectClass, `step "${step.id}" in "${flowId}"`).toBeDefined();
      }
    }
  });

  it("credits a planner call with the model effect AND the tool/sandbox reach, on its own", () => {
    // Simulates compose/executor.ts (the legacy loop) being deleted: a flow whose ONLY evidence is
    // the planner call must still reach mcp.invoke and sandbox.eval, or the grant row gets
    // "tidied" and production denies the planner's tool samples and sandbox proofs.
    const generate = effectsIn('await planner("x").composeDashboard(a, b);');
    expect([...generate].sort()).toEqual(
      [LLM.LLM_GENERATE, MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID].sort()
    );
    const refine = effectsIn('await planner("x").reviseDashboard(a, b);');
    expect([...refine].sort()).toEqual(
      [LLM.LLM_REFINE, MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID].sort()
    );
    const repair = effectsIn('await reviseForDrift(driftReviser("x"), a);');
    expect([...repair].sort()).toEqual(
      [LLM.LLM_REPAIR, MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID].sort()
    );
  });

  it("agrees with the planner reach declared to @loom/verify (two independent statements)", () => {
    // Scope of this check: it compares two HAND-MAINTAINED tables — the regex derivation above and
    // the declarations in verifyReach.ts — and catches only a DIVERGENCE between them (someone
    // edits one and not the other). It says nothing about whether either matches the code. That is
    // covered by verifyReach.test.ts, which records what the real planner calls (`recordReach`) and
    // fails on an under-declaration, and by its compiler-derived scan that every ctx hand-off in a
    // flow has a declaration.
    const declared = (key: string) =>
      [...(readReachDeclaration(VERIFY_REACH[key])?.transient ?? [])].sort();
    const derived = (src: string) => [...effectsIn(src)].sort();
    expect(declared('planner("generate-dashboard").composeDashboard')).toEqual(
      derived('await planner("x").composeDashboard(a, b);')
    );
    expect(declared('planner("refine-dashboard").reviseDashboard')).toEqual(
      derived('await planner("x").reviseDashboard(a, b);')
    );
    expect(declared("reviseForDrift")).toEqual(
      derived('await reviseForDrift(driftReviser("x"), a);')
    );
  });

  it("keeps mcp.invoke and sandbox.eval on the planner-driven flows' rows", () => {
    for (const flowId of ["generate-dashboard", "refine-dashboard", "repair-experience"]) {
      expect(FLOW_GRANTS[flowId], flowId).toContain(MCP_INVOKE_TOOL_ID);
      expect(FLOW_GRANTS[flowId], flowId).toContain(SANDBOX_TOOL_ID);
    }
  });

  it('names, in every planner("X") / driftReviser("X") literal, the flow that owns the call', () => {
    // planner(X) runs as flow X at runtime (the decide scope); the static table above derives a flow's reach
    // from the files IT imports. If a literal sits where flow X does not own it, the two disagree:
    // the table credits one flow and the runtime spends another's row.
    const owners = new Map<string, Set<string>>(); // file -> flow dirs whose closure holds it
    for (const dir of fs.readdirSync(path.join(APP, "flows"))) {
      const entry = path.join(APP, "flows", dir, "flow.ts");
      if (!fs.existsSync(entry)) continue;
      for (const f of closureFiles(entry)) {
        if (!owners.has(f)) owners.set(f, new Set());
        owners.get(f)?.add(dir);
      }
    }
    let literals = 0;
    for (const file of appSources()) {
      // verifyReach.ts holds callee-TEXT keys for verify.reach, not call sites.
      if (path.basename(file) === "verifyReach.ts") continue;
      const src = fs.readFileSync(file, "utf-8");
      for (const m of src.matchAll(/\b(?:planner|driftReviser)\(\s*"([^"]+)"\s*\)/g)) {
        literals++;
        const flow = m[1];
        const underFlow = file.startsWith(path.join(APP, "flows", flow) + path.sep);
        const onlyThatFlow =
          [...(owners.get(file) ?? [])].every((d) => d === flow) && owners.has(file);
        expect(
          underFlow || onlyThatFlow,
          `${path.relative(APP, file)} names planner "${flow}" but is not under flows/${flow}/ nor imported only by it`
        ).toBe(true);
      }
    }
    // Not vacuous: the three planner-driven flows each have a literal.
    expect(literals).toBeGreaterThanOrEqual(3);
  });
});
