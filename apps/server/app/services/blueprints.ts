import {
  type Blueprint,
  type ContainerNode,
  type LayoutNode,
  type MergeConflict,
  type Operation,
  type ProviderSpec,
  type SourceKind,
  type VocabularyFloor,
  mergeThreePlane,
  orderKeyBetween,
  walk,
} from "@genui/shared";
import type { LoomApp } from "@loom/app";
import { UserFacingError } from "../errors";
import type { ApplyOperationInput, ApplyOperationOutput } from "../flows/apply-operation/flow";
import { ApplyOperationFlow } from "../flows/apply-operation/flow";
import type { RefineBpFlowOutput } from "../flows/refine-blueprint/flow";
import { RefineBlueprintFlow } from "../flows/refine-blueprint/flow";
import {
  type LineageRecord,
  type OperationRecord,
  type VersionSummary,
  appendOperation,
  createLineage,
  getLineage,
  getVersion,
  hashBlueprint,
  listLineages,
  listOperations,
  listVersions,
  putVersion,
  setHead,
} from "../store/blueprints";
import { newId } from "../store/db";

// ── The authoring VCS service (developer workflow, §6) ───────────────────────
// Fork, history scrub, rebase, and merge are all expressions of ONE substrate:
// a content-addressed version store + an append-only operation log whose replay
// is a pure fold. This orchestrates them over the pure shared core and the store.

// Late-bound like services/dashboards — main.ts binds the composed LoomApp after
// defineConfig, avoiding an import cycle through config.ts.
let app: LoomApp;
export function bindBlueprintApp(a: LoomApp): void {
  app = a;
}

const DEFAULT_FLOOR: VocabularyFloor = { minSdkVersion: "1.0.0", components: [] };

/** A fresh genesis layout: a single empty root grid the author fills in. */
function emptyRoot(): ContainerNode {
  return {
    id: "root",
    order: orderKeyBetween(null, null),
    kind: "container",
    direction: "grid",
    span: 12,
    children: [],
  };
}

function stampMeta(author: string, sourceKind: SourceKind): Blueprint["meta"] {
  return { author, createdAt: new Date().toISOString(), sourceKind };
}

/**
 * Reduce one operation onto a base via the durable apply-operation flow, so the
 * mutation is recorded on loom's event log (tenet #4). The reducer is pure, so
 * the run completes in one shot; a typed failure comes back as `{ok:false}`.
 */
async function reduceViaFlow(base: Blueprint, op: Operation): Promise<ApplyOperationOutput> {
  const executionId = `applyop-${newId("exec")}`;
  const input: ApplyOperationInput = { base, op };
  const handle = await app.runtime.start(
    ApplyOperationFlow as Parameters<LoomApp["runtime"]["start"]>[0],
    input,
    { executionId }
  );
  const state = await handle.waitForCompletion();
  const out = state.variables._output as ApplyOperationOutput | undefined;
  if (out === undefined) throw new UserFacingError("apply-operation did not produce output");
  return out;
}

export interface BlueprintView {
  lineage: LineageRecord;
  head: Blueprint;
}

async function loadHead(blueprintId: string): Promise<{ lineage: LineageRecord; head: Blueprint }> {
  const lineage = await getLineage(blueprintId);
  if (!lineage) throw new UserFacingError(`blueprint "${blueprintId}" not found`, 404);
  const head = await getVersion(lineage.headVersion);
  if (!head) throw new UserFacingError("blueprint head version missing", 500);
  return { lineage, head };
}

/** Create a new blueprint lineage with an empty genesis version. */
export async function createBlueprint(input: {
  ownerId: string;
  title: string;
  sourceKind?: SourceKind;
  layout?: LayoutNode;
}): Promise<BlueprintView> {
  const blueprintId = newId("bp");
  const sourceKind = input.sourceKind ?? "prompt";
  const genesis: Omit<Blueprint, "versionHash"> = {
    blueprintId,
    parents: [],
    layout: input.layout ?? emptyRoot(),
    providers: {},
    vocabularyFloor: DEFAULT_FLOOR,
    meta: stampMeta(input.ownerId, sourceKind),
  };
  const genesisVersion = await putVersion(genesis);
  const lineage = await createLineage({
    id: blueprintId,
    title: input.title,
    ownerId: input.ownerId,
    genesisVersion,
    sourceKind,
  });
  return { lineage, head: { ...genesis, versionHash: genesisVersion } };
}

export interface ApplyResult {
  ok: boolean;
  error?: string;
  versionHash?: string;
  head?: Blueprint;
  op?: OperationRecord;
}

