import { expect } from "vitest";
import {
  type ManifestNode,
  type PrivateExecutionManifest,
  nodeByHandle,
  resolveParams,
  selectWaves,
} from "../app/compose/manifest";
import { planToArtifacts } from "../app/compose/publicLayout";
import type { ComposePlan } from "../app/compose/validate";

// ── What must hold for EVERY plan, whoever wrote it ──────────────────────────
// The properties below are the pipeline's actual contract with the model. They
// are asserted from two directions: the golden corpus (real recorded plans) and
// fast-check (generated hostile ones). Both call this module, so a corpus entry
// and a generated counterexample can never drift into testing different things.
//
// These are INVARIANTS, not expected outputs: nothing here asserts what a plan
// renders, only that no plan — however wrong — can put the server into a state
// it cannot describe. A model is an untrusted input, and this is the boundary.

/** Every widget occupies a whole-number cell inside the 12-column grid. */
export function assertGeometry(plan: ComposePlan, artifacts: ComposedFor): void {
  const boxes = artifacts.layout.components.map((c) => ({ id: c.id, ...c.position }));
  for (const b of boxes) {
    expect(Number.isInteger(b.x) && Number.isInteger(b.y), `${b.id}: integer origin`).toBe(true);
    expect(b.x, `${b.id}: x within grid`).toBeGreaterThanOrEqual(0);
    expect(b.w, `${b.id}: non-empty width`).toBeGreaterThan(0);
    expect(b.h, `${b.id}: non-empty height`).toBeGreaterThan(0);
    expect(b.x + b.w, `${b.id}: right edge within the 12-column grid`).toBeLessThanOrEqual(12);
    expect(b.y, `${b.id}: y within grid`).toBeGreaterThanOrEqual(0);
  }
  // Overlap is the failure a model actually produces, and it is the one the
  // client cannot recover from: two absolutely-positioned widgets in one cell
  // means one of them is invisible with no error anywhere.
  for (const [i, a] of boxes.entries()) {
    for (const b of boxes.slice(i + 1)) {
      const hit = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      expect(hit, `${a.id} overlaps ${b.id} after normalization`).toBe(false);
    }
  }
  expect(artifacts.layout.components.length, "no component dropped or invented").toBe(
    plan.components.length
  );
}

/**
 * Opaque handles are the client's ONLY identity for a data source, so the
 * numbering has to be total (every data component has one), injective (no two
 * share one) and contiguous (a gap means a static component leaked a handle).
 */
export function assertHandles(plan: ComposePlan, artifacts: ComposedFor): void {
  const dataIds = new Set(plan.components.filter((c) => c.dataPlan !== undefined).map((c) => c.id));
  const handles: string[] = [];
  for (const c of artifacts.layout.components) {
    if (dataIds.has(c.id)) {
      expect(c.opaqueHandle, `${c.id}: data component has a handle`).toBeDefined();
      handles.push(c.opaqueHandle as string);
    } else {
      expect(c.opaqueHandle, `${c.id}: static component has no handle`).toBeUndefined();
    }
  }
  expect(new Set(handles).size, "handles are unique").toBe(handles.length);
  expect(handles).toEqual(handles.map((_, i) => `OPQ_${String(i + 1).padStart(3, "0")}`));
  expect(artifacts.manifest.nodes.length, "one manifest node per data component").toBe(
    handles.length
  );
  for (const h of handles) {
    expect(nodeByHandle(artifacts.manifest, h), `${h} resolves to a node`).toBeDefined();
  }
}

/**
 * The manifest never names a tool the composer did not pin.
 *
 * This is a security boundary, not a tidiness check: the pinned set is what the
 * dashboard was authorized against, and a node naming anything outside it would
 * be a model choosing its own capability at hydrate time.
 */
export function assertToolsArePinned(artifacts: ComposedFor, pinned: Set<string>): void {
  for (const node of artifacts.manifest.nodes) {
    expect(pinned.has(node.tool), `node ${node.id}: tool "${node.tool}" is pinned`).toBe(true);
  }
}

export interface WaveReport {
  waves: ManifestNode[][];
  /** Node ids whose dependency is NOT satisfied by an earlier wave. Non-empty
   * exactly when the plan contains a cycle (topoWaves degrades rather than
   * looping, so the ordering silently stops being a valid topological one). */
  unordered: string[];
}

/**
 * Schedule the whole manifest and report whether the ordering is sound.
 *
 * Callers assert `unordered` is empty for acyclic plans. The cyclic corpus entry
 * asserts only that this RETURNS — the guarantee that matters there is that a
 * malformed plan cannot hang the scheduler.
 */
export function scheduleAll(manifest: PrivateExecutionManifest): WaveReport {
  const waves = selectWaves(
    manifest,
    manifest.nodes.map((n) => n.outputHandle)
  );
  const seen = new Set<string>();
  const unordered: string[] = [];
  const inManifest = new Set(manifest.nodes.map((n) => n.id));
  for (const wave of waves) {
    for (const node of wave) {
      for (const dep of node.dependsOn) {
        // Deps outside the manifest are somebody else's problem (the static gate
        // in validatePlan rejects them); only intra-manifest order is asserted.
        if (inManifest.has(dep) && !seen.has(dep)) unordered.push(node.id);
      }
    }
    for (const node of wave) seen.add(node.id);
  }
  const flat = waves.flat();
  expect(flat.length, "every selected node is scheduled exactly once").toBe(
    new Set(flat.map((n) => n.id)).size
  );
  return { waves, unordered };
}

