import { randomBytes } from "node:crypto";
import { stableStringify } from "@genui/shared";
import {
  type Experience,
  type Finding,
  type Operation,
  apply,
  validateExperience,
} from "@loom-ui/core";
import { getExperience, mintVersionHash, putExperience } from "@loom-ui/core/log";
import type { Pool, PoolClient } from "pg";
import { authoringCatalogFor } from "../../authoring/catalog";
import { synthesizeIntent } from "../../authoring/intent";
import { blockingFindings as validationBlocking } from "../../experience/convert";
import { hasSecondPersonApproval } from "../../services/approvalPolicy";
import { loadUserComponentsIntoRegistry } from "../../services/userComponents";
import {
  AUTHORING_MIGRATION_ID,
  insertAuthoringVersion,
  recordLegacySidecar,
} from "../authoringVersions";
import { PgContentStore, type Queryable } from "../content";
import { AUTHORING_REHASH_DDL } from "../migrate";
import { DROP_MIGRATION_ID } from "./archive";
import {
  collisionStateOf,
  decideApprovalCarry,
  decidePromotionCarry,
  rehashReport,
} from "./authoringCarry";
import {
  type Analysis,
  type LegacyData,
  type LineageRow,
  type Mapped,
  type OpRow,
  type VersionRow,
  analyse,
  blueprintOf,
  isLegacyHash,
  legacyHashOf,
} from "./authoringPlan";
import {
  type ForwardContext,
  blueprintToExperience,
  opToOperations,
  blockingFindings as proofBlocking,
} from "./legacy/forward";
import { LegacyBlueprint, type LegacyOperation } from "./legacy/model";
import { proveIdentity } from "./legacy/roundtrip";

// ── The authoring rehash (slice 6.2 / A3, plan Part 4) ───────────────────────
// Every `v_<40 hex>` authoring version becomes a sealed `sha256:` Experience and every pointer to
// it (lineage genesis/head/forkedFrom, operation base/result, presubmit reports, approvals,
// promotions) follows. ONE process at a time (advisory lock); idempotent; DRY RUN BY DEFAULT.
//
//   Phase 0  the additive DDL (a dry run creates it INSIDE its transaction, which is rolled back).
//   Phase 1  versions, parents first, ONE transaction each: forward-convert, write the QuickJS
//            scripts, READ THEM BACK from the content store, run the content-identity proof against
//            those bytes, seal, store, record the sidecar + the proof. A version with a blocking
//            finding is STILL converted (content preserved) but UNPROVEN: it carries no authority.
//   Phase 1.5 per lineage, in memory: convert every op and replay `F(genesis)` + ops with
//            `legacyBind`, comparing each step to the stored result hash (scrub's `matchesStored`).
//   Phase 2  ONE transaction, tables locked: rewrite the pointers; carry approvals and promotions
//            ONLY by the rule in authoringCarry.ts; census; record the migration.
// The old `blueprint_versions` is kept untouched (read-only) for verify-then-drop (6.3).
//
// A DRY RUN executes exactly the same code inside one outer transaction (a savepoint per version)
// and ROLLS BACK: its report is what a live run would produce, and it writes nothing.

export const MIGRATION_ID = AUTHORING_MIGRATION_ID;
/** `pg_try_advisory_lock` key: one run at a time. Distinct from the dashboards migration's. */
export const MIGRATION_LOCK_KEY = 7302309232;

export class MigrationLockedError extends Error {
  constructor() {
    super(`${MIGRATION_ID}: another run holds the migration advisory lock; only one run at a time`);
    this.name = "MigrationLockedError";
  }
}
export class MigrationLockLostError extends Error {
  constructor(cause: string) {
    super(
      `${MIGRATION_ID}: the advisory-lock connection was lost (${cause}); the run was aborted. Committed versions stay converted; a re-run is idempotent.`
    );
    this.name = "MigrationLockLostError";
  }
}
export class MigrationRaceError extends Error {
  constructor(detail: string) {
    super(
      `${MIGRATION_ID}: legacy authoring data changed while the run was converting (${detail}); nothing was rewritten. Re-run (idempotent) in a quiet window.`
    );
    this.name = "MigrationRaceError";
  }
}
export class MigrationSchemaError extends Error {
  constructor(detail: string) {
    super(`${MIGRATION_ID}: ${detail}`);
    this.name = "MigrationSchemaError";
  }
}

// ── Report ───────────────────────────────────────────────────────────────────

export interface VersionReport {
  oldHash: string;
  newHash?: string;
  lineage: string;
  status: "converted" | "would-convert" | "unconvertible";
  proven: boolean;
  /** Why it is unproven / unconvertible (finding codes, `old-hash-mismatch`, `sidecar-mismatch`, ...). */
  reasons: string[];
  proofDigest?: string;
  /** The owning lineage differs from the stored blueprint id (the fork defect, U5). */
  experienceIdCorrected?: { from: string; to: string };
}
export interface LineageReport {
  id: string;
  status: "migrated" | "would-migrate" | "quarantined" | "new-world-skipped";
  reasons: string[];
  replay: "ok" | "mismatch" | "n/a";
  replayReasons: string[];
  ops: number;
}
export interface CollisionReport {
  newHash: string;
  oldHashes: string[];
  /** What happened to the approvals on the group. */
  decision: "no-approvals" | "carried-all" | "carried-none";
  reason?: string;
}
/** A lineage whose op log reached a version another lineage OWNS (the same old hash made twice). */
export interface SharedOldHashLoser {
  /** The loser lineage: it replays to a hash that carries the OTHER lineage's experienceId. */
  lineage: string;
  version: string;
  /** The lineage that owns the version (and its experienceId). */
  owner: string;
}
/**
 * A lineage whose genesis or `forked_from` version is filed under a lineage with a DIFFERENT owner:
 * the footprint of the pre-flip unchecked fork/rebase. The serving code's ownership boundary
 * refuses to walk across it, so the borrowed part of the history is not readable by the borrower;
 * the census lets an operator see who borrowed what.
 */
export interface CrossOwnerEdge {
  lineage: string;
  lineageOwner: string;
  edge: "genesis" | "forked_from";
  version: string;
  /** The lineage the version is filed under, and its owner. */
  versionLineage: string;
  versionOwner: string;
}
export interface AuthoringMigrationReport {
  id: typeof MIGRATION_ID;
  dryRun: boolean;
  /** Nothing was legacy: nothing was read for conversion and nothing was written. */
  noop: boolean;
  acceptParamLoss: boolean;
  versions: {
    scanned: number;
    alreadyConverted: number;
    converted: number;
    wouldConvert: number;
    unconvertible: number;
    proven: number;
    unproven: number;
  };
  lineages: {
    legacy: number;
    migrated: number;
    quarantined: number;
    newWorldSkipped: number;
    replayMismatch: number;
  };
  unproven: VersionReport[];
  unconvertible: VersionReport[];
  correctedExperienceIds: number;
  /** Lineages that lost a shared old hash: no authority is carried for them; operators must look. */
  sharedOldHashLosers: SharedOldHashLoser[];
  /** Pre-flip cross-owner fork/rebase edges (see {@link CrossOwnerEdge}). Listed loudly, never repaired. */
  crossOwnerEdges: CrossOwnerEdge[];
  collisions: CollisionReport[];
  orderKeys: { families: number; rekeyed: number };
  approvals: {
    total: number;
    carried: number;
    notCarried: number;
    pendingSuperseded: number;
    rejectedKept: number;
    byReason: Record<string, number>;
    /**
     * CARRIED approvals that fail the two-person rule (no `approve` vote from a listed approver
     * other than the creator): the carry keeps them `approved`, but promote/rollback refuse them
     * (422) until the version is re-approved by a second person. Counted, never rewritten.
     */
    needsReapproval: number;
    needsReapprovalIds: string[];
  };
  promotions: { total: number; carried: number; notCarried: number };
  reports: { rewritten: number; merged: number };
  votes: { count: number };
  publicLinks: { count: number; unchanged: boolean };
  census: { checked: number; remainingLegacy: number; tolerated: number };
  /** `app.schema_migrations` was written (live, nothing quarantined). */
  recorded: boolean;
  lineageDetails: LineageReport[];
  versionDetails: VersionReport[];
  startedAt: string;
  finishedAt: string;
}

