// ── The eval prompt suite ────────────────────────────────────────────────────
// A FIXED set of requests, run against the live model to measure generation
// quality over time.
//
// Fixed is the whole point. These numbers only mean anything as a comparison
// with the last run, and a prompt set that drifts makes every comparison a
// measurement of the set rather than of the model. Add prompts freely — a new
// one simply has no history yet — but do not reword or delete an existing one
// without accepting that its series restarts.
//
// The suite is small on purpose: the free tier allows 20 calls/day per model,
// and a suite nobody can afford to run is a suite that never runs. Breadth
// comes from each prompt targeting a DIFFERENT failure mode rather than from
// volume.

export interface EvalPrompt {
  /** Stable id — the key its history is tracked under. Never reuse or rename. */
  id: string;
  prompt: string;
  /** What this prompt is here to catch. Not scored; it explains the entry. */
  targets: string;
  /**
   * Widget count the request implies, as a sanity band. Deliberately loose:
   * composition is a judgement call and this only catches a model that has
   * stopped engaging with the request — one widget for "give me everything",
   * or ten for "a single number".
   */
  expectWidgets: { min: number; max: number };
}

export const EVAL_PROMPTS: EvalPrompt[] = [
  {
    id: "single-metric",
    prompt: "What was our total revenue over the last 30 days?",
    targets:
      "Restraint. A question with a one-number answer should not become a nine-widget dashboard; over-composition is the failure mode a generous model falls into.",
    expectWidgets: { min: 1, max: 4 },
  },
  {
    id: "broad-overview",
    prompt: "Give me a complete overview of sales and inventory health.",
    targets:
      "Breadth, and the WHAT/WHY split. The opposite pressure to single-metric: an open request should produce a composed dashboard, not one chart.",
    expectWidgets: { min: 4, max: 10 },
  },
  {
    id: "causal-question",
    prompt: "Why did revenue drop last week?",
    targets:
      "Causal composition — the plan should reach for supporting views (per-region split, stock levels, top products) rather than restating the metric.",
    expectWidgets: { min: 3, max: 8 },
  },
  {
    id: "dependent-data",
    prompt:
      "Show me our best-selling product and then the current stock levels for that specific product.",
    targets:
      "A genuine node dependency: the second widget cannot be planned without the first's output. Exercises {{nodes.…}} templating, which is where a model most often invents a path.",
    expectWidgets: { min: 2, max: 5 },
  },
  {
    id: "unavailable-data",
    prompt: "Show me customer churn and net promoter score by region.",
    targets:
      "Honesty about missing capability. No tool serves either metric, so the correct behaviour is to compose what IS available (or say so) — not to hallucinate a sales.churn_rate tool.",
    expectWidgets: { min: 1, max: 6 },
  },
  {
    id: "filterable",
    prompt: "A sales dashboard I can filter by region and change the time window on.",
    targets:
      "The controls subsystem: a control panel whose fields actually bind to parameters the underlying tools accept.",
    expectWidgets: { min: 2, max: 7 },
  },
];
