import { SOURCE_LOCALE } from "@genui/i18n";
import type { TranslatableText } from "@genui/shared";
import { collectBlueprintText, collectLayoutText, mergeTranslatable } from "@genui/shared";
// Static, not dynamic: this plugin is CommonJS with no ESM export map, so an
// `await import()` of it fails to resolve the way main.ts's static import does not.
import { migratePostgresStores } from "@loom/plugin-postgres";
import { Pool } from "pg";

// ── Backfilling translations for content that already exists ─────────────────
//
// Localization needs no DATA migration: the projection happens on read, so every
// dashboard and blueprint already renders in any locale and their stored bytes —
// and a blueprint's content-addressed versionHash — are deliberately untouched.
//
// What existing content lacks is a WARM CACHE. Publishing warms a page from now
// on; everything published before that stays lazy, and its next viewer pays for a
// model call. This walks what is already out there and warms it once.
//
// Two properties make it cheap and safe to re-run:
//
//   • Strings are deduplicated across the WHOLE corpus before anything is
//     translated. The cache is content-addressed, so a hundred dashboards that all
//     say "Revenue" are one string, not a hundred — the model sees each distinct
//     phrase once for the entire estate.
//   • It is idempotent. The resolver checks the catalogue and the cache first, so a
//     second run costs nothing and a interrupted run resumes where it stopped.
//
// Deliberately does NOT hydrate. Warming measure names would mean firing every
// published dashboard's tool calls at once — a backfill should not put that load
// on production data sources. Those strings ("Revenue", "Orders") are the most
// shared text in the system and warm themselves off the first few real page views.

interface Options {
  locales: string[];
  limit: number | undefined;
  includeDrafts: boolean;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Options {
  const flags = new Map<string, string>();
  const bare = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const [name, inline] = a.slice(2).split("=");
    if (inline !== undefined) flags.set(name, inline);
    else if (argv[i + 1]?.startsWith("--") === false) flags.set(name, argv[++i]);
    else bare.add(name);
  }
  const locales = (flags.get("locales") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const limit = flags.has("limit") ? Number(flags.get("limit")) : undefined;
  return {
    locales,
    limit: Number.isFinite(limit) ? limit : undefined,
    includeDrafts: bare.has("include-drafts") || flags.has("include-drafts"),
    dryRun: bare.has("dry-run") || flags.has("dry-run"),
  };
}

/** One thing that renders, and the text a viewer of it would read. */
interface Artifact {
  kind: "dashboard" | "blueprint";
  id: string;
  text: TranslatableText[];
}

async function collectDashboards(includeDrafts: boolean): Promise<Artifact[]> {
  const store = await import("../app/store/dashboards");
  const { appDb } = await import("../app/store/db");
  // Operator-scoped by nature: the store's listings are per owner, and a backfill
  // is explicitly about the whole estate.
  const { rows } = await appDb.query<{ id: string; checkpoint_id: string }>(
    includeDrafts
      ? `SELECT d.id, COALESCE(d.published_checkpoint_id, (
             SELECT c.id FROM app.checkpoints c WHERE c.dashboard_id = d.id
              ORDER BY c.seq DESC LIMIT 1
           )) AS checkpoint_id
           FROM app.dashboards d`
      : `SELECT id, published_checkpoint_id AS checkpoint_id
           FROM app.dashboards WHERE published_checkpoint_id IS NOT NULL`
  );

  const out: Artifact[] = [];
  for (const row of rows) {
    if (!row.checkpoint_id) continue;
    const checkpoint = await store.getCheckpoint(row.checkpoint_id);
    if (checkpoint === undefined) continue;
    out.push({ kind: "dashboard", id: row.id, text: collectLayoutText(checkpoint.layout) });
  }
  return out;
}

async function collectBlueprints(includeDrafts: boolean): Promise<Artifact[]> {
  const blueprints = await import("../app/store/blueprints");
  const { getProduction } = await import("../app/store/governance");
  const { appDb } = await import("../app/store/db");
  const { rows } = await appDb.query<{ id: string; head_version: string }>(
    "SELECT id, head_version FROM app.blueprint_lineages"
  );

  const out: Artifact[] = [];
  for (const row of rows) {
    // What the public link serves is the PRODUCTION pointer, not the head — a
    // lineage may have moved on well past what anyone outside can see.
    const production = await getProduction(row.id);
    const versionHash = production?.versionHash ?? (includeDrafts ? row.head_version : undefined);
    if (versionHash === undefined) continue;
    const version = await blueprints.getVersion(versionHash);
    if (!version) continue;
    out.push({ kind: "blueprint", id: row.id, text: collectBlueprintText(version.layout) });
  }
  return out;
}

/** Chunked below the resolver's own per-call cap, so each call is one model call. */
const CHUNK = 80;

function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  // Same boot prerequisites as the server: the app schema must exist (this is what
  // creates app.translations on a database that predates it), and importing the
  // loom app is what registers llm.translate on the effect runtime.
  const { LOOM_DB_URL } = await import("../app/store/db");
  const migrationPool = new Pool({ connectionString: LOOM_DB_URL, max: 1 });
  await migratePostgresStores(migrationPool);
  const { migrateAppTables } = await import("../app/store/migrate");
  await migrateAppTables(migrationPool);
  await migrationPool.end();