const OMNI = Symbol("resolved-dependency");

/**
 * A stand-in for a completed node's raw output that answers ANY dotted path.
 *
 * Needed because a generated plan invents its own `{{nodes.x.output.a.b[0].c}}`
 * paths, and the invariant under test is "a dependency that HAS run leaves no
 * hole in the arguments" — not "the composer guessed the tool's response shape",
 * which is validatePlan's job against the live tool.
 */
function omniOutput(): unknown {
  const proxy: unknown = new Proxy([] as unknown[], {
    get(_t, prop) {
      if (prop === OMNI) return true;
      return proxy;
    },
    // resolvePath gates every named lookup on Object.hasOwn, which reads a
    // property DESCRIPTOR rather than calling `get`. Without this trap the
    // stand-in would answer "no such property" to everything and the invariant
    // below would pass by never resolving anything.
    getOwnPropertyDescriptor() {
      return { configurable: true, enumerable: true, writable: true, value: proxy };
    },
  });
  return proxy;
}

function isResolvedDep(v: unknown): boolean {
  return typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[OMNI] === true;
}

/** Paths in a resolved argument object whose value JSON cannot carry. */
function lossyPaths(value: unknown, at = "$"): string[] {
  if (isResolvedDep(value)) return [];
  if (value === undefined) return [at];
  if (typeof value === "function") return [at];
  if (typeof value === "number" && !Number.isFinite(value)) return [at];
  if (Array.isArray(value)) return value.flatMap((v, i) => lossyPaths(v, `${at}[${i}]`));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => lossyPaths(v, `${at}.${k}`));
  }
  return [];
}

/**
 * Resolve every node's arguments in scheduled order and assert the two things a
 * tool call must be able to rely on.
 *
 * `undefined` is the dangerous one. It is not an error anywhere in the chain —
 * `resolvePath` returns it for a miss, and `JSON.stringify` DROPS the key — so
 * an unresolved template turns into a tool invoked without an argument it
 * required. That reads downstream as "the tool returned the wrong thing", which
 * is about as far from the cause as a bug can get.
 */
export function assertParamsResolve(
  report: WaveReport,
  expectedHoles: string[] = [],
  userId = "u_test",
  now = new Date("2026-01-15T12:00:00.000Z")
): void {
  const raw = new Map<string, unknown>();
  const holes: string[] = [];
  for (const wave of report.waves) {
    for (const node of wave) {
      const params = resolveParams(node, raw, userId, now);
      expect(params.__user, `node ${node.id}: viewer identity injected`).toBe(userId);
      // A cyclic plan is EXPECTED to leave holes — that is what makes it broken.
      // Asserting it here would just re-test the cycle, so skip those nodes and
      // let the scheduling assertion carry them.
      if (report.unordered.includes(node.id)) continue;
      if (lossyPaths(params).length > 0) holes.push(node.id);
    }
    for (const node of wave) raw.set(node.id, omniOutput());
  }
  // Asserted as an EQUALITY, both ways. A new hole is a regression; a hole that
  // stopped reproducing means the underlying gap was fixed and the entry
  // declaring it is now lying about the system.
  expect(holes.sort(), "nodes whose arguments do not survive JSON").toEqual(
    [...expectedHoles].sort()
  );
}

/**
 * The viewer's identity is set by the server and by nothing else.
 *
 * Both a plan param and a filter override are model- or user-supplied strings
 * landing in the same object, so this asserts the injection wins over both —
 * an RBAC failure otherwise, since `__user` is what the tools scope on.
 */
export function assertUserIdUnspoofable(node: ManifestNode): void {
  const spoofed: ManifestNode = {
    ...node,
    params: { ...node.params, __user: "u_attacker" },
    filterable: [...(node.filterable ?? []), "__user"],
  };
  const out = resolveParams(spoofed, new Map(), "u_real", new Date(), undefined, {
    __user: "u_attacker",
  });
  expect(out.__user).toBe("u_real");
}

export type ComposedFor = ReturnType<typeof planToArtifacts>;

/** Compose a plan against pins derived from its own tools, then assert everything. */
export function assertAllInvariants(
  plan: ComposePlan,
  opts: {
    acyclic: boolean;
    /**
     * Node ids KNOWN to end up with an argument that JSON cannot carry — see
     * `assertParamsResolve`. Declaring one characterizes an existing gap so it
     * stays visible; leaving it undeclared makes any such hole a failure.
     */
    unresolvedParams?: string[];
  }
): ComposedFor {
  const tools = new Set(
    plan.components.flatMap((c) => (c.dataPlan === undefined ? [] : [c.dataPlan.tool]))
  );
  const pins = new Map([...tools].map((t) => [t, `sha-${t}`]));
  const artifacts = planToArtifacts(plan, "bp_test", "Test", pins);

  assertGeometry(plan, artifacts);
  assertHandles(plan, artifacts);
  assertToolsArePinned(artifacts, tools);

  const report = scheduleAll(artifacts.manifest);
  if (opts.acyclic)
    expect(report.unordered, "dependencies run before their dependents").toEqual([]);
  assertParamsResolve(report, opts.unresolvedParams);
  for (const node of artifacts.manifest.nodes) assertUserIdUnspoofable(node);

  return artifacts;
}
