import {
  Experience,
  type Finding,
  type Intent,
  MAX_TREE_DEPTH,
  type Operation,
  type ProviderSpec,
  treeDepth,
} from "@loom-ui/core";
import { seal } from "@loom-ui/core/log";
import { authoringCatalogFor } from "../../../authoring/catalog";
// apps/server/app/store/migrations/legacy/forward.ts
// FROZEN (6.3 E1): the A1 forward converter (legacy Blueprint -> Experience), moved out of `authoring/`. Never extend.
import { applyLegacyOperation } from "./apply";
import {
  LegacyBlueprint,
  type LegacyOperation,
  type LegacyVocabularyFloor,
  legacyStableStringify,
  walkLegacy,
} from "./model";
import {
  type DroppedParams,
  type NodeEnv,
  type TypeInfo,
  convertNode,
  convertProps,
  err,
  mapOrderKey,
} from "./nodes";
import { type ProviderOutcome, convertProviders } from "./provider";

// ── authoring Blueprint → Experience (and old op → loom-ui ops) ─────────────
// PURE. CONTRACT — findings, never throws: every entry point returns findings, and anything
// unforeseen is ONE `convert-failed`. Callers gate on `blockingFindings`: a result with an error
// finding is outside the round-trip identity guarantee (the guarantee is "no error finding ⇒
// R(F(B)) equals B modulo the closed list in README.md"). An `experience` is still returned
// when it can be built, so a dry run can inspect it. Nothing is dropped silently.

export const blockingFindings = (findings: readonly Finding[]): Finding[] =>
  findings.filter((f) => f.severity === "error");

/** Owner-scoped converter options. */
export interface ConvertOptions {
  /** Whose components the type allow-list includes (undefined ⇒ built-ins only). */
  ownerId?: string | undefined;
  /** The family's order-key remap (`buildOrderKeyRemap`); only keys that changed. */
  orderKeys?: ReadonlyMap<string, string> | undefined;
  /** Drop `params` from messages instead of refusing (U4: an explicit opt-in; reported in `droppedParams`). */
  acceptParamLoss?: boolean | undefined;
}

export interface ForwardContext extends ConvertOptions {
  /** The owning lineage id (U5: NOT the stored `blueprintId` when a fork stamped the parent's). Default: `bp.blueprintId`. */
  experienceId?: string;
  /** From `synthesizeIntent(familyRootTitle(...))`. */
  intent: Intent;
  /** The NEW parent hashes (already mapped old → new). Default `[]`. */
  parents?: readonly string[];
}

/** What the Experience cannot carry and the reverse projection (and the migration's sidecar) needs back. */
export interface LegacySidecar {
  blueprintId: string;
  versionHash: string;
  /** The OLD parents (as stored). */
  parents: string[];
  /** The old `{minSdkVersion, components}` floor, verbatim (U7: the Experience gets `{types: []}`). */
  vocabularyFloor: LegacyVocabularyFloor;
}

export interface ForwardResult {
  /** Sealed; absent iff the tree could not be built or fails the Experience schema. */
  experience: Experience | undefined;
  findings: Finding[];
  /** QuickJS content address → source. The caller persists these into the content store. */
  scripts: Map<string, string>;
  sidecar: LegacySidecar | undefined;
  droppedParams: DroppedParams[];
}

export function typeInfoOf(ownerId: string | undefined): Map<string, TypeInfo> {
  const out = new Map<string, TypeInfo>();
  for (const e of authoringCatalogFor(ownerId).entries)
    out.set(e.name, { props: new Set(e.props), textProps: new Set(e.textProps ?? []) });
  return out;
}

const failed = (e: unknown): Finding =>
  err("convert-failed", `conversion failed: ${e instanceof Error ? e.message : String(e)}`);

function envOf(
  o: ConvertOptions,
  findings: Finding[],
  dropped: DroppedParams[],
  types?: Map<string, TypeInfo>
): NodeEnv {
  return {
    types: types ?? typeInfoOf(o.ownerId),
    ...(o.orderKeys !== undefined && { orderKeys: o.orderKeys }),
    acceptParamLoss: o.acceptParamLoss === true,
    findings,
    dropped,
  };
}

function providersOf(
  outcomes: Map<string, ProviderOutcome>,
  findings: Finding[],
  scripts: Map<string, string>
): Record<string, ProviderSpec> {
  const providers: Record<string, ProviderSpec> = {};
  for (const [handle, o] of outcomes) {
    findings.push(...o.findings);
    if (o.script !== undefined) scripts.set(o.script.address, o.script.source);
    if (o.spec !== undefined) providers[handle] = o.spec;
  }
  return providers;
}

