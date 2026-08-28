import type { GenerationOutcome, GenerationResult, PlanFailureKind } from "../compose/outcome";
import { generationStats } from "../compose/outcome";
import { appDb } from "./db";

// ── Durable record of how each generation ended ──────────────────────────────
// One row per /api/generate, written whether it succeeded, degraded or failed.
// Durable rather than an in-process counter because the question these answer —
// "did that prompt change make generation worse?" — is asked against a baseline
// spanning days, and in-memory counters reset on every deploy, which is exactly
// when the answer matters most.
//
// Recording NEVER blocks or fails a generation: see `recordGenerationOutcome`.

export interface GenerationOutcomeRow extends GenerationOutcome {
  id: string;
  userId: string;
  /** Null when generation failed before a dashboard existed. */
  dashboardId: string | null;
  /** The model that produced it — a baseline is only comparable within one. */
  model: string;
  createdAt: Date;
}

export async function recordGenerationOutcome(entry: {
  id: string;
  userId: string;
  dashboardId?: string;
  model: string;
  outcome: GenerationOutcome;
}): Promise<void> {
  const o = entry.outcome;
  try {
    await appDb.query(
      `INSERT INTO app.generation_outcomes
         (id, user_id, dashboard_id, model, result, attempts, parse_retries,
          widgets_planned, widgets_kept, failure_kinds)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO NOTHING`,
      [
        entry.id,
        entry.userId,
        entry.dashboardId ?? null,
        entry.model,
        o.result,
        o.attempts,
        o.parseRetries,
        o.widgetsPlanned,
        o.widgetsKept,
        o.failureKinds,
      ]
    );
  } catch (err) {
    // Telemetry must never cost a user their dashboard. A failure here means the
    // baseline has a hole in it, which is a reporting problem; throwing would
    // turn it into an outage, and this is called on the FAILURE path too, where
    // it would replace a useful error message with a database one.
    console.warn(`[genui] could not record generation outcome: ${String(err).slice(0, 200)}`);
  }
}

const ROW = (r: Record<string, unknown>): GenerationOutcomeRow => ({
  id: r.id as string,
  userId: r.user_id as string,
  dashboardId: (r.dashboard_id as string | null) ?? null,
  model: r.model as string,
  result: r.result as GenerationResult,
  attempts: r.attempts as number,
  parseRetries: r.parse_retries as number,
  widgetsPlanned: r.widgets_planned as number,
  widgetsKept: r.widgets_kept as number,
  failureKinds: (r.failure_kinds as PlanFailureKind[]) ?? [],
  createdAt: r.created_at as Date,
});

/** Raw outcomes over a window, newest first. `model` narrows to one model. */
export async function listGenerationOutcomes(opts: {
  sinceDays: number;
  model?: string;
  limit?: number;
}): Promise<GenerationOutcomeRow[]> {
  const { rows } = await appDb.query(
    `SELECT * FROM app.generation_outcomes
      WHERE created_at >= now() - ($1 || ' days')::interval
        AND ($2::text IS NULL OR model = $2)
      ORDER BY created_at DESC
      LIMIT $3`,
    [String(opts.sinceDays), opts.model ?? null, opts.limit ?? 5000]
  );
  return rows.map(ROW);
}

export interface GenerationBaseline {
  window: { days: number; model: string | null };
  current: ReturnType<typeof generationStats>;
  /** The SAME window immediately before `current`, for comparison. Null when
   * there is nothing recorded there — a zeroed baseline would read as a
   * catastrophic regression rather than as no data. */
  previous: ReturnType<typeof generationStats> | null;
}

/**
 * The comparison an alert is built on: this window against the one before it.
 *
 * Deliberately returns both rather than a verdict. What counts as a regression
 * is a policy decision that belongs with whoever is paging, and a threshold
 * baked in here would be one nobody could see.
 */
export async function generationBaseline(opts: {
  days: number;
  model?: string;
}): Promise<GenerationBaseline> {
  const { rows } = await appDb.query(
    `SELECT *,
            (created_at >= now() - ($1 || ' days')::interval) AS is_current
       FROM app.generation_outcomes
      WHERE created_at >= now() - (($1::int * 2) || ' days')::interval
        AND ($2::text IS NULL OR model = $2)`,
    [String(opts.days), opts.model ?? null]
  );
  const current = rows.filter((r) => r.is_current).map(ROW);
  const previous = rows.filter((r) => !r.is_current).map(ROW);
  return {
    window: { days: opts.days, model: opts.model ?? null },
    current: generationStats(current),
    previous: previous.length === 0 ? null : generationStats(previous),
  };
}
