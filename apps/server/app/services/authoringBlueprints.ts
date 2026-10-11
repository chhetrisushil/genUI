import {
  type ContainerNode,
  type Experience,
  type Finding,
  Operation as OperationSchema,
  genesis,
  mergeExperiences,
  walk,
} from "@loom-ui/core";
import type { Operation } from "@loom-ui/core";
import { mintVersionHash, seal } from "@loom-ui/core/log";
import type { LoomApp } from "@loom/app";
import { synthesizeIntent } from "../authoring/intent";
import { UserFacingError } from "../errors";
import {
  type ApplyAuthoringInput,
  ApplyAuthoringOperationFlow,
  type ApplyAuthoringOutput,
  reduceAuthoringOp,
} from "../flows/apply-authoring-operation/flow";
import type { AuthoringVersionSummary } from "../store/authoringVersions";
import type { LineageRecord, OperationRecord } from "../store/blueprintLineage";
import { newId } from "../store/db";
import { type AuthoringStore, PgAuthoringStore, STALE_HEAD_MESSAGE } from "./authoringStore";

// ── The authoring VCS service over loom-ui Experiences (slice 6.2 / A2) ──────
// Built BESIDE `services/blueprints.ts` and not routed to (the flip is A4b). Fork, history scrub,
// rebase and merge are expressions of ONE substrate: a content-addressed version store plus an
// append-only operation log whose replay is a pure fold (`apply`). Every function here is logic
// over an `AuthoringStore`; every write is ONE `store.land` (versions + operations + head move
// commit together).
//
// THE FORK FIX (U5). loom-ui's `apply` keeps `experienceId`, so a fork's first edit would be a
// version stamped with the PARENT's id — filed under the parent, and a scrub of the child would
// disagree with its stored hashes. Every version this service produces is stamped
// `experienceId = lineage.id` before it is sealed, and scrub applies the same override.

export type { LineageRecord, OperationRecord } from "../store/blueprintLineage";

/** Reduces one operation (the real one starts the durable flow, so the log holds the run). */
export type Reducer = (input: ApplyAuthoringInput) => Promise<ApplyAuthoringOutput>;

export interface AuthoringDeps {
  store: AuthoringStore;
  reduce: Reducer;
  /** ISO timestamp for `meta.createdAt` (default: the wall clock). */
  now?: () => string;
  /** Id minting (default: `newId`). */
  newId?: (prefix: string) => string;
}

export interface BlueprintView {
  lineage: LineageRecord;
  head: Experience;
}

export interface ApplyResult {
  ok: boolean;
  error?: string;
  finding?: Finding;
  versionHash?: string;
  head?: Experience;
  op?: OperationRecord;
}

export interface RefineResult {
  ok: boolean;
  error?: string;
  summary?: string;
  versionHash?: string;
  head?: Experience;
  opCount?: number;
}

export interface ScrubResult {
  atSeq: number;
  reconstructed: Experience;
  /** True when the deterministic replay reproduced the stored version hashes exactly — the
   * zero-model-invocation invariant that makes scrub trustworthy. */
  matchesStored: boolean;
  storedVersion: string;
}

export interface RebaseResult {
  ok: boolean;
  error?: string;
  conflictOpSeq?: number;
  blueprintId?: string;
  headVersion?: string;
}

export type MergeConflicts = ReturnType<typeof mergeExperiences>["conflicts"];

export interface MergeResult {
  ok: boolean;
  conflicts: MergeConflicts;
  blueprintId?: string;
  versionHash?: string;
  /** Ours-biased partial merge (unsealed), always returned so a resolver has a starting point. */
  partial?: Experience;
}

export interface GraphView {
  lineage: LineageRecord;
  versions: AuthoringVersionSummary[];
  operations: OperationRecord[];
  head: Experience;
  /** Node count, so the client can label the tree without loading it. */
  nodeCount: number;
}

/** The salt order keys are minted with: the author (loom-ui U4: two authors never collide). */
export const orderSaltFor = (authorId: string): { salt: string } => ({ salt: authorId });

const unstorable = (e: unknown): UserFacingError =>
  new UserFacingError(
    `the operation produced an artifact that cannot be stored: ${e instanceof Error ? e.message : String(e)}`,
    422
  );

