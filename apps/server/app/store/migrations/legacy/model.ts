/**
 * FROZEN (6.3 E1). The legacy authoring Blueprint, vendored from `@genui/shared` so the migrations
 * can still READ a database that holds `v_<40 hex>` data. NEVER EXTEND IT. It is deleted after X1
 * has run everywhere that matters, plus a grace period (plan Part 5, ruling U-M). Nothing outside
 * `store/migrations/**` may import this directory (G-F, `experience/noLegacyWorld.test.ts`).
 *
 * Contents: the node / provider / blueprint / operation schemas under `Legacy*` names, the canonical
 * artifact, the `v_` content-address minter (`hashLegacyBlueprint`: the ONLY one left, G-H), and a
 * frozen copy of the canonical JSON it hashes (`legacyStableStringify`: a change to the live helper
 * in `@genui/shared` must never move a legacy address).
 */
import { createHash } from "node:crypto";
import { SourceKind } from "@genui/shared";
import { z } from "zod";

/** Frozen copy of `@genui/shared`'s `stableStringify`: recursively key-sorted JSON. */
export function legacyStableStringify(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}
function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

// ── §3.1 Layout plane ────────────────────────────────────────────────────────

/** Stable across every edit and re-layout. Minted once, never reused. */
export const LegacyNodeId = z.string().min(1);
/** LexoRank-style fractional index; siblings sort by ascending string compare. */
export const LegacyOrderKey = z.string().min(1);

export interface LegacyContainerNode {
  id: string;
  order: string;
  kind: "container";
  direction: "row" | "column" | "grid";
  span: number;
  gap?: number;
  children: LegacyLayoutNode[];
}

export interface LegacyWidgetNode {
  id: string;
  order: string;
  kind: "widget";
  span: number;
  component: { name: string; version: string };
  props: Record<string, unknown>;
  binding?: { opaqueHandle: string; priority: "P0" | "P1" | "P2" };
}

export type LegacyLayoutNode = LegacyContainerNode | LegacyWidgetNode;

export const LegacyLayoutNode: z.ZodType<LegacyLayoutNode> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({
      id: LegacyNodeId,
      order: LegacyOrderKey,
      kind: z.literal("container"),
      direction: z.enum(["row", "column", "grid"]),
      span: z.number().int().min(1).max(12),
      gap: z.number().optional(),
      children: z.array(LegacyLayoutNode),
    }),
    z.object({
      id: LegacyNodeId,
      order: LegacyOrderKey,
      kind: z.literal("widget"),
      span: z.number().int().min(1).max(12),
      component: z.object({ name: z.string(), version: z.string() }),
      props: z.record(z.unknown()),
      binding: z
        .object({ opaqueHandle: z.string(), priority: z.enum(["P0", "P1", "P2"]) })
        .optional(),
    }),
  ])
) as z.ZodType<LegacyLayoutNode>;

// ── §3.2 Provider plane ──────────────────────────────────────────────────────

export const LegacyMCPToolNode = z.object({
  stepId: z.string(),
  toolName: z.string(),
  toolVersion: z.string(),
  toolSchemaHash: z.string(), // pinned from the registry at plan time — makes drift detectable
  arguments: z.record(z.unknown()), // may carry {{steps.<id>.output.<path>}}
  dependsOn: z.array(z.string()).default([]),
  idempotent: z.boolean().default(true),
});
export type LegacyMCPToolNode = z.infer<typeof LegacyMCPToolNode>;

export const LegacyProviderSpec = z.object({
  opaqueHandle: z.string(),
  executionGraph: z.array(LegacyMCPToolNode),
  reshaping: z.object({
    engine: z.enum(["JSONPath", "QuickJS"]),
    scriptRef: z.string(), // content-addressed
  }),
  outputShapeHash: z.string(),
  cachePolicy: z.object({
    ttlSeconds: z.number(),
    scope: z.enum(["principal", "global"]),
  }),
});
export type LegacyProviderSpec = z.infer<typeof LegacyProviderSpec>;

// ── §3.3 LegacyBlueprint ───────────────────────────────────────────────────────────

export const LegacyVocabularyFloor = z.object({
  minSdkVersion: z.string(),
  components: z.array(z.object({ name: z.string(), version: z.string() })),
});
export type LegacyVocabularyFloor = z.infer<typeof LegacyVocabularyFloor>;

export const LegacyBlueprint = z.object({
  blueprintId: z.string(), // names a LINEAGE
  versionHash: z.string(), // names an ARTIFACT (content address); "" until persisted
  parents: z.array(z.string()), // 0 = genesis, 1 = linear, 2 = merge
  layout: LegacyLayoutNode,
  providers: z.record(z.string(), LegacyProviderSpec),
  vocabularyFloor: LegacyVocabularyFloor,
  meta: z.object({
    author: z.string(),
    createdAt: z.string(),
    sourceKind: SourceKind,
  }),
});
export type LegacyBlueprint = z.infer<typeof LegacyBlueprint>;

