import { pushEvent } from "../http/sse";
import { appDb } from "../store/db";
import { addNotification } from "../store/notifications";
import { bumpMiss, listBaselines, removeBaseline, upsertBaseline } from "../store/toolBaselines";
import { listToolInfo } from "../wiring";

// Proactive MCP tool change detection (vision §10): poll list_tools, fingerprint
// each input schema (loom's jsonSchemaHash via listToolInfo), diff against the
// baseline store. Flapping prevention: a new tool needs SIGHTINGS_TO_ANNOUNCE
// consecutive sightings before it's announced; a missing tool needs
// MISSES_TO_REMOVE consecutive misses before it's declared removed.

const SIGHTINGS_TO_ANNOUNCE = 2;
const MISSES_TO_REMOVE = 2;

export interface ScanSummary {
  discovered: string[];
  changed: string[];
  removed: string[];
}

async function notifyAll(
  type: "tool_discovered" | "tool_changed" | "tool_removed",
  payload: Record<string, unknown>
): Promise<void> {
  const notification = await addNotification({ type, payload });
  pushEvent(null, { kind: "notification", notification });
}

// Advisory-lock key so only ONE replica runs a given tick — otherwise every
// replica's cron would double-count sightings and duplicate notifications.
const TOOLWATCH_LOCK = 491900137;

export async function scanTools(): Promise<ScanSummary> {
  const empty: ScanSummary = { discovered: [], changed: [], removed: [] };
  const client = await appDb.connect();
  try {
    const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [
      TOOLWATCH_LOCK,
    ]);
    if (!rows[0].locked) return empty; // another replica is scanning this tick
    return await runScan();
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [TOOLWATCH_LOCK]).catch(() => {});
    client.release();
  }
}

async function runScan(): Promise<ScanSummary> {
  const [tools, baselines] = await Promise.all([listToolInfo(), listBaselines()]);
  const baselineByName = new Map(baselines.map((b) => [b.toolName, b]));
  const summary: ScanSummary = { discovered: [], changed: [], removed: [] };

  for (const tool of tools) {
    const base = baselineByName.get(tool.name);
    if (!base) {
      await upsertBaseline({
        toolName: tool.name,
        schemaHash: tool.schemaHash,
        description: tool.description,
        sightings: 1,
        announced: false,
      });
      continue;
    }
    if (!base.announced) {
      const sightings = base.sightings + 1;
      const announce = sightings >= SIGHTINGS_TO_ANNOUNCE;
      await upsertBaseline({
        toolName: tool.name,
        schemaHash: tool.schemaHash,
        description: tool.description,
        sightings,
        announced: announce,
      });
      if (announce) {
        summary.discovered.push(tool.name);
        await notifyAll("tool_discovered", {
          tool: tool.name,
          description: tool.description.split("\n")[0],
        });
      }
      continue;
    }
    if (base.schemaHash !== tool.schemaHash) {
      await upsertBaseline({
        toolName: tool.name,
        schemaHash: tool.schemaHash,
        description: tool.description,
        sightings: base.sightings,
        announced: true,
      });
      summary.changed.push(tool.name);
      await notifyAll("tool_changed", {
        tool: tool.name,
        previousHash: base.schemaHash,
        newHash: tool.schemaHash,
      });
    } else {
      // Seen and unchanged — reset miss counter via upsert (miss_count = 0).
      await upsertBaseline({
        toolName: tool.name,
        schemaHash: tool.schemaHash,
        description: tool.description,
        sightings: base.sightings,
        announced: true,
      });
    }
  }

  const listedNames = new Set(tools.map((t) => t.name));
  for (const base of baselines) {
    if (listedNames.has(base.toolName)) continue;
    const misses = await bumpMiss(base.toolName);
    if (misses >= MISSES_TO_REMOVE) {
      await removeBaseline(base.toolName);
      if (base.announced) {
        summary.removed.push(base.toolName);
        await notifyAll("tool_removed", { tool: base.toolName });
      }
    }
  }

  return summary;
}

/** Boot-time pass: record the initial toolset as announced so the first ticks
 * don't spam "new capability" for tools that were always there. */
export async function baselineInitialTools(): Promise<void> {
  const tools = await listToolInfo();
  for (const tool of tools) {
    await upsertBaseline({
      toolName: tool.name,
      schemaHash: tool.schemaHash,
      description: tool.description,
      sightings: SIGHTINGS_TO_ANNOUNCE,
      announced: true,
    });
  }
}
