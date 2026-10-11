import type { PoolClient } from "pg";
import {
  MIGRATION_ID as DASHBOARDS_ID,
  MIGRATION_LOCK_KEY as DASHBOARDS_LOCK_KEY,
} from "./2026-09-23-dashboards-experience";
import {
  MIGRATION_ID as AUTHORING_ID,
  MIGRATION_LOCK_KEY as AUTHORING_LOCK_KEY,
  LEGACY_SQL,
  POINTER_COLUMN,
  quote,
  verifyAuthoring,
} from "./2026-10-authoring-experience";
import {
  type ArchivePlan,
  type ArchivePlanClass,
  DROP_MIGRATION_ID,
  UNPROVEN_VERSION_KIND,
} from "./archive";
import { verifyDashboards } from "./dashboardsVerify";
import { readDropState } from "./dropState";
import {
  type LoadedWaivers,
  type SigningOptions,
  type WaiverKind,
  canonicalSubject,
  checkSignatures,
  evaluateWaivers,
  sha256Hex,
  waiverKey,
  waiverSubject,
} from "./waivers";

// ── migrate:status (V1): may the legacy world be dropped? ────────────────────
// READ-ONLY and idempotent: it composes `verifyDashboards` + `verifyAuthoring` and itemizes every
// way the answer could be "no". `readyToDrop` is true ONLY when there is no blocker that a valid
// waiver does not cover. A blocker class is detected from the live tables (never a cached report);
// the tests seed each class and assert it is named, and revert each detector.
//
// THE CONTRACT: `migrateStatus(client)` runs every query on the CLIENT it is given and opens no
// connection of its own - so the CALLER chooses the snapshot. The CLI hands it a client inside
// `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` (`inSnapshot`): one snapshot for the whole
// report (dashboards, authoring, census, waiver digests all describe the SAME moment) and Postgres
// refuses any write. X1 calls this same function with ITS client, inside its own drop transaction
// and after its ACCESS EXCLUSIVE locks, as the in-lock re-check of every precondition.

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
  "checkpoint-fields-missing",
  "migration-in-progress",
] as const;
export type BlockerClass = (typeof BLOCKER_CLASSES)[number];

export interface Blocker {
  class: BlockerClass;
  subject: string;
  detail: string;
  /** How an operator may waive it (absent: resolve it, there is no waiver for this). */
  waiver?: {
    kind: WaiverKind;
    id: string;
    contentSha256: string;
    /** The canonical JSON the digest covers - what the approver reads before signing (`emitSubjects`). */
    subjectJson?: string;
  };
  /** A valid waiver covers it. */
  waived: boolean;
}

export interface StatusReport {
  readyToDrop: boolean;
  /** The drop migration already ran: there is nothing left to check (the recorded report is the answer). */
  dropped?: true;
  /** A fresh baseline: the database never had the legacy world, so there is nothing to convert, drop or archive. */
  fresh?: true;
  dashboards: { recorded: boolean; convertedAll: boolean };
  authoring: { recorded: boolean; convertedAll: boolean };
  blockers: Blocker[];
  waiverErrors: string[];
  waiverFileSha256?: string;
  /** What X1 will copy into `app.legacy_archive` before it deletes (informational; never a blocker). */
  archivePlan: ArchivePlan;
}

type Pending = Omit<Blocker, "waived" | "waiver"> & {
  waiver?: { kind: WaiverKind; id: string };
  /** The blocker is cleared when EVERY listed lineage-removal waiver covers (the unrecorded-because-quarantined case). */
  coveredWhenAllCovered?: string[];
};

export interface StatusOptions {
  waivers?: LoadedWaivers;
  /** Required to honour any waiver: who may sign (allowed_signers) and who is the operator. */
  signing?: SigningOptions;
  /** Put each waivable subject's canonical JSON on its blocker (the signer reads exactly this). */
  emitSubjects?: boolean;
}

/** `pg_advisory_lock` keys are bigint; `pg_locks` shows them as (classid, objid) halves. */
async function heldAdvisoryLocks(c: PoolClient, keys: Record<string, number>): Promise<string[]> {
  const { rows } = await c.query<{ key: string }>(
    "SELECT ((classid::bigint << 32) | objid::bigint)::text AS key FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1"
  );
  const held = new Set(rows.map((r) => r.key));
  return Object.entries(keys)
    .filter(([, k]) => held.has(String(k)))
    .map(([name]) => name);
}

