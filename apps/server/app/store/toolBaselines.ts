import { appDb } from "./db";

// Baseline store for MCP tool change detection (vision doc §10): poll +
// SHA-fingerprint each tool's input schema, require N consecutive sightings
// before announcing (flapping prevention), track misses before declaring a
// tool removed.

export interface ToolBaseline {
  toolName: string;
  schemaHash: string;
  description: string;
  missCount: number;
  sightings: number;
  announced: boolean;
}

export async function listBaselines(): Promise<ToolBaseline[]> {
  const { rows } = await appDb.query(`SELECT * FROM app.tool_baselines`);
  return rows.map((r) => ({
    toolName: r.tool_name,
    schemaHash: r.schema_hash,
    description: r.description,
    missCount: r.miss_count,
    sightings: r.sightings,
    announced: r.announced,
  }));
}

export async function upsertBaseline(b: {
  toolName: string;
  schemaHash: string;
  description: string;
  sightings: number;
  announced: boolean;
}): Promise<void> {
  await appDb.query(
    `INSERT INTO app.tool_baselines (tool_name, schema_hash, description, sightings, announced)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tool_name) DO UPDATE SET
       schema_hash = EXCLUDED.schema_hash,
       description = EXCLUDED.description,
       sightings = EXCLUDED.sightings,
       announced = EXCLUDED.announced,
       miss_count = 0,
       last_seen = now()`,
    [b.toolName, b.schemaHash, b.description, b.sightings, b.announced]
  );
}

export async function bumpMiss(toolName: string): Promise<number> {
  const { rows } = await appDb.query(
    `UPDATE app.tool_baselines SET miss_count = miss_count + 1 WHERE tool_name = $1
     RETURNING miss_count`,
    [toolName]
  );
  return rows[0]?.miss_count ?? 0;
}

export async function removeBaseline(toolName: string): Promise<void> {
  await appDb.query(`DELETE FROM app.tool_baselines WHERE tool_name = $1`, [toolName]);
}
