import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { canonicalJson } from "@loom/core";
import type { Pool } from "pg";
import { z } from "zod";

/** A pool or a transaction's client (the status run hands the snapshot client). */
type Db = Pick<Pool, "query">;

// ── Waivers (6.3 U-W): minimal, signed, content-bound, per subject ───────────
// A waiver is an operator's explicit decision to let the legacy drop proceed WITHOUT converting one
// named subject. There is NO blanket flag (`--waive-all` / `--accept-loss` do not exist) and no
// pattern: one entry, one subject, one content digest. V1 only VALIDATES and lists (migrate:status);
// X1 APPLIES (archive, then delete).
//
// SIGNED BY A REAL APPROVER (V1 review ruling). A waiver is only as good as the person who signed
// it, so an entry carries a detached SSH signature:
//   ssh-keygen -Y sign   -n genui-waiver -f <approver key> waiver.json     (signs the CANONICAL json)
//   ssh-keygen -Y verify -n genui-waiver -f <allowed_signers> -I <signedBy> -s waiver.json.sig < waiver.json
// `allowed_signers` is committed to the repo (`ops/waiver-allowed-signers`; it ships with NO keys, an
// operator adds approver keys by PR). The signer (`signedBy`, which IS the allowed_signers identity)
// must not be the OPERATOR running the drop: nobody approves their own irreversible loss.
//
// WAIVER FILE FORMAT (one file, signature embedded): a JSON array of
//   { "waiver": { kind, id, reason, signedBy, signedAt, contentSha256 },
//     "signature": "-----BEGIN SSH SIGNATURE-----\n...\n-----END SSH SIGNATURE-----\n" }
// The signed message is `canonicalJson(waiver)` (loom's canonical JSON: sorted keys, no whitespace),
// so the signer and the verifier agree byte for byte whatever the file's own formatting.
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
export const SignedWaiverSchema = z
  .object({
    waiver: WaiverSchema,
    signature: z.string().min(1, "a waiver must carry its approver's signature"),
  })
  .strict();
export type SignedWaiver = z.infer<typeof SignedWaiverSchema>;
export const WaiverFileSchema = z.array(SignedWaiverSchema);

/** The `-n` namespace of every waiver signature. */
export const WAIVER_NAMESPACE = "genui-waiver";
/** What the signer signs and the verifier checks: the waiver in canonical JSON. */
export const canonicalWaiver = (w: Waiver): string => canonicalJson(JSON.parse(JSON.stringify(w)));

export const waiverKey = (kind: string, id: string): string => `${kind}\u0000${id}`;

export interface LoadedWaivers {
  entries: SignedWaiver[];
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
  for (const { waiver: w } of r.data) {
    const k = waiverKey(w.kind, w.id);
    if (seen.has(k)) dup.push(`duplicate waiver ${w.kind}:${w.id}`);
    seen.add(k);
  }
  if (dup.length > 0) throw new WaiverFileError(dup);
  return {
    entries: r.data,
    waivers: r.data.map((e) => e.waiver),
    fileSha256: createHash("sha256").update(text).digest("hex"),
  };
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

// ── What a waiver is bound to ────────────────────────────────────────────────
// EVERY row, with EVERY column, of EVERY table X1 archives or deletes for the subject (plan 3.4) -
// minus the one volatile timestamp (`updated_at`, which a write to a row bumps without changing what
// it says). A vote cast or a public link minted after sign-off therefore changes the digest and
// voids the waiver: the approver signed a lineage with THESE votes and THIS link, not "that lineage".
// The same object is what X1 archives, so what was signed is what was kept.

const VOLATILE_COLUMNS = new Set(["updated_at"]);
const stable = (rows: Record<string, unknown>[]): Record<string, unknown>[] =>
  rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !VOLATILE_COLUMNS.has(k))));

/** The rows (table -> stable rows, primary-key order) a waiver covers; `undefined` if the subject is gone. */
export type WaiverRows = Record<string, Record<string, unknown>[]>;
export interface WaiverSubject {
  kind: WaiverKind;
  id: string;
  rows: WaiverRows;
}

/** One table's rows of a subject: the SQL that selects them (`$1` = the subject id, `$2` = the new hash). */
export interface SubjectPart {
  table: string;
  sql: string;
}
export interface SubjectPlan {
  kind: WaiverKind;
  id: string;
  /** The first part is the subject's ROOT: when it selects nothing, the subject does not exist. */
  parts: SubjectPart[];
  /** `[id]`, or `[id, newHash]` when a part uses `$2` (authority-dropped). */
  params: unknown[];
}