/** The recorded drop report when the legacy world is already gone (the record AND the schema agree), else undefined. */
export interface RecordedDrop {
  readiness?: {
    dashboards?: { convertedAll?: boolean };
    authoring?: { convertedAll?: boolean };
  };
}
export async function recordedDrop(
  c: Pick<PoolClient, "query">
): Promise<RecordedDrop | undefined> {
  const { rows } = await c.query<{ report: RecordedDrop | null; bv: string | null }>(
    "SELECT m.report, to_regclass('app.blueprint_versions')::text AS bv FROM app.schema_migrations m WHERE m.id = $1",
    [DROP_MIGRATION_ID]
  );
  const r = rows[0];
  return r === undefined || r.bv !== null ? undefined : (r.report ?? {});
}

export async function migrateStatus(
  c: PoolClient,
  opts: StatusOptions = {}
): Promise<StatusReport> {
  // After the drop the old tables are gone and every query below would throw; the migration's own
  // recorded report is the answer (it only commits when everything was converted or waived).
  const dropped = await recordedDrop(c);
  if (dropped !== undefined)
    return {
      readyToDrop: true,
      dropped: true,
      dashboards: {
        recorded: true,
        convertedAll: dropped.readiness?.dashboards?.convertedAll ?? true,
      },
      authoring: {
        recorded: true,
        convertedAll: dropped.readiness?.authoring?.convertedAll ?? true,
      },
      blockers: [],
      waiverErrors: [],
      archivePlan: { classes: [], totalArchiveRows: 0, unprovenVersions: [] },
    };
  // A baseline that never had the legacy objects: every query below reads them and would throw
  // ("column c.public_layout does not exist"). There is nothing to check.
  const drop = await readDropState(c);
  if (drop.state === "fresh")
    return {
      readyToDrop: true,
      fresh: true,
      dashboards: { recorded: false, convertedAll: true },
      authoring: { recorded: false, convertedAll: true },
      blockers: [],
      waiverErrors: [],
      archivePlan: { classes: [], totalArchiveRows: 0, unprovenVersions: [] },
    };
  if (drop.state === "inconsistent")
    throw new Error(
      `the database schema and the migration record disagree: ${drop.problem ?? "(unknown)"}`
    );
  const dash = await verifyDashboards(c);
  const auth = await verifyAuthoring(c);
  const pending: Pending[] = [];

  // ── a migration is running right now ──
  // Read from `pg_locks`; the lock is never TAKEN (status is read-only). A run in flight means the
  // numbers below describe a half-moved world.
  for (const name of await heldAdvisoryLocks(c, {
    [DASHBOARDS_ID]: DASHBOARDS_LOCK_KEY,
    [AUTHORING_ID]: AUTHORING_LOCK_KEY,
  }))
    pending.push({
      class: "migration-in-progress",
      subject: name,
      detail: `${name} holds its advisory lock: a migration run is in flight; re-run status when it ends (not waivable)`,
    });

  // ── dashboards ──
  for (const f of dash.fieldsMissing)
    pending.push({
      class: "checkpoint-fields-missing",
      subject: f.checkpointId,
      detail: `dashboard ${f.dashboardId}: the checkpoint has a version but no fields (title, timeRange, filters, view kinds); the drop would lose them (re-run migrate:dashboards or repair the row; not waivable)`,
    });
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
    await c.query<{ id: string }>(
      "SELECT id FROM app.blueprint_lineages WHERE genesis_version ~ $1 OR head_version ~ $1 ORDER BY id",
      [LEGACY_SQL]
    )
  ).rows.map((r) => r.id);
  const quarantinedIds = new Set(
    (
      await c.query<{ subject_id: string }>(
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
        await c.query<{ version_hash: string; blueprint_id: string }>(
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
    await c.query<{ table_name: string; column_name: string }>(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'app'"
    )
  ).rows;
  const byTable = new Map<string, Set<string>>();
  for (const col of cols) {
    if (!byTable.has(col.table_name)) byTable.set(col.table_name, new Set());
    byTable.get(col.table_name)?.add(col.column_name);
  }
  let census = 0;
  for (const col of cols) {
    if (col.table_name === "blueprint_versions" || !POINTER_COLUMN.test(col.column_name)) continue;
    const have = byTable.get(col.table_name) as Set<string>;
    const owner =
      col.table_name === "blueprint_lineages"
        ? "id"
        : have.has("blueprint_id")
          ? "blueprint_id"
          : null;
    const { rows } = await c.query<{ lineage: string | null; n: string }>(
      `SELECT ${owner === null ? "NULL::text" : quote(owner)} AS lineage, count(*) AS n FROM app.${quote(col.table_name)} WHERE ${quote(col.column_name)} ~ $1 GROUP BY 1 ORDER BY 1`,
      [LEGACY_SQL]
    );
    for (const r of rows) {
      census += Number(r.n);
      pending.push({
        class: "authoring-legacy-pointer",
        subject: `${col.table_name}.${col.column_name}@${r.lineage ?? "(unattributed)"}`,
        detail: `${r.n} row(s) still hold a v_<sha1> pointer`,
        ...lineageWaiver(r.lineage ?? undefined),
      });
    }
  }
  // Defence in depth: both counts are taken in ONE snapshot (`migrateStatus` runs on the caller's
  // client, inside REPEATABLE READ), so they can only differ if the snapshot is inconsistent or a
  // counter regressed. It must be impossible by construction; it fires only on that.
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
  // Each waivable subject's digest covers every row X1 would archive or delete for it (waivers.ts).
  const subjects = new Map<string, Awaited<ReturnType<typeof waiverSubject>>>();
  const digests = new Map<string, string>();
  for (const p of pending) {
    if (p.waiver === undefined) continue;
    const k = waiverKey(p.waiver.kind, p.waiver.id);
    if (digests.has(k)) continue;
    const sub = await waiverSubject(c, p.waiver.kind, p.waiver.id);
    subjects.set(k, sub);
    if (sub !== undefined) digests.set(k, sha256Hex(sub));
  }
  // A waiver covers nothing unless its approver's signature verifies (real ssh-keygen, the
  // committed allowed_signers, signer != operator); the rest are errors, never silently ignored.
  const signed =
    opts.waivers === undefined
      ? { valid: [], errors: [] as string[] }
      : checkSignatures(opts.waivers, opts.signing);
  const ev = evaluateWaivers(signed.valid, digests);
  const waiverErrors = [...signed.errors, ...ev.errors];
  const blockers: Blocker[] = pending.map((p) => {
    const k = p.waiver === undefined ? undefined : waiverKey(p.waiver.kind, p.waiver.id);
    const digest = k === undefined ? undefined : digests.get(k);
    const sub = k === undefined ? undefined : subjects.get(k);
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
        digest !== undefined && {
          waiver: {
            ...p.waiver,
            contentSha256: digest,
            ...(opts.emitSubjects === true &&
              sub !== undefined && { subjectJson: canonicalSubject(sub) }),
          },
        }),
      waived,
    };
  });

  // ── what X1 will archive (informational: nothing here blocks) ──
  const unproven = (
    await c.query<{ old_hash: string; new_hash: string; lineage_id: string }>(
      `SELECT m.old_hash, m.new_hash, m.lineage_id FROM app.authoring_hash_map m
        WHERE m.proven IS NOT TRUE
          AND EXISTS (SELECT 1 FROM app.blueprint_versions v WHERE v.version_hash = m.old_hash)
        ORDER BY m.old_hash`
    )
  ).rows;
  const classes: ArchivePlanClass[] = [
    {
      class: UNPROVEN_VERSION_KIND,
      subjects: unproven.length,
      archiveRows: unproven.length,
      sourceRows: unproven.length,
    },
  ];
  for (const k of ev.covering) {
    const sub = subjects.get(k);
    if (sub === undefined) continue;
    let cls = classes.find((x) => x.class === sub.kind);
    if (cls === undefined) {
      cls = { class: sub.kind, subjects: 0, archiveRows: 0, sourceRows: 0 };
      classes.push(cls);
    }
    cls.subjects += 1;
    cls.archiveRows += 1;
    cls.sourceRows += Object.values(sub.rows).reduce((n, rs) => n + rs.length, 0);
  }
  return {
    readyToDrop: waiverErrors.length === 0 && blockers.every((b) => b.waived),
    dashboards: { recorded: dash.recorded, convertedAll: dash.convertedAll },
    authoring: { recorded: auth.recorded, convertedAll: auth.convertedAll },
    blockers,
    waiverErrors,
    ...(opts.waivers !== undefined && { waiverFileSha256: opts.waivers.fileSha256 }),
    archivePlan: {
      classes,
      totalArchiveRows: classes.reduce((n, x) => n + x.archiveRows, 0),
      unprovenVersions: unproven.map((u) => ({
        oldHash: u.old_hash,
        newHash: u.new_hash,
        lineage: u.lineage_id,
      })),
    },
  };
}