/** Apply one authoring operation, advancing the lineage head to a new version. */
export async function applyOp(input: {
  blueprintId: string;
  op: Operation;
  author: string;
  /** Optional optimistic-concurrency guard: refuse if head has moved. */
  expectedHead?: string;
}): Promise<ApplyResult> {
  const { lineage, head } = await loadHead(input.blueprintId);
  if (input.expectedHead !== undefined && input.expectedHead !== lineage.headVersion) {
    throw new UserFacingError("head has moved — reload before editing", 409);
  }
  const out = await reduceViaFlow(head, input.op);
  if (!out.ok || !out.blueprint) return { ok: false, error: out.error ?? "operation failed" };

  const sourceKind: SourceKind = input.op.type === "prompt" ? "prompt" : lineage.sourceKind;
  const finalized: Omit<Blueprint, "versionHash"> = {
    ...out.blueprint,
    meta: stampMeta(input.author, sourceKind),
  };
  const versionHash = await putVersion(finalized);
  const op = await appendOperation({
    blueprintId: input.blueprintId,
    baseVersion: head.versionHash,
    resultVersion: versionHash,
    op: input.op,
    author: input.author,
  });
  await setHead(input.blueprintId, versionHash);
  return { ok: true, versionHash, head: { ...finalized, versionHash }, op };
}

export interface RefineResult {
  ok: boolean;
  error?: string;
  summary?: string;
  versionHash?: string;
  head?: Blueprint;
  opCount?: number;
}

/**
 * Conversational refinement (§3.4): a natural-language instruction becomes a set
 * of validated primitive operations (via the LLM + deterministic materialization)
 * and is landed as ONE `prompt` operation carrying both the intent and its
 * materialized primitives. Head advances by one version; scrub replays the
 * primitives with zero model calls.
 */
export async function refineBlueprint(input: {
  blueprintId: string;
  instruction: string;
  author: string;
}): Promise<RefineResult> {
  const { head } = await loadHead(input.blueprintId);
  const executionId = `refine-${newId("exec")}`;
  const handle = await app.runtime.start(
    RefineBlueprintFlow as Parameters<LoomApp["runtime"]["start"]>[0],
    { blueprint: head, instruction: input.instruction },
    { executionId }
  );
  const state = await handle.waitForCompletion();
  const out = state.variables._output as RefineBpFlowOutput | undefined;
  if (!out || !out.ok || !out.materialized) {
    return { ok: false, error: out?.error ?? "refinement failed" };
  }
  const op: Operation = { type: "prompt", text: input.instruction, materialized: out.materialized };
  const res = await applyOp({ blueprintId: input.blueprintId, op, author: input.author });
  if (!res.ok) return { ok: false, error: res.error };
  return {
    ok: true,
    summary: out.summary,
    versionHash: res.versionHash,
    head: res.head,
    opCount: out.materialized.length,
  };
}

/**
 * Fork a lineage at a replay barrier (a version — defaults to head). The child
 * records the barrier as its genesis and provenance; versions are immutable and
 * shared, so nothing is copied. History scrub of the child replays from here.
 */
export async function forkBlueprint(input: {
  blueprintId: string;
  ownerId: string;
  atVersion?: string;
  title?: string;
}): Promise<BlueprintView> {
  const parent = await getLineage(input.blueprintId);
  if (!parent) throw new UserFacingError(`blueprint "${input.blueprintId}" not found`, 404);
  const barrier = input.atVersion ?? parent.headVersion;
  const at = await getVersion(barrier);
  if (!at) throw new UserFacingError(`fork barrier version "${barrier}" not found`, 404);
  const child = await createLineage({
    title: input.title ?? `${parent.title} (fork)`,
    ownerId: input.ownerId,
    genesisVersion: barrier,
    sourceKind: parent.sourceKind,
    forkedFrom: barrier,
  });
  return { lineage: child, head: at };
}

export interface ScrubResult {
  atSeq: number;
  reconstructed: Blueprint;
  /** True when the deterministic replay reproduced the stored version exactly —
   * the zero-model-invocation invariant that makes scrub trustworthy. */
  matchesStored: boolean;
  storedVersion: string;
}

/**
 * History scrub: replay the operation log up to a barrier seq and reconstruct the
 * blueprint deterministically — ZERO model invocations. Re-invoking the planner
 * here would emit a different blueprint and silently rewrite the history being
 * examined, so scrub MUST be a fold. We verify the reconstruction equals the
 * stored version at that barrier (`matchesStored`) as a self-check.
 */