/**
 * The tables and rows (the SQL, nothing run yet) a waiver covers. ONE list, three readers: the signed
 * digest (`waiverSubject`, which projects the rows through JS as V1 always did), the archive (X1 stores
 * `to_jsonb(row)` of exactly these queries) and the export. `undefined` when the subject is gone.
 */
export async function subjectPlan(
  db: Db,
  kind: WaiverKind,
  id: string
): Promise<SubjectPlan | undefined> {
  const plan = (parts: SubjectPart[], params: unknown[] = [id]): SubjectPlan => ({
    kind,
    id,
    parts,
    params,
  });
  switch (kind) {
    case "checkpoint-archive":
      return plan([{ table: "checkpoints", sql: "SELECT * FROM app.checkpoints WHERE id = $1" }]);
    case "authoring-lineage-remove":
    case "authoring-replay-acknowledged": {
      const lineage: SubjectPart = {
        table: "blueprint_lineages",
        sql: "SELECT * FROM app.blueprint_lineages WHERE id = $1",
      };
      const operations: SubjectPart = {
        table: "blueprint_operations",
        sql: "SELECT * FROM app.blueprint_operations WHERE blueprint_id = $1 ORDER BY id",
      };
      if (kind === "authoring-replay-acknowledged")
        return plan([
          lineage,
          operations,
          {
            table: "authoring_hash_map",
            sql: "SELECT * FROM app.authoring_hash_map WHERE lineage_id = $1 ORDER BY old_hash",
          },
        ]);
      return plan([
        lineage,
        operations,
        {
          table: "blueprint_versions",
          sql: "SELECT * FROM app.blueprint_versions WHERE blueprint_id = $1 ORDER BY version_hash",
        },
        {
          table: "presubmit_reports",
          sql: "SELECT * FROM app.presubmit_reports WHERE blueprint_id = $1 ORDER BY report_hash",
        },
        {
          table: "approvals",
          sql: "SELECT * FROM app.approvals WHERE blueprint_id = $1 ORDER BY id",
        },
        {
          table: "approval_votes",
          sql: "SELECT * FROM app.approval_votes WHERE approval_id IN (SELECT id FROM app.approvals WHERE blueprint_id = $1) ORDER BY id",
        },
        {
          table: "blueprint_promotions",
          sql: "SELECT * FROM app.blueprint_promotions WHERE blueprint_id = $1 ORDER BY id",
        },
        {
          table: "authoring_public_links",
          sql: "SELECT * FROM app.authoring_public_links WHERE blueprint_id = $1 ORDER BY token",
        },
      ]);
    }
    case "authoring-authority-dropped": {
      const map = (
        await db.query("SELECT new_hash FROM app.authoring_hash_map WHERE old_hash = $1", [id])
      ).rows[0] as { new_hash: string } | undefined;
      if (map === undefined) return undefined;
      return plan(
        [
          {
            table: "authoring_hash_map",
            sql: "SELECT * FROM app.authoring_hash_map WHERE old_hash = $1",
          },
          {
            table: "approvals",
            sql: "SELECT * FROM app.approvals WHERE version_hash = $2 ORDER BY id",
          },
          {
            table: "approval_votes",
            sql: "SELECT * FROM app.approval_votes WHERE approval_id IN (SELECT id FROM app.approvals WHERE version_hash = $2) ORDER BY id",
          },
          {
            table: "blueprint_promotions",
            sql: "SELECT * FROM app.blueprint_promotions WHERE version_hash = $2 ORDER BY id",
          },
        ],
        [id, map.new_hash]
      );
    }
  }
}

/**
 * The jsonb a subject archives as, built BY POSTGRES: `{ table: [to_jsonb(row), ...] }` over every part
 * of `plan`; bind `plan.params` as `$1` (and `$2`) and append any of your own after them.
 */
export const subjectPayloadSql = (plan: SubjectPlan): string =>
  `jsonb_build_object(${plan.parts
    .map(
      (p) =>
        `'${p.table}', (SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) FROM (${p.sql}) x)`
    )
    .join(", ")})`;

/**
 * One part as a self-contained statement: Postgres cannot type a parameter the statement never
 * mentions, so a part that uses only `$2` is renumbered to `$1` and bound to the new hash alone.
 */