/** The Experience with no content: one empty root a fork's or merge's no-ancestor base is built on. */
function rootOnly(exp: Experience): Experience {
  const { handleClasses, toolClasses, projectionClasses, ...rest } = exp;
  void handleClasses;
  void toolClasses;
  void projectionClasses;
  return {
    ...rest,
    versionHash: "",
    parents: [],
    root: exp.root.kind === "container" ? { ...exp.root, children: [] } : exp.root,
    providers: {},
  };
}

export function createAuthoringService(deps: AuthoringDeps) {
  const { store, reduce } = deps;
  const now = deps.now ?? (() => new Date().toISOString());
  const mint = deps.newId ?? newId;

  const metaFor = (author: string, sourceKind: string): Experience["meta"] => ({
    author,
    createdAt: now(),
    sourceKind,
  });

  /** Stamp `lineageId` (U5) and meta, then seal. A seal failure is a refusal, never a throw. */
  function sealFor(
    exp: Experience,
    lineageId: string,
    author: string,
    sourceKind: string
  ): Experience {
    try {
      return seal({ ...exp, experienceId: lineageId, meta: metaFor(author, sourceKind) });
    } catch (e) {
      throw unstorable(e);
    }
  }

  /** Every QuickJS script a provider names must already be in the content store. */
  async function assertScripts(exp: Experience): Promise<void> {
    for (const spec of Object.values(exp.providers)) {
      if (spec.reshaping.engine !== "QuickJS") continue;
      if (!(await store.hasBlob(spec.reshaping.scriptRef)))
        throw new UserFacingError(
          `provider script ${spec.reshaping.scriptRef} is not in the content store`,
          422
        );
    }
  }

  async function loadHead(blueprintId: string): Promise<BlueprintView> {
    const lineage = await store.getLineage(blueprintId);
    if (!lineage) throw new UserFacingError(`blueprint "${blueprintId}" not found`, 404);
    const head = await store.getVersion(lineage.headVersion);
    if (!head) throw new UserFacingError("blueprint head version missing", 500);
    return { lineage, head };
  }

  /** Create a new blueprint lineage with an empty (or the supplied) genesis version. */
  async function createBlueprint(input: {
    ownerId: string;
    title: string;
    sourceKind?: string;
    root?: ContainerNode;
  }): Promise<BlueprintView> {
    const id = mint("bp");
    const sourceKind = input.sourceKind ?? "prompt";
    let g: Experience;
    try {
      g = seal(
        genesis({
          experienceId: id,
          intent: synthesizeIntent(input.title),
          meta: metaFor(input.ownerId, sourceKind),
          ...(input.root !== undefined && { root: input.root }),
        })
      );
    } catch (e) {
      throw unstorable(e);
    }
    await assertScripts(g);
    const { lineage } = await store.land({
      newLineage: {
        id,
        title: input.title,
        ownerId: input.ownerId,
        genesisVersion: g.versionHash,
        sourceKind,
      },
      lineageId: id,
      steps: [{ experience: g }],
    });
    return { lineage, head: g };
  }

  /**
   * Apply one authoring operation, advancing the lineage head to a new version. `expectedHead`
   * is loom-ui's `applyAt` precondition (a stale base is a 409); a racing writer that lands
   * first fails the head compare-and-set in the same way. Never grants `allowDeclassify`.
   */
  async function applyOp(input: {
    blueprintId: string;
    op: unknown;
    author: string;
    expectedHead?: string;
  }): Promise<ApplyResult> {
    const parsedOp = OperationSchema.safeParse(input.op);
    if (!parsedOp.success)
      return {
        ok: false,
        error: `invalid operation: ${parsedOp.error.issues.map((i) => i.message).join("; ")}`,
      };
    const op: Operation = parsedOp.data;
    const { lineage, head } = await loadHead(input.blueprintId);
    const out = await reduce({
      base: head,
      op,
      ...(input.expectedHead !== undefined && { baseVersion: input.expectedHead }),
    });
    if (!out.ok) {
      if (out.finding.code === "stale-base-version")
        throw new UserFacingError(STALE_HEAD_MESSAGE, 409);
      return { ok: false, error: out.finding.message, finding: out.finding };
    }
    const sourceKind = op.type === "prompt" ? "prompt" : lineage.sourceKind;
    const next = sealFor(out.experience, lineage.id, input.author, sourceKind);
    await assertScripts(next);
    const { ops } = await store.land({
      lineageId: lineage.id,
      expectHead: lineage.headVersion,
      steps: [
        { experience: next, op: { baseVersion: head.versionHash, op, author: input.author } },
      ],
      head: next.versionHash,
    });
    return { ok: true, versionHash: next.versionHash, head: next, op: ops[0] as OperationRecord };
  }

  /**
   * Land a conversational refinement (§3.4) as ONE `prompt` operation carrying the instruction
   * and its already-materialised primitives. The model call and the deterministic materialiser
   * are the refine FLOW's (ported in A4b); landing is a pure fold, so scrub replays the
   * primitives with zero model calls.
   */
  async function landRefinement(input: {
    blueprintId: string;
    instruction: string;
    materialized: Operation[];
    summary?: string;
    author: string;
    expectedHead?: string;
  }): Promise<RefineResult> {
    const res = await applyOp({
      blueprintId: input.blueprintId,
      op: { type: "prompt", text: input.instruction, materialized: input.materialized },
      author: input.author,
      ...(input.expectedHead !== undefined && { expectedHead: input.expectedHead }),
    });
    if (!res.ok) return { ok: false, ...(res.error !== undefined && { error: res.error }) };
    return {
      ok: true,
      ...(input.summary !== undefined && { summary: input.summary }),
      ...(res.versionHash !== undefined && { versionHash: res.versionHash }),
      ...(res.head !== undefined && { head: res.head }),
      opCount: input.materialized.length,
    };
  }

  /**
   * Fork a lineage at a replay barrier (a version — defaults to head). The child records the
   * barrier as its genesis and provenance; versions are immutable and shared, so nothing is
   * copied. The barrier must be part of the PARENT's history (its own version or an ancestor):
   * a fork is not a way to read another lineage's content by hash.
   */
  async function forkBlueprint(input: {
    blueprintId: string;
    ownerId: string;
    atVersion?: string;
    title?: string;
  }): Promise<BlueprintView> {
    const parent = await store.getLineage(input.blueprintId);
    if (!parent) throw new UserFacingError(`blueprint "${input.blueprintId}" not found`, 404);
    const barrier = input.atVersion ?? parent.headVersion;
    const at = await store.getVersion(barrier);
    const inHistory =
      at !== undefined &&
      (at.experienceId === parent.id || (await store.ancestry(parent.headVersion)).has(barrier));
    if (at === undefined || !inHistory)
      throw new UserFacingError(`fork barrier version "${barrier}" not found`, 404);
    const id = mint("bp");
    const { lineage } = await store.land({
      newLineage: {
        id,
        title: input.title ?? `${parent.title} (fork)`,
        ownerId: input.ownerId,
        genesisVersion: barrier,
        sourceKind: parent.sourceKind,
        forkedFrom: barrier,
      },
      lineageId: id,
      steps: [],
    });
    return { lineage, head: at };
  }

  /**
   * History scrub: replay the operation log up to a barrier seq and reconstruct the blueprint
   * deterministically — ZERO model invocations. Each step is re-derived through the same pure
   * reducer the writes used (`legacyBind`: recorded history may bind an undeclared handle),
   * stamped with the lineage's id (the fork fix), re-minted, and compared to the stored hash
   * (`matchesStored`). The running hash is advanced to the STORED one so the next step's
   * `parents` name the right ancestor.
   */
  async function scrubBlueprint(input: {
    blueprintId: string;
    uptoSeq?: number;
  }): Promise<ScrubResult> {
    const lineage = await store.getLineage(input.blueprintId);
    if (!lineage) throw new UserFacingError(`blueprint "${input.blueprintId}" not found`, 404);
    const g = await store.getVersion(lineage.genesisVersion);
    if (!g) throw new UserFacingError("genesis version missing", 500);
    const ops = await store.listOperations(input.blueprintId, input.uptoSeq);
    let cur = g;
    let matchesStored = true;
    for (const rec of ops) {
      const out = reduceAuthoringOp({ base: cur, op: rec.op, legacyBind: true });
      if (!out.ok)
        throw new UserFacingError(
          `scrub failed replaying op seq ${rec.seq}: ${out.finding.message}`,
          500
        );
      const reduced: Experience = { ...out.experience, experienceId: lineage.id, meta: cur.meta };
      let reHash: string | undefined;
      try {
        reHash = mintVersionHash(reduced);
      } catch {
        reHash = undefined;
      }
      if (reHash !== rec.resultVersion) matchesStored = false;
      cur = { ...reduced, versionHash: rec.resultVersion };
    }
    return {
      atSeq: ops.length > 0 ? (ops[ops.length - 1] as OperationRecord).seq : -1,
      reconstructed: cur,
      matchesStored,
      storedVersion: cur.versionHash,
    };
  }

  /**
   * Rebase: replay a lineage's operation log onto a new base version, producing a NEW lineage
   * (non-destructive — the original stays for forensics). `prompt` ops replay their materialised
   * primitives. Approval never transfers: every rebased version re-enters presubmit. A replay
   * failure is the classic rebase conflict: it is returned and NOTHING lands (no half lineage).
   */
  async function rebaseBlueprint(input: {
    blueprintId: string;
    ontoVersion: string;
    ownerId: string;
    author: string;
    title?: string;
  }): Promise<RebaseResult> {
    const source = await store.getLineage(input.blueprintId);
    if (!source) throw new UserFacingError(`blueprint "${input.blueprintId}" not found`, 404);
    const onto = await store.getVersion(input.ontoVersion);
    if (!onto) throw new UserFacingError(`rebase target "${input.ontoVersion}" not found`, 404);
    const ops = await store.listOperations(input.blueprintId);
    const id = mint("bp");
    const steps: Array<{
      experience: Experience;
      op: { baseVersion: string; op: Operation; author: string };
    }> = [];
    let cur = onto;
    for (const rec of ops) {
      const out = await reduce({ base: cur, op: rec.op, legacyBind: true });
      if (!out.ok) return { ok: false, error: out.finding.message, conflictOpSeq: rec.seq };
      const next = sealFor(out.experience, id, input.author, source.sourceKind);
      await assertScripts(next);
      steps.push({
        experience: next,
        op: { baseVersion: cur.versionHash, op: rec.op, author: input.author },
      });
      cur = next;
    }
    await store.land({
      newLineage: {
        id,
        title: input.title ?? `${source.title} (rebased)`,
        ownerId: input.ownerId,
        genesisVersion: onto.versionHash,
        sourceKind: source.sourceKind,
        forkedFrom: onto.versionHash,
      },
      lineageId: id,
      steps,
      head: cur.versionHash,
    });
    return { ok: true, blueprintId: id, headVersion: cur.versionHash };
  }

  // ── Merge (§6, three-way) ──────────────────────────────────────────────────

  /** The nearest ancestor of `theirs` that `ours` also has — the 3-way merge base. */
  async function mergeBase(ours: string, theirs: string): Promise<Experience | undefined> {
    const oursAnc = await store.ancestry(ours);
    const theirsAnc = await store.ancestry(theirs);
    const queue = [theirs];
    const seen = new Set<string>();
    for (let i = 0; i < queue.length; i++) {
      const h = queue[i] as string;
      if (seen.has(h)) continue;
      seen.add(h);
      if (oursAnc.has(h)) return store.getVersion(h);
      queue.push(...(theirsAnc.get(h) ?? []));
    }
    return undefined;
  }

  /**
   * True merge: a three-way merge (`mergeExperiences`) of two versions over their common
   * ancestor. A clean merge lands a 2-parent version as the genesis of a NEW lineage; conflicts
   * (including a localization KEY conflict) are returned and NOTHING lands. With no common
   * ancestor the base is the empty root, so every real node merges as an addition.
   */
  async function mergeBlueprints(input: {
    ourVersion: string;
    theirVersion: string;
    ownerId: string;
    author: string;
    title?: string;
  }): Promise<MergeResult> {
    const ours = await store.getVersion(input.ourVersion);
    const theirs = await store.getVersion(input.theirVersion);
    if (!ours || !theirs) throw new UserFacingError("merge operands not found", 404);
    const found = await mergeBase(input.ourVersion, input.theirVersion);
    // No ancestor: an empty-root base. Its intent is THEIRS', so only ours counts as having
    // changed it (a merge keeps ours' intent; plan 4.4).
    const base: Experience = found ?? { ...rootOnly(ours), intent: theirs.intent };
    const { experience, conflicts } = mergeExperiences(base, ours, theirs);
    if (conflicts.length > 0) return { ok: false, conflicts, partial: experience };

    const id = mint("bp");
    const merged = sealFor(
      { ...experience, parents: [input.ourVersion, input.theirVersion] },
      id,
      input.author,
      "merge"
    );
    await assertScripts(merged);
    const titleOf = async (e: Experience) => (await store.getLineage(e.experienceId))?.title;
    const title =
      input.title ??
      `${(await titleOf(ours)) ?? "branch"} + ${(await titleOf(theirs)) ?? "branch"} (merge)`;
    await store.land({
      newLineage: {
        id,
        title,
        ownerId: input.ownerId,
        genesisVersion: merged.versionHash,
        sourceKind: "merge",
        forkedFrom: input.ourVersion,
      },
      lineageId: id,
      steps: [{ experience: merged }],
    });
    return {
      ok: true,
      conflicts: [],
      versionHash: merged.versionHash,
      blueprintId: id,
      partial: merged,
    };
  }

  // ── Read model for the authoring client ────────────────────────────────────

  async function graphOf(blueprintId: string): Promise<GraphView> {
    const { lineage, head } = await loadHead(blueprintId);
    const versions = await store.listVersions(blueprintId);
    // A fork's genesis belongs to its parent lineage — include it so the graph shows the branch
    // point rather than a dangling parent hash.
    if (!versions.some((v) => v.versionHash === lineage.genesisVersion)) {
      const g = await store.getVersion(lineage.genesisVersion);
      if (g)
        versions.unshift({
          versionHash: g.versionHash,
          lineageId: g.experienceId,
          parents: g.parents,
          author: g.meta.author,
          sourceKind: g.meta.sourceKind,
          createdAt: lineage.createdAt,
        });
    }
    const operations = await store.listOperations(blueprintId);
    let nodeCount = 0;
    walk(head.root, () => nodeCount++);
    return { lineage, versions, operations, head, nodeCount };
  }

  const listBlueprints = (ownerId: string): Promise<LineageRecord[]> => store.listLineages(ownerId);

  return {
    createBlueprint,
    applyOp,
    landRefinement,
    forkBlueprint,
    scrubBlueprint,
    rebaseBlueprint,
    mergeBlueprints,
    graphOf,
    listBlueprints,
    loadHead,
  };
}