export async function scrubBlueprint(input: {
  blueprintId: string;
  uptoSeq?: number;
}): Promise<ScrubResult> {
  const lineage = await getLineage(input.blueprintId);
  if (!lineage) throw new UserFacingError(`blueprint "${input.blueprintId}" not found`, 404);
  const genesis = await getVersion(lineage.genesisVersion);
  if (!genesis) throw new UserFacingError("genesis version missing", 500);
  const ops = await listOperations(input.blueprintId, input.uptoSeq);

  // Fold step by step through the same deterministic reducer the writes used,
  // re-deriving each version's content address and comparing it to the stored
  // barrier. The running versionHash is advanced to the STORED hash so the next
  // step's `parents` reference the right ancestor — a self-check that the replay
  // reproduces the exact chain with zero model invocations.
  let cur = genesis;
  let matchesStored = true;
  for (const rec of ops) {
    const out = await reduceViaFlow({ ...cur, blueprintId: lineage.id }, rec.op);
    if (!out.ok || !out.blueprint) {
      throw new UserFacingError(
        `scrub failed replaying op seq ${rec.seq}: ${out.error ?? "unknown"}`,
        500
      );
    }
    const reduced: Blueprint = { ...out.blueprint, blueprintId: lineage.id, meta: cur.meta };
    const reHash = hashBlueprint({ ...reduced, versionHash: "" });
    if (reHash !== rec.resultVersion) matchesStored = false;
    cur = { ...reduced, versionHash: rec.resultVersion };
  }
  return {
    atSeq: ops.length > 0 ? ops[ops.length - 1].seq : -1,
    reconstructed: cur,
    matchesStored,
    storedVersion: cur.versionHash,
  };
}

export interface RebaseResult {
  ok: boolean;
  error?: string;
  conflictOpSeq?: number;
  blueprintId?: string;
  headVersion?: string;
}

/**
 * Rebase: replay a lineage's operation log onto a new base version, producing a
 * NEW lineage (non-destructive — the original stays for forensics). Primitive
 * ops replay structurally; `prompt` ops replay their materialized primitives
 * (semantic re-invocation against the new base is a documented, deferred option).
 * A rebase always yields new versions that must re-enter presubmit — approval
 * never transfers. A replay failure is the classic rebase conflict.
 */
export async function rebaseBlueprint(input: {
  blueprintId: string;
  ontoVersion: string;
  ownerId: string;
  author: string;
  title?: string;
}): Promise<RebaseResult> {
  const source = await getLineage(input.blueprintId);
  if (!source) throw new UserFacingError(`blueprint "${input.blueprintId}" not found`, 404);
  const onto = await getVersion(input.ontoVersion);
  if (!onto) throw new UserFacingError(`rebase target "${input.ontoVersion}" not found`, 404);
  const ops = await listOperations(input.blueprintId);

  const rebased = await createLineage({
    title: input.title ?? `${source.title} (rebased)`,
    ownerId: input.ownerId,
    genesisVersion: input.ontoVersion,
    sourceKind: source.sourceKind,
    forkedFrom: input.ontoVersion,
  });

  let cur = onto;
  for (const rec of ops) {
    const out = await reduceViaFlow({ ...cur, blueprintId: rebased.id }, rec.op);
    if (!out.ok || !out.blueprint) {
      return {
        ok: false,
        error: out.error ?? "replay failed",
        conflictOpSeq: rec.seq,
        blueprintId: rebased.id,
      };
    }
    const finalized: Omit<Blueprint, "versionHash"> = {
      ...out.blueprint,
      blueprintId: rebased.id,
      meta: stampMeta(input.author, source.sourceKind),
    };
    const versionHash = await putVersion(finalized);
    await appendOperation({
      blueprintId: rebased.id,
      baseVersion: cur.versionHash,
      resultVersion: versionHash,
      op: rec.op,
      author: input.author,
    });
    await setHead(rebased.id, versionHash);
    cur = { ...finalized, versionHash };
  }
  return { ok: true, blueprintId: rebased.id, headVersion: cur.versionHash };
}

// ── Merge (§6, three-plane) ──────────────────────────────────────────────────

/** Ancestor set of a version (inclusive), walking the parents DAG. */
async function ancestorsOf(versionHash: string): Promise<Set<string>> {
  const seen = new Set<string>();
  const stack = [versionHash];
  while (stack.length > 0) {
    const h = stack.pop() as string;
    if (seen.has(h)) continue;
    seen.add(h);
    const v = await getVersion(h);
    if (v) for (const p of v.parents) stack.push(p);
  }
  return seen;
}

