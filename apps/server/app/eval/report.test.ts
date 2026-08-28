import { describe, expect, it } from "vitest";
import type { GenerationOutcome } from "../compose/outcome";
import {
  DEFAULT_THRESHOLDS,
  type EvalReport,
  type EvalSample,
  buildReport,
  compareReports,
  formatReport,
} from "./report";

// The rules that decide "this is a regression" are the only part of the eval
// that can be wrong QUIETLY. A broken generation is loud; a comparison that
// never fires just reports green forever. So they are tested here, exhaustively
// and without spending a token.

const outcome = (over: Partial<GenerationOutcome> = {}): GenerationOutcome => ({
  result: "clean",
  attempts: 1,
  parseRetries: 0,
  widgetsPlanned: 5,
  widgetsKept: 5,
  failureKinds: [],
  ...over,
});

const sample = (over: Partial<EvalSample> = {}): EvalSample => ({
  promptId: "p1",
  sample: 0,
  outcome: outcome(),
  widgets: 5,
  outOfBand: false,
  durationMs: 1000,
  ...over,
});

const report = (samples: EvalSample[], over: Partial<Parameters<typeof buildReport>[0]> = {}) =>
  buildReport({
    runAt: "2026-08-28T00:00:00.000Z",
    model: "gemini-test",
    suite: [...new Set(samples.map((s) => s.promptId))],
    samples,
    ...over,
  });

describe("buildReport", () => {
  it("aggregates overall and per-prompt", () => {
    const r = report([
      sample({ promptId: "a" }),
      sample({ promptId: "a", outcome: outcome({ result: "failed", widgetsKept: 0 }) }),
      sample({ promptId: "b" }),
    ]);
    expect(r.totalSamples).toBe(3);
    expect(r.overall.rates.clean).toBeCloseTo(2 / 3);
    expect(r.perPrompt).toHaveLength(2);
    expect(r.perPrompt[0].promptId).toBe("a");
    expect(r.perPrompt[0].stats.rates.failed).toBe(0.5);
  });

  // Two reports get diffed by eye and by tooling; ordering that followed
  // completion would show spurious changes on every single run.
  it("orders prompts stably regardless of sample order", () => {
    const forward = report([sample({ promptId: "z" }), sample({ promptId: "a" })]);
    const backward = report([sample({ promptId: "a" }), sample({ promptId: "z" })]);
    expect(forward.perPrompt.map((p) => p.promptId)).toEqual(["a", "z"]);
    expect(backward.perPrompt.map((p) => p.promptId)).toEqual(["a", "z"]);
  });

  it("reports no rubric score when the judge did not run", () => {
    expect(report([sample()]).meanJudgeScore).toBeNull();
    expect(report([sample({ judgeScore: 0.75 }), sample()]).meanJudgeScore).toBe(0.75);
  });

  it("summarizes latency at p50 and p95", () => {
    const r = report([10, 20, 30, 40, 1000].map((durationMs) => sample({ durationMs })));
    expect(r.latencyMs.p50).toBe(30);
    expect(r.latencyMs.p95).toBe(1000);
  });
});