export function partQuery(
  plan: SubjectPlan,
  part: SubjectPart
): { sql: string; params: unknown[] } {
  const uses1 = /\$1(?!\d)/.test(part.sql);
  const uses2 = /\$2(?!\d)/.test(part.sql);
  if (uses1 && uses2) return { sql: part.sql, params: plan.params };
  if (uses2) return { sql: part.sql.replace(/\$2(?!\d)/g, "$1"), params: [plan.params[1]] };
  return { sql: part.sql, params: [plan.params[0]] };
}

export async function waiverSubject(
  db: Db,
  kind: WaiverKind,
  id: string
): Promise<WaiverSubject | undefined> {
  const plan = await subjectPlan(db, kind, id);
  if (plan === undefined) return undefined;
  const rows: WaiverRows = {};
  for (const [i, part] of plan.parts.entries()) {
    const q = partQuery(plan, part);
    rows[part.table] = stable((await db.query(q.sql, q.params)).rows as Record<string, unknown>[]);
    if (i === 0 && rows[part.table]?.length === 0) return undefined;
  }
  return { kind, id, rows };
}

/** The canonical JSON the signer reads (and whose sha256 is `contentSha256`). */
export const canonicalSubject = (s: WaiverSubject): string =>
  canonicalJson(JSON.parse(JSON.stringify(s)));

/** The digest a waiver binds to; `undefined` when the subject does not exist. */
export async function waiverContentDigest(
  db: Db,
  kind: WaiverKind,
  id: string
): Promise<string | undefined> {
  const s = await waiverSubject(db, kind, id);
  return s === undefined ? undefined : sha256Hex(s);
}

// ── Signatures ───────────────────────────────────────────────────────────────

export interface SigningOptions {
  /** The committed `allowed_signers` file (default `ops/waiver-allowed-signers`). */
  allowedSigners: string;
  /** Who is running the drop. A waiver this identity signed is refused. */
  operator: string;
}

/** True when `ssh-keygen` can verify (it exists on macOS and CI ubuntu). */
export function sshKeygenAvailable(): boolean {
  const r = spawnSync("ssh-keygen", ["-?"], { encoding: "utf8" });
  return r.error === undefined;
}

/** Why this entry's signature is not acceptable, or `undefined` when it is. */
export function signatureProblem(entry: SignedWaiver, opts: SigningOptions): string | undefined {
  const w = entry.waiver;
  const name = `${w.kind}:${w.id}`;
  if (w.signedBy.trim().toLowerCase() === opts.operator.trim().toLowerCase())
    return `unapproved waiver ${name}: signed by ${w.signedBy}, who is also the operator running the drop (a different approver must sign)`;
  if (!fs.existsSync(opts.allowedSigners))
    return `unapproved waiver ${name}: allowed_signers file ${opts.allowedSigners} not found`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genui-waiver-"));
  try {
    const sig = path.join(dir, "waiver.sig");
    fs.writeFileSync(
      sig,
      entry.signature.endsWith("\n") ? entry.signature : `${entry.signature}\n`
    );
    const r = spawnSync(
      "ssh-keygen",
      [
        "-Y",
        "verify",
        "-n",
        WAIVER_NAMESPACE,
        "-f",
        opts.allowedSigners,
        "-I",
        w.signedBy,
        "-s",
        sig,
      ],
      { input: canonicalWaiver(w), encoding: "utf8" }
    );
    if (r.error !== undefined)
      return `unapproved waiver ${name}: ssh-keygen could not run (${r.error.message})`;
    if (r.status !== 0)
      return `unapproved waiver ${name}: signature rejected for ${w.signedBy} (${(r.stderr || r.stdout).trim().split("\n")[0] ?? "ssh-keygen failed"})`;
    return undefined;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The waivers whose signature verifies, and a reason for each that does not. */
export function checkSignatures(
  loaded: LoadedWaivers,
  signing: SigningOptions | undefined
): { valid: Waiver[]; errors: string[] } {
  const valid: Waiver[] = [];
  const errors: string[] = [];
  for (const e of loaded.entries) {
    const problem =
      signing === undefined
        ? `unapproved waiver ${e.waiver.kind}:${e.waiver.id}: no --operator / allowed_signers given, so no signature can be verified`
        : signatureProblem(e, signing);
    if (problem === undefined) valid.push(e.waiver);
    else errors.push(problem);
  }
  return { valid, errors };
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