/** The sealed Experience an authoring Blueprint describes. Never throws. */
export function blueprintToExperience(input: unknown, ctx: ForwardContext): ForwardResult {
  const findings: Finding[] = [];
  const scripts = new Map<string, string>();
  const droppedParams: DroppedParams[] = [];
  try {
    const parsedBp = LegacyBlueprint.safeParse(input);
    if (!parsedBp.success) {
      findings.push(
        err(
          "malformed-blueprint",
          parsedBp.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
        )
      );
      return { experience: undefined, findings, scripts, sidecar: undefined, droppedParams };
    }
    const bp = parsedBp.data;
    const sidecar: LegacySidecar = {
      blueprintId: bp.blueprintId,
      versionHash: bp.versionHash,
      parents: [...bp.parents],
      vocabularyFloor: bp.vocabularyFloor,
    };
    const env = envOf(ctx, findings, droppedParams);
    const root = convertNode(bp.layout, env);
    const providers = providersOf(convertProviders(bp), findings, scripts);
    if (treeDepth(root) > MAX_TREE_DEPTH) {
      findings.push(
        err(
          "tree-too-deep",
          `the tree nests ${treeDepth(root)} levels, over the ${MAX_TREE_DEPTH} limit`
        )
      );
      return { experience: undefined, findings, scripts, sidecar, droppedParams };
    }
    const candidate: Experience = {
      experienceId: ctx.experienceId ?? bp.blueprintId,
      versionHash: "",
      parents: [...(ctx.parents ?? [])],
      intent: ctx.intent,
      root,
      providers,
      vocabularyFloor: { types: [] },
      meta: {
        author: bp.meta.author,
        createdAt: bp.meta.createdAt,
        sourceKind: bp.meta.sourceKind,
      },
    };
    const parsed = Experience.safeParse(candidate);
    if (!parsed.success) {
      findings.push(
        err(
          "invalid-experience",
          parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
        )
      );
      return { experience: undefined, findings, scripts, sidecar, droppedParams };
    }
    return { experience: seal(candidate), findings, scripts, sidecar, droppedParams };
  } catch (e) {
    return {
      experience: undefined,
      findings: [...findings, failed(e)],
      scripts,
      sidecar: undefined,
      droppedParams,
    };
  }
}

// ── Operations ──────────────────────────────────────────────────────────────

export interface OpsResult {
  ops: Operation[];
  findings: Finding[];
  scripts: Map<string, string>;
  droppedParams: DroppedParams[];
}

const same = (a: unknown, b: unknown): boolean =>
  a === undefined || b === undefined
    ? a === b
    : legacyStableStringify(a) === legacyStableStringify(b);

/** The `type` of node `id` in a layout (the allow-list `setProps` is checked against). */
function typeOfNode(layout: LegacyBlueprint["layout"], id: string): string | undefined {
  let found: string | undefined;
  walkLegacy(layout, (n) => {
    if (n.id === id && n.kind === "widget") found = n.component.name;
  });
  return found;
}

/** One op's STRUCTURAL conversion (no provider reconciliation). `remapProvider` converts to nothing: reconciliation covers it. */
function structural(op: LegacyOperation, state: LegacyBlueprint, env: NodeEnv): Operation[] {
  switch (op.type) {
    case "insertNode":
      return [{ type: "insertNode", parentId: op.parentId, node: convertNode(op.node, env) }];
    case "removeNode":
      return [{ type: "removeNode", nodeId: op.nodeId }];
    case "moveNode":
      return [
        {
          type: "moveNode",
          nodeId: op.nodeId,
          newParentId: op.newParentId,
          newOrder: mapOrderKey(op.newOrder, env, op.nodeId),
        },
      ];
    case "setProps": {
      const type = typeOfNode(state.layout, op.nodeId);
      const { label, props } = convertProps(op.nodeId, type ?? "", op.patch, {
        ...env,
        types: type === undefined ? new Map() : env.types,
      });
      const out: Operation[] = [];
      if (Object.keys(props).length > 0 || label === undefined)
        out.push({ type: "setProps", nodeId: op.nodeId, patch: props });
      if (label !== undefined) out.push({ type: "setLabel", nodeId: op.nodeId, label });
      return out;
    }
    case "bindProvider":
      return [
        {
          type: "bindProvider",
          nodeId: op.nodeId,
          handle: op.opaqueHandle,
          ...(op.priority !== undefined && { priority: op.priority }),
        },
      ];
    case "remapProvider":
      return [];
    case "prompt":
      return [];
  }
}