describe("compareReports", () => {
  const base = report([
    sample({ promptId: "a" }),
    sample({ promptId: "a" }),
    sample({ promptId: "b" }),
    sample({ promptId: "b" }),
  ]);

  // A first run has nothing to say. Reporting it as a pass is how a gate that
  // never fires goes unnoticed for a month.
  it("reports no baseline as null, not as a pass", () => {
    const c = compareReports(base, null);
    expect(c.regressions).toBeNull();
    expect(c.notes.join(" ")).toMatch(/no baseline/);
  });

  it("finds nothing when the run is unchanged", () => {
    expect(compareReports(base, base).regressions).toEqual([]);
  });

  it("catches the clean rate falling", () => {
    const worse = report([
      sample({ promptId: "a" }),
      sample({ promptId: "a", outcome: outcome({ result: "failed", widgetsKept: 0 }) }),
      sample({ promptId: "b", outcome: outcome({ result: "failed", widgetsKept: 0 }) }),
      sample({ promptId: "b", outcome: outcome({ result: "failed", widgetsKept: 0 }) }),
    ]);
    const metrics = compareReports(worse, base).regressions?.map((r) => r.metric);
    expect(metrics).toContain("cleanRate");
    expect(metrics).toContain("failedRate");
  });

  // The reason this metric exists: a partial result is a SUCCESS at the HTTP
  // layer, so nothing else in the eval would move.
  it("catches a rise in partial results", () => {
    const worse = report([
      sample({ promptId: "a", outcome: outcome({ result: "partial", widgetsKept: 3 }) }),
      sample({ promptId: "a", outcome: outcome({ result: "partial", widgetsKept: 3 }) }),
      sample({ promptId: "b" }),
      sample({ promptId: "b" }),
    ]);
    const c = compareReports(worse, base);
    expect(c.regressions?.map((r) => r.metric)).toContain("partialRate");
    expect(c.regressions?.map((r) => r.metric)).toContain("widgetDropRate");
  });

  it("ignores an improvement", () => {
    const better = report([
      sample({ promptId: "a" }),
      sample({ promptId: "a" }),
      sample({ promptId: "b" }),
      sample({ promptId: "b" }),
    ]);
    const worseBaseline = report([
      sample({ promptId: "a", outcome: outcome({ result: "failed", widgetsKept: 0 }) }),
      sample({ promptId: "a", outcome: outcome({ result: "failed", widgetsKept: 0 }) }),
      sample({ promptId: "b" }),
      sample({ promptId: "b" }),
    ]);
    expect(compareReports(better, worseBaseline).regressions).toEqual([]);
  });

  // As the suite grows, one prompt collapsing from always-clean to
  // always-failing stops moving the suite-wide average enough to trip it: at ten
  // prompts that is ten points against a fifteen-point threshold. The per-prompt
  // check is what stops a total failure hiding inside a healthy average.
  it("catches one prompt collapsing even when the average survives it", () => {
    const suite = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    const all = (fail: string[]) =>
      report(
        suite.map((p) =>
          sample({
            promptId: p,
            ...(fail.includes(p) && { outcome: outcome({ result: "failed", widgetsKept: 0 }) }),
          })
        )
      );
    const c = compareReports(all(["a"]), all([]));
    const overall = c.regressions?.filter((r) => r.scope === "overall") ?? [];
    expect(overall, "the suite-wide average absorbs it").toEqual([]);
    expect(c.regressions?.some((r) => r.scope === "a" && r.metric === "cleanRate")).toBe(true);
  });

  // A different model is a different system. Reporting the swap as a quality
  // collapse trains people to ignore the report.
  it("says so when the model changed", () => {
    const other = report([sample()], { model: "gemini-other" });
    expect(compareReports(other, base).notes.join(" ")).toMatch(/model changed/);
  });

  it("names prompts added to or dropped from the suite", () => {
    const grown = report([sample({ promptId: "a" }), sample({ promptId: "new" })]);
    const notes = compareReports(grown, base).notes.join(" ");
    expect(notes).toMatch(/new prompts with no history: new/);
    expect(notes).toMatch(/prompts dropped from the suite: b/);
  });

  // A prompt with no history cannot have regressed, and treating a missing
  // baseline as zero would make every new prompt an instant failure.
  it("does not compare a prompt that has no baseline", () => {
    const grown = report([sample({ promptId: "new", outcome: outcome({ result: "failed" }) })]);
    expect(compareReports(grown, base).regressions?.some((r) => r.scope === "new")).toBe(false);
  });

  // Advisory, not a gate: absolute milliseconds are a property of whatever
  // machine ran the job, and a CI runner is not comparable to a laptop.
  it("compares latency relatively, and only advises on it", () => {
    const slow = report([sample({ durationMs: 5000 })]);
    const fast = report([sample({ durationMs: 1000 })]);
    const c = compareReports(slow, fast);
    expect(c.advisories.find((x) => x.metric === "latencyP95")?.delta).toBeCloseTo(4);
    expect(c.regressions?.some((x) => x.metric === "latencyP95")).toBe(false);
  });

  it("skips the rubric comparison when the judge did not run this time", () => {
    const judged = report([sample({ judgeScore: 0.9 })]);
    const unjudged = report([sample()]);
    const c = compareReports(unjudged, judged);
    expect(c.advisories.some((r) => r.metric === "judgeScore")).toBe(false);
    expect(c.notes.join(" ")).toMatch(/judge did not run/);
  });

  // A model grading a model has bad days. Reported so somebody looks, never
  // red, because a build that fails for a grumpy judge gets re-run unread.
  it("advises on the rubric score falling, but never gates on it", () => {
    const good = report([sample({ judgeScore: 0.9 }), sample({ judgeScore: 0.9 })]);
    const bad = report([sample({ judgeScore: 0.4 }), sample({ judgeScore: 0.4 })]);
    const c = compareReports(bad, good);
    expect(c.advisories.some((r) => r.metric === "judgeScore")).toBe(true);
    expect(c.regressions?.some((r) => r.metric === "judgeScore")).toBe(false);
  });

  it("respects a custom threshold", () => {
    const worse = report([
      sample({ promptId: "a" }),
      sample({ promptId: "a", outcome: outcome({ result: "failed", widgetsKept: 0 }) }),
      sample({ promptId: "b" }),
      sample({ promptId: "b" }),
    ]);
    const strict = compareReports(worse, base, { ...DEFAULT_THRESHOLDS, cleanRateDrop: 0.01 });
    expect(strict.regressions?.some((r) => r.metric === "cleanRate")).toBe(true);
    const loose = compareReports(worse, base, { ...DEFAULT_THRESHOLDS, cleanRateDrop: 0.9 });
    expect(loose.regressions?.some((r) => r.metric === "cleanRate")).toBe(false);
  });
});

