import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { assertAllInvariants, scheduleAll } from "../../test/invariants";
import { planToArtifacts } from "../compose/publicLayout";
import { type ComposePlan, generatePlanSchema } from "../compose/validate";
import { type CorpusEntry, CorpusLlmProvider, loadCorpus } from "./corpus";

// The corpus is the regression ratchet for generated UI: every plan here either
// came off a live model or reproduces a shape one produced. The suite asserts
// what the pipeline must DO with each, per its declared label — so adding a
// recorded failure is a one-file change that can never silently stop being
// checked.

const CORPUS_DIR = path.resolve(__dirname, "../../test/corpus/plans");
const corpus = loadCorpus(CORPUS_DIR);

const schema = generatePlanSchema();
const asPlan = (entry: CorpusEntry): ComposePlan => schema.parse(entry.plan);

describe("golden plan corpus", () => {
  it("is not empty and covers all three labels", () => {
    expect(corpus.length).toBeGreaterThan(0);
    const labels = new Set(corpus.map((e) => e.label));
    expect([...labels].sort()).toEqual(["reject", "repairable", "valid"]);
  });

  it("names every entry uniquely", () => {
    expect(new Set(corpus.map((e) => e.name)).size).toBe(corpus.length);
  });

  // A `match` pattern that is too loose steals prompts from other entries and
  // from the offline composer's own branches, and the symptom — a journey
  // quietly asserting against the wrong dashboard — looks nothing like the
  // cause. Checked here rather than left to review.
  it("keeps every match pattern unambiguous", () => {
    const matchers = corpus.filter((e) => e.match !== undefined);
    for (const entry of matchers) {
      const re = new RegExp(entry.match as string, "i");
      for (const other of matchers) {
        if (other.name === entry.name) continue;
        expect(re.test(other.match as string), `"${entry.name}" also matches "${other.name}"`).toBe(
          false
        );
      }
      for (const decoy of ["sales and inventory overview", "a dashboard with a filter", "a form"]) {
        expect(re.test(decoy), `"${entry.name}" steals the prompt "${decoy}"`).toBe(false);
      }
    }
  });
});

describe.each(corpus.filter((e) => e.label === "reject"))("reject: $name", (entry) => {
  it("does not survive the schema gate", () => {
    const parsed = schema.safeParse(entry.plan);
    expect(parsed.success, `expected rejection — ${entry.note}`).toBe(false);
  });
});

describe.each(corpus.filter((e) => e.label !== "reject"))("$label: $name", (entry) => {
  // `repairable` plans are schema-clean by construction: that is what makes them
  // dangerous, and why they need a later gate at all.
  it("parses against the plan schema", () => {
    const parsed = schema.safeParse(entry.plan);
    expect(parsed.success ? [] : parsed.error.issues, entry.note).toEqual([]);
  });

  it("composes into artifacts that hold every invariant", () => {
    assertAllInvariants(asPlan(entry), {
      acyclic: !entry.cyclic,
      unresolvedParams: entry.unresolvedParams,
    });
  });

  it("schedules without hanging", () => {
    const plan = asPlan(entry);
    const tools = new Set(
      plan.components.flatMap((c) => (c.dataPlan === undefined ? [] : [c.dataPlan.tool]))
    );
    const { manifest } = planToArtifacts(
      plan,
      "bp",
      "t",
      new Map([...tools].map((t) => [t, "sha"]))
    );
    const report = scheduleAll(manifest);
    // A cycle must be VISIBLE, not merely survivable: if this ever comes back
    // empty for a plan declared cyclic, the scheduler started pretending the
    // ordering was sound and the dependent node runs on a missing argument.
    expect(report.unordered.length > 0).toBe(entry.cyclic);
  });
});

describe("CorpusLlmProvider", () => {
  const generateSystem =
    "You are a dashboard composer. Turn the user's request into a complete dashboard plan.";
  const ask = (text: string) => ({
    system: generateSystem,
    messages: [{ role: "user" as const, content: `${text}\n\nWIDGET CATALOGUE\n- note` }],
  });

  it("serves an entry addressed by name", async () => {
    const provider = CorpusLlmProvider.fromDir(CORPUS_DIR);
    const res = await provider.complete(ask("corpus:single-metric"));
    expect(JSON.parse(res.content)).toEqual(corpus.find((e) => e.name === "single-metric")?.plan);
  });

  it("serves an entry addressed by its match pattern", async () => {
    const provider = CorpusLlmProvider.fromDir(CORPUS_DIR);
    const res = await provider.complete(ask("show me churn alongside revenue"));
    expect(JSON.parse(res.content).title).toBe("Revenue and churn");
  });

  // The catalogue appended to every prompt names each widget type, so a matcher
  // run over the whole message would fire on prompts that never asked for it.
  it("matches the request only, never the appended catalogue", async () => {
    const provider = CorpusLlmProvider.fromDir(CORPUS_DIR);
    const res = await provider.complete({
      system: generateSystem,
      messages: [
        { role: "user", content: "revenue please\n\nWIDGET CATALOGUE\ncorpus:single-metric" },
      ],
    });
    expect(JSON.parse(res.content).components.length).toBeGreaterThan(1);
  });

  it("falls through to the offline composer for an unmatched prompt", async () => {
    const provider = CorpusLlmProvider.fromDir(CORPUS_DIR);
    const res = await provider.complete(ask("sales and inventory overview"));
    expect(JSON.parse(res.content).title).toBe("Sales & Inventory Overview");
  });

  // Only the generate contract is recorded; refine, repair and the agent's
  // terminal turn must keep the offline behaviour they already had.
  it("leaves the non-generate contracts to the offline provider", async () => {
    const provider = CorpusLlmProvider.fromDir(CORPUS_DIR);
    const repair = await provider.complete({
      system: "You are a schema-drift repair agent.",
      messages: [{ role: "user", content: "TOOL: sales.summary\ncorpus:single-metric" }],
    });
    expect(JSON.parse(repair.content)).toHaveProperty("reshapeScript");

    const agent = await provider.complete({
      system: generateSystem,
      messages: [{ role: "user", content: "corpus:single-metric" }],
      tools: [{ name: "sales.summary", description: "", inputSchema: { type: "object" } }],
    });
    expect(agent.stopReason).toBe("end_turn");
    expect(agent.toolCalls ?? []).toEqual([]);
  });
});

describe("loadCorpus", () => {
  // A loader that skipped what it could not read would report coverage the
  // corpus does not have — the one failure mode a regression ratchet cannot
  // afford, since the entry looks present in the directory either way.
  it("refuses a corpus it cannot fully parse", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genui-corpus-"));
    fs.writeFileSync(path.join(dir, "broken.json"), JSON.stringify({ name: "broken" }));
    expect(() => loadCorpus(dir)).toThrow(/broken\.json is malformed/);
  });

  it("refuses an entry whose name disagrees with its filename", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genui-corpus-"));
    fs.writeFileSync(
      path.join(dir, "actual.json"),
      JSON.stringify({ name: "declared", label: "valid", note: "n", plan: {} })
    );
    expect(() => loadCorpus(dir)).toThrow(/declares name "declared"/);
  });
});
