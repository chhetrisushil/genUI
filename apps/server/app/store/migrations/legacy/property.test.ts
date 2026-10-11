import { type Experience, replay } from "@loom-ui/core";
import { mintVersionHash } from "@loom-ui/core/log";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { synthesizeIntent } from "../../../authoring/intent";
// apps/server/app/store/migrations/legacy/property.test.ts
import { applyLegacyOperation } from "./apply";
import { builtinSpec, container, draft, scriptSpec, stamp, widget } from "./fixtures.test-support";
import { blockingFindings, blueprintToExperience, opToOperations } from "./forward";
import {
  type LegacyBlueprint,
  type LegacyLayoutNode,
  type LegacyOperation,
  walkLegacy,
} from "./model";
import { proveIdentity } from "./roundtrip";

// Random trees and random recorded histories, driven by a stream of integers (so fast-check can
// shrink a failure to a short stream). Every op is applied by the OLD reducer, so every version
// is what `blueprint_versions` would hold; ops the reducer refuses are skipped.

const INTENT = synthesizeIntent("property");
const KEYS = ["0", "5", "G", "M", "M", "T", "U", "a", "k", "z", "kV", "M5"];
const TYPES = ["metric_card", "data_table", "timeseries_chart", "status_card", "note"];
const TOOLS = [
  "sales.summary",
  "sales.top_products",
  "inventory.levels",
  "sales.revenue_timeseries",
  "products.list",
];
const TITLES: Array<string | { kind: "localized"; key: string; defaultMessage: string }> = [
  "Revenue",
  "Top products",
  "Stock",
  { kind: "localized", key: "k.rev", defaultMessage: "Revenue" },
  { kind: "localized", key: "Same", defaultMessage: "Same" },
];

class Pick {
  constructor(private readonly xs: readonly number[]) {}
  private i = 0;
  next(n: number): number {
    const v = this.xs[this.i % Math.max(1, this.xs.length)] ?? 0;
    this.i++;
    return n <= 0 ? 0 : Math.abs(v) % n;
  }
  of<T>(xs: readonly T[]): T {
    return xs[this.next(xs.length)] as T;
  }
  get spent(): boolean {
    return this.i >= this.xs.length * 3;
  }
}

function nodes(bp: LegacyBlueprint): LegacyLayoutNode[] {
  const out: LegacyLayoutNode[] = [];
  walkLegacy(bp.layout, (n) => out.push(n));
  return out;
}

function genOp(p: Pick, bp: LegacyBlueprint, uid: { n: number }, nested = false): LegacyOperation {
  const all = nodes(bp);
  const widgets = all.filter((n) => n.kind === "widget");
  const containers = all.filter((n) => n.kind === "container");
  const handles = Object.keys(bp.providers);
  const handle = () => (handles.length > 0 && p.next(3) > 0 ? p.of(handles) : `OPQ_${p.next(3)}`);
  switch (p.next(nested ? 7 : 8)) {
    case 0:
    case 1: {
      const id = `n${uid.n++}`;
      const isC = p.next(4) === 0;
      const node: LegacyLayoutNode = isC
        ? container(id, p.of(KEYS), [], {
            direction: p.of(["row", "column", "grid"] as const),
            span: 1 + p.next(12),
          })
        : widget(id, p.of(KEYS), {
            span: 1 + p.next(12),
            component: { name: p.of(TYPES), version: "1.0.0" },
            props: p.next(2) === 0 ? { title: p.of(TITLES) } : {},
            ...(p.next(3) === 0
              ? { binding: { opaqueHandle: handle(), priority: p.of(["P0", "P1", "P2"] as const) } }
              : {}),
          });
      return { type: "insertNode", parentId: (p.of(containers) as LegacyLayoutNode).id, node };
    }
    case 2:
      return { type: "removeNode", nodeId: (p.of(all) as LegacyLayoutNode).id };
    case 3:
      return {
        type: "moveNode",
        nodeId: (p.of(all) as LegacyLayoutNode).id,
        newParentId: (p.of(containers) as LegacyLayoutNode).id,
        newOrder: p.of(KEYS),
      };
    case 4: {
      const patch: Record<string, unknown> = {};
      if (p.next(2) === 0) patch.title = p.of(TITLES);
      if (p.next(2) === 0) patch.unit = p.of(["USD", "EUR"]);
      if (p.next(4) === 0) patch.role = p.of(["what", "why"]);
      return {
        type: "setProps",
        nodeId: ((widgets.length > 0 ? p.of(widgets) : p.of(all)) as LegacyLayoutNode).id,
        patch,
      };
    }
    case 5: {
      const h = handle();
      const t = p.of(TOOLS);
      return {
        type: "remapProvider",
        opaqueHandle: h,
        spec: p.next(3) === 0 ? scriptSpec(h, t, `(() => ${p.next(100)})()`) : builtinSpec(h, t),
      };
    }
    case 6:
      return {
        type: "bindProvider",
        nodeId: ((widgets.length > 0 ? p.of(widgets) : p.of(all)) as LegacyLayoutNode).id,
        opaqueHandle: handle(),
        ...(p.next(2) === 0 ? { priority: p.of(["P0", "P1", "P2"] as const) } : {}),
      };
    default: {
      const sub: LegacyOperation[] = [];
      let cur = bp;
      for (let i = 0; i < 1 + p.next(3); i++) {
        const o = genOp(p, cur, uid, true);
        const r = applyLegacyOperation(cur, o);
        if (r.ok) {
          sub.push(o);
          cur = r.value;
        }
      }
      return { type: "prompt", text: "p", materialized: sub };
    }
  }
}