export type AuthoringService = ReturnType<typeof createAuthoringService>;

// ── The production instance ─────────────────────────────────────────────────
// Late-bound like services/dashboards: main.ts binds the composed LoomApp after defineConfig,
// avoiding an import cycle through config.ts.
let app: LoomApp | undefined;
export function bindAuthoringApp(a: LoomApp): void {
  app = a;
}

/** Reduce through the durable flow, so the mutation is on loom's event log (tenet #4). */
export const reduceViaFlow: Reducer = async (input) => {
  if (app === undefined)
    throw new UserFacingError("authoring is not bound to the loom app (bindAuthoringApp)", 500);
  const handle = await app.runtime.start(
    ApplyAuthoringOperationFlow as Parameters<LoomApp["runtime"]["start"]>[0],
    input,
    { executionId: `applyauth-${newId("exec")}` }
  );
  const state = await handle.waitForCompletion();
  const out = state.variables._output as ApplyAuthoringOutput | undefined;
  if (out === undefined) throw new UserFacingError("apply-authoring-operation produced no output");
  return out;
};

const service = createAuthoringService({ store: new PgAuthoringStore(), reduce: reduceViaFlow });
export const {
  createBlueprint,
  applyOp,
  landRefinement,
  forkBlueprint,
  scrubBlueprint,
  rebaseBlueprint,
  mergeBlueprints,
  graphOf,
  listBlueprints,
} = service;
