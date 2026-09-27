import type {
  CanonicalDataShape,
  CheckpointDetail,
  CheckpointInfo,
  CheckpointKind,
  DashboardSummary,
  PublicLayoutSchema,
} from "@genui/shared";
import type { Experience } from "@loom-ui/core";
import type { PrivateExecutionManifest } from "../compose/manifest";
import { UserFacingError } from "../errors";
import type { DashboardFields } from "../experience/convert";
import { appDb, newId } from "./db";
import { collectIfOrphan, collectUnreferenced, experienceBlobs, putVersion } from "./experiences";

export interface CheckpointRecord {
  id: string;
  dashboardId: string;
  seq: number;
  kind: CheckpointKind;
  label: string;
  layout: PublicLayoutSchema;
  manifest: PrivateExecutionManifest;
  /** The sealed Experience this checkpoint is (`getVersion`). Absent = a legacy row the
   * dashboards migration has not converted yet (`version_hash IS NULL`). */
  versionHash?: string;
  /** The dashboard fields beside the Experience (title, time range, filters, view kinds). */
  fields?: DashboardFields;
  /** The editor-only detail behind the neutral `label` (the generate prompt) — never a viewer's. */
  editorLabel?: string;
}

/** A checkpoint row → its record; `version_hash`/`fields` only when the row has them. */
function toCheckpointRecord(r: Record<string, unknown>): CheckpointRecord {
  return {
    id: r.id as string,
    dashboardId: r.dashboard_id as string,
    seq: r.seq as number,
    kind: r.kind as CheckpointKind,
    label: r.label as string,
    layout: r.public_layout as PublicLayoutSchema,
    manifest: r.private_manifest as PrivateExecutionManifest,
    ...(r.version_hash != null && { versionHash: r.version_hash as string }),
    ...(r.fields != null && { fields: r.fields as DashboardFields }),
    ...(r.editor_label != null && { editorLabel: r.editor_label as string }),
  };
}

function toSummary(r: Record<string, unknown>): DashboardSummary {
  const published = r.published_checkpoint_id != null;
  return {
    id: r.id as string,
    title: r.title as string,
    status: r.status as DashboardSummary["status"],
    ownerId: r.owner_id as string,
    updatedAt: new Date(r.updated_at as string).toISOString(),
    checkpointCount: Number(r.checkpoint_count ?? 0),
    published,
    hasUnpublishedChanges: published && r.published_checkpoint_id !== r.current_checkpoint_id,
    ...(r.published_at != null && {
      publishedAt: new Date(r.published_at as string).toISOString(),
    }),
    totalTokens: {
      input: Number(r.total_input_tokens ?? 0),
      output: Number(r.total_output_tokens ?? 0),
    },
  };
}

/** Add an op's token usage to a dashboard's cumulative total and return the new
 * total. Zero deltas are a no-op (the deterministic no-LLM refine path). */
export async function addTokenUsage(
  dashboardId: string,
  usage: { input: number; output: number }
): Promise<{ input: number; output: number }> {
  const { rows } = await appDb.query(
    `UPDATE app.dashboards
       SET total_input_tokens = total_input_tokens + $2,
           total_output_tokens = total_output_tokens + $3
     WHERE id = $1
     RETURNING total_input_tokens, total_output_tokens`,
    [dashboardId, Math.max(0, Math.round(usage.input)), Math.max(0, Math.round(usage.output))]
  );
  const r = rows[0];
  return { input: Number(r?.total_input_tokens ?? 0), output: Number(r?.total_output_tokens ?? 0) };
}

export async function listDashboards(ownerId: string): Promise<DashboardSummary[]> {
  const { rows } = await appDb.query(
    `SELECT d.*, (SELECT count(*) FROM app.checkpoints c WHERE c.dashboard_id = d.id) AS checkpoint_count
       FROM app.dashboards d WHERE d.owner_id = $1 ORDER BY d.updated_at DESC`,
    [ownerId]
  );
  return rows.map(toSummary);
}

/** The pages (dashboards) that belong to an application, for the console. */
export async function listPages(applicationId: string): Promise<DashboardSummary[]> {
  const { rows } = await appDb.query(
    `SELECT d.*, (SELECT count(*) FROM app.checkpoints c WHERE c.dashboard_id = d.id) AS checkpoint_count
       FROM app.dashboards d WHERE d.application_id = $1 ORDER BY d.updated_at DESC`,
    [applicationId]
  );
  return rows.map(toSummary);
}

export async function getDashboard(id: string): Promise<
  | (DashboardSummary & {
      currentCheckpointId: string;
      forkedFrom?: string;
      publishedCheckpointId?: string;
      applicationId?: string;
    })
  | undefined