describe("formatReport", () => {
  it("distinguishes a first run from a clean comparison", () => {
    const r = report([sample()]);
    expect(formatReport(r, compareReports(r, null))).toMatch(/no baseline/);
    expect(formatReport(r, compareReports(r, r))).toMatch(/no regression/);
  });

  it("names every regression it found", () => {
    const good = report([sample(), sample()]);
    const bad = report([
      sample({ outcome: outcome({ result: "failed", widgetsKept: 0 }) }),
      sample({ outcome: outcome({ result: "failed", widgetsKept: 0 }) }),
    ]);
    const text = formatReport(bad, compareReports(bad, good));
    expect(text).toMatch(/REGRESSIONS/);
    expect(text).toMatch(/cleanRate/);
  });
});

describe("the shipped suite", () => {
  it("has unique, stable prompt ids", async () => {
    const { EVAL_PROMPTS } = await import("./prompts");
    const ids = EVAL_PROMPTS.map((p) => p.id);
    expect(new Set(ids).size, "duplicate id — a prompt's history is keyed on it").toBe(ids.length);
    for (const p of EVAL_PROMPTS) {
      expect(p.expectWidgets.min).toBeLessThanOrEqual(p.expectWidgets.max);
      expect(
        p.expectWidgets.max,
        "the plan schema caps a plan at 10 components"
      ).toBeLessThanOrEqual(10);
    }
  });
});

// A report is written to disk and read back a day later by a different process,
// so anything the JSON round-trip loses is a comparison that silently stops
// working.
describe("report serialization", () => {
  it("survives a JSON round-trip", () => {
    const r = report([sample({ judgeScore: 0.5, judgeNote: "thin" })]);
    const back = JSON.parse(JSON.stringify(r)) as EvalReport;
    expect(compareReports(r, back).regressions).toEqual([]);
    expect(back.meanJudgeScore).toBe(0.5);
  });
});