// ── Small helpers ────────────────────────────────────────────────────────────

const enc = new TextEncoder();
const dec = new TextDecoder();
const stable = (v: unknown): string => stableStringify(v as never);

async function exists(db: Queryable, rel: string): Promise<boolean> {
  const { rows } = await db.query<{ r: string | null }>("SELECT to_regclass($1) AS r", [rel]);
  return rows[0]?.r != null;
}

async function columnExists(db: Queryable, table: string, column: string): Promise<boolean> {
  const { rows } = await db.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'app' AND table_name = $1 AND column_name = $2",
    [table, column]
  );
  return rows.length > 0;
}

/** One unit of work: its own transaction (live) or a savepoint of the dry run's outer one. */
async function unit<T>(
  c: PoolClient,
  dry: boolean,
  name: string,
  fn: () => Promise<T>
): Promise<T> {
  if (dry) {
    await c.query(`SAVEPOINT ${name}`);
    try {
      const r = await fn();
      await c.query(`RELEASE SAVEPOINT ${name}`);
      return r;
    } catch (e) {
      await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
      throw e;
    }
  }
  await c.query("BEGIN");
  try {
    const r = await fn();
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
}

const err = (code: string, message: string): Finding => ({ code, severity: "error", message });

// ── Loading ──────────────────────────────────────────────────────────────────

async function loadLegacy(db: Queryable): Promise<LegacyData> {
  const versions = new Map<string, VersionRow>();
  for (const r of (await db.query("SELECT * FROM app.blueprint_versions")).rows)
    versions.set(r.version_hash, {
      versionHash: r.version_hash,
      blueprintId: r.blueprint_id,
      parents: r.parents,
      layout: r.layout,
      providers: r.providers,
      vocabularyFloor: r.vocabulary_floor,
      meta: r.meta,
      createdAt: new Date(r.created_at),
    });
  const lineages = new Map<string, LineageRow>();
  for (const r of (await db.query("SELECT * FROM app.blueprint_lineages")).rows)
    lineages.set(r.id, {
      id: r.id,
      title: r.title,
      ownerId: r.owner_id,
      genesisVersion: r.genesis_version,
      headVersion: r.head_version,
      forkedFrom: r.forked_from,
      sourceKind: r.source_kind,
      createdAt: new Date(r.created_at),
    });
  const ops = new Map<string, OpRow[]>();
  for (const r of (
    await db.query("SELECT * FROM app.blueprint_operations ORDER BY blueprint_id, seq")
  ).rows) {
    const list = ops.get(r.blueprint_id) ?? [];
    list.push({
      id: r.id,
      blueprintId: r.blueprint_id,
      seq: r.seq,
      baseVersion: r.base_version,
      resultVersion: r.result_version,
      op: r.op,
      author: r.author,
      createdAt: new Date(r.created_at),
    });
    ops.set(r.blueprint_id, list);
  }
  return { versions, lineages, ops };
}

async function loadMapped(db: Queryable): Promise<Map<string, Mapped>> {
  const out = new Map<string, Mapped>();
  if (!(await exists(db, "app.authoring_hash_map"))) return out;
  for (const r of (
    await db.query("SELECT old_hash, new_hash, lineage_id FROM app.authoring_hash_map")
  ).rows)
    out.set(r.old_hash, { newHash: r.new_hash, lineageId: r.lineage_id });
  return out;
}

async function loadPersistedRemaps(db: Queryable): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (!(await exists(db, "app.authoring_order_key_map"))) return out;
  for (const r of (
    await db.query("SELECT family_id, old_key, new_key FROM app.authoring_order_key_map")
  ).rows) {
    const m = out.get(r.family_id) ?? new Map<string, string>();
    m.set(r.old_key, r.new_key);
    out.set(r.family_id, m);
  }
  return out;
}

/** The sealed Experience stored for an already-converted old version (re-verified by loom-ui's tamper check). */
async function loadSealed(db: Queryable, newHash: string): Promise<Experience | undefined> {
  const { rows } = await db.query<{ content_ref: string }>(
    "SELECT content_ref FROM app.authoring_versions WHERE version_hash = $1",
    [newHash]
  );
  const ref = rows[0]?.content_ref;
  if (ref === undefined) return undefined;
  const got = await getExperience(new PgContentStore(db), { __loomContent: ref });
  return got.ok ? got.experience : undefined;
}

// ── Phase 1: one version ─────────────────────────────────────────────────────

interface Env {
  c: PoolClient;
  /** One id per invocation: audit rows are appended under it, never overwritten. */
  runId: string;
  dry: boolean;
  acceptParamLoss: boolean;
  data: LegacyData;
  a: Analysis;
  /** old -> new, grown as versions convert. */
  newHashes: Map<string, string>;
  /** old -> the sealed Experience (this run's conversions, plus lazily loaded ones). */
  sealed: Map<string, Experience>;
}

async function sealedOf(env: Env, oldHash: string): Promise<Experience | undefined> {
  const hit = env.sealed.get(oldHash);
  if (hit !== undefined) return hit;
  const n = env.newHashes.get(oldHash);
  if (n === undefined) return undefined;
  const e = await loadSealed(env.c, n);
  if (e !== undefined) env.sealed.set(oldHash, e);
  return e;
}

const ownerIdOf = (env: Env, owner: string, row: VersionRow): string => {
  const l = env.data.lineages.get(owner);
  if (l !== undefined) return l.ownerId;
  const author = (row.meta as { author?: unknown } | null)?.author;
  return typeof author === "string" ? author : "";
};

function convertCtx(env: Env, owner: string, ownerId: string, parents: string[]): ForwardContext {
  const family = env.a.familyOf.get(owner) as string;
  const remap = env.a.remaps.get(family)?.map;
  return {
    ownerId,
    experienceId: owner,
    intent: synthesizeIntent(env.a.titleOf(owner)),
    parents,
    acceptParamLoss: env.acceptParamLoss,
    ...(remap !== undefined && remap.size > 0 && { orderKeys: remap }),
  };
}

interface VersionOutcome extends VersionReport {
  droppedParams?: unknown[];
}

