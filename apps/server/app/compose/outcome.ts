// ── What actually happened when the model composed a dashboard ───────────────
//
// Generation has four possible endings and, until this module, only two of them
// were visible from outside. A clean plan and a hard failure are obvious; the
// two in between are not:
//
//   - RETRIED — the first plan failed validation and the second one worked. The
//     user sees a perfect dashboard, one generation later and at double the
//     token cost.
//   - PARTIAL — the second plan also failed, but some widgets validated, so the
//     flow ships those and appends "(I dropped N widget(s)…)" to the summary.
//     The request succeeds. Nothing counts it.
//
// PARTIAL is the one that matters. It is a silent quality leak: every dashboard
// it produces is smaller than the one the user asked for, and the only trace is
// a parenthetical in prose. Without a number for it there is no way to tell a
// prompt change that improved generation from one that quietly started dropping
// a widget from every third dashboard — which is precisely the question an eval
// suite exists to answer, so the counter has to come first.

/** Why a planned component failed validation. One per push site in validatePlan. */
export type PlanFailureKind =
  /** The model named a tool that does not exist. */
  | "unknownTool"
  /** dependsOn names a component the plan never emitted. */
  | "unknownDependency"
  /** dependsOn names a STATIC widget, which produces no data to depend on. */
  | "dependsOnStatic"
  /** The sample call to a real tool failed (typed backend failure). */
  | "toolCallFailed"
  /** An LLM-authored reshape script threw in the sandbox. */
  | "reshapeCrashed"
  /** No built-in reshaper for this (tool → widget) pair, and no script supplied. */
  | "noBuiltinReshaper"
  /** The reshape produced something that is not a CanonicalDataShape at all. */
  | "invalidCanonicalShape"
  /** A valid canonical shape, but the wrong one for the widget it feeds. */
  | "wrongShapeForWidget";

export interface PlanDiagnostic {
  kind: PlanFailureKind;
  /** Absent for failures that are not attributable to one component. */
  componentId?: string;
}

/** How a generation ended, worst to best: failed < partial < retried < clean. */
export type GenerationResult = "clean" | "retried" | "partial" | "failed";

/** One pass of the generate loop, as it happened. */
export interface AttemptTrace {
  /** The model's first raw JSON did not survive the zod gate, so it was asked
   * again with the parse error appended. Counted separately from a validation
   * retry: one is the model failing to produce the CONTRACT, the other is it
   * producing a well-formed plan that does not work. */
  parseRetried: boolean;
  /** A plan was obtained at all (false ⇒ both parse tries failed). */
  planParsed: boolean;
  widgetsPlanned: number;
  /** Components whose data wiring validated against the live tools. */
  widgetsValidated: number;
  diagnostics: PlanDiagnostic[];
}

export interface GenerationOutcome {
  result: GenerationResult;
  /** Generate passes run (1 or 2). */
  attempts: number;
  /** Passes whose raw JSON had to be re-requested — the contract-compliance rate. */
  parseRetries: number;
  widgetsPlanned: number;
  /** Widgets the user actually received. Below `widgetsPlanned` exactly when
   * `result` is "partial". */
  widgetsKept: number;
  /** Distinct failure kinds seen across every attempt, sorted for stable
   * storage and comparison. Kinds rather than counts: which gate caught it is
   * what a prompt change moves, and one bad plan can trip the same gate five
   * times without that meaning five distinct problems. */
  failureKinds: PlanFailureKind[];
}

/**
 * Reduce the recorded attempts to one outcome.
 *
 * Pure and separate from the flow on purpose. The flow is a durable, effectful
 * pipeline that needs a runtime to run at all, and a classification rule that
 * can only be tested through it is a rule that gets tested for the happy path
 * and nothing else.
 */
export function summarizeGeneration(attempts: AttemptTrace[]): GenerationOutcome {
  const failureKinds = [
    ...new Set(attempts.flatMap((a) => a.diagnostics.map((d) => d.kind))),
  ].sort();
  const base = {
    attempts: attempts.length,
    parseRetries: attempts.filter((a) => a.parseRetried).length,
    failureKinds,
  };
  const last = attempts.at(-1);
  if (last === undefined || !last.planParsed) {
    return { ...base, result: "failed", widgetsPlanned: 0, widgetsKept: 0 };
  }
  const planned = last.widgetsPlanned;
  if (last.diagnostics.length === 0) {
    // Clean only if it was clean the FIRST time. A dashboard that took two
    // generations is a good result and an expensive one, and collapsing the two
    // hides the entire cost of a prompt regression.
    return {
      ...base,
      result: attempts.length === 1 ? "clean" : "retried",
      widgetsPlanned: planned,
      widgetsKept: planned,
    };
  }
  if (last.widgetsValidated > 0) {
    return {
      ...base,
      result: "partial",
      widgetsPlanned: planned,
      widgetsKept: last.widgetsValidated,
    };
  }
  return { ...base, result: "failed", widgetsPlanned: planned, widgetsKept: 0 };
}

/** Rates over a set of recorded generations — what a baseline is compared on. */
export interface GenerationStats {
  total: number;
  /** Share of generations ending in each result, 0..1. */
  rates: Record<GenerationResult, number>;
  /** Share of generations that tripped each failure kind, 0..1. */
  failureRates: Partial<Record<PlanFailureKind, number>>;
  /** Widgets dropped as a share of widgets planned, across every generation. */
  widgetDropRate: number;
  meanParseRetries: number;
}

const RESULTS: GenerationResult[] = ["clean", "retried", "partial", "failed"];

/** Aggregate outcomes into rates. Also pure — the store just supplies the rows. */
export function generationStats(outcomes: GenerationOutcome[]): GenerationStats {
  const total = outcomes.length;
  const share = (n: number) => (total === 0 ? 0 : n / total);
  const rates = Object.fromEntries(
    RESULTS.map((r) => [r, share(outcomes.filter((o) => o.result === r).length)])
  ) as Record<GenerationResult, number>;

  const failureRates: Partial<Record<PlanFailureKind, number>> = {};
  for (const kind of new Set(outcomes.flatMap((o) => o.failureKinds))) {
    failureRates[kind] = share(outcomes.filter((o) => o.failureKinds.includes(kind)).length);
  }

  const planned = outcomes.reduce((n, o) => n + o.widgetsPlanned, 0);
  const kept = outcomes.reduce((n, o) => n + o.widgetsKept, 0);
  return {
    total,
    rates,
    failureRates,
    // Weighted by widgets, not by dashboard: dropping one widget from a
    // ten-widget plan is not the same event as dropping four from a five-widget
    // one, and a per-dashboard rate calls them equal.
    widgetDropRate: planned === 0 ? 0 : (planned - kept) / planned,
    meanParseRetries: total === 0 ? 0 : outcomes.reduce((n, o) => n + o.parseRetries, 0) / total,
  };
}
