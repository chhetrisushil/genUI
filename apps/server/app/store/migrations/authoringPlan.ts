import { createHash } from "node:crypto";
import { type Blueprint, blueprintArtifact, stableStringify } from "@genui/shared";
import { type FamilyLookup, familyRootTitle } from "../../authoring/intent";
import {
  type OrderKeyRemap,
  buildOrderKeyRemap,
  layoutOrderKeys,
  operationOrderKeys,
} from "../../authoring/orderKeys";

// ── The rehash migration's PURE analysis (plan 4.2 - 4.5, A3) ─────────────────
// Everything the migration decides BEFORE it touches a row: which lineages are still legacy,
// which lineage OWNS each version (U5: the fork defect stored a child's versions under the
// parent's blueprintId), the order-key families, the order the versions must be converted in,
// and the old content address (the tamper check). No I/O, so it is unit-testable.

/** The old content address shape: `v_` + 40 hex. */
export const LEGACY_HASH = /^v_[0-9a-f]{40}$/;
export const isLegacyHash = (h: string): boolean => LEGACY_HASH.test(h);

export interface VersionRow {
  versionHash: string;
  blueprintId: string;
  parents: string[];
  layout: unknown;
  providers: unknown;
  vocabularyFloor: unknown;
  meta: unknown;
  createdAt: Date;
}
export interface LineageRow {
  id: string;
  title: string;
  ownerId: string;
  genesisVersion: string;
  headVersion: string;
  forkedFrom: string | null;
  sourceKind: string;
  createdAt: Date;
}
export interface OpRow {
  id: string;
  blueprintId: string;
  seq: number;
  baseVersion: string;
  resultVersion: string;
  op: unknown;
  author: string;
  createdAt: Date;
}
export interface LegacyData {
  versions: Map<string, VersionRow>;
  lineages: Map<string, LineageRow>;
  /** Per lineage, in seq order. */
  ops: Map<string, OpRow[]>;
}
/** An already-converted version (a row of `authoring_hash_map`). */
export interface Mapped {
  newHash: string;
  lineageId: string;
}

/** The blueprint a stored row holds, in the shape `Blueprint` parses. */
export const blueprintOf = (v: VersionRow): unknown => ({
  blueprintId: v.blueprintId,
  versionHash: v.versionHash,
  parents: v.parents,
  layout: v.layout,
  providers: v.providers,
  vocabularyFloor: v.vocabularyFloor,
  meta: v.meta,
});

/**
 * The OLD content address of a blueprint, recomputed (store/blueprints.ts `hashBlueprint`). A stored
 * row whose recomputed address differs from its key was changed after it was addressed: tampered.
 */
export function legacyHashOf(bp: Blueprint): string {
  return `v_${createHash("sha256")
    .update(stableStringify(blueprintArtifact({ ...bp, versionHash: "" })))
    .digest("hex")
    .slice(0, 40)}`;
}

export interface Unresolved {
  code: "parent-missing" | "parent-cycle";
  message: string;
}

export interface Analysis {
  /** Lineages still in the old world (their genesis is a `v_` hash), sorted. */
  legacyLineages: string[];
  /** Lineages already in the new world (itests, a previous run): never touched. */
  newWorld: string[];
  /** old version hash -> the lineage that OWNS it (its `experienceId`). */
  owner: Map<string, string>;
  /** version -> the OTHER lineages whose op logs claim it (same hash made twice). */
  sharedOwners: Map<string, string[]>;
  /** owner id -> its family id (connected through fork barriers, merges and version parents). */
  familyOf: Map<string, string>;
  /** family id -> its remap (only the keys that change). */
  remaps: Map<string, OrderKeyRemap>;
  /** family id -> members, sorted. */
  members: Map<string, string[]>;
  /** Families whose invalid keys cannot be re-keyed order-preservingly. */
  unrepresentable: Map<string, string[]>;
  /** The versions to convert, parents first. */
  toConvert: string[];
  unresolved: Map<string, Unresolved>;
  titleOf: (ownerId: string) => string | undefined;
}

class UnionFind {
  private parent = new Map<string, string>();
  find(x: string): string {
    let r = x;
    for (;;) {
      const p = this.parent.get(r);
      if (p === undefined || p === r) break;
      r = p;
    }
    // path compression
    let c = x;
    while (c !== r) {
      const n = this.parent.get(c) as string;
      this.parent.set(c, r);
      c = n;
    }
    if (!this.parent.has(r)) this.parent.set(r, r);
    return r;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    // the smaller id is the root: the family id is its smallest member, deterministically
    if (ra < rb) this.parent.set(rb, ra);
    else this.parent.set(ra, rb);
  }
}

