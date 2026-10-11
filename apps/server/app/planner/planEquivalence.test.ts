import * as fs from "node:fs";
import * as path from "node:path";
import { type Experience, genesis, replay } from "@loom-ui/core";
import { seal } from "@loom-ui/core/log";
import { describe, expect, it } from "vitest";
import { offlineTools } from "../../test/fixtures";
import { planToArtifacts } from "../compose/publicLayout";
import { generatePlanSchema } from "../compose/validate";
import { catalogFor } from "../experience/catalog";
import { CorpusLlmProvider, loadCorpus } from "../llm/corpus";
import { capabilitiesFromTools } from "./context";
import { planFromExperience } from "./genuiPlanner";
import { offlinePlanner, recordingContext } from "./testing.test-support";

// ── The planner's output is byte-stable across the plan-IR refactor (6.3 D1c) ─────────────────
// D1c renamed and relocated the planner's internal plan model (PublicLayout + manifest ->
// PlanLayout + PlanManifest) and moved its helpers. Behaviour must not move: this suite runs the
// REAL planner (offline model, fake MCP, the real sandbox) over representative intents and
// compares everything it ships (ops, findings, fields, title, summary, first-paint data, scripts,
// outcome) with a golden captured on the commit BEFORE the refactor, and the same for a revise and
// for the plan projection the revise prompt is built from. It only touches the planner's public
// API, so it is independent of the internal names. Regenerate deliberately with
// `GENUI_UPDATE_GOLDEN=1` (a diff in the golden IS a behaviour change and needs its own reason).

const GOLDEN = path.resolve(__dirname, "../../test/golden/planner-equivalence.json");
const CORPUS_DIR = path.resolve(__dirname, "../../test/corpus/plans");
const CONTEXT = { dashboardId: "dash_1", ownerId: "alice", nowIso: "2026-01-15T00:00:00.000Z" };
const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" };

const INTENTS = [
  "sales & inventory overview", // the offline composer's own six-widget plan
  "corpus:single-metric",
  "corpus:static-mixed",
  "corpus:dependent-chain",
  "corpus:overlapping-positions",
  "corpus:wizard-view",
  "corpus:rtl-and-long-titles",
  "corpus:partial-drop", // a widget dropped on the last attempt: the partial-success policy
];

const input = (objective: string) => ({
  intent: { objective, source: "user" as const },
  catalog: catalogFor("alice"),
  capabilities: capabilitiesFromTools(offlineTools()),
  context: CONTEXT,
});

/** Everything the planner ships, minus nothing: JSON round-tripped so `undefined` keys vanish. */
const shipped = (p: {
  ops: unknown;
  findings: unknown;
  fields: unknown;
  title?: unknown;
  summary: unknown;
  data: unknown;
  scripts: unknown;
  outcome?: unknown;
}) =>
  JSON.parse(
    JSON.stringify({
      ops: p.ops,
      findings: p.findings,
      fields: p.fields,
      title: p.title,
      summary: p.summary,
      data: p.data,
      scripts: p.scripts,
      outcome: p.outcome,
    })
  );

async function capture(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const objective of INTENTS) {
    const { planner } = offlinePlanner(CorpusLlmProvider.fromDir(CORPUS_DIR));
    out[`compose: ${objective}`] = shipped(
      await planner.composeDashboard(input(objective), recordingContext())
    );
  }

  // The plan IR itself (what the plan lowers to), for every recorded plan that parses.
  const schema = generatePlanSchema();
  for (const entry of loadCorpus(CORPUS_DIR)) {
    const parsed = schema.safeParse(entry.plan);
    if (!parsed.success) continue;
    const plan = parsed.data;
    const tools = new Set(
      plan.components.flatMap((c) => (c.dataPlan === undefined ? [] : [c.dataPlan.tool]))
    );
    const pins = new Map([...tools].map((t) => [t, `sha:${t}`]));
    const schemas = new Map(
      [...tools].map((t) => [t, { type: "object", properties: { region: { type: "string" } } }])
    );
    out[`ir: ${entry.name}`] = JSON.parse(
      JSON.stringify(planToArtifacts(plan, "bp", plan.title, pins, schemas))
    );
  }

  // A revise over the composed offline dashboard, and the projection its prompt is built from.
  const { planner } = offlinePlanner(CorpusLlmProvider.fromDir(CORPUS_DIR));
  const base = await planner.composeDashboard(input(INTENTS[0]), recordingContext());
  const exp = replay(
    genesis({
      experienceId: "dash_1",
      intent: { objective: INTENTS[0], source: "user" },
      meta: META,
    }),
    base.ops
  );
  if (!exp.ok) throw new Error("the composed ops did not replay");
  const head: Experience = seal(exp.value);
  const scripts = base.scripts;
  out["projection: planFromExperience"] = JSON.parse(
    JSON.stringify(planFromExperience(head, base.fields, (ref) => scripts[ref]))
  );
  const revised = await planner.reviseDashboard(
    {
      experience: head,
      request: { text: "filter everything to EMEA" },
      catalog: catalogFor("alice"),
      capabilities: capabilitiesFromTools(offlineTools()),
      context: { ...CONTEXT, fields: base.fields, scripts },
    },
    recordingContext()
  );
  out["revise: filter to EMEA"] = shipped(revised);
  return out;
}

describe("planner output is unchanged by the plan-IR refactor", () => {
  it("matches the golden captured before the refactor", async () => {
    const actual = await capture();
    if (process.env.GENUI_UPDATE_GOLDEN === "1") {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(actual, null, 2)}\n`);
      return;
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8")) as Record<string, unknown>;
    expect(Object.keys(actual)).toEqual(Object.keys(golden));
    for (const key of Object.keys(golden)) expect(actual[key], key).toEqual(golden[key]);
  });

  it("is not vacuous: the golden holds real dashboards, a partial drop and a revision", () => {
    const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8")) as Record<
      string,
      { ops?: unknown[]; outcome?: { result?: string } }
    >;
    expect(Object.keys(golden)).toHaveLength(
      INTENTS.length + 2 + Object.keys(golden).filter((k) => k.startsWith("ir:")).length
    );
    // dependent-chain is the one recorded plan the offline harness cannot wire: a FAILED plan is
    // part of the contract too (no ops, one plan-failed finding), and must stay that.
    for (const k of Object.keys(golden).filter(
      (k) => k.startsWith("compose:") && !k.endsWith("dependent-chain")
    ))
      expect((golden[k].ops ?? []).length, k).toBeGreaterThan(0);
    expect(golden["compose: corpus:dependent-chain"].ops).toEqual([]);
    expect(Object.keys(golden).filter((k) => k.startsWith("ir:")).length).toBeGreaterThan(10);
    expect(golden["compose: corpus:partial-drop"].outcome?.result).toBe("partial");
    expect((golden["revise: filter to EMEA"].ops ?? []).length).toBe(1);
  });
});
