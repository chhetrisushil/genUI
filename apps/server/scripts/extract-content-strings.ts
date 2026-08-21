import * as path from "node:path";
import { SOURCE_LOCALE } from "@genui/i18n";
import { DEFAULT_NAMESPACE } from "@genui/i18n/node";
import type { TranslatableText } from "@genui/shared";
import {
  collectBlueprintText,
  collectDataText,
  collectLayoutText,
  mergeTranslatable,
} from "@genui/shared";
import { migratePostgresStores } from "@loom/plugin-postgres";
import { Pool } from "pg";

// ── Extracting the strings a MODEL wrote ─────────────────────────────────────
//
// The chrome extractor reads `t("…")` calls out of the source. A dashboard's own
// words cannot be found that way: an LLM writes them at runtime, per dashboard, so
// they exist only in the database.
//
// This walks what has been generated and merges those strings into the SAME
// locales/en.json, so the translation team receives one file covering the product's
// copy and its dashboards together. Keys are the English text, exactly as for
// chrome — which means a phrase shared between the two ("Revenue", "Region") is one
// entry, translated once, and applies to both.
//
// Merges rather than overwrites: en.json is the union of what the source scan found
// and what the dashboards contain, and neither pass may delete the other's keys.

interface Options {
  includeDrafts: boolean;
  dryRun: boolean;
  hydrate: boolean;
  json: string;
}

