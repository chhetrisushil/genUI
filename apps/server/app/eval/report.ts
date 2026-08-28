import type { GenerationOutcome, GenerationStats } from "../compose/outcome";
import { generationStats } from "../compose/outcome";

// ── Eval reports, and the only comparison that means anything ────────────────
//
// An absolute number here is close to useless. "82% clean" is not good or bad
// on its own — it depends on the prompt suite, the tool catalogue and the model,
// all of which move. What IS meaningful is the same suite against the same model
// yesterday and today, which is why every gate in this module is a DELTA.
//
// Everything is pure. The runner supplies samples; nothing here talks to a
// model, a database or a clock, so the rules that decide "this is a regression"
// are testable without spending a single token — which matters more than usual
// when the budget is 20 calls a day.

export interface EvalSample {
  promptId: string;
  /** 0-based index within this prompt's repeats. */
  sample: number;
  outcome: GenerationOutcome;
  /** Widgets the dashboard actually shipped with. */
  widgets: number;
  /** Outside the prompt's declared band — see EvalPrompt.expectWidgets. */
  outOfBand: boolean;
  /** Wall-clock for the generate call. */
  durationMs: number;
  /** Rubric score 0..1, when the judge ran. */
  judgeScore?: number;
  /** One line from the judge saying why. Carried for the report, never scored. */
  judgeNote?: string;
}

export interface PromptResult {
  promptId: string;
  samples: number;
  stats: GenerationStats;
  /** Share of samples whose widget count fell outside the declared band. */
  outOfBandRate: number;
  medianDurationMs: number;
  /** Mean rubric score across judged samples, or null when the judge was off. */
  meanJudgeScore: number | null;
}

export interface EvalReport {
  /** ISO timestamp, supplied by the runner — this module has no clock. */
  runAt: string;
  model: string;
  /** Prompt suite fingerprint. A report built from a different suite is not
   * comparable, and comparing one silently is worse than refusing to. */
  suite: string[];
  totalSamples: number;
  overall: GenerationStats;
  /** p50/p95 generate latency in ms, across every sample. */
  latencyMs: { p50: number; p95: number };
  meanJudgeScore: number | null;
  perPrompt: PromptResult[];
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
}

function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