/** Lowest common ancestor of two versions — the 3-way merge base. */
async function mergeBase(a: string, b: string): Promise<Blueprint | undefined> {
  const aAnc = await ancestorsOf(a);
  // BFS from b, nearest-first, returning the first ancestor also in a's set.
  const queue = [b];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const h = queue.shift() as string;
    if (seen.has(h)) continue;
    seen.add(h);
    if (aAnc.has(h)) return getVersion(h);
    const v = await getVersion(h);
    if (v) queue.push(...v.parents);
  }
  return undefined;
}

export interface MergeResult {
  ok: boolean;
  conflicts: MergeConflict[];
  blueprintId?: string;
  versionHash?: string;
  /** Ours-biased partial merge, always returned so a resolver has a starting point. */
  partial?: { layout: LayoutNode; providers: Record<string, ProviderSpec> };
}

/**
 * True merge (escape hatch, §6): a three-plane merge of two versions over their
 * common ancestor. Clean merges persist a 2-parent version at the head of a NEW
 * lineage (its own genesis — a merged version is not a replay of primitives).
 * Conflicts are returned for human/agent resolution; the merge does NOT land.
 */
export async function mergeBlueprints(input: {
  ourVersion: string;
  theirVersion: string;
  ownerId: string;
  author: string;
  title?: string;
}): Promise<MergeResult> {
  const ours = await getVersion(input.ourVersion);
  const theirs = await getVersion(input.theirVersion);
  if (!ours || !theirs) throw new UserFacingError("merge operands not found", 404);

  const base = (await mergeBase(input.ourVersion, input.theirVersion)) ?? {
    // No common ancestor: treat the shared root as the base so it is not seen as
    // "added on both sides"; every real node then merges as an addition.
    ...ours,
    layout: rootOnly(ours.layout),
    providers: {},
  };

  const { conflicts, layout, providers } = mergeThreePlane(base, ours, theirs);
  if (conflicts.length > 0) {
    return { ok: false, conflicts, partial: { layout, providers } };
  }

  const blueprintId = newId("bp");
  const merged: Omit<Blueprint, "versionHash"> = {
    blueprintId,
    parents: [input.ourVersion, input.theirVersion],
    layout,
    providers,
    vocabularyFloor: mergeFloors(ours.vocabularyFloor, theirs.vocabularyFloor),
    meta: stampMeta(input.author, "merge"),
  };
  const versionHash = await putVersion(merged);
  await createLineage({
    id: blueprintId,
    title: input.title ?? `${trimTitle(ours)} + ${trimTitle(theirs)} (merge)`,
    ownerId: input.ownerId,
    genesisVersion: versionHash,
    sourceKind: "merge",
    forkedFrom: input.ourVersion,
  });
  return { ok: true, conflicts: [], versionHash, blueprintId, partial: { layout, providers } };
}

function rootOnly(layout: LayoutNode): LayoutNode {
  return layout.kind === "container" ? { ...layout, children: [] } : layout;
}

/** Union the two vocabulary floors, taking the higher minSdkVersion (string max). */
function mergeFloors(a: VocabularyFloor, b: VocabularyFloor): VocabularyFloor {
  const components = new Map<string, { name: string; version: string }>();
  for (const c of [...a.components, ...b.components]) {
    const cur = components.get(c.name);
    if (!cur || c.version > cur.version) components.set(c.name, c);
  }
  return {
    minSdkVersion: a.minSdkVersion > b.minSdkVersion ? a.minSdkVersion : b.minSdkVersion,
    components: [...components.values()],
  };
}

function trimTitle(_bp: Blueprint): string {
  return "branch";
}

// ── Read model for the authoring client ──────────────────────────────────────

export interface GraphView {
  lineage: LineageRecord;
  versions: VersionSummary[];
  operations: OperationRecord[];
  head: Blueprint;
  /** Widget/container counts, so the client can label the tree without loading it. */
  nodeCount: number;
}

export async function graphOf(blueprintId: string): Promise<GraphView> {
  const { lineage, head } = await loadHead(blueprintId);
  const versions = await listVersions(blueprintId);
  // A fork's genesis belongs to its parent lineage — include it so the graph
  // shows the branch point rather than a dangling parent hash.
  if (!versions.some((v) => v.versionHash === lineage.genesisVersion)) {
    const g = await getVersion(lineage.genesisVersion);
    if (g)
      versions.unshift({
        versionHash: g.versionHash,
        blueprintId: g.blueprintId,
        parents: g.parents,
        sourceKind: g.meta.sourceKind,
        author: g.meta.author,
        createdAt: lineage.createdAt,
      });
  }
  const operations = await listOperations(blueprintId);
  let nodeCount = 0;
  walk(head.layout, () => nodeCount++);
  return { lineage, versions, operations, head, nodeCount };
}

export async function listBlueprints(ownerId: string): Promise<LineageRecord[]> {
  return listLineages(ownerId);
}