function parseArgs(argv: string[]): Options {
  const bare = new Set(argv.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")[0]));
  return {
    includeDrafts: bare.has("include-drafts"),
    dryRun: bare.has("dry-run"),
    hydrate: bare.has("hydrate"),
    json: path.join(repoRoot(), "locales", SOURCE_LOCALE, `${DEFAULT_NAMESPACE}.json`),
  };
}

function repoRoot(): string {
  // scripts/ lives at apps/server/scripts, so the workspace root is three up.
  return path.resolve(__dirname, "../../..");
}

/**
 * Wait until the tool registry answers, or give up.
 *
 * The MCP domain server this process talks to binds ASYNCHRONOUSLY as the app
 * modules load, so hydrating immediately is a race: the calls fail, every result
 * comes back an error, hydrateAll filters them out, and the run reports having
 * hydrated everything while collecting nothing. Which script won that race
 * depended on how much other work it happened to do first.
 *
 * Probing the registry makes it deterministic, and turns "collected nothing"
 * into a statement made before the work rather than a silence discovered after.
 */
async function toolsReady(): Promise<boolean> {
  const { listToolInfo } = await import("../app/wiring");
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      if ((await listToolInfo()).length > 0) return true;
    } catch {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function collect(
  includeDrafts: boolean,
  hydrate: boolean
): Promise<{
  items: TranslatableText[];
  dashboards: number;
  blueprints: number;
  hydrated: number;
  /** Hydrations that succeeded but returned no data — the tools were down. */
  emptyHydrations: number;
}> {
  const { appDb } = await import("../app/store/db");
  const dashboardStore = await import("../app/store/dashboards");
  const dashboardStore2 = await import("../app/services/dashboards");
  const blueprintStore = await import("../app/store/blueprints");
  const { getProduction } = await import("../app/store/governance");

  // Whole-estate by nature, so this reads the tables directly rather than through
  // the per-owner listings the product uses.
  const { rows: dashRows } = await appDb.query<{ id: string; checkpoint_id: string | null }>(
    includeDrafts
      ? `SELECT d.id, COALESCE(d.published_checkpoint_id, (
             SELECT c.id FROM app.checkpoints c WHERE c.dashboard_id = d.id
              ORDER BY c.seq DESC LIMIT 1
           )) AS checkpoint_id
           FROM app.dashboards d`
      : `SELECT id, published_checkpoint_id AS checkpoint_id
           FROM app.dashboards WHERE published_checkpoint_id IS NOT NULL`
  );

  // Probed once, before the loop: 68 hydrations that cannot work are 68 slow
  // ways to collect nothing.
  const canHydrate = hydrate ? await toolsReady() : false;
  if (hydrate && !canHydrate) {
    console.warn(
      "  ! the tool registry never came up — skipping hydration, so no column headers or series labels will be collected."
    );
  }

  const lists: TranslatableText[][] = [];
  let dashboards = 0;
  let hydrated = 0;
  let emptyHydrations = 0;
  for (const row of dashRows) {
    if (!row.checkpoint_id) continue;
    const checkpoint = await dashboardStore.getCheckpoint(row.checkpoint_id);
    if (checkpoint === undefined) continue;
    lists.push(collectLayoutText(checkpoint.layout));
    dashboards++;

    // A table's COLUMN HEADERS and a chart's series labels exist only in
    // hydrated data. The layout names the widget; the measure names come back
    // from the tool at render time and are never stored — so without this they
    // could not be extracted at all, and a translator would never be shown the
    // words a reader actually reads across the top of a table.
    //
    // Opt-in because it calls the live tools: slower, and it needs the domain
    // backend up. The strings it finds are the ones nothing else can reach.
    if (canHydrate) {
      try {
        const data = await dashboardStore2.hydrateAll(checkpoint, "extract");
        if (Object.keys(data).length === 0) emptyHydrations++;
        lists.push(collectDataText(data));
        hydrated++;
      } catch (err) {
        console.warn(
          `  ! could not hydrate ${row.id}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  const { rows: lineages } = await appDb.query<{ id: string; head_version: string }>(
    "SELECT id, head_version FROM app.blueprint_lineages"
  );
  let blueprints = 0;
  for (const row of lineages) {
    // What a public link serves is the PRODUCTION pointer, not the head.
    const production = await getProduction(row.id);
    const versionHash = production?.versionHash ?? (includeDrafts ? row.head_version : undefined);
    if (versionHash === undefined) continue;
    const version = await blueprintStore.getVersion(versionHash);
    if (!version) continue;
    lists.push(collectBlueprintText(version.layout));
    blueprints++;
  }

  return { items: mergeTranslatable(...lists), dashboards, blueprints, hydrated, emptyHydrations };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { readCatalog, writeCatalog } = await import("@genui/i18n/extract");

  const { LOOM_DB_URL } = await import("../app/store/db");
  const migrationPool = new Pool({ connectionString: LOOM_DB_URL, max: 1 });
  await migratePostgresStores(migrationPool);
  const { migrateAppTables } = await import("../app/store/migrate");
  await migrateAppTables(migrationPool);
  await migrationPool.end();

  const { items, dashboards, blueprints, hydrated, emptyHydrations } = await collect(
    opts.includeDrafts,
    opts.hydrate
  );
  const scope = opts.includeDrafts ? "including drafts" : "published/production only";
  console.log(`Scanned ${dashboards} dashboard(s), ${blueprints} blueprint(s) (${scope})`);
  if (opts.hydrate) {
    console.log(`Hydrated ${hydrated} of them for column headers and series labels`);
    if (hydrated > 0 && emptyHydrations === hydrated) {
      console.warn(
        "  ! every hydration returned NO data — the domain backend is probably not running, " +
          "so no column headers or series labels were collected."
      );
    }
  } else if (dashboards > 0) {
    console.log("Pass --hydrate to also collect table column headers and series labels.");
  }
  // A silent zero is the trap: every dashboard here is a draft, and without the
  // flag this reports success having read none of them.
  if (dashboards === 0 && !opts.includeDrafts) {
    console.log("No PUBLISHED dashboards. Pass --include-drafts to include unpublished ones.");
  }

  const existing = readCatalog(opts.json);
  const added = items.filter((i) => !(i.text in existing)).map((i) => i.text);
  console.log(`${items.length} distinct string(s), ${added.length} not yet in the catalogue`);
  for (const key of added.slice(0, 40)) console.log(`  + ${JSON.stringify(key)}`);
  if (added.length > 40) console.log(`  … and ${added.length - 40} more`);

  if (opts.dryRun) {
    console.log("\nDry run — locales/en.json was not written.");
    return;
  }
  if (added.length === 0) {
    console.log("\nNothing to add.");
    return;
  }

  // Merge, never replace: the source scan owns its keys and this pass owns its own,
  // and en.json is the union. Sorted so the diff a translator receives is readable.
  const merged: Record<string, string> = { ...existing };
  for (const text of added) merged[text] = text;
  writeCatalog(
    opts.json,
    Object.fromEntries(
      Object.keys(merged)
        .sort()
        .map((k) => [k, merged[k]])
    )
  );
  console.log(
    `\nwrote ${path.relative(repoRoot(), opts.json)} (${Object.keys(merged).length} keys)`
  );
}

void main().then(
  // The loom app is not imported here, but the store pools keep the loop alive.
  () => process.exit(0),
  (err) => {
    console.error("content extraction failed:", err);
    process.exit(1);
  }
);