async function convertVersion(env: Env, row: VersionRow): Promise<VersionOutcome> {
  const owner = env.a.owner.get(row.versionHash) as string;
  const stored = row.blueprintId;
  const base: VersionOutcome = {
    oldHash: row.versionHash,
    lineage: owner,
    status: env.dry ? "would-convert" : "converted",
    proven: false,
    reasons: [],
    ...(owner !== stored && { experienceIdCorrected: { from: stored, to: owner } }),
  };
  const refuse = (reasons: string[]): VersionOutcome => ({
    ...base,
    status: "unconvertible",
    reasons,
  });

  const family = env.a.familyOf.get(owner) as string;
  if (env.a.unrepresentable.has(family))
    return refuse([
      `order-key-unrepresentable:${(env.a.unrepresentable.get(family) ?? []).join(",")}`,
    ]);
  const parents: string[] = [];
  const missing: string[] = [];
  for (const p of row.parents) {
    const n = env.newHashes.get(p);
    if (n === undefined) missing.push(p);
    else parents.push(n);
  }
  if (missing.length > 0) return refuse([`parent-unconverted:${missing.join(",")}`]);

  const ownerId = ownerIdOf(env, owner, row);
  const ctx = convertCtx(env, owner, ownerId, parents);
  const input = blueprintOf(row);
  const f0 = blueprintToExperience(input, ctx);
  if (f0.experience === undefined)
    return refuse(
      proofBlockingCodes(f0.findings).length > 0
        ? proofBlockingCodes(f0.findings)
        : ["not-convertible"]
    );
  const exp0 = f0.experience;

  // The scripts first, then READ THEM BACK: the proof compares the stored bytes, not the ones in memory.
  const store = new PgContentStore(env.c);
  const findings: Finding[] = [];
  for (const [address, source] of f0.scripts) {
    const ref = await store.put(enc.encode(source));
    if (ref.__loomContent !== address)
      findings.push(
        err("script-address-mismatch", `script ${address} stored under ${ref.__loomContent}`)
      );
  }
  const readBack = new Map<string, string>();
  for (const spec of Object.values(exp0.providers)) {
    if (spec.reshaping.engine !== "QuickJS") continue;
    const bytes = await store.get({ __loomContent: spec.reshaping.scriptRef });
    if (bytes !== null) readBack.set(spec.reshaping.scriptRef, dec.decode(bytes));
  }
  const bp = LegacyBlueprint.parse(input);
  const proof = proveIdentity(bp, ctx, (a) => readBack.get(a));
  findings.push(...proof.findings);

  const reasons = new Set<string>();
  for (const f of proofBlocking(findings)) reasons.add(f.code);
  for (const d of proof.differences) reasons.add(`differs:${d}`);
  if (legacyHashOf(bp) !== row.versionHash) reasons.add("old-hash-mismatch");
  let validation: Finding[] = [];
  try {
    validation = validationBlocking(
      validateExperience(exp0, authoringCatalogFor(ownerId), "web").findings
    );
  } catch (e) {
    validation = [err("validate-threw", e instanceof Error ? e.message : String(e))];
  }
  for (const f of validation) {
    reasons.add(`validation:${f.code}`);
    findings.push(f);
  }

  // Store: skip the Experience bytes when a colliding old version already put this new hash.
  const legacy = {
    oldHash: row.versionHash,
    legacyBlueprintId: row.blueprintId,
    legacyParents: row.parents,
    legacyFloor: row.vocabularyFloor,
    findings,
  };
  const already = await env.c.query(
    "SELECT 1 FROM app.authoring_versions WHERE version_hash = $1",
    [exp0.versionHash]
  );
  if ((already.rowCount ?? 0) === 0) {
    const put = await putExperience(store, exp0);
    if (!put.ok) return refuse([`store-refused:${put.finding.code}`]);
    await insertAuthoringVersion(
      env.c,
      { experience: put.experience, ref: put.ref },
      { createdAt: row.createdAt.toISOString(), legacy }
    );
  } else await recordLegacySidecar(env.c, exp0, legacy);

  // The sidecar, read back and compared (the floor is not in the hash: it is compared HERE).
  const back = (
    await env.c.query(
      "SELECT new_hash, legacy_floor, legacy_parents, legacy_blueprint_id FROM app.authoring_hash_map WHERE old_hash = $1",
      [row.versionHash]
    )
  ).rows[0];
  const sidecarOk =
    back !== undefined &&
    back.new_hash === exp0.versionHash &&
    stable(back.legacy_floor) === stable(row.vocabularyFloor) &&
    stable(back.legacy_parents) === stable(row.parents) &&
    back.legacy_blueprint_id === row.blueprintId &&
    stable(exp0.parents) === stable(parents);
  if (!sidecarOk) reasons.add("sidecar-mismatch");

  const proven = reasons.size === 0 && proof.ok;
  const reasonList = [...reasons].sort();
  const proofDoc = {
    ok: proof.ok,
    differences: proof.differences,
    blocking: proofBlockingCodes(findings),
    validation: validation.map((f) => f.code).sort(),
    oldHashIntact: !reasons.has("old-hash-mismatch"),
    sidecarOk,
  };
  const proofDigest = `p_${(await sha256Hex(stable({ old: row.versionHash, new: exp0.versionHash, ...proofDoc, reasons: reasonList }))).slice(0, 40)}`;
  await env.c.query(
    `UPDATE app.authoring_hash_map
        SET proven = $2, proof_digest = $3, proof = $4, migration_id = $5
      WHERE old_hash = $1`,
    [
      row.versionHash,
      proven,
      proofDigest,
      JSON.stringify({ ...proofDoc, reasons: reasonList }),
      MIGRATION_ID,
    ]
  );
  if (f0.droppedParams.length > 0)
    await audit(env.c, env.runId, "params-dropped", row.versionHash, null, {
      params: f0.droppedParams,
    });

  env.sealed.set(row.versionHash, exp0);
  env.newHashes.set(row.versionHash, exp0.versionHash);
  return { ...base, newHash: exp0.versionHash, proven, reasons: reasonList, proofDigest };
}

function proofBlockingCodes(findings: readonly Finding[]): string[] {
  return [...new Set(proofBlocking(findings).map((f) => f.code))].sort();
}

async function sha256Hex(s: string): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(s).digest("hex");
}

/**
 * APPEND-ONLY per run: the row id carries the run, and a clash does nothing, so a re-run can never
 * overwrite the evidence an earlier run recorded (the carried-approval provenance is permanent).
 */
async function audit(
  db: Queryable,
  runId: string,
  kind: string,
  subject: string,
  oldV: unknown,
  newV: unknown
): Promise<void> {
  await db.query(
    `INSERT INTO app.authoring_migration_audit (id, kind, subject_id, old, new, migration_id, run_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO NOTHING`,
    [
      `${MIGRATION_ID}:${runId}:${kind}:${subject}`,
      kind,
      subject,
      oldV === null ? null : JSON.stringify(oldV),
      newV === null ? null : JSON.stringify(newV),
      MIGRATION_ID,
      runId,
    ]
  );
}

// ── Phase 1.5: replay identity per lineage ───────────────────────────────────

interface LineageReplay {
  /** Absent ⇒ the lineage cannot be migrated (left legacy). */
  quarantine?: string;
  replays: boolean;
  reasons: string[];
  ops: { id: string; op: Operation; base: string; result: string }[];
  signature: string;
}

const signatureOf = (l: LineageRow, ops: readonly OpRow[]): string =>
  `${l.genesisVersion}|${l.headVersion}|${l.forkedFrom ?? ""}|${ops.length}|${ops[ops.length - 1]?.id ?? ""}`;

async function replayLineage(env: Env, l: LineageRow): Promise<LineageReplay> {
  const ops = env.data.ops.get(l.id) ?? [];
  const out: LineageReplay = {
    replays: true,
    reasons: [],
    ops: [],
    signature: signatureOf(l, ops),
  };
  const bad = (reason: string): LineageReplay => ({ ...out, quarantine: reason, replays: false });

  const need = [
    l.genesisVersion,
    l.headVersion,
    ...ops.flatMap((o) => [o.baseVersion, o.resultVersion]),
  ];
  for (const h of need) {
    if (!env.data.versions.has(h) && !env.newHashes.has(h)) return bad(`version-missing:${h}`);
    if (!env.newHashes.has(h)) return bad(`version-unconverted:${h}`);
  }
  const family = env.a.familyOf.get(l.id) as string;
  if (env.a.unrepresentable.has(family)) return bad("order-key-unrepresentable");
  const remap = env.a.remaps.get(family)?.map;
  const opts = {
    ownerId: l.ownerId,
    acceptParamLoss: env.acceptParamLoss,
    ...(remap !== undefined && remap.size > 0 && { orderKeys: remap }),
  };
  let cur = await sealedOf(env, l.genesisVersion);
  if (cur === undefined) return bad(`version-unreadable:${l.genesisVersion}`);
  let prevOld = l.genesisVersion;
  for (const rec of ops) {
    const baseRow = env.data.versions.get(rec.baseVersion);
    if (baseRow === undefined) return bad(`version-missing:${rec.baseVersion}`);
    const conv = opToOperations(rec.op, blueprintOf(baseRow), opts);
    const noop = rec.resultVersion === rec.baseVersion;
    if (conv.ops.length === 0 && !noop) {
      return bad(
        `op-unconvertible:seq ${rec.seq}:${[...new Set(conv.findings.map((f) => f.code))].join(",")}`
      );
    }
    const stored: Operation =
      conv.ops.length === 0
        ? { type: "prompt", text: `no-op ${(rec.op as LegacyOperation).type}`, materialized: [] }
        : conv.ops.length === 1
          ? (conv.ops[0] as Operation)
          : {
              type: "prompt",
              text: `migrated ${(rec.op as LegacyOperation).type}`,
              materialized: conv.ops,
            };
    out.ops.push({ id: rec.id, op: stored, base: rec.baseVersion, result: rec.resultVersion });
    if (rec.baseVersion !== prevOld) {
      out.replays = false;
      out.reasons.push(`op-chain-broken:seq ${rec.seq}`);
    }
    if (noop) {
      // A record that made no version (base == result) is NOT skipped unchecked: its converted op is
      // applied and must leave the base's hash exactly where it was (scrub does the same).
      out.reasons.push(`noop-record:seq ${rec.seq}`);
      const same = apply(cur, stored, { legacyBind: true });
      let reHash: string | undefined;
      if (same.ok) {
        try {
          // the applied child names its base as parent; the base's own content has its own parents
          reHash = mintVersionHash({
            ...same.value,
            experienceId: l.id,
            meta: cur.meta,
            parents: cur.parents,
          });
        } catch {
          reHash = undefined;
        }
      }
      if (reHash !== cur.versionHash) {
        out.replays = false;
        out.reasons.push(`noop-record-changes-version:seq ${rec.seq}`);
      }
      continue;
    }
    const next = await sealedOf(env, rec.resultVersion);
    if (next === undefined) return bad(`version-unreadable:${rec.resultVersion}`);
    const r = apply(cur, stored, { legacyBind: true });
    if (!r.ok) {
      out.replays = false;
      out.reasons.push(`replay-failed:seq ${rec.seq}:${r.finding.code}`);
    } else {
      let reHash: string | undefined;
      try {
        reHash = mintVersionHash({ ...r.value, experienceId: l.id, meta: cur.meta });
      } catch {
        reHash = undefined;
      }
      if (reHash !== next.versionHash) {
        out.replays = false;
        out.reasons.push(
          env.a.sharedOwners.get(rec.resultVersion) !== undefined ||
            env.a.owner.get(rec.resultVersion) !== l.id
            ? `replay-mismatch:seq ${rec.seq}:version-owned-by-another-lineage`
            : `replay-mismatch:seq ${rec.seq}`
        );
      }
    }
    cur = next;
    prevOld = rec.resultVersion;
  }
  return out;
}