> {
  const { rows } = await appDb.query(
    `SELECT d.*, (SELECT count(*) FROM app.checkpoints c WHERE c.dashboard_id = d.id) AS checkpoint_count
       FROM app.dashboards d WHERE d.id = $1`,
    [id]
  );
  const r = rows[0];
  if (!r) return undefined;
  return {
    ...toSummary(r),
    currentCheckpointId: r.current_checkpoint_id,
    ...(r.forked_from && { forkedFrom: r.forked_from }),
    ...(r.published_checkpoint_id && { publishedCheckpointId: r.published_checkpoint_id }),
    ...(r.application_id && { applicationId: r.application_id }),
  };
}

export async function createDashboard(input: {
  id?: string;
  ownerId: string;
  title: string;
  forkedFrom?: string;
  /** When set, the dashboard is a "page" of that application (console flow). */
  applicationId?: string;
}): Promise<string> {
  const id = input.id ?? newId("dash");
  await appDb.query(
    "INSERT INTO app.dashboards (id, owner_id, title, forked_from, application_id) VALUES ($1, $2, $3, $4, $5)",
    [id, input.ownerId, input.title, input.forkedFrom ?? null, input.applicationId ?? null]
  );
  return id;
}

/** Attach a dashboard to an application as a page (or detach with null). */
export async function setDashboardApplication(
  id: string,
  applicationId: string | null
): Promise<void> {
  await appDb.query(
    "UPDATE app.dashboards SET application_id = $2, updated_at = now() WHERE id = $1",
    [id, applicationId]
  );
}

export async function renameDashboard(id: string, title: string): Promise<void> {
  await appDb.query("UPDATE app.dashboards SET title = $2, updated_at = now() WHERE id = $1", [
    id,
    title,
  ]);
}

/** Publish: pin the checkpoint end-users see (or unpublish when checkpointId is null). */
export async function setPublished(
  id: string,
  checkpointId: string | null
): Promise<{ publishedAt?: string }> {
  const { rows } = await appDb.query(
    `UPDATE app.dashboards
        SET published_checkpoint_id = $2::text,
            published_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END,
            updated_at = now()
      WHERE id = $1
      RETURNING published_at`,
    [id, checkpointId]
  );
  const at = rows[0]?.published_at;
  return at != null ? { publishedAt: new Date(at).toISOString() } : {};
}

/**
 * Delete a dashboard and everything only it referenced (retention): its checkpoints, shares and
 * snapshots go by cascade; then, in the same transaction, its Experience versions that no
 * remaining checkpoint references and the blobs (the version bytes — which carry the private
 * generate prompt — and scripts) that nothing references any more. A fork or restore on another
 * dashboard that shares a hash or a script keeps it.
 */
export async function deleteDashboard(id: string): Promise<void> {
  // A fork committing a reference to one of this dashboard's blobs while the delete waits makes
  // the blob delete fail its foreign key: retry ONCE (re-evaluating what is still referenced),
  // then answer 409 — never a 500.
  try {
    await deleteDashboardOnce(id);
  } catch (err) {
    if (!isForeignKeyViolation(err)) throw err;
    try {
      await deleteDashboardOnce(id);
    } catch (again) {
      if (!isForeignKeyViolation(again)) throw again;
      throw new UserFacingError(
        "this dashboard was modified concurrently — please reload and retry",
        409
      );
    }
  }
}

async function deleteDashboardOnce(id: string): Promise<void> {
  const client = await appDb.connect();
  let deletedBlobs: string[] = [];
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ version_hash: string }>(
      `SELECT DISTINCT version_hash FROM app.checkpoints WHERE dashboard_id = $1 AND version_hash IS NOT NULL
       UNION SELECT version_hash FROM app.experience_versions WHERE dashboard_id = $1`,
      [id]
    );
    await client.query("DELETE FROM app.dashboards WHERE id = $1", [id]);
    deletedBlobs = await collectUnreferenced(
      client,
      rows.map((r) => r.version_hash)
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  // This process's cached copies go too (another replica's cache ages out by its LRU bound).
  if (deletedBlobs.length > 0) {
    const { scripts } = await import("../wiring"); // lazily: wiring is the app's composition root
    for (const address of deletedBlobs) {
      experienceBlobs.forgetCached(address);
      scripts.forgetCached(address);
    }
  }
}

/** Append a checkpoint. Advances the dashboard head unless advanceHead=false
 * (detached checkpoints — e.g. A/B variants — that must not move the mainline).
 *
 * Concurrency: the dashboard row is locked FOR UPDATE for the duration of the
 * write, which serializes concurrent writers on the same dashboard (so seq
 * allocation can't collide). For head-advancing writes, `expectedHeadId` is an
 * optimistic-concurrency guard: the head must still be the checkpoint the caller
 * read. If another writer moved it first, we throw a 409 instead of silently
 * forking the checkpoint DAG and clobbering their update. */