/** Structural conversion of a prompt's primitives, tracking old state so each `setProps` sees its target's type. */
function structuralAll(
  ops: readonly LegacyOperation[],
  state: LegacyBlueprint,
  env: NodeEnv
): Operation[] {
  const out: Operation[] = [];
  let cur = state;
  for (const op of ops) {
    if (op.type === "prompt") out.push(...structuralAll(op.materialized, cur, env));
    else out.push(...structural(op, cur, env));
    const next = applyLegacyOperation(cur, op);
    if (!next.ok) break;
    cur = next.value;
  }
  return out;
}

/**
 * The loom-ui ops equivalent to ONE recorded authoring op, applied to `state` (the Blueprint it
 * was recorded against). One old op may be several new ones (`setProps` with a `title` is a
 * `setLabel` + a `setProps`; the built-in reshaper's `Named` key follows the widget types that
 * bind a handle, so any op that changes them is followed by the `remapProvider`s that keep the
 * Experience equal to `blueprintToExperience` of the result). An op that changes nothing becomes
 * an empty `prompt` (a lineage event with no content, as `apply` defines it). Replay the result
 * with `{ legacyBind: true }`: recorded history may bind a handle nobody declared. Never throws.
 */
export function opToOperations(op: unknown, state: unknown, o: ConvertOptions = {}): OpsResult {
  const findings: Finding[] = [];
  const scripts = new Map<string, string>();
  const droppedParams: DroppedParams[] = [];
  try {
    const bpParsed = LegacyBlueprint.safeParse(state);
    if (!bpParsed.success) {
      findings.push(
        err("malformed-blueprint", "the state the op was recorded against is not a Blueprint")
      );
      return { ops: [], findings, scripts, droppedParams };
    }
    const before = bpParsed.data;
    const env = envOf(o, findings, droppedParams);
    const old = op as LegacyOperation;
    const after = applyLegacyOperation(before, old);
    if (!after.ok) {
      findings.push(
        err("old-op-failed", `the recorded op does not apply to its base: ${after.error}`)
      );
      return { ops: [], findings, scripts, droppedParams };
    }
    // `prompt` with no primitives folds to its base ITSELF: no new version exists, so no op does.
    if (after.value === before) {
      findings.push({
        code: "noop-operation",
        severity: "warn",
        message: `a ${old.type} op produced no new version; it converts to no operation`,
      });
      return { ops: [], findings, scripts, droppedParams };
    }
    // Provider reconciliation: the handles whose converted spec differs before → after.
    const pb = convertProviders(before);
    const pa = convertProviders(after.value);
    const remaps: Operation[] = [];
    const reportedScripts: ProviderOutcome[] = [];
    for (const handle of [...pa.keys()].sort()) {
      const a = pa.get(handle) as ProviderOutcome;
      const b = pb.get(handle);
      if (
        b !== undefined &&
        same(b.spec, a.spec) &&
        same(before.providers[handle], after.value.providers[handle])
      )
        continue;
      findings.push(...a.findings);
      reportedScripts.push(a);
      if (a.spec !== undefined && !same(b?.spec, a.spec))
        remaps.push({ type: "remapProvider", handle, spec: a.spec });
    }
    for (const a of reportedScripts)
      if (a.script !== undefined) scripts.set(a.script.address, a.script.source);
    let ops: Operation[];
    if (old.type === "prompt") {
      const materialized = [...structuralAll(old.materialized, before, env), ...remaps];
      ops = [
        {
          type: "prompt",
          text: old.text,
          ...(old.scopeNodeIds !== undefined && { scopeNodeIds: old.scopeNodeIds }),
          materialized,
        },
      ];
    } else {
      ops = [...remaps, ...structural(old, before, env)];
      if (ops.length === 0) {
        findings.push({
          code: "noop-operation",
          severity: "warn",
          message: `a ${old.type} op changed nothing; recorded as an empty prompt so the lineage keeps its event`,
        });
        ops = [{ type: "prompt", text: `no-op ${old.type}`, materialized: [] }];
      }
    }
    return { ops, findings, scripts, droppedParams };
  } catch (e) {
    return { ops: [], findings: [...findings, failed(e)], scripts, droppedParams };
  }
}
