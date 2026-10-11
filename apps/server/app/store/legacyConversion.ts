import { type MessageLike, messageOf } from "@genui/i18n";
import type { PublicLayoutSchema } from "@genui/shared";
import { type Experience, type Finding, compile, validateExperience } from "@loom-ui/core";
import { putExperience, seal } from "@loom-ui/core/log";
import { HYDRATION_PROJECTION_ID, HYDRATION_PROJECTION_VERSION } from "@loom-ui/hydration";
import type { PrivateExecutionManifest } from "../compose/manifest";
import { catalogFor } from "../experience/catalog";
import {
  type DashboardFields,
  artifactsToExperience,
  blockingFindings,
} from "../experience/convert";
import { PgContentStore, type Queryable } from "./content";
import { recordRefs, refsOf } from "./experiences";

// ── One legacy checkpoint → its sealed Experience ───────────────────────────
// The ONE conversion a legacy row gets, whoever triggers it: the dashboard path converting a
// head lazily on its first write (services/experience.ts `ensureExperience`, Part D) and the
// batch migration (Part G). Same rules both ways — intent synthesized once per dashboard, the
// parent checkpoint's hash as the version parent, verified with validateExperience + compile on
// both surfaces. A row converted lazily is byte-identical to one the migration converts ONLY
// when its parent checkpoint's version is the same in both — i.e. when parents are converted in
// order and each child is parented on the hash its parent row ALREADY has (`version_hash`).
// The migration must therefore read existing hashes and never re-derive a parent's version (a
// re-derived parent under a different intent or conversion rule would re-hash every child).

export interface LegacyRow {
  id: string;
  dashboard_id: string;
  seq: number;
  kind: string;
  label: string;
  public_layout: PublicLayoutSchema;
  private_manifest: PrivateExecutionManifest;
  parent_checkpoint_id: string | null;
  owner_id: string;
  created_at: Date;
}

/** Select list for a LegacyRow: `FROM app.checkpoints c JOIN app.dashboards d ON d.id = c.dashboard_id`. */
export const LEGACY_ROW_COLUMNS =
  "c.id, c.dashboard_id, c.seq, c.kind, c.label, c.public_layout, c.private_manifest, c.parent_checkpoint_id, c.created_at, d.owner_id";

/** `intent` once per dashboard: the generate prompt (the `generate` checkpoint's `editor_label`,
 * or its `label` on a row written before that column), else the title. */
export function intentFor(
  generateLabel: string | undefined,
  title: MessageLike
): Experience["intent"] {
  const prompt = generateLabel?.trim();
  return {
    objective: prompt !== undefined && prompt !== "" ? prompt : messageOf(title),
    source: "user",
  };
}

export async function intentForDashboard(
  db: Queryable,
  dashboardId: string,
  title: MessageLike
): Promise<Experience["intent"]> {
  // Since the privacy rulings a generate row's `label` is the neutral "Generated dashboard"
  // and the prompt is `editor_label`; a pre-ruling row has only `label`, which IS the prompt.
  const { rows } = await db.query<{ label: string }>(
    "SELECT coalesce(editor_label, label) AS label FROM app.checkpoints WHERE dashboard_id = $1 AND kind = 'generate' ORDER BY seq LIMIT 1",
    [dashboardId]
  );
  return intentFor(rows[0]?.label, title);
}

// `experience` is present iff `ok`: `artifactsToExperience` returns `experience: undefined` when
// its ops don't replay or conversion fails outright, and never throws — so this must be a
// discriminated union, never a `Conversion` that always carries an `experience`.
/**
 * Bump when `convertLegacyRow`'s rules (or the converter under it) change what a legacy row
 * converts to, or whether it converts at all. The in-memory conversion memo keys on it, so a
 * cached conversion — and a cached REFUSAL — made by an older converter is never served.
 */
export const CONVERTER_VERSION = 1;

export type Conversion =
  | {
      ok: true;
      experience: Experience;
      fields: DashboardFields;
      scripts: Map<string, string>;
      findings: Finding[];
    }
  | { ok: false; fields: DashboardFields; scripts: Map<string, string>; findings: Finding[] };

/** Pure: convert one row, parented on its parent checkpoint's version when that has one. */
export function convertLegacyRow(
  row: LegacyRow,
  intent: Experience["intent"],
  parentHash: string | undefined
): Conversion {
  const r = artifactsToExperience({
    dashboardId: row.dashboard_id,
    ownerId: row.owner_id,
    layout: row.public_layout,
    manifest: row.private_manifest,
    intent,
    meta: {
      author: row.owner_id,
      createdAt: row.created_at.toISOString(),
      sourceKind: "genui.dashboard",
    },
  });
  if (r.experience === undefined)
    return { ok: false, fields: r.fields, scripts: r.scripts, findings: r.findings };
  // Lineage: a checkpoint's parent is its artifact's parent, so the version graph matches the checkpoint DAG.
  const experience = seal({
    ...r.experience,
    parents: parentHash !== undefined ? [parentHash] : [],
  });
  const findings = [...r.findings];
  const cat = catalogFor(row.owner_id);
  findings.push(
    ...validateExperience(experience, cat, "web").findings.filter((f) => f.severity === "error")
  );
  for (const surface of ["web", "terminal"] as const)
    findings.push(
      ...compile(experience, {
        surface,
        catalog: cat,
        hydrationProjectionId: HYDRATION_PROJECTION_ID,
        hydrationProjectionVersion: HYDRATION_PROJECTION_VERSION,
      }).findings.filter((f) => f.severity === "error")
    );
  // THE gate, not a hand-rolled filter: every error blocks except the spec §3.8.6 exemption.
  if (blockingFindings(findings).length > 0)
    return { ok: false, fields: r.fields, scripts: r.scripts, findings };
  return { ok: true, experience, fields: r.fields, scripts: r.scripts, findings };
}

/**
 * Persist a conversion through `db` — a pool, or a transaction's client so the blobs, the version
 * row and the checkpoint update commit together. Idempotent: content-addressed blobs and versions
 * are `ON CONFLICT DO NOTHING`, and only a row still `version_hash IS NULL` is re-pointed.
 * Returns whether this call re-pointed the row. Callers pass only an `ok: true` Conversion —
 * gated on `blockingFindings` upstream (`convertLegacyRow`), never on a hand-rolled filter.
 */
export async function persistConversion(
  db: Queryable,
  row: Pick<LegacyRow, "id" | "dashboard_id">,
  c: Extract<Conversion, { ok: true }>
): Promise<boolean> {
  const store = new PgContentStore(db);
  for (const [, src] of c.scripts) await store.put(new TextEncoder().encode(src));
  // `putExperience` stores canonical bytes (loom-ui G19): ONE content address per Experience.
  const put = await putExperience(store, c.experience);
  if (!put.ok) throw new Error(`${row.id}: ${put.finding.message}`);
  await db.query(
    "INSERT INTO app.experience_versions (version_hash, dashboard_id, content_ref, refs_recorded_at) VALUES ($1, $2, $3, now()) ON CONFLICT (version_hash) DO NOTHING",
    [put.experience.versionHash, row.dashboard_id, put.ref.__loomContent]
  );
  // Its references (its own blob, each script it names), for retention — same transaction.
  await recordRefs(db, put.experience.versionHash, refsOf(put.experience, put.ref.__loomContent));
  const res = await db.query(
    "UPDATE app.checkpoints SET version_hash = $2, fields = $3 WHERE id = $1 AND version_hash IS NULL",
    [row.id, put.experience.versionHash, JSON.stringify(c.fields)]
  );
  return (res.rowCount ?? 0) > 0;
}
