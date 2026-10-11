import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { canonicalJson } from "@loom/core";
import type { Pool } from "pg";
import { z } from "zod";

// ── Waivers (6.3 U-W): minimal, signed, content-bound, per subject ───────────
// A waiver is an operator's explicit decision to let the legacy drop proceed WITHOUT converting one
// named subject. There is NO blanket flag (`--waive-all` / `--accept-loss` do not exist) and no
// pattern: one entry, one subject, one content digest. V1 only VALIDATES and lists (migrate:status);
// X1 APPLIES (archive, then delete).
//
// Rules, each enforced by `evaluateWaivers`:
//   - a waiver naming something that is NOT a current blocker is an ERROR (no stale waivers);
//   - a waiver whose `contentSha256` no longer matches the live subject is VOID (the row changed
//     since sign-off) and covers nothing - also an error;
//   - two waivers for one subject is an error.

export const WAIVER_KINDS = [
  "checkpoint-archive",
  "authoring-lineage-remove",
  "authoring-replay-acknowledged",
  "authoring-authority-dropped",
] as const;
export type WaiverKind = (typeof WAIVER_KINDS)[number];

export const WaiverSchema = z
  .object({
    kind: z.enum(WAIVER_KINDS),
    id: z.string().min(1),
    reason: z.string().min(20, "a waiver's reason must be at least 20 characters"),
    signedBy: z.string().min(1),
    signedAt: z
      .string()
      .refine((s) => !Number.isNaN(Date.parse(s)), "signedAt must be an ISO date"),
    contentSha256: z.string().regex(/^[0-9a-f]{64}$/, "contentSha256 must be 64 lowercase hex"),
  })
  .strict();
export type Waiver = z.infer<typeof WaiverSchema>;
export const WaiverFileSchema = z.array(WaiverSchema);

export const waiverKey = (kind: string, id: string): string => `${kind}\u0000${id}`;

export interface LoadedWaivers {
  waivers: Waiver[];
  /** sha256 of the file's bytes (X1 stores it in `schema_migrations.report`). */
  fileSha256: string;
}

/** Parse and shape-check a waiver file. Throws `WaiverFileError` with every problem. */
export class WaiverFileError extends Error {
  constructor(readonly problems: string[]) {
    super(`waiver file invalid: ${problems.join("; ")}`);
    this.name = "WaiverFileError";
  }
}
export function parseWaivers(text: string): LoadedWaivers {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new WaiverFileError([`not JSON (${e instanceof Error ? e.message : String(e)})`]);
  }
  const r = WaiverFileSchema.safeParse(json);
  if (!r.success)
    throw new WaiverFileError(
      r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    );
  const seen = new Set<string>();
  const dup: string[] = [];
  for (const w of r.data) {
    const k = waiverKey(w.kind, w.id);
    if (seen.has(k)) dup.push(`duplicate waiver ${w.kind}:${w.id}`);
    seen.add(k);
  }
  if (dup.length > 0) throw new WaiverFileError(dup);
  return { waivers: r.data, fileSha256: createHash("sha256").update(text).digest("hex") };
}
export function loadWaiverFile(path: string): LoadedWaivers {
  let text: string;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (e) {
    throw new WaiverFileError([
      `cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`,
    ]);
  }
  return parseWaivers(text);
}

export const sha256Hex = (value: unknown): string =>
  createHash("sha256")
    .update(canonicalJson(JSON.parse(JSON.stringify(value ?? null))))
    .digest("hex");

/**
 * The digest a waiver binds to: the canonical JSON of the subject's rows as they are NOW (the
 * columns that matter; never timestamps). `undefined` when the subject does not exist.
 */
export async function waiverContentDigest(
  pool: Pool,
  kind: WaiverKind,
  id: string
): Promise<string | undefined> {
  const q = async (sql: string, p: unknown[]) => (await pool.query(sql, p)).rows;
  switch (kind) {
    case "checkpoint-archive": {
      const rows = await q(
        "SELECT id, dashboard_id, seq, kind, label, editor_label, public_layout, private_manifest, parent_checkpoint_id, version_hash FROM app.checkpoints WHERE id = $1",
        [id]
      );
      return rows[0] === undefined ? undefined : sha256Hex(rows[0]);
    }
    case "authoring-lineage-remove":
    case "authoring-replay-acknowledged": {
      const lineage = await q(
        "SELECT id, title, owner_id, genesis_version, head_version, forked_from FROM app.blueprint_lineages WHERE id = $1",
        [id]
      );
      if (lineage[0] === undefined) return undefined;
      const ops = await q(
        "SELECT id, seq, base_version, result_version, op FROM app.blueprint_operations WHERE blueprint_id = $1 ORDER BY seq",
        [id]
      );
      if (kind === "authoring-replay-acknowledged")
        return sha256Hex({
          lineage: lineage[0],
          ops,
          map: await q(
            "SELECT old_hash, new_hash FROM app.authoring_hash_map WHERE lineage_id = $1 ORDER BY old_hash",
            [id]
          ),
        });
      return sha256Hex({
        lineage: lineage[0],
        ops,
        versions: await q(
          "SELECT * FROM app.blueprint_versions WHERE blueprint_id = $1 ORDER BY version_hash",
          [id]
        ).then((rs) => rs.map(({ created_at: _c, ...r }) => r)),
        approvals: await q(
          "SELECT id, version_hash, report_hash, status FROM app.approvals WHERE blueprint_id = $1 ORDER BY id",
          [id]
        ),
        promotions: await q(
          "SELECT id, version_hash, approval_id, action FROM app.blueprint_promotions WHERE blueprint_id = $1 ORDER BY id",
          [id]
        ),
        reports: await q(
          "SELECT report_hash, version_hash, verdict FROM app.presubmit_reports WHERE blueprint_id = $1 ORDER BY report_hash",
          [id]
        ),
      });
    }
    case "authoring-authority-dropped": {
      const map = await q(
        "SELECT old_hash, new_hash, lineage_id FROM app.authoring_hash_map WHERE old_hash = $1",
        [id]
      );
      const m = map[0] as { new_hash: string } | undefined;
      if (m === undefined) return undefined;
      return sha256Hex({
        map: map[0],
        approvals: await q(
          "SELECT id, report_hash, status FROM app.approvals WHERE version_hash = $1 ORDER BY id",
          [m.new_hash]
        ),
        promotions: await q(
          "SELECT id, approval_id, action, migration_status FROM app.blueprint_promotions WHERE version_hash = $1 ORDER BY id",
          [m.new_hash]
        ),
      });
    }
  }
}

export interface WaiverEvaluation {
  /** `waiverKey`s of the waivers that are valid AND cover a current blocker. */
  covering: Set<string>;
  errors: string[];
}

/**
 * Check every waiver against the blockers that are waivable NOW (`waivable`: key -> live digest).
 * Anything that is not an exact match is an error and covers nothing.
 */
export function evaluateWaivers(
  waivers: readonly Waiver[],
  waivable: ReadonlyMap<string, string>
): WaiverEvaluation {
  const covering = new Set<string>();
  const errors: string[] = [];
  for (const w of waivers) {
    const k = waiverKey(w.kind, w.id);
    const live = waivable.get(k);
    if (live === undefined) {
      errors.push(
        `stale waiver ${w.kind}:${w.id}: it names nothing that is a current blocker (remove it)`
      );
    } else if (live !== w.contentSha256) {
      errors.push(
        `void waiver ${w.kind}:${w.id}: the subject changed since it was signed (live digest ${live})`
      );
    } else covering.add(k);
  }
  return { covering, errors };
}