export async function saveCheckpoint(input: {
  dashboardId: string;
  kind: CheckpointKind;
  label: string;
  layout: PublicLayoutSchema;
  manifest: PrivateExecutionManifest;
  parentCheckpointId?: string;
  advanceHead?: boolean;
  /** The head the caller based this checkpoint on (null = expected fresh/no head).
   * Required for head-advancing writes; ignored when advanceHead === false. */
  expectedHeadId?: string | null;
  /** The checkpoint as a sealed Experience (sealed here if not already). Stored as a version
   * BEFORE the transaction — idempotent by content address, so a rolled-back checkpoint
   * leaves at most an unreferenced version row, never a checkpoint without its blob. */
  experience?: Experience;
  fields?: DashboardFields;
  /** The editor-only detail behind `label` (see CheckpointRecord.editorLabel). */
  editorLabel?: string;
}): Promise<CheckpointInfo> {
  const id = newId("ckpt");
  let version: Awaited<ReturnType<typeof putVersion>> | undefined;
  try {
    version =
      input.experience !== undefined
        ? await putVersion(input.dashboardId, input.experience)
        : undefined;
  } catch (err) {
    // A reference to a blob a racing deletion of THIS dashboard just removed: the dashboard is
    // gone — answered as such, never a 500. (Any other failure, or the dashboard still there,
    // surfaces unchanged.)
    if (isForeignKeyViolation(err) && !(await dashboardExists(input.dashboardId)))
      throw new UserFacingError("dashboard not found", 404);
    throw err;
  }
  // One attempt at the checkpoint transaction.
  const commit = async (): Promise<CheckpointInfo> => {
    const client = await appDb.connect();
    try {
      await client.query("BEGIN");
      // Lock the dashboard row: serializes concurrent checkpoint writers so seq
      // allocation is race-free, and lets us compare-and-set the head atomically.
      const { rows: dashRows } = await client.query(
        "SELECT current_checkpoint_id FROM app.dashboards WHERE id = $1 FOR UPDATE",
        [input.dashboardId]
      );
      if (dashRows.length === 0) {
        throw new UserFacingError("dashboard not found", 404);
      }
      if (input.advanceHead !== false) {
        const current = (dashRows[0].current_checkpoint_id as string | null) ?? null;
        const expected = input.expectedHeadId ?? null;
        if (current !== expected) {
          throw new UserFacingError(
            "this dashboard was modified concurrently — please reload and retry",
            409
          );
        }
      }
      const { rows } = await client.query(
        "SELECT coalesce(max(seq), -1) + 1 AS seq FROM app.checkpoints WHERE dashboard_id = $1",
        [input.dashboardId]
      );
      const seq = Number(rows[0].seq);
      const { rows: created } = await client.query(
        `INSERT INTO app.checkpoints (id, dashboard_id, seq, kind, label, public_layout, private_manifest, parent_checkpoint_id, version_hash, fields, editor_label)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING created_at`,
        [
          id,
          input.dashboardId,
          seq,
          input.kind,
          input.label,
          JSON.stringify(input.layout),
          JSON.stringify(input.manifest),
          input.parentCheckpointId ?? null,
          version?.versionHash ?? null,
          input.fields === undefined ? null : JSON.stringify(input.fields),
          input.editorLabel ?? null,
        ]
      );
      if (input.advanceHead !== false) {
        await client.query(
          `UPDATE app.dashboards SET current_checkpoint_id = $2, status = 'saved', updated_at = now() WHERE id = $1`,
          [input.dashboardId, id]
        );
      }
      await client.query("COMMIT");
      return {
        id,
        seq,
        kind: input.kind,
        label: input.label,
        createdAt: new Date(created[0].created_at).toISOString(),
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  };
  try {
    try {
      return await commit();
    } catch (err) {
      // The version row vanished between putting it and inserting the checkpoint: a retention
      // sweep or a deleted dashboard that shared this hash (fork/restore) collected it. This
      // writer still holds the Experience, so it re-puts it (row, refs, bytes) and retries once.
      if (!isForeignKeyViolation(err) || input.experience === undefined) throw err;
      version = await putVersion(input.dashboardId, input.experience);
      try {
        return await commit();
      } catch (again) {
        if (!isForeignKeyViolation(again)) throw again;
        if (!(await dashboardExists(input.dashboardId)))
          throw new UserFacingError("dashboard not found", 404);
        throw new UserFacingError(
          "this dashboard was modified concurrently — please reload and retry",
          409
        );
      }
    }
  } catch (err) {
    // The version was put BEFORE the transaction; a checkpoint that did not commit (the
    // dashboard deleted meanwhile, a concurrent writer, anything) must not leave it — and the
    // prompt its bytes carry — behind. Reference-aware: kept if a checkpoint does reference it.
    if (version !== undefined) await collectIfOrphan(version.versionHash);
    throw err;
  }
}

/** Postgres SQLSTATE 23503 — a foreign-key violation. */
export function isForeignKeyViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "23503";
}

/** Whether the dashboard row still exists (a race's tie-breaker, read fresh). */
export async function dashboardExists(id: string): Promise<boolean> {
  const { rowCount } = await appDb.query("SELECT 1 FROM app.dashboards WHERE id = $1", [id]);
  return (rowCount ?? 0) > 0;
}

export async function getCheckpoint(id: string): Promise<CheckpointRecord | undefined> {
  const { rows } = await appDb.query("SELECT * FROM app.checkpoints WHERE id = $1", [id]);
  const r = rows[0];
  return r ? toCheckpointRecord(r) : undefined;
}

/** The dashboard's current head checkpoint (layout + manifest). */
export async function getHead(dashboardId: string): Promise<CheckpointRecord | undefined> {
  const { rows } = await appDb.query(
    `SELECT c.* FROM app.dashboards d JOIN app.checkpoints c ON c.id = d.current_checkpoint_id
      WHERE d.id = $1`,
    [dashboardId]
  );
  const r = rows[0];
  return r ? toCheckpointRecord(r) : undefined;
}

export async function listCheckpoints(
  dashboardId: string
): Promise<(CheckpointDetail & { fields?: DashboardFields; editorLabel?: string })[]> {
  const { rows } = await appDb.query(
    `SELECT id, seq, kind, label, public_layout, created_at, version_hash, fields, editor_label
       FROM app.checkpoints WHERE dashboard_id = $1 AND kind <> 'variant' ORDER BY seq`,
    [dashboardId]
  );
  return rows.map((r) => ({
    id: r.id,
    seq: r.seq,
    kind: r.kind,
    label: r.label,
    layout: r.public_layout,
    createdAt: new Date(r.created_at).toISOString(),
    ...(r.version_hash != null && { versionHash: r.version_hash as string }),
    ...(r.fields != null && { fields: r.fields as DashboardFields }),
    ...(r.editor_label != null && { editorLabel: r.editor_label as string }),
  }));
}

/** The labels of a dashboard's generate checkpoints written before the editor-only
 * `editor_label` existed — each IS that generation's prompt (see services/viewerText). */
export async function legacyGeneratePrompts(dashboardId: string): Promise<Set<string>> {
  const { rows } = await appDb.query<{ label: string }>(
    `SELECT label FROM app.checkpoints
      WHERE dashboard_id = $1 AND kind = 'generate' AND editor_label IS NULL`,
    [dashboardId]
  );
  return new Set(rows.map((r) => r.label));
}

export async function saveSnapshot(input: {
  dashboardId: string;
  checkpointId: string;
  data: Record<string, CanonicalDataShape>;
  /** The regions the sharer's frozen data was scoped to (RBAC guard on open). */
  scopeRegions: string[];
}): Promise<string> {
  const id = newId("snap");
  await appDb.query(
    "INSERT INTO app.snapshots (id, dashboard_id, checkpoint_id, data, scope_regions) VALUES ($1, $2, $3, $4, $5)",
    [id, input.dashboardId, input.checkpointId, JSON.stringify(input.data), input.scopeRegions]
  );
  return id;
}

/** A snapshot's region scope alone (no payload): null = unrestricted (a legacy snapshot), and
 * undefined when there is no such snapshot. */
export async function getSnapshotScope(id: string): Promise<string[] | null | undefined> {
  const { rows } = await appDb.query<{ scope_regions: string[] | null }>(
    "SELECT scope_regions FROM app.snapshots WHERE id = $1",
    [id]
  );
  return rows.length === 0 ? undefined : rows[0].scope_regions;
}

export async function getSnapshot(
  id: string
): Promise<
  | { data: Record<string, CanonicalDataShape>; createdAt: string; scopeRegions: string[] | null }
  | undefined
> {
  const { rows } = await appDb.query(
    "SELECT data, created_at, scope_regions FROM app.snapshots WHERE id = $1",
    [id]
  );
  const r = rows[0];
  return r
    ? {
        data: r.data,
        createdAt: new Date(r.created_at).toISOString(),
        scopeRegions: r.scope_regions ?? null,
      }
    : undefined;
}
