import type { Pool } from "pg";
import { MIGRATION_ID as DASHBOARDS_ID } from "./2026-09-23-dashboards-experience";
import {
  MIGRATION_ID as AUTHORING_ID,
  LEGACY_SQL,
  POINTER_COLUMN,
  quote,
  verifyAuthoring,
} from "./2026-10-authoring-experience";
import { verifyDashboards } from "./dashboardsVerify";
import {
  type LoadedWaivers,
  type WaiverKind,
  evaluateWaivers,
  waiverContentDigest,
  waiverKey,
} from "./waivers";

// ── migrate:status (V1): may the legacy world be dropped? ────────────────────
// READ-ONLY and idempotent: it composes `verifyDashboards` + `verifyAuthoring` and itemizes every
// way the answer could be "no". `readyToDrop` is true ONLY when there is no blocker that a valid
// waiver does not cover. A blocker class is detected from the live tables (never a cached report);
// the tests seed each class and assert it is named, and revert each detector.
//
// X1 re-runs this same function inside its own transaction before dropping anything.

export const BLOCKER_CLASSES = [
  "dashboards-migration-unrecorded",
  "checkpoint-unconverted",
  "authoring-migration-unrecorded",
  "authoring-lineage-unmigrated",
  "authoring-lineage-quarantined",
  "authoring-unmapped-version",
  "authoring-legacy-pointer",
  "authoring-replay-mismatch",
  "authoring-unproven-authority",
  "authoring-census-disagrees",
] as const;
export type BlockerClass = (typeof BLOCKER_CLASSES)[number];

export interface Blocker {
  class: BlockerClass;
  subject: string;
  detail: string;
  /** How an operator may waive it (absent: resolve it, there is no waiver for this). */
  waiver?: { kind: WaiverKind; id: string; contentSha256: string };
  /** A valid waiver covers it. */
  waived: boolean;
}

export interface StatusReport {
  readyToDrop: boolean;
  dashboards: { recorded: boolean; convertedAll: boolean };
  authoring: { recorded: boolean; convertedAll: boolean };
  blockers: Blocker[];
  waiverErrors: string[];
  waiverFileSha256?: string;
}

type Pending = Omit<Blocker, "waived" | "waiver"> & {
  waiver?: { kind: WaiverKind; id: string };
  /** The blocker is cleared when EVERY listed lineage-removal waiver covers (the unrecorded-because-quarantined case). */
  coveredWhenAllCovered?: string[];
};

