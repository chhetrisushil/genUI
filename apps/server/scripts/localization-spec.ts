import * as fs from "node:fs";
import * as path from "node:path";
import { type KeyRecord, type LocalizationSpec, diffSpecs, resourceStatus } from "@genui/i18n";
import { DEFAULT_NAMESPACE } from "@genui/i18n/node";
import type { LayoutNode, PublicLayoutSchema } from "@genui/shared";
import { specFromMany } from "@genui/shared";
import { migratePostgresStores } from "@loom/plugin-postgres";
import { Pool } from "pg";

// ── Generating the translation contract ──────────────────────────────────────
//
// PRD §13–14. `i18n:extract-content` produces the CATALOGUE — the strings, keyed
// by themselves. This produces the SPECIFICATION: the same strings plus what a
// translator needs in order to do the work well — where each one appears, what
// kind of message it is, which placeholders it must preserve, how much room it
// has, and a hash of the source it was written against.
//
// The hash is what makes the contract maintainable. Handed a new spec, a
// translation team can ask "which of my translations are now stale?" and get an
// exact answer per key rather than "the spec version went up".
//
//   pnpm i18n:spec                       write locales/spec.json
//   pnpm i18n:spec --diff                compare against the spec on disk
//   pnpm i18n:spec --status=de           what the de resource still owes
//   pnpm i18n:spec --include-drafts      unpublished dashboards too

interface Options {
  includeDrafts: boolean;
  diff: boolean;
  status?: string;
  out: string;
  keys: string;
}

function parseArgs(argv: string[]): Options {
  const flags = new Map(
    argv
      .filter((a) => a.startsWith("--"))
      .map((a) => {
        const [name, ...rest] = a.slice(2).split("=");
        return [name, rest.join("=")];
      })
  );
  return {
    includeDrafts: flags.has("include-drafts"),
    diff: flags.has("diff"),
    ...(flags.get("status") ? { status: flags.get("status") as string } : {}),
    out: path.join(repoRoot(), "locales", "spec.json"),
    keys: path.join(repoRoot(), "locales", "keys.json"),
  };
}

function repoRoot(): string {
  return path.resolve(__dirname, "../../..");
}

interface Collected {
  artifacts: { layout?: PublicLayoutSchema; blueprint?: LayoutNode }[];
  counts: string;
}

async function collect(includeDrafts: boolean): Promise<Collected> {
  const { appDb } = await import("../app/store/db");
  const dashboardStore = await import("../app/store/dashboards");
  const blueprintStore = await import("../app/store/blueprints");
  const { getProduction } = await import("../app/store/governance");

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

  const artifacts: Collected["artifacts"] = [];
  let dashboards = 0;
  for (const row of dashRows) {
    if (!row.checkpoint_id) continue;
    const checkpoint = await dashboardStore.getCheckpoint(row.checkpoint_id);
    if (checkpoint === undefined) continue;
    artifacts.push({ layout: checkpoint.layout });
    dashboards++;
  }

  const { rows: lineages } = await appDb.query<{ id: string; head_version: string }>(
    "SELECT id, head_version FROM app.blueprint_lineages"
  );
  let blueprints = 0;
  for (const row of lineages) {
    const production = await getProduction(row.id);
    const versionHash = production?.versionHash ?? (includeDrafts ? row.head_version : undefined);
    if (versionHash === undefined) continue;
    const version = await blueprintStore.getVersion(versionHash);
    if (!version) continue;
    artifacts.push({ blueprint: version.layout });
    blueprints++;
  }
  return {
    artifacts,
    counts: `${dashboards} dashboard(s), ${blueprints} blueprint(s)`,
  };
}

function readKeys(file: string): KeyRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? (parsed as KeyRecord[]) : [];
  } catch {
    return [];
  }
}

/** Established keys win; new ones are appended. A key is never repointed here. */
function mergeKeys(existing: readonly KeyRecord[], fresh: readonly KeyRecord[]): KeyRecord[] {
  const byKey = new Map(existing.map((r) => [r.key, r]));
  for (const record of fresh) if (!byKey.has(record.key)) byKey.set(record.key, record);
  return [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function readSpec(file: string): LocalizationSpec | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as LocalizationSpec;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  const { LOOM_DB_URL } = await import("../app/store/db");
  const migrationPool = new Pool({ connectionString: LOOM_DB_URL, max: 1 });
  await migratePostgresStores(migrationPool);
  const { migrateAppTables } = await import("../app/store/migrate");
  await migrateAppTables(migrationPool);
  await migrationPool.end();

  const { artifacts, counts } = await collect(opts.includeDrafts);
  // Keys already in use are the input that makes a REWORDING keep its key.
  // Minting is a pure function of the words, so without this a copy edit would
  // move the key and orphan every translation instead of marking them stale.
  const knownKeys = readKeys(opts.keys);
  const spec = specFromMany("genui", artifacts, { knownKeys });
  console.log(`Scanned ${counts} → ${spec.entries.length} message(s)`);

  if (opts.status !== undefined) {
    const file = path.join(repoRoot(), "locales", opts.status, `${DEFAULT_NAMESPACE}.json`);
    const messages = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
    const status = resourceStatus(spec, {
      namespace: "genui",
      locale: opts.status,
      version: "0",
      messages,
    });
    console.log(`\n${opts.status}:`);
    console.log(`  current      ${status.current.length}`);
    console.log(`  stale        ${status.stale.length}`);
    console.log(`  missing      ${status.missing.length}`);
    console.log(`  orphaned     ${status.orphaned.length}`);
    // A plain-string catalogue records no source hash, so nothing can be PROVEN
    // current. Reported rather than assumed — claiming currency is the failure
    // that ships a translation of text nobody writes any more.
    console.log(`  unverifiable ${status.unverifiable.length}`);
    for (const key of status.missing.slice(0, 20)) console.log(`    missing: ${key}`);
    return;
  }

  if (opts.diff) {
    const previous = readSpec(opts.out);
    if (previous === undefined) {
      console.log("\nNo spec on disk yet — nothing to diff against.");
      return;
    }
    const diff = diffSpecs(previous, spec);
    console.log(
      `\n+${diff.added.length} new, -${diff.removed.length} gone, ~${diff.changed.length} changed`
    );
    for (const c of diff.changed) {
      console.log(`  [${c.change}] ${c.key}\n    - ${c.before}\n    + ${c.after}`);
    }
    for (const e of diff.added.slice(0, 20)) console.log(`  + ${e.key}`);
    for (const e of diff.removed.slice(0, 20)) console.log(`  - ${e.key}`);
    return;
  }

  fs.writeFileSync(opts.out, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
  console.log(`\nwrote ${path.relative(repoRoot(), opts.out)}`);

  // The key registry is COMMITTED, unlike the spec: it is the record of which
  // key each string was given, and losing it is how a rewording turns into an
  // orphaned translation. It holds keys and source text only — no dashboard
  // content beyond the strings already in the catalogue.
  const records: KeyRecord[] = spec.entries.map((e) => ({
    key: e.key,
    sourceMessage: e.sourceMessage,
  }));
  const merged = mergeKeys(knownKeys, records);
  fs.writeFileSync(opts.keys, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  console.log(`wrote ${path.relative(repoRoot(), opts.keys)} (${merged.length} keys)`);
}

void main().then(
  () => process.exit(0),
  (err) => {
    console.error("spec generation failed:", err);
    process.exit(1);
  }
);