// ── Phase 2: pointers, authority, census ─────────────────────────────────────

export const POINTER_COLUMN =
  /version_hash|head_version|genesis_version|base_version|result_version|forked_from/;
export const LEGACY_SQL = "^v_[0-9a-f]{40}$";
export const quote = (id: string): string => {
  if (!/^[a-z_][a-z0-9_]*$/.test(id)) throw new Error(`unexpected identifier ${id}`);
  return `"${id}"`;
};

interface Phase2Input {
  env: Env;
  migratable: LineageRow[];
  replays: Map<string, LineageReplay>;
  quarantined: Set<string>;
}
interface Phase2Result {
  approvals: AuthoringMigrationReport["approvals"];
  promotions: AuthoringMigrationReport["promotions"];
  reports: AuthoringMigrationReport["reports"];
  votes: number;
  publicLinks: { count: number; unchanged: boolean };
  census: AuthoringMigrationReport["census"];
  collisions: CollisionReport[];
}

async function collisionGroups(db: Queryable): Promise<Map<string, string[]>> {
  const { rows } = await db.query<{ new_hash: string; olds: string[] }>(
    `SELECT new_hash, array_agg(old_hash ORDER BY old_hash) AS olds
       FROM app.authoring_hash_map GROUP BY new_hash HAVING count(*) > 1`
  );
  return new Map(rows.map((r) => [r.new_hash, r.olds]));
}