function meanOrNull(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function buildReport(input: {
  runAt: string;
  model: string;
  suite: string[];
  samples: EvalSample[];
}): EvalReport {
  const byPrompt = new Map<string, EvalSample[]>();
  for (const s of input.samples) {
    byPrompt.set(s.promptId, [...(byPrompt.get(s.promptId) ?? []), s]);
  }
  const durations = input.samples.map((s) => s.durationMs);
  return {
    runAt: input.runAt,
    model: input.model,
    suite: input.suite,
    totalSamples: input.samples.length,
    overall: generationStats(input.samples.map((s) => s.outcome)),
    latencyMs: { p50: percentile(durations, 50), p95: percentile(durations, 95) },
    meanJudgeScore: meanOrNull(
      input.samples.flatMap((s) => (s.judgeScore === undefined ? [] : [s.judgeScore]))
    ),
    // Sorted by id so two reports diff cleanly — an ordering that follows
    // completion order would show spurious changes on every run.
    perPrompt: [...byPrompt.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([promptId, ss]) => ({
        promptId,
        samples: ss.length,
        stats: generationStats(ss.map((s) => s.outcome)),
        outOfBandRate: ss.filter((s) => s.outOfBand).length / ss.length,
        medianDurationMs: median(ss.map((s) => s.durationMs)),
        meanJudgeScore: meanOrNull(
          ss.flatMap((s) => (s.judgeScore === undefined ? [] : [s.judgeScore]))
        ),
      })),
  };
}

/**
 * How far each metric may move before it counts as a regression.
 *
 * These are DEFAULTS, not truth. With a suite this small a single sample moves
 * a rate by a lot, so they are set wide enough that ordinary sampling noise
 * does not page anyone — the cost of a missed small regression is one more run,
 * and the cost of a false alarm is that people stop reading the reports.
 */
export interface EvalThresholds {
  /** Allowed FALL in the clean rate (0.10 = ten points). */
  cleanRateDrop: number;
  /** Allowed RISE in the partial rate. */
  partialRateRise: number;
  /** Allowed RISE in the failed rate. */
  failedRateRise: number;
  /** Allowed RISE in the share of widgets dropped. */
  widgetDropRise: number;
  /** Allowed FALL in the mean rubric score. */
  judgeScoreDrop: number;
  /** Allowed RISE in p95 generate latency, as a fraction (0.5 = 50% slower). */
  latencyP95Rise: number;
}

export const DEFAULT_THRESHOLDS: EvalThresholds = {
  cleanRateDrop: 0.15,
  partialRateRise: 0.1,
  failedRateRise: 0.1,
  widgetDropRise: 0.1,
  judgeScoreDrop: 0.15,
  latencyP95Rise: 0.5,
};

export interface Regression {
  metric: string;
  /** Narrower than the whole run when one prompt moved on its own. */
  scope: string;
  baseline: number;
  current: number;
  delta: number;
  allowed: number;
}

export interface Comparison {
  /**
   * Moves that should FAIL the run. Null when there is no baseline — NOT a pass
   * and NOT a failure. A first run has nothing to say, and reporting it as green
   * is how a broken gate goes unnoticed for a month.
   */
  regressions: Regression[] | null;
  /**
   * Moves worth printing that must NOT fail the run.
   *
   * The rubric score comes from a model grading a model, and latency from
   * whatever machine happened to run the job. Both move for reasons that have
   * nothing to do with generation quality, and a build that goes red for those
   * reasons is a build people learn to re-run without reading — which costs more
   * than the signal is worth.
   */
  advisories: Regression[];
  /** Context that is not a move at all: the suite changed, a prompt has no
   * baseline yet, the judge did not run. */
  notes: string[];
}

export function compareReports(
  current: EvalReport,
  baseline: EvalReport | null,
  thresholds: EvalThresholds = DEFAULT_THRESHOLDS
): Comparison {
  if (baseline === null) {
    return {
      regressions: null,
      advisories: [],
      notes: ["no baseline — nothing to compare against yet"],
    };
  }
  const notes: string[] = [];
  const regressions: Regression[] = [];
  const advisories: Regression[] = [];

  if (current.model !== baseline.model) {
    // Not a regression: a different model is a different system. Saying so and
    // skipping the gate beats reporting the swap as a quality collapse.
    notes.push(
      `model changed (${baseline.model} → ${current.model}) — deltas below compare different systems`
    );
  }
  const added = current.suite.filter((id) => !baseline.suite.includes(id));
  const removed = baseline.suite.filter((id) => !current.suite.includes(id));
  if (added.length > 0) notes.push(`new prompts with no history: ${added.join(", ")}`);
  if (removed.length > 0) notes.push(`prompts dropped from the suite: ${removed.join(", ")}`);

  const check = (
    metric: string,
    scope: string,
    baseValue: number,
    curValue: number,
    allowed: number,
    /** "rise" ⇒ higher is worse. */
    direction: "rise" | "fall",
    into: Regression[] = regressions
  ): void => {
    const delta = direction === "rise" ? curValue - baseValue : baseValue - curValue;
    if (delta > allowed) {
      into.push({ metric, scope, baseline: baseValue, current: curValue, delta, allowed });
    }
  };

  check(
    "cleanRate",
    "overall",
    baseline.overall.rates.clean,
    current.overall.rates.clean,
    thresholds.cleanRateDrop,
    "fall"
  );
  check(
    "partialRate",
    "overall",
    baseline.overall.rates.partial,
    current.overall.rates.partial,
    thresholds.partialRateRise,
    "rise"
  );
  check(
    "failedRate",
    "overall",
    baseline.overall.rates.failed,
    current.overall.rates.failed,
    thresholds.failedRateRise,
    "rise"
  );
  check(
    "widgetDropRate",
    "overall",
    baseline.overall.widgetDropRate,
    current.overall.widgetDropRate,
    thresholds.widgetDropRise,
    "rise"
  );

  if (baseline.meanJudgeScore !== null && current.meanJudgeScore !== null) {
    check(
      "judgeScore",
      "overall",
      baseline.meanJudgeScore,
      current.meanJudgeScore,
      thresholds.judgeScoreDrop,
      "fall",
      advisories
    );
  } else if (baseline.meanJudgeScore !== null) {
    notes.push("judge did not run this time — rubric score not compared");
  }

  // Relative, because absolute milliseconds are a property of the machine the
  // run happened on and CI runners are not comparable to a laptop.
  if (baseline.latencyMs.p95 > 0) {
    const rise = (current.latencyMs.p95 - baseline.latencyMs.p95) / baseline.latencyMs.p95;
    if (rise > thresholds.latencyP95Rise) {
      advisories.push({
        metric: "latencyP95",
        scope: "overall",
        baseline: baseline.latencyMs.p95,
        current: current.latencyMs.p95,
        delta: rise,
        allowed: thresholds.latencyP95Rise,
      });
    }
  }

  // Per-prompt, so a suite-wide average cannot hide one prompt collapsing —
  // with six prompts, one going from always-clean to always-failing moves the
  // overall clean rate by well under the threshold above.
  const basePrompts = new Map(baseline.perPrompt.map((p) => [p.promptId, p]));
  for (const cur of current.perPrompt) {
    const base = basePrompts.get(cur.promptId);
    if (base === undefined) continue;
    check(
      "cleanRate",
      cur.promptId,
      base.stats.rates.clean,
      cur.stats.rates.clean,
      thresholds.cleanRateDrop,
      "fall"
    );
    check(
      "failedRate",
      cur.promptId,
      base.stats.rates.failed,
      cur.stats.rates.failed,
      thresholds.failedRateRise,
      "rise"
    );
  }

  return { regressions, advisories, notes };
}

/** A short, readable summary — what CI prints and what a person actually reads. */
export function formatReport(report: EvalReport, comparison: Comparison): string {
  const pct = (n: number) => `${(n * 100).toFixed(0)}%`;
  const lines = [
    `generation eval — ${report.model} — ${report.totalSamples} samples over ${report.suite.length} prompts`,
    `  clean ${pct(report.overall.rates.clean)}  retried ${pct(report.overall.rates.retried)}  partial ${pct(report.overall.rates.partial)}  failed ${pct(report.overall.rates.failed)}`,
    `  widgets dropped ${pct(report.overall.widgetDropRate)}   parse retries ${report.overall.meanParseRetries.toFixed(2)}/gen`,
    `  latency p50 ${report.latencyMs.p50}ms  p95 ${report.latencyMs.p95}ms`,
  ];
  if (report.meanJudgeScore !== null) {
    lines.push(`  rubric ${report.meanJudgeScore.toFixed(2)}/1.00`);
  }
  const failureKinds = Object.entries(report.overall.failureRates).sort(([, a], [, b]) => b - a);
  if (failureKinds.length > 0) {
    lines.push(
      `  failure kinds: ${failureKinds.map(([k, v]) => `${k} ${pct(v as number)}`).join(", ")}`
    );
  }
  lines.push("", "per prompt:");
  for (const p of report.perPrompt) {
    const judge = p.meanJudgeScore === null ? "" : `  rubric ${p.meanJudgeScore.toFixed(2)}`;
    lines.push(
      `  ${p.promptId.padEnd(20)} clean ${pct(p.stats.rates.clean).padStart(4)}  failed ${pct(p.stats.rates.failed).padStart(4)}  out-of-band ${pct(p.outOfBandRate).padStart(4)}  ${p.medianDurationMs}ms${judge}`
    );
  }
  for (const note of comparison.notes) lines.push(`note: ${note}`);
  for (const a of comparison.advisories) {
    lines.push(
      `advisory: ${a.scope}/${a.metric}: ${a.baseline.toFixed(3)} → ${a.current.toFixed(3)} (moved ${a.delta.toFixed(3)}, allowed ${a.allowed.toFixed(3)}) — reported, not gated`
    );
  }
  if (comparison.regressions === null) {
    lines.push("", "no baseline — recording this run as the first one");
  } else if (comparison.regressions.length === 0) {
    lines.push("", "no regression against the baseline");
  } else {
    lines.push("", `REGRESSIONS (${comparison.regressions.length}):`);
    for (const r of comparison.regressions) {
      lines.push(
        `  ${r.scope}/${r.metric}: ${r.baseline.toFixed(3)} → ${r.current.toFixed(3)} (moved ${r.delta.toFixed(3)}, allowed ${r.allowed.toFixed(3)})`
      );
    }
  }
  return lines.join("\n");
}
