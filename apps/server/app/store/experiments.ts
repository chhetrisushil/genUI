import type { ExperimentSummary, VariantResult } from "@genui/shared";
import { appDb, newId } from "./db";

export interface ExperimentRecord extends ExperimentSummary {
  variantACheckpoint: string;
  variantBCheckpoint: string;
}

function toSummary(r: Record<string, unknown>): ExperimentRecord {
  return {
    id: r.id as string,
    name: r.name as string,
    dashboardId: r.dashboard_id as string,
    goal: r.goal as string,
    split: Number(r.split),
    status: r.status as "running" | "stopped",
    createdAt: new Date(r.created_at as string).toISOString(),
    scope: (r.scope ?? "dashboard") as "dashboard" | "widget",
    ...(r.component_id != null && { componentId: r.component_id as string }),
    variantACheckpoint: r.variant_a_checkpoint as string,
    variantBCheckpoint: r.variant_b_checkpoint as string,
  };
}

export async function createExperiment(input: {
  name: string;
  dashboardId: string;
  goal: string;
  split: number;
  variantACheckpoint: string;
  variantBCheckpoint: string;
  createdBy: string;
  scope?: "dashboard" | "widget";
  componentId?: string;
}): Promise<ExperimentRecord> {
  const id = newId("exp");
  const { rows } = await appDb.query(
    `INSERT INTO app.experiments
       (id, name, dashboard_id, goal, split, variant_a_checkpoint, variant_b_checkpoint, created_by, scope, component_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [
      id,
      input.name,
      input.dashboardId,
      input.goal,
      input.split,
      input.variantACheckpoint,
      input.variantBCheckpoint,
      input.createdBy,
      input.scope ?? "dashboard",
      input.componentId ?? null,
    ]
  );
  return toSummary(rows[0]);
}

export async function getExperiment(id: string): Promise<ExperimentRecord | undefined> {
  const { rows } = await appDb.query("SELECT * FROM app.experiments WHERE id = $1", [id]);
  return rows[0] ? toSummary(rows[0]) : undefined;
}

export async function listExperiments(dashboardId: string): Promise<ExperimentRecord[]> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.experiments WHERE dashboard_id = $1 ORDER BY created_at DESC",
    [dashboardId]
  );
  return rows.map(toSummary);
}

export async function setExperimentStatus(
  id: string,
  status: "running" | "stopped"
): Promise<void> {
  await appDb.query("UPDATE app.experiments SET status = $2 WHERE id = $1", [id, status]);
}

/** Sticky assignment: first exposure buckets the user; later calls return the same variant. */
export async function assignVariant(
  experimentId: string,
  userKey: string,
  variant: "A" | "B"
): Promise<"A" | "B"> {
  const { rows } = await appDb.query(
    `INSERT INTO app.experiment_exposures (experiment_id, user_key, variant)
     VALUES ($1, $2, $3)
     ON CONFLICT (experiment_id, user_key) DO UPDATE SET variant = app.experiment_exposures.variant
     RETURNING variant`,
    [experimentId, userKey, variant]
  );
  return rows[0].variant as "A" | "B";
}

export async function recordConversion(
  experimentId: string,
  userKey: string,
  variant: "A" | "B"
): Promise<void> {
  await appDb.query(
    `INSERT INTO app.experiment_conversions (id, experiment_id, variant, user_key)
     VALUES ($1, $2, $3, $4)`,
    [newId("cnv"), experimentId, variant, userKey]
  );
}

export async function variantResults(experimentId: string): Promise<VariantResult[]> {
  const exp = await getExperiment(experimentId);
  const { rows: exposures } = await appDb.query(
    "SELECT variant, count(*)::int AS n FROM app.experiment_exposures WHERE experiment_id = $1 GROUP BY variant",
    [experimentId]
  );
  const { rows: conversions } = await appDb.query(
    "SELECT variant, count(*)::int AS n FROM app.experiment_conversions WHERE experiment_id = $1 GROUP BY variant",
    [experimentId]
  );
  const expByVariant = new Map(exposures.map((r) => [r.variant, r.n]));
  const convByVariant = new Map(conversions.map((r) => [r.variant, r.n]));
  return (["A", "B"] as const).map((v) => {
    const e = expByVariant.get(v) ?? 0;
    const c = convByVariant.get(v) ?? 0;
    return {
      variant: v,
      checkpointId: v === "A" ? (exp?.variantACheckpoint ?? "") : (exp?.variantBCheckpoint ?? ""),
      exposures: e,
      conversions: c,
      rate: e > 0 ? c / e : 0,
    };
  });
}