function history(xs: readonly number[]): { versions: LegacyBlueprint[]; ops: LegacyOperation[] } {
  const p = new Pick(xs);
  const uid = { n: 0 };
  let cur = draft(container("root", "U", [widget("seed", "G", { props: { title: "Seed" } })]));
  const versions = [cur];
  const ops: LegacyOperation[] = [];
  while (!p.spent && ops.length < 25) {
    const op = genOp(p, cur, uid);
    const r = applyLegacyOperation(cur, op);
    if (!r.ok) continue;
    const next = stamp({ ...r.value, parents: r.value === cur ? cur.parents : [cur.versionHash] });
    ops.push(op);
    versions.push(next);
    cur = next;
  }
  return { versions, ops };
}

const stream = fc.array(fc.integer({ min: 0, max: 100000 }), { minLength: 4, maxLength: 80 });

const stats = {
  clean: 0,
  cleanWithProvider: 0,
  cleanWithScript: 0,
  replayed: 0,
  replayedPrompt: 0,
  blocked: 0,
};

describe("properties over random histories", () => {
  it("every version without a blocking finding projects back to itself modulo the closed list", () => {
    fc.assert(
      fc.property(stream, (xs) => {
        const { versions } = history(xs);
        const hashes = new Map<string, string>();
        for (const v of versions) {
          const proof = proveIdentity(v, {
            intent: INTENT,
            parents: v.parents.map((x) => hashes.get(x) ?? x),
          });
          if (proof.forward.experience)
            hashes.set(v.versionHash, proof.forward.experience.versionHash);
          if (blockingFindings(proof.findings).length === 0) {
            stats.clean++;
            if (Object.keys(v.providers).length > 0) stats.cleanWithProvider++;
            if (Object.values(v.providers).some((q) => q.reshaping.scriptRef !== ""))
              stats.cleanWithScript++;
            expect(proof.differences).toEqual([]);
            expect(proof.ok).toBe(true);
          } else stats.blocked++;
        }
      }),
      { numRuns: 150 }
    );
    // not vacuous: the generator reaches providers, scripts, and the blocking branch
    expect(stats.clean).toBeGreaterThan(200);
    expect(stats.cleanWithProvider).toBeGreaterThan(20);
    expect(stats.cleanWithScript).toBeGreaterThan(5);
    expect(stats.blocked).toBeGreaterThan(5);
  });

  it("replay(F(genesis), F(ops), legacyBind) reproduces F(version) at every op record", () => {
    fc.assert(
      fc.property(stream, (xs) => {
        const { versions, ops } = history(xs);
        const hashes = new Map<string, string>();
        const f = (v: LegacyBlueprint): Experience | undefined => {
          const r = blueprintToExperience(v, {
            intent: INTENT,
            parents: v.parents.map((x) => hashes.get(x) ?? x),
          });
          if (r.experience) hashes.set(v.versionHash, r.experience.versionHash);
          return r.experience;
        };
        let prev = f(versions[0] as LegacyBlueprint);
        for (let i = 0; i < ops.length; i++) {
          const next = f(versions[i + 1] as LegacyBlueprint);
          const conv = opToOperations(ops[i], versions[i]);
          if (prev === undefined || next === undefined) {
            prev = next;
            continue; // an unconvertible snapshot has nothing to compare
          }
          if (conv.ops.length === 0) {
            expect(versions[i + 1]?.versionHash).toBe(versions[i]?.versionHash);
          } else {
            const res = replay(prev, conv.ops, { legacyBind: true });
            expect(res.ok, `${ops[i]?.type}: ${res.ok ? "" : res.finding.message}`).toBe(true);
            if (res.ok) expect(mintVersionHash(res.value)).toBe(next.versionHash);
            stats.replayed++;
            if (ops[i]?.type === "prompt") stats.replayedPrompt++;
          }
          prev = next;
        }
      }),
      { numRuns: 150 }
    );
    expect(stats.replayed).toBeGreaterThan(300);
    expect(stats.replayedPrompt).toBeGreaterThan(10);
  });
});