const byCreated = (a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }) =>
  a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function analyse(
  data: LegacyData,
  mapped: ReadonlyMap<string, Mapped>,
  persistedRemaps: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map()
): Analysis {
  const legacyLineages: string[] = [];
  const newWorld: string[] = [];
  for (const l of [...data.lineages.values()].sort((a, b) => (a.id < b.id ? -1 : 1)))
    (isLegacyHash(l.genesisVersion) ? legacyLineages : newWorld).push(l.id);

  // ── Ownership (U5). Ops first, then a lineage's own genesis, then the stored blueprint id. ──
  const claims = new Map<string, string[]>();
  const ordered = legacyLineages
    .map((id) => data.lineages.get(id) as LineageRow)
    .sort((a, b) => byCreated(a, b));
  for (const l of ordered)
    for (const o of data.ops.get(l.id) ?? []) {
      if (o.resultVersion === o.baseVersion) continue; // a no-op record owns nothing
      const list = claims.get(o.resultVersion) ?? [];
      if (!list.includes(l.id)) list.push(l.id);
      claims.set(o.resultVersion, list);
    }
  const ownGenesis = new Map<string, string>();
  for (const l of ordered) {
    const v = data.versions.get(l.genesisVersion);
    if (v !== undefined && v.blueprintId === l.id) ownGenesis.set(l.genesisVersion, l.id);
  }
  const owner = new Map<string, string>();
  const sharedOwners = new Map<string, string[]>();
  for (const [hash, v] of data.versions) {
    const m = mapped.get(hash);
    if (m !== undefined) {
      owner.set(hash, m.lineageId);
      continue;
    }
    const c = claims.get(hash);
    if (c !== undefined && c.length > 0) {
      owner.set(hash, c[0] as string);
      if (c.length > 1) sharedOwners.set(hash, c.slice(1));
    } else owner.set(hash, ownGenesis.get(hash) ?? v.blueprintId);
  }

  // ── Families: connected through fork barriers, genesis, and version parents. ──
  const uf = new UnionFind();
  for (const id of owner.values()) uf.find(id);
  for (const l of data.lineages.values()) {
    uf.find(l.id);
    for (const h of [l.forkedFrom, l.genesisVersion]) {
      const o = h === null ? undefined : owner.get(h);
      if (o !== undefined) uf.union(l.id, o);
    }
  }
  for (const [hash, v] of data.versions)
    for (const p of v.parents) {
      const po = owner.get(p);
      if (po !== undefined) uf.union(owner.get(hash) as string, po);
    }
  const familyOf = new Map<string, string>();
  const members = new Map<string, string[]>();
  for (const id of new Set([...owner.values(), ...data.lineages.keys()])) {
    const f = uf.find(id);
    familyOf.set(id, f);
    const list = members.get(f) ?? [];
    list.push(id);
    members.set(f, list);
  }
  for (const list of members.values()) list.sort();

  // ── Order keys, per family: every key in snapshots AND ops. ──
  const keys = new Map<string, Set<string>>();
  const keySet = (f: string): Set<string> => {
    let s = keys.get(f);
    if (s === undefined) keys.set(f, (s = new Set()));
    return s;
  };
  for (const [hash, v] of data.versions) {
    const f = familyOf.get(owner.get(hash) as string) as string;
    try {
      layoutOrderKeys(v.layout as never, keySet(f));
    } catch {
      /* a malformed layout is reported by the converter */
    }
  }
  for (const id of legacyLineages) {
    const f = familyOf.get(id) as string;
    for (const o of data.ops.get(id) ?? [])
      try {
        operationOrderKeys(o.op as never, keySet(f));
      } catch {
        /* reported by the op converter */
      }
  }
  const remaps = new Map<string, OrderKeyRemap>();
  const unrepresentable = new Map<string, string[]>();
  for (const [f, s] of keys) {
    const persisted = persistedRemaps.get(f);
    if (persisted !== undefined && persisted.size > 0) {
      remaps.set(f, { map: persisted, unrepresentable: [] });
      continue;
    }
    const r = buildOrderKeyRemap(s);
    if (r.unrepresentable.length > 0) unrepresentable.set(f, [...r.unrepresentable]);
    remaps.set(f, r);
  }

  // ── Conversion order: parents first, in waves (deterministic: created_at, hash). ──
  const pending = new Map<string, VersionRow>();
  for (const [h, v] of data.versions) if (!mapped.has(h)) pending.set(h, v);
  const waiting = new Map<string, number>();
  const children = new Map<string, string[]>();
  const unresolved = new Map<string, Unresolved>();
  for (const [h, v] of pending) {
    let n = 0;
    for (const p of new Set(v.parents)) {
      if (mapped.has(p)) continue;
      if (!pending.has(p)) {
        unresolved.set(h, {
          code: "parent-missing",
          message: `parent ${p} is not a stored version`,
        });
        continue;
      }
      n += 1;
      const c = children.get(p) ?? [];
      c.push(h);
      children.set(p, c);
    }
    waiting.set(h, n);
  }
  const sortKey = (h: string) => ({ createdAt: (pending.get(h) as VersionRow).createdAt, id: h });
  const toConvert: string[] = [];
  let wave = [...pending.keys()].filter((h) => waiting.get(h) === 0 && !unresolved.has(h));
  while (wave.length > 0) {
    wave.sort((a, b) => byCreated(sortKey(a), sortKey(b)));
    const next: string[] = [];
    for (const h of wave) {
      toConvert.push(h);
      for (const c of children.get(h) ?? []) {
        const left = (waiting.get(c) as number) - 1;
        waiting.set(c, left);
        if (left === 0 && !unresolved.has(c)) next.push(c);
      }
    }
    wave = next;
  }
  const placed = new Set(toConvert);
  for (const h of pending.keys())
    if (!placed.has(h) && !unresolved.has(h))
      unresolved.set(h, {
        code: "parent-cycle",
        message: "an ancestor is missing or unresolved, or the ancestry is cyclic",
      });

  // ── Intent (plan 4.4): the family root's title. ──
  const lookup: FamilyLookup = {
    lineage: (id) => data.lineages.get(id),
    lineageOfVersion: (h) => owner.get(h),
  };
  const titleOf = (ownerId: string): string | undefined => familyRootTitle(ownerId, lookup);

  return {
    legacyLineages,
    newWorld,
    owner,
    sharedOwners,
    familyOf,
    remaps,
    members,
    unrepresentable,
    toConvert,
    unresolved,
    titleOf,
  };
}