  const { serverI18n } = await import("../app/i18n");
  const locales = (opts.locales.length > 0 ? opts.locales : serverI18n.available()).filter(
    (l) => l.toLowerCase().split("-")[0] !== SOURCE_LOCALE
  );
  if (locales.length === 0) {
    console.error(
      "nothing to do: no non-English locales.\n" +
        "Ship a locales/<tag>.json, or set GENUI_LOCALES=de,fr, or pass --locales de,fr."
    );
    process.exit(1);
  }

  console.log(`Backfilling into: ${locales.join(", ")}`);
  const artifacts = [
    ...(await collectDashboards(opts.includeDrafts)),
    ...(await collectBlueprints(opts.includeDrafts)),
  ].slice(0, opts.limit);

  const dashboards = artifacts.filter((a) => a.kind === "dashboard").length;
  const scope = opts.includeDrafts ? "including drafts" : "published/production only";
  console.log(
    `Found ${artifacts.length} artifact(s): ${dashboards} dashboard(s), ${artifacts.length - dashboards} blueprint(s) (${scope})`
  );

  // Dedupe across the WHOLE corpus. This is the difference between one model call
  // per distinct phrase and one per dashboard: "Revenue" is translated once for the
  // entire estate, however many dashboards say it.
  const items = mergeTranslatable(...artifacts.map((a) => a.text));
  const total = artifacts.reduce((n, a) => n + a.text.length, 0);
  console.log(`${total} string(s) across them, ${items.length} distinct\n`);
  if (items.length === 0) return;

  const { getTranslations } = await import("../app/store/translations");
  const { resolveTranslations } = await import("../app/services/translate");

  for (const locale of locales) {
    const catalogue = serverI18n.catalog(locale);
    const uncatalogued = items.filter((i) => {
      const hit = catalogue[i.text];
      return typeof hit !== "string" || hit === "";
    });
    const cached = await getTranslations(
      locale,
      uncatalogued.map((i) => i.text)
    );
    const missing = uncatalogued.filter((i) => cached[i.text] === undefined);
    const calls = Math.ceil(missing.length / CHUNK);

    const cost = missing.length > 0 ? ` (${calls} model call(s))` : "";
    console.log(
      `${locale}: ${items.length - uncatalogued.length} from the catalogue, ${uncatalogued.length - missing.length} already cached, ${missing.length} to translate${cost}`
    );
    if (opts.dryRun || missing.length === 0) continue;

    // Serial, like the publish-time warm: a backfill is the largest burst this
    // system will ever aim at the model, so it is the last place to fan out.
    let done = 0;
    for (const chunk of chunked(missing, CHUNK)) {
      const resolved = await resolveTranslations(chunk, locale);
      done += Object.keys(resolved).length;
      console.log(`  … ${done}/${missing.length}`);
    }
    // A shortfall is not a failure: an unavailable model, a refusal, or a string
    // the model handed back unchanged all leave the page rendering English.
    if (done < missing.length) {
      console.log(`  ${missing.length - done} string(s) not translated — they stay English`);
    }
  }

  console.log(opts.dryRun ? "\nDry run — nothing was translated." : "\nDone.");
}

void main().then(
  // The loom app starts durable timers on import, so nothing here ends on its
  // own. The work is finished at this point; leave deliberately.
  () => process.exit(0),
  (err) => {
    console.error("backfill failed:", err);
    process.exit(1);
  }
);