export async function migrateStatus(
  pool: Pool,
  opts: { waivers?: LoadedWaivers } = {}
): Promise<StatusReport> {
  const dash = await verifyDashboards(pool);
  const auth = await verifyAuthoring(pool);
  const pending: Pending[] = [];

  // ── dashboards ──
  for (const u of dash.unconverted) {
    const convertible = u.reason === "convertible-not-migrated";
    pending.push({
      class: "checkpoint-unconverted",
      subject: u.checkpointId,
      detail: `dashboard ${u.dashboardId}: ${u.reason}${convertible ? " (run migrate:dashboards --confirm-live; this is not waivable)" : ""}`,
      ...(!convertible && { waiver: { kind: "checkpoint-archive" as const, id: u.checkpointId } }),
    });
  }
  const waivableCkpts = pending
    .filter((p) => p.waiver?.kind === "checkpoint-archive")
    .map((p) => waiverKey("checkpoint-archive", p.subject));
  if (!dash.recorded)
    pending.push({
      class: "dashboards-migration-unrecorded",
      subject: DASHBOARDS_ID,
      detail:
        dash.unconverted.length > 0
          ? "not recorded: a run that leaves rows behind never records (cleared only if every such row is waived and none is convertible)"
          : "not recorded in app.schema_migrations: run migrate:dashboards --confirm-live",
      ...(dash.unconverted.length > 0 &&
        dash.unconverted.every((u) => u.reason !== "convertible-not-migrated") && {
          coveredWhenAllCovered: waivableCkpts,
        }),
    });

  // ── authoring ──
  const legacyLineages = (
    await pool.query<{ id: string }>(
      "SELECT id FROM app.blueprint_lineages WHERE genesis_version ~ $1 OR head_version ~ $1 ORDER BY id",
      [LEGACY_SQL]
    )
  ).rows.map((r) => r.id);
  const quarantinedIds = new Set(
    (
      await pool.query<{ subject_id: string }>(
        "SELECT subject_id FROM app.authoring_migration_audit WHERE kind = 'lineage-quarantined' AND migration_id = $1",
        [AUTHORING_ID]
      )
    ).rows.map((r) => r.subject_id)
  );
  const quarantined = legacyLineages.filter((id) => quarantinedIds.has(id));
  for (const id of legacyLineages) {
    if (quarantinedIds.has(id))
      pending.push({
        class: "authoring-lineage-quarantined",
        subject: id,
        detail: "left legacy by the rehash (unconvertible); keeps the authoring boot guard closed",
        waiver: { kind: "authoring-lineage-remove", id },
      });
    else
      pending.push({
        class: "authoring-lineage-unmigrated",
        subject: id,
        detail: "a legacy lineage the rehash never examined: run migrate:authoring (not waivable)",
      });
  }
  const lineageWaiver = (lineage: string | undefined) =>
    lineage !== undefined && quarantinedIds.has(lineage) && legacyLineages.includes(lineage)
      ? { waiver: { kind: "authoring-lineage-remove" as const, id: lineage } }
      : {};

  if (auth.unmapped.length > 0) {
    const owner = new Map(
      (
        await pool.query<{ version_hash: string; blueprint_id: string }>(
          "SELECT version_hash, blueprint_id FROM app.blueprint_versions WHERE version_hash = ANY($1)",
          [auth.unmapped]
        )
      ).rows.map((r) => [r.version_hash, r.blueprint_id])
    );
    for (const h of auth.unmapped)
      pending.push({
        class: "authoring-unmapped-version",
        subject: h,
        detail: `legacy version of lineage ${owner.get(h) ?? "?"} has no hash-map row`,
        ...lineageWaiver(owner.get(h)),
      });
  }

  // The pointer census, itemized per table.column and per lineage.
  const cols = (
    await pool.query<{ table_name: string; column_name: string }>(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'app'"
    )
  ).rows;
  const byTable = new Map<string, Set<string>>();
  for (const c of cols) {
    if (!byTable.has(c.table_name)) byTable.set(c.table_name, new Set());
    byTable.get(c.table_name)?.add(c.column_name);
  }
  let census = 0;
  for (const c of cols) {
    if (c.table_name === "blueprint_versions" || !POINTER_COLUMN.test(c.column_name)) continue;
    const have = byTable.get(c.table_name) as Set<string>;
    const owner =
      c.table_name === "blueprint_lineages"
        ? "id"
        : have.has("blueprint_id")
          ? "blueprint_id"
          : null;
    const { rows } = await pool.query<{ lineage: string | null; n: string }>(
      `SELECT ${owner === null ? "NULL::text" : quote(owner)} AS lineage, count(*) AS n FROM app.${quote(c.table_name)} WHERE ${quote(c.column_name)} ~ $1 GROUP BY 1 ORDER BY 1`,
      [LEGACY_SQL]
    );
    for (const r of rows) {
      census += Number(r.n);
      pending.push({
        class: "authoring-legacy-pointer",
        subject: `${c.table_name}.${c.column_name}@${r.lineage ?? "(unattributed)"}`,
        detail: `${r.n} row(s) still hold a v_<sha1> pointer`,
        ...lineageWaiver(r.lineage ?? undefined),
      });
    }
  }
  if (census !== auth.legacyPointers)
    pending.push({
      class: "authoring-census-disagrees",
      subject: "legacy-pointer census",
      detail: `status counted ${census}, verifyAuthoring counted ${auth.legacyPointers}: refusing to trust either (not waivable)`,
    });

  const mismatch = new Map<string, number[]>();
  for (const m of auth.replayMismatches)
    mismatch.set(m.lineage, [...(mismatch.get(m.lineage) ?? []), m.seq]);
  for (const [lineage, seqs] of mismatch)
    pending.push({
      class: "authoring-replay-mismatch",
      subject: lineage,
      detail: `does not replay on the new hashes (op seq ${seqs.join(", ")}); its content migrated, no authority carried`,
      waiver: { kind: "authoring-replay-acknowledged", id: lineage },
    });
  for (const h of auth.unprovenWithAuthority)
    pending.push({
      class: "authoring-unproven-authority",
      subject: h,
      detail: "an unproven version holds an approved approval or a promotion that still counts",
      waiver: { kind: "authoring-authority-dropped", id: h },
    });
  if (!auth.recorded)
    pending.push({
      class: "authoring-migration-unrecorded",
      subject: AUTHORING_ID,
      detail:
        quarantined.length > 0
          ? "not recorded because lineages were quarantined (cleared only if every quarantined lineage is waived for removal and none is unmigrated)"
          : "not recorded in app.schema_migrations: run migrate:authoring --confirm-live",
      ...(quarantined.length > 0 &&
        legacyLineages.length === quarantined.length && {
          coveredWhenAllCovered: quarantined.map((id) => waiverKey("authoring-lineage-remove", id)),
        }),
    });

  // ── waivers ──
  const digests = new Map<string, string>();
  for (const p of pending) {
    if (p.waiver === undefined) continue;
    const k = waiverKey(p.waiver.kind, p.waiver.id);
    if (digests.has(k)) continue;
    const d = await waiverContentDigest(pool, p.waiver.kind, p.waiver.id);
    if (d !== undefined) digests.set(k, d);
  }
  const ev = evaluateWaivers(opts.waivers?.waivers ?? [], digests);
  const blockers: Blocker[] = pending.map((p) => {
    const k = p.waiver === undefined ? undefined : waiverKey(p.waiver.kind, p.waiver.id);
    const digest = k === undefined ? undefined : digests.get(k);
    const waived =
      (k !== undefined && ev.covering.has(k)) ||
      (p.coveredWhenAllCovered !== undefined &&
        p.coveredWhenAllCovered.length > 0 &&
        p.coveredWhenAllCovered.every((x) => ev.covering.has(x)));
    return {
      class: p.class,
      subject: p.subject,
      detail: p.detail,
      ...(p.waiver !== undefined &&
        digest !== undefined && { waiver: { ...p.waiver, contentSha256: digest } }),
      waived,
    };
  });
  return {
    readyToDrop: ev.errors.length === 0 && blockers.every((b) => b.waived),
    dashboards: { recorded: dash.recorded, convertedAll: dash.convertedAll },
    authoring: { recorded: auth.recorded, convertedAll: auth.convertedAll },
    blockers,
    waiverErrors: ev.errors,
    ...(opts.waivers !== undefined && { waiverFileSha256: opts.waivers.fileSha256 }),
  };
}