/**
 * The canonical, hashable projection of a blueprint: everything that identifies
 * the ARTIFACT, minus the `versionHash` itself (which is the hash of this) and
 * minus `meta` (authorship/timestamps are not part of the artifact's identity —
 * two authors producing byte-identical layout+providers converge on one hash,
 * which is exactly what content-addressing wants). `parents` IS included: a
 * genesis and a same-content edit-back are distinct nodes in the version graph.
 */
export function legacyBlueprintArtifact(bp: LegacyBlueprint): unknown {
  return {
    blueprintId: bp.blueprintId,
    parents: [...bp.parents].sort(),
    layout: bp.layout,
    providers: bp.providers,
    vocabularyFloor: bp.vocabularyFloor,
  };
}

// ── §3.4 Operations ──────────────────────────────────────────────────────────
// Every authoring mutation is a semantic LegacyOperation, never a state diff. Ops are
// the merge unit and the replay unit. A `prompt` op carries BOTH the intent and
// the primitive ops it materialized: history scrub replays the materialized
// primitives (deterministic, zero model calls) while rebase MAY re-invoke the
// prompt against a new base (semantic replay, non-deterministic, usually better).

export type LegacyOperation =
  | { type: "insertNode"; parentId: string; node: LegacyLayoutNode }
  | { type: "removeNode"; nodeId: string }
  | { type: "moveNode"; nodeId: string; newParentId: string; newOrder: string }
  | { type: "setProps"; nodeId: string; patch: Record<string, unknown> }
  | { type: "bindProvider"; nodeId: string; opaqueHandle: string; priority?: "P0" | "P1" | "P2" }
  | { type: "remapProvider"; opaqueHandle: string; spec: LegacyProviderSpec }
  | { type: "prompt"; text: string; scopeNodeIds?: string[]; materialized: LegacyOperation[] };

export const LegacyOperation: z.ZodType<LegacyOperation> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("insertNode"), parentId: LegacyNodeId, node: LegacyLayoutNode }),
    z.object({ type: z.literal("removeNode"), nodeId: LegacyNodeId }),
    z.object({
      type: z.literal("moveNode"),
      nodeId: LegacyNodeId,
      newParentId: LegacyNodeId,
      newOrder: LegacyOrderKey,
    }),
    z.object({ type: z.literal("setProps"), nodeId: LegacyNodeId, patch: z.record(z.unknown()) }),
    z.object({
      type: z.literal("bindProvider"),
      nodeId: LegacyNodeId,
      opaqueHandle: z.string(),
      priority: z.enum(["P0", "P1", "P2"]).optional(),
    }),
    z.object({
      type: z.literal("remapProvider"),
      opaqueHandle: z.string(),
      spec: LegacyProviderSpec,
    }),
    z.object({
      type: z.literal("prompt"),
      text: z.string(),
      scopeNodeIds: z.array(LegacyNodeId).optional(),
      materialized: z.array(LegacyOperation),
    }),
  ])
) as z.ZodType<LegacyOperation>;

export type LegacyOpResult<T> = { ok: true; value: T } | { ok: false; error: string };

// ── Tree helpers (pure) ──────────────────────────────────────────────────────

export function isLegacyContainer(n: LegacyLayoutNode): n is LegacyContainerNode {
  return n.kind === "container";
}

/** Depth-first walkLegacy, parent-before-children. */
export function walkLegacy(
  root: LegacyLayoutNode,
  visit: (n: LegacyLayoutNode, parent: LegacyContainerNode | null) => void
): void {
  const rec = (n: LegacyLayoutNode, parent: LegacyContainerNode | null) => {
    visit(n, parent);
    if (isLegacyContainer(n)) for (const c of n.children) rec(c, n);
  };
  rec(root, null);
}

export function findLegacyNode(root: LegacyLayoutNode, id: string): LegacyLayoutNode | undefined {
  let found: LegacyLayoutNode | undefined;
  walkLegacy(root, (n) => {
    if (n.id === id) found = n;
  });
  return found;
}

/** The legacy version hash IS the SHA-256 of the canonical artifact: `v_` + 40 hex. The only minter of it. */
export function hashLegacyBlueprint(bp: LegacyBlueprint): string {
  const hex = createHash("sha256")
    .update(legacyStableStringify(legacyBlueprintArtifact(bp)))
    .digest("hex");
  return `v_${hex.slice(0, 40)}`;
}