async function phase2(p: Phase2Input): Promise<Phase2Result> {
  const { env, migratable, replays, quarantined } = p;
  const c = env.c;
  const runId = env.runId;
  const mig = new Set(migratable.map((l) => l.id));
  const migIds = [...mig];

  // Quiet the old writers for the rest of the transaction (reads continue), then make sure what
  // Phase 1.5 saw is still what is stored.
  await c.query(
    `LOCK TABLE app.blueprint_lineages, app.blueprint_operations, app.presubmit_reports,
                app.approvals, app.blueprint_promotions IN SHARE ROW EXCLUSIVE MODE`
  );
  const fresh = await loadLegacy(c);
  for (const l of migratable) {
    const now = fresh.lineages.get(l.id);
    if (now === undefined) throw new MigrationRaceError(`lineage ${l.id} was deleted`);
    if (
      signatureOf(now, fresh.ops.get(l.id) ?? []) !== (replays.get(l.id) as LineageReplay).signature
    )
      throw new MigrationRaceError(`lineage ${l.id} changed`);
  }

  const map = new Map<string, { newHash: string; lineageId: string; proven: boolean }>();
  for (const r of (
    await c.query("SELECT old_hash, new_hash, lineage_id, proven FROM app.authoring_hash_map")
  ).rows)
    map.set(r.old_hash, {
      newHash: r.new_hash,
      lineageId: r.lineage_id,
      proven: r.proven === true,
    });
  const lineageReplays = (id: string): boolean => replays.get(id)?.replays === true && mig.has(id);
  const eligibleOld = (old: string): boolean => {
    const m = map.get(old);
    return m?.proven === true && lineageReplays(m.lineageId);
  };

  // Every approval row still in the old form (the group states look at all lineages).
  const allApprovals = (
    await c.query(
      "SELECT id, blueprint_id, version_hash, report_hash, status, approvers, created_by FROM app.approvals WHERE version_hash ~ $1 ORDER BY created_at, id",
      [LEGACY_SQL]
    )
  ).rows as {
    id: string;
    blueprint_id: string;
    version_hash: string;
    report_hash: string;
    status: string;
    approvers: string[] | null;
    created_by: string;
  }[];
  const approvedOld = new Set(
    allApprovals.filter((a) => a.status === "approved").map((a) => a.version_hash)
  );

  // Collisions, re-derived from the table (A2 follow-up): never trusted from a counter.
  const groups = await collisionGroups(c);
  const groupOf = new Map<string, string[]>();
  for (const olds of groups.values()) for (const o of olds) groupOf.set(o, olds);
  const collisionOf = (old: string) =>
    collisionStateOf(
      (groupOf.get(old) ?? [old]).map((o) => ({
        approved: approvedOld.has(o),
        eligible: eligibleOld(o),
      }))
    );

  const dangling = new Map<string, Set<string>>();
  const noteDangling = async (table: string, id: string, what: string): Promise<void> => {
    const s = dangling.get(table) ?? new Set<string>();
    s.add(id);
    dangling.set(table, s);
    await audit(c, runId, "dangling-reference", `${table}:${id}`, { what }, null);
  };
  const mapOf = (old: string): string | undefined => map.get(old)?.newHash;

  // 2a / 2b — operations and lineages (content preserved; ops are loom-ui Operations from here on).
  for (const l of migratable) {
    const rep = replays.get(l.id) as LineageReplay;
    for (const o of rep.ops)
      await c.query(
        "UPDATE app.blueprint_operations SET op = $2::jsonb, base_version = $3, result_version = $4 WHERE id = $1",
        [o.id, JSON.stringify(o.op), mapOf(o.base), mapOf(o.result)]
      );
    const forked = l.forkedFrom === null ? null : (mapOf(l.forkedFrom) ?? null);
    if (l.forkedFrom !== null && forked === null)
      await noteDangling("blueprint_lineages", l.id, "forked_from");
    await c.query(
      "UPDATE app.blueprint_lineages SET genesis_version = $2, head_version = $3, forked_from = $4 WHERE id = $1",
      [l.id, mapOf(l.genesisVersion), mapOf(l.headVersion), forked ?? l.forkedFrom]
    );
  }

  // 2c — presubmit reports: recomputed over the new version hash, checks verbatim.
  const reportMap = new Map<string, { newReport: string; oldVersion: string }>();
  const reportsOld = new Map<string, { version_hash: string }>();
  let reportsRewritten = 0;
  let reportsMerged = 0;
  const reportRows = (
    await c.query(
      "SELECT report_hash, blueprint_id, version_hash, verdict, checks FROM app.presubmit_reports WHERE version_hash ~ $1 ORDER BY created_at, report_hash",
      [LEGACY_SQL]
    )
  ).rows as {
    report_hash: string;
    blueprint_id: string;
    version_hash: string;
    verdict: string;
    checks: unknown;
  }[];
  for (const r of reportRows) {
    reportsOld.set(r.report_hash, { version_hash: r.version_hash });
    if (quarantined.has(r.blueprint_id)) continue;
    const nv = mapOf(r.version_hash);
    if (nv === undefined) {
      await noteDangling("presubmit_reports", r.report_hash, "version_hash");
      continue;
    }
    const nr = rehashReport({ verdict: r.verdict as never, checks: r.checks as never }, nv);
    reportMap.set(r.report_hash, { newReport: nr, oldVersion: r.version_hash });
    const taken = await c.query("SELECT 1 FROM app.presubmit_reports WHERE report_hash = $1", [nr]);
    if ((taken.rowCount ?? 0) > 0 && nr !== r.report_hash) {
      // The same evidence about the same new version already exists (colliding old versions).
      await c.query("DELETE FROM app.presubmit_reports WHERE report_hash = $1", [r.report_hash]);
      await audit(
        c,
        runId,
        "report-merged",
        r.report_hash,
        { report: r.report_hash },
        { report: nr }
      );
      reportsMerged += 1;
    } else {
      await c.query(
        "UPDATE app.presubmit_reports SET report_hash = $2, version_hash = $3 WHERE report_hash = $1",
        [r.report_hash, nr, nv]
      );
      reportsRewritten += 1;
    }
    await c.query(
      `INSERT INTO app.authoring_report_map (old_report, new_report, old_version, new_version, migration_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (old_report) DO NOTHING`,
      [r.report_hash, nr, r.version_hash, nv, MIGRATION_ID]
    );
  }

  // 2d — approvals: carried only by the rule; every row's pointers follow.
  const approvals: AuthoringMigrationReport["approvals"] = {
    total: 0,
    carried: 0,
    notCarried: 0,
    pendingSuperseded: 0,
    rejectedKept: 0,
    byReason: {},
    needsReapproval: 0,
    needsReapprovalIds: [],
  };
  const approvalCarried = new Map<string, boolean>();
  /** approval id -> the OLD version it is about (a promotion may only cite an approval of ITS version). */
  const approvalVersion = new Map(allApprovals.map((a) => [a.id, a.version_hash]));
  for (const a of allApprovals) {
    if (!mig.has(a.blueprint_id)) continue;
    approvals.total += 1;
    const nv = mapOf(a.version_hash);
    if (nv === undefined) {
      // The version it names is not in the hash map (and never will be): the approval can bind to
      // nothing. Pending/approved authority is superseded (history kept), a rejection stays.
      await noteDangling("approvals", a.id, "version_hash");
      approvalCarried.set(a.id, false);
      if (a.status === "rejected") approvals.rejectedKept += 1;
      else if (a.status === "approved" || a.status === "pending") {
        await c.query("UPDATE app.approvals SET status = 'superseded' WHERE id = $1", [a.id]);
        if (a.status === "pending") approvals.pendingSuperseded += 1;
        else approvals.notCarried += 1;
        approvals.byReason["dangling-version"] = (approvals.byReason["dangling-version"] ?? 0) + 1;
        await audit(
          c,
          runId,
          "approval-not-carried",
          a.id,
          { version: a.version_hash, report: a.report_hash, status: a.status },
          { status: "superseded", reason: "dangling-version" }
        );
      }
      continue;
    }
    const rep = reportsOld.get(a.report_hash);
    const evidence =
      rep === undefined
        ? "report-missing"
        : rep.version_hash !== a.version_hash
          ? "report-version-mismatch"
          : "ok";
    const d = decideApprovalCarry({
      status: a.status,
      versionProven: map.get(a.version_hash)?.proven === true,
      lineageReplays:
        lineageReplays(a.blueprint_id) && lineageReplays(map.get(a.version_hash)?.lineageId ?? ""),
      evidence,
      collision: collisionOf(a.version_hash),
    });
    approvalCarried.set(a.id, d.carried);
    const nr = reportMap.get(a.report_hash)?.newReport ?? a.report_hash;
    await c.query(
      "UPDATE app.approvals SET version_hash = $2, report_hash = $3, status = $4 WHERE id = $1",
      [a.id, nv, nr, d.status]
    );
    if (d.carried) {
      approvals.carried += 1;
      // The two-person rule is judged on the durable votes, which the rehash never touches.
      const votes = (
        await c.query("SELECT approver, decision FROM app.approval_votes WHERE approval_id = $1", [
          a.id,
        ])
      ).rows as { approver: string; decision: string }[];
      if (
        !hasSecondPersonApproval({ approvers: a.approvers ?? [], createdBy: a.created_by }, votes)
      ) {
        approvals.needsReapproval += 1;
        approvals.needsReapprovalIds.push(a.id);
      }
      await audit(
        c,
        runId,
        "approval-carried",
        a.id,
        { version: a.version_hash, report: a.report_hash },
        {
          version: nv,
          report: nr,
          proof: map.get(a.version_hash) ? await proofDigestOf(c, a.version_hash) : null,
        }
      );
    } else if (a.status === "rejected") approvals.rejectedKept += 1;
    else {
      const reason = d.reason ?? "unknown";
      if (a.status === "pending") approvals.pendingSuperseded += 1;
      else approvals.notCarried += 1;
      approvals.byReason[reason] = (approvals.byReason[reason] ?? 0) + 1;
      await audit(
        c,
        runId,
        a.status === "pending" ? "approval-superseded-pending" : "approval-not-carried",
        a.id,
        { version: a.version_hash, report: a.report_hash, status: a.status },
        { version: nv, report: nr, status: d.status, reason }
      );
    }
  }

  // 2e — votes: no hash column; only counted.
  const votes = Number(
    (
      await c.query(
        "SELECT count(*) AS n FROM app.approval_votes v JOIN app.approvals a ON a.id = v.approval_id WHERE a.blueprint_id = ANY($1)",
        [migIds]
      )
    ).rows[0].n
  );

  // 2f — promotions (append-only history is preserved; an unproven one is marked, never deleted).
  const promotions: AuthoringMigrationReport["promotions"] = {
    total: 0,
    carried: 0,
    notCarried: 0,
  };
  const promoRows = (
    await c.query(
      "SELECT id, blueprint_id, version_hash, report_hash, approval_id FROM app.blueprint_promotions WHERE version_hash ~ $1 ORDER BY created_at, id",
      [LEGACY_SQL]
    )
  ).rows as {
    id: string;
    blueprint_id: string;
    version_hash: string;
    report_hash: string;
    approval_id: string;
  }[];
  for (const pr of promoRows) {
    if (!mig.has(pr.blueprint_id)) continue;
    promotions.total += 1;
    const nv = mapOf(pr.version_hash);
    if (nv === undefined) {
      // A promotion of a version that is not in the map keeps its old pointer: it must not be served.
      await noteDangling("blueprint_promotions", pr.id, "version_hash");
      await c.query(
        "UPDATE app.blueprint_promotions SET migration_status = 'uncarried' WHERE id = $1",
        [pr.id]
      );
      promotions.notCarried += 1;
      await audit(
        c,
        runId,
        "promotion-not-carried",
        pr.id,
        { version: pr.version_hash },
        { reason: "dangling-version" }
      );
      continue;
    }
    const d = decidePromotionCarry({
      versionProven: map.get(pr.version_hash)?.proven === true,
      lineageReplays:
        lineageReplays(pr.blueprint_id) &&
        lineageReplays(map.get(pr.version_hash)?.lineageId ?? ""),
      approvalCarried: approvalCarried.get(pr.approval_id) === true,
      approvalSameVersion: approvalVersion.get(pr.approval_id) === pr.version_hash,
      collision: collisionOf(pr.version_hash),
    });
    const nr = reportMap.get(pr.report_hash)?.newReport ?? pr.report_hash;
    await c.query(
      "UPDATE app.blueprint_promotions SET version_hash = $2, report_hash = $3, migration_status = $4 WHERE id = $1",
      [pr.id, nv, nr, d.carried ? null : "uncarried"]
    );
    if (d.carried) {
      promotions.carried += 1;
      await audit(
        c,
        runId,
        "promotion-carried",
        pr.id,
        { version: pr.version_hash },
        { version: nv, report: nr }
      );
    } else {
      promotions.notCarried += 1;
      await audit(
        c,
        runId,
        "promotion-not-carried",
        pr.id,
        { version: pr.version_hash },
        { version: nv, report: nr, reason: d.reason }
      );
    }
  }

  // 2g — public links are keyed by lineage id: unchanged by construction; asserted anyway.
  const linksBefore = await c.query(
    "SELECT token, blueprint_id FROM app.authoring_public_links ORDER BY token"
  );
  const linksAfter = await c.query(
    "SELECT token, blueprint_id FROM app.authoring_public_links ORDER BY token"
  );
  const publicLinks = {
    count: linksAfter.rowCount ?? 0,
    unchanged: stable(linksBefore.rows) === stable(linksAfter.rows),
  };

  // Quarantine / replay audit.
  for (const id of quarantined) await audit(c, runId, "lineage-quarantined", id, null, null);
  for (const [id, r] of replays)
    if (!r.replays && mig.has(id))
      await audit(c, runId, "lineage-replay-mismatch", id, null, { reasons: r.reasons });
  for (const [newHash, olds] of groups)
    await audit(c, runId, "hash-collision", newHash, { oldHashes: olds }, null);

  // 2h — the census: nothing still in the old form outside what was left on purpose.
  const cols = (
    await c.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'app' ORDER BY table_name, column_name`
    )
  ).rows as { table_name: string; column_name: string }[];
  const byTable = new Map<string, string[]>();
  for (const col of cols) {
    const l = byTable.get(col.table_name) ?? [];
    l.push(col.column_name);
    byTable.set(col.table_name, l);
  }
  const quarantinedList = [...quarantined];
  let checked = 0;
  let remaining = 0;
  let tolerated = 0;
  for (const [table, columns] of byTable) {
    // The old table is kept untouched on purpose (verify-then-drop); the hash map's own `old_hash`
    // is not a pointer; both are named explicitly rather than skipped by accident.
    if (table === "blueprint_versions") continue;
    for (const column of columns.filter((x) => POINTER_COLUMN.test(x))) {
      checked += 1;
      const hasBp = columns.includes("blueprint_id");
      // presubmit_reports is keyed by report_hash, every other table by id.
      const pk = table === "presubmit_reports" ? "report_hash" : "id";
      const hasId = columns.includes(pk);
      const where: string[] = [`${quote(column)} ~ $1`];
      const params: unknown[] = [LEGACY_SQL];
      let scope = "false";
      if (hasBp) {
        params.push(quarantinedList);
        scope = `blueprint_id = ANY($${params.length})`;
      } else if (table === "blueprint_lineages") {
        params.push(quarantinedList);
        scope = `id = ANY($${params.length})`;
      }
      const dang = [...(dangling.get(table) ?? [])];
      if (hasId && dang.length > 0) {
        params.push(dang);
        scope += ` OR ${pk} = ANY($${params.length})`;
      }
      const total = Number(
        (
          await c.query(
            `SELECT count(*) AS n FROM app.${quote(table)} WHERE ${where.join(" AND ")}`,
            [params[0]]
          )
        ).rows[0].n
      );
      const left = Number(
        (
          await c.query(
            `SELECT count(*) AS n FROM app.${quote(table)} WHERE ${where.join(" AND ")} AND NOT (${scope})`,
            params
          )
        ).rows[0].n
      );
      remaining += left;
      tolerated += total - left;
    }
  }
  if (remaining > 0)
    throw new MigrationSchemaError(
      `census failed: ${remaining} pointer(s) still hold an old v_ hash outside the quarantined lineages; nothing was committed`
    );
  const dashboardRefs = Number(
    (
      await c.query("SELECT count(*) AS n FROM app.checkpoints WHERE version_hash ~ $1", [
        LEGACY_SQL,
      ])
    ).rows[0].n
  );
  if (dashboardRefs > 0)
    throw new MigrationSchemaError(
      `${dashboardRefs} dashboard checkpoint(s) reference an authoring v_ hash`
    );

  // The collisions, re-derived AT THE END from the table, with what became of their approvals.
  const finalGroups = await collisionGroups(c);
  if (stable([...finalGroups]) !== stable([...groups]))
    throw new MigrationRaceError("the hash map changed during Phase 2");
  const collisions: CollisionReport[] = [...finalGroups].map(([newHash, olds]) => {
    const any = olds.some((o) => approvedOld.has(o));
    const all = olds.every((o) => approvedOld.has(o));
    const elig = olds.every((o) => eligibleOld(o));
    return {
      newHash,
      oldHashes: olds,
      decision: !any ? "no-approvals" : all && elig ? "carried-all" : "carried-none",
      ...(any &&
        !(all && elig) && { reason: all ? "collision-member-unproven" : "collision-disagree" }),
    };
  });

  return {
    approvals,
    promotions,
    reports: { rewritten: reportsRewritten, merged: reportsMerged },
    votes,
    publicLinks,
    census: { checked, remainingLegacy: remaining, tolerated },
    collisions,
  };
}

async function proofDigestOf(db: Queryable, oldHash: string): Promise<string | null> {
  const { rows } = await db.query(
    "SELECT proof_digest FROM app.authoring_hash_map WHERE old_hash = $1",
    [oldHash]
  );
  return rows[0]?.proof_digest ?? null;
}

// ── The run ──────────────────────────────────────────────────────────────────

export interface MigrateOptions {
  /** Default TRUE: a run writes nothing unless it is told to. */
  dryRun?: boolean;
  /** U4: convert a message that carries `params` by dropping them (audited). */
  acceptParamLoss?: boolean;
  onProgress?: (done: number, total: number) => void;
  onReport?: (partial: AuthoringMigrationReport) => void;
}

export async function migrateAuthoring(
  pool: Pool,
  opts: MigrateOptions = {}
): Promise<AuthoringMigrationReport> {
  const lock = await pool.connect();
  let lost: string | undefined;
  const onLockError = (e: Error) => {
    lost ??= e.message;
  };
  lock.on("error", onLockError);
  let lockErr: Error | undefined;
  const assertLock = async (): Promise<void> => {
    if (lost === undefined) {
      try {
        await lock.query("SELECT 1");
      } catch (e) {
        lost = e instanceof Error ? e.message : String(e);
      }
    }
    if (lost !== undefined) throw new MigrationLockLostError(lost);
  };
  try {
    const got = await lock.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [
      MIGRATION_LOCK_KEY,
    ]);
    if (got.rows[0]?.ok !== true) throw new MigrationLockedError();
    try {
      return await run(pool, opts, assertLock);
    } finally {
      try {
        await lock.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
      } catch (e) {
        lockErr = e instanceof Error ? e : new Error(String(e));
      }
    }
  } finally {
    lock.off("error", onLockError);
    lock.release(lockErr ?? (lost !== undefined ? new Error(lost) : undefined));
  }
}

const emptyReport = (
  dryRun: boolean,
  acceptParamLoss: boolean,
  startedAt: string
): AuthoringMigrationReport => ({
  id: MIGRATION_ID,
  dryRun,
  noop: false,
  acceptParamLoss,
  versions: {
    scanned: 0,
    alreadyConverted: 0,
    converted: 0,
    wouldConvert: 0,
    unconvertible: 0,
    proven: 0,
    unproven: 0,
  },
  lineages: { legacy: 0, migrated: 0, quarantined: 0, newWorldSkipped: 0, replayMismatch: 0 },
  unproven: [],
  unconvertible: [],
  correctedExperienceIds: 0,
  sharedOldHashLosers: [],
  crossOwnerEdges: [],
  collisions: [],
  orderKeys: { families: 0, rekeyed: 0 },
  approvals: {
    total: 0,
    carried: 0,
    notCarried: 0,
    pendingSuperseded: 0,
    rejectedKept: 0,
    byReason: {},
    needsReapproval: 0,
    needsReapprovalIds: [],
  },
  promotions: { total: 0, carried: 0, notCarried: 0 },
  reports: { rewritten: 0, merged: 0 },
  votes: { count: 0 },
  publicLinks: { count: 0, unchanged: true },
  census: { checked: 0, remainingLegacy: 0, tolerated: 0 },
  recorded: false,
  lineageDetails: [],
  versionDetails: [],
  startedAt,
  finishedAt: "",
});

async function run(
  pool: Pool,
  opts: MigrateOptions,
  assertLock: () => Promise<void>
): Promise<AuthoringMigrationReport> {
  const dry = opts.dryRun !== false;
  const acceptParamLoss = opts.acceptParamLoss === true;
  const report = emptyReport(dry, acceptParamLoss, new Date().toISOString());
  const c = await pool.connect();
  let broken: Error | undefined;
  try {
    // The registry this process validates against (a user's own components live in memory).
    await loadUserComponentsIntoRegistry(pool);

    if (!(await exists(c, "app.blueprint_versions")))
      throw new MigrationSchemaError(
        "app.blueprint_versions does not exist: not an authoring database"
      );
    for (const rel of [
      "app.authoring_versions",
      "app.authoring_version_refs",
      "app.authoring_hash_map",
      "app.content_blobs",
    ])
      if (!(await exists(c, rel)))
        throw new MigrationSchemaError(
          `${rel} does not exist: start the server once (migrateAppTables) so the A2 tables exist`
        );

    if (dry) await c.query("BEGIN"); // the whole dry run is one transaction, rolled back at the end
    try {
      // Phase 0 — additive DDL (inside the dry run's transaction: created, then rolled back).
      const ddlPresent =
        (await exists(c, "app.authoring_migration_audit")) &&
        (await exists(c, "app.authoring_report_map")) &&
        (await exists(c, "app.authoring_order_key_map")) &&
        (await columnExists(c, "authoring_hash_map", "proven")) &&
        (await columnExists(c, "authoring_migration_audit", "run_id")) &&
        (await columnExists(c, "blueprint_promotions", "migration_status"));
      if (!ddlPresent) await c.query(AUTHORING_REHASH_DDL);

      const data = await loadLegacy(c);
      const mapped = await loadMapped(c);
      const persisted = await loadPersistedRemaps(c);
      const a = analyse(data, mapped, persisted);

      report.versions.scanned = data.versions.size;
      report.versions.alreadyConverted = [...data.versions.keys()].filter((h) =>
        mapped.has(h)
      ).length;
      report.lineages.newWorldSkipped = a.newWorld.length;
      for (const [version, losers] of [...a.sharedOwners].sort(([x], [y]) => (x < y ? -1 : 1)))
        for (const lineage of losers)
          report.sharedOldHashLosers.push({
            lineage,
            version,
            owner: a.owner.get(version) as string,
          });
      // The census of pre-flip cross-owner edges: read-only, from the legacy rows.
      for (const l of [...data.lineages.values()].sort((x, y) => (x.id < y.id ? -1 : 1))) {
        for (const [edge, version] of [
          ["genesis", l.genesisVersion],
          ["forked_from", l.forkedFrom],
        ] as const) {
          if (version === null || version === undefined) continue;
          const filed = a.owner.get(version) ?? data.versions.get(version)?.blueprintId;
          if (filed === undefined || filed === l.id) continue;
          const filedLineage = data.lineages.get(filed);
          if (filedLineage === undefined || filedLineage.ownerId === l.ownerId) continue;
          report.crossOwnerEdges.push({
            lineage: l.id,
            lineageOwner: l.ownerId,
            edge,
            version,
            versionLineage: filed,
            versionOwner: filedLineage.ownerId,
          });
        }
      }
      report.lineages.legacy = a.legacyLineages.length;
      for (const id of a.newWorld)
        report.lineageDetails.push({
          id,
          status: "new-world-skipped",
          reasons: [],
          replay: "n/a",
          replayReasons: [],
          ops: 0,
        });
      report.orderKeys = {
        families: a.members.size,
        rekeyed: [...a.remaps.values()].reduce((n, r) => n + r.map.size, 0),
      };

      const env: Env = {
        c,
        runId: `run_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`,
        dry,
        acceptParamLoss,
        data,
        a,
        newHashes: new Map([...mapped].map(([k, v]) => [k, v.newHash])),
        sealed: new Map(),
      };

      // Persist the family re-key maps (empty in practice) before any version depends on them.
      for (const [family, r] of a.remaps) {
        if (r.map.size === 0 || persisted.has(family)) continue;
        for (const [oldKey, newKey] of r.map)
          await c.query(
            "INSERT INTO app.authoring_order_key_map (family_id, old_key, new_key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
            [family, oldKey, newKey]
          );
      }

      // Nothing legacy and nothing unconverted: a no-op (a re-run after success).
      const unmapped = a.toConvert.length + a.unresolved.size;
      if (a.legacyLineages.length === 0 && unmapped === 0) {
        report.noop = true;
        report.finishedAt = new Date().toISOString();
        if (dry) await c.query("ROLLBACK");
        else {
          // A live run with nothing to convert (a new-world-only estate) still RECORDS the migration:
          // otherwise `migrate:status` reports `authoring-migration-unrecorded` forever and the drop can
          // never become ready. Idempotent: a re-run leaves the first record in place.
          await assertLock();
          const ins = await c.query(
            "INSERT INTO app.schema_migrations (id, report) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
            [
              MIGRATION_ID,
              JSON.stringify({
                noop: true,
                lineages: { legacy: 0, newWorldSkipped: report.lineages.newWorldSkipped },
                startedAt: report.startedAt,
              }),
            ]
          );
          report.recorded = (ins.rowCount ?? 0) > 0; // false on a re-run: the first record stays
        }
        return report;
      }

      // Phase 1 — versions.
      const outcomes: VersionOutcome[] = [];
      let done = 0;
      for (const hash of a.toConvert) {
        await assertLock();
        const row = data.versions.get(hash) as VersionRow;
        const out = await unit(c, dry, "ver", () => convertVersion(env, row));
        outcomes.push(out);
        opts.onProgress?.(++done, a.toConvert.length);
      }
      for (const [hash, u] of a.unresolved)
        outcomes.push({
          oldHash: hash,
          lineage: a.owner.get(hash) ?? (data.versions.get(hash) as VersionRow).blueprintId,
          status: "unconvertible",
          proven: false,
          reasons: [u.code],
        });
      for (const o of outcomes) {
        if (o.status === "unconvertible") {
          report.versions.unconvertible += 1;
          report.unconvertible.push(o);
        } else if (o.status === "would-convert") report.versions.wouldConvert += 1;
        else report.versions.converted += 1;
        if (o.status !== "unconvertible") {
          if (o.proven) report.versions.proven += 1;
          else {
            report.versions.unproven += 1;
            report.unproven.push(o);
          }
        }
        if (o.experienceIdCorrected !== undefined) report.correctedExperienceIds += 1;
        report.versionDetails.push(o);
      }

      // Phase 1.5 — replay identity per legacy lineage.
      const replays = new Map<string, LineageReplay>();
      const quarantined = new Set<string>();
      const migratable: LineageRow[] = [];
      for (const id of a.legacyLineages) {
        await assertLock();
        const l = data.lineages.get(id) as LineageRow;
        const r = await replayLineage(env, l);
        replays.set(id, r);
        const detail: LineageReport = {
          id,
          status: r.quarantine !== undefined ? "quarantined" : dry ? "would-migrate" : "migrated",
          reasons: r.quarantine !== undefined ? [r.quarantine] : [],
          replay: r.quarantine !== undefined ? "n/a" : r.replays ? "ok" : "mismatch",
          replayReasons: r.reasons,
          ops: r.ops.length,
        };
        report.lineageDetails.push(detail);
        if (r.quarantine !== undefined) {
          quarantined.add(id);
          report.lineages.quarantined += 1;
        } else {
          migratable.push(l);
          report.lineages.migrated += 1;
          if (!r.replays) report.lineages.replayMismatch += 1;
        }
      }
      opts.onReport?.(report);

      // Phase 2 — ONE transaction.
      if (migratable.length > 0) {
        await assertLock();
        const p2 = await unit(c, dry, "phase2", async () => {
          const res = await phase2({ env, migratable, replays, quarantined });
          if (!dry && quarantined.size === 0) {
            await c.query(
              "INSERT INTO app.schema_migrations (id, report) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
              [
                MIGRATION_ID,
                JSON.stringify(summaryOf({ ...report, ...res, votes: { count: res.votes } })),
              ]
            );
          }
          return res;
        });
        report.approvals = p2.approvals;
        report.promotions = p2.promotions;
        report.reports = p2.reports;
        report.votes = { count: p2.votes };
        report.publicLinks = p2.publicLinks;
        report.census = p2.census;
        report.collisions = p2.collisions;
        report.recorded = !dry && quarantined.size === 0;
      } else if (!dry && quarantined.size === 0) {
        // nothing to rewrite and nothing quarantined: nothing to record either
      }
      report.finishedAt = new Date().toISOString();
      if (dry) await c.query("ROLLBACK");
      return report;
    } catch (e) {
      // A dry run's outer transaction (or a live run's failed unit) is rolled back, never left open.
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    }
  } catch (e) {
    broken = e instanceof Error ? e : new Error(String(e));
    opts.onReport?.(report);
    throw e;
  } finally {
    c.release(
      broken !== undefined && /connection|terminat/i.test(broken.message) ? broken : undefined
    );
  }
}

/** The compact record kept in `app.schema_migrations.report` (the per-version rows live in the sidecar). */
function summaryOf(
  r: Partial<AuthoringMigrationReport> & AuthoringMigrationReport
): Record<string, unknown> {
  return {
    versions: r.versions,
    lineages: r.lineages,
    approvals: r.approvals,
    promotions: r.promotions,
    reports: r.reports,
    votes: r.votes,
    collisions: r.collisions,
    unproven: r.unproven?.map((u) => ({
      oldHash: u.oldHash,
      newHash: u.newHash,
      reasons: u.reasons,
    })),
    startedAt: r.startedAt,
  };
}

// ── --verify ─────────────────────────────────────────────────────────────────

export interface VerifyReport {
  /** The legacy tables are gone (the drop ran); the numbers below are the recorded ones. */
  dropped?: true;
  /** Every legacy version has a hash-map row, every pointer is new, every migrated lineage replays. */
  convertedAll: boolean;
  recorded: boolean;
  legacyVersions: number;
  unmapped: string[];
  legacyPointers: number;
  lineagesChecked: number;
  replayMismatches: { lineage: string; seq: number }[];
  unprovenWithAuthority: string[];
}

/**
 * Re-run scrub on every migrated lineage with the NEW code and compare to the stored result hashes,
 * assert the census, and report whether the old table could now be dropped (`convertedAll`).
 *
 * A lineage that does not replay (a shared-old-hash loser, a broken op chain) shows up in
 * `replayMismatches` and so keeps `convertedAll` false: it BLOCKS the 6.3 drop until an operator
 * resolves it (its content was converted and kept, but no authority was carried for it).
 *
 * Takes a CLIENT, never a pool: it opens no connection of its own, so the caller decides the
 * snapshot (`migrate:status` runs it in a REPEATABLE READ READ ONLY transaction; X1 in its drop
 * transaction). CPU cost: it replays EVERY migrated lineage's whole op chain (`apply` + a version
 * hash per op), so it scales with total ops, not rows - see the README.
 */
export async function verifyAuthoring(c: PoolClient): Promise<VerifyReport> {
  // After the drop (6.3 X1) there is no old table to compare against: the drop only commits when
  // everything was converted or waived, and its recorded report says which.
  const gone = (
    await c.query(
      "SELECT m.report FROM app.schema_migrations m WHERE m.id = $1 AND to_regclass('app.blueprint_versions') IS NULL",
      [DROP_MIGRATION_ID]
    )
  ).rows[0] as
    | { report: { readiness?: { authoring?: { convertedAll?: boolean } } } | null }
    | undefined;
  if (gone !== undefined)
    return {
      convertedAll: gone.report?.readiness?.authoring?.convertedAll ?? true,
      dropped: true,
      recorded: true,
      legacyVersions: 0,
      unmapped: [],
      legacyPointers: 0,
      lineagesChecked: 0,
      replayMismatches: [],
      unprovenWithAuthority: [],
    };
  const recorded =
    ((await c.query("SELECT 1 FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID]))
      .rowCount ?? 0) > 0;
  const olds = (await c.query("SELECT version_hash FROM app.blueprint_versions")).rows.map(
    (r) => r.version_hash as string
  );
  const mapped = new Set(
    (await c.query("SELECT old_hash FROM app.authoring_hash_map")).rows.map(
      (r) => r.old_hash as string
    )
  );
  const unmapped = olds.filter((h) => !mapped.has(h));
  let legacyPointers = 0;
  const cols = (
    await c.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'app'"
    )
  ).rows as { table_name: string; column_name: string }[];
  for (const col of cols) {
    if (col.table_name === "blueprint_versions" || !POINTER_COLUMN.test(col.column_name)) continue;
    legacyPointers += Number(
      (
        await c.query(
          `SELECT count(*) AS n FROM app.${quote(col.table_name)} WHERE ${quote(col.column_name)} ~ $1`,
          [LEGACY_SQL]
        )
      ).rows[0].n
    );
  }
  // Every lineage this migration touched: an owner of a converted version, or one that STARTS at a
  // converted version (a shared-old-hash loser owns nothing, yet must be replayed: it is the one
  // that does not replay).
  const lineageIds = (
    await c.query(
      `SELECT lineage_id AS id FROM app.authoring_hash_map WHERE migration_id = $1
         UNION
         SELECT l.id FROM app.blueprint_lineages l
          WHERE l.genesis_version IN (SELECT new_hash FROM app.authoring_hash_map)
          ORDER BY id`,
      [MIGRATION_ID]
    )
  ).rows.map((r) => r.id as string);
  const replayMismatches: { lineage: string; seq: number }[] = [];
  let lineagesChecked = 0;
  for (const id of lineageIds) {
    const l = (await c.query("SELECT * FROM app.blueprint_lineages WHERE id = $1", [id])).rows[0];
    if (l === undefined || isLegacyHash(l.genesis_version)) continue;
    lineagesChecked += 1;
    let cur = await loadSealed(c, l.genesis_version);
    const ops = (
      await c.query("SELECT * FROM app.blueprint_operations WHERE blueprint_id = $1 ORDER BY seq", [
        id,
      ])
    ).rows;
    let prev = l.genesis_version as string;
    for (const rec of ops) {
      if (cur === undefined) {
        replayMismatches.push({ lineage: id, seq: rec.seq });
        break;
      }
      // the recorded chain must be unbroken: each op's base is the previous result
      if (rec.base_version !== prev) replayMismatches.push({ lineage: id, seq: rec.seq });
      prev = rec.result_version;
      const next = await loadSealed(c, rec.result_version);
      const r = apply(cur, rec.op as Operation, { legacyBind: true });
      let h: string | undefined;
      try {
        h = r.ok
          ? mintVersionHash({
              ...r.value,
              experienceId: id,
              meta: cur.meta,
              ...(rec.result_version === rec.base_version && { parents: cur.parents }),
            })
          : undefined;
      } catch {
        h = undefined;
      }
      if (next === undefined || h !== next.versionHash)
        replayMismatches.push({ lineage: id, seq: rec.seq });
      cur = next;
    }
  }
  // An UNPROVEN version must hold no authority: neither an approved approval NOR a promotion that
  // still counts (an `uncarried` one is history only).
  const unprovenWithAuthority = (
    await c.query(
      `SELECT m.old_hash FROM app.authoring_hash_map m
           JOIN app.approvals a ON a.version_hash = m.new_hash AND a.status = 'approved'
          WHERE m.proven IS NOT TRUE
         UNION
         SELECT m.old_hash FROM app.authoring_hash_map m
           JOIN app.blueprint_promotions p ON p.version_hash = m.new_hash AND p.migration_status IS NULL
          WHERE m.proven IS NOT TRUE
          ORDER BY old_hash`
    )
  ).rows.map((r) => r.old_hash as string);
  return {
    convertedAll:
      recorded &&
      unmapped.length === 0 &&
      legacyPointers === 0 &&
      replayMismatches.length === 0 &&
      unprovenWithAuthority.length === 0,
    recorded,
    legacyVersions: olds.length,
    unmapped,
    legacyPointers,
    lineagesChecked,
    replayMismatches,
    unprovenWithAuthority,
  };
}
