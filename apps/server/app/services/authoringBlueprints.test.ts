import { type Experience, walk } from "@loomwork/ui-core";
import { seal } from "@loomwork/ui-core/log";
import { describe, expect, it } from "vitest";
import { reduceAuthoringOp } from "../flows/apply-authoring-operation/flow";
import { headOf, insert, quickJsSpec, testService, widget } from "./authoringFixtures.test-support";
import type { InMemoryAuthoringStore } from "./authoringStore.test-support";

const nodeIds = (e: Experience): string[] => {
  const ids: string[] = [];
  walk(e.root, (n) => ids.push(n.id));
  return ids;
};

async function seeded(title = "Ops board") {
  const t = testService();
  const bp = await t.svc.createBlueprint({ ownerId: "alice", title });
  return { ...t, id: bp.lineage.id, genesis: bp.head };
}

describe("createBlueprint", () => {
  it("seals a genesis stamped with the lineage id and an intent from the title", async () => {
    const { svc, id, genesis } = await seeded();
    expect(genesis.experienceId).toBe(id);
    expect(genesis.versionHash).toMatch(/^sha256:/);
    expect(genesis.parents).toEqual([]);
    expect(genesis.intent).toEqual({ objective: "Ops board", source: "user" });
    expect(genesis.vocabularyFloor).toEqual({ types: [] });
    const view = await svc.loadHead(id);
    expect(view.lineage.genesisVersion).toBe(genesis.versionHash);
    expect(view.lineage.headVersion).toBe(genesis.versionHash);
  });

  it("an empty title gets the untitled objective (Intent.objective is min(1))", async () => {
    const t = testService();
    const bp = await t.svc.createBlueprint({ ownerId: "alice", title: "" });
    expect(bp.head.intent.objective).toBe("Untitled blueprint");
  });

  it("a supplied root nested past the limit is refused (422), nothing stored", async () => {
    const t = testService();
    let node: Record<string, unknown> = {
      id: "leaf",
      order: "V",
      kind: "container",
      direction: "column",
      span: 12,
      children: [],
    };
    for (let i = 0; i < 300; i++)
      node = {
        id: `c${i}`,
        order: "V",
        kind: "container",
        direction: "column",
        span: 12,
        children: [node],
      };
    await expect(
      t.svc.createBlueprint({ ownerId: "alice", title: "deep", root: node as never })
    ).rejects.toMatchObject({ status: 422 });
    expect((t.store as InMemoryAuthoringStore).lineages.size).toBe(0);
  });
});

describe("applyOp", () => {
  it("advances the head by one version with the op recorded against its base", async () => {
    const { svc, id, genesis } = await seeded();
    const r = await svc.applyOp({
      blueprintId: id,
      op: insert("root", widget("w1", "V")),
      author: "alice",
    });
    expect(r.ok).toBe(true);
    expect(r.head?.parents).toEqual([genesis.versionHash]);
    expect(r.head?.experienceId).toBe(id);
    expect(r.head?.meta).toEqual({
      author: "alice",
      createdAt: "2026-10-11T00:00:00.000Z",
      sourceKind: "prompt",
    });
    expect(r.op).toMatchObject({
      seq: 0,
      baseVersion: genesis.versionHash,
      resultVersion: r.versionHash,
    });
    expect((await svc.loadHead(id)).lineage.headVersion).toBe(r.versionHash);
    expect(nodeIds(await headOf(svc, id))).toEqual(["root", "w1"]);
  });

  it("a stale expectedHead is a 409 (loom-ui applyAt) and appends nothing", async () => {
    const { svc, store, id, genesis } = await seeded();
    await svc.applyOp({ blueprintId: id, op: insert("root", widget("w1", "V")), author: "alice" });
    await expect(
      svc.applyOp({
        blueprintId: id,
        op: insert("root", widget("w2", "W")),
        author: "alice",
        expectedHead: genesis.versionHash,
      })
    ).rejects.toMatchObject({ status: 409, message: "head has moved — reload before editing" });
    expect((await store.listOperations(id)).length).toBe(1);
  });

  it("a matching expectedHead applies", async () => {
    const { svc, id, genesis } = await seeded();
    const r = await svc.applyOp({
      blueprintId: id,
      op: insert("root", widget("w1", "V")),
      author: "alice",
      expectedHead: genesis.versionHash,
    });
    expect(r.ok).toBe(true);
  });

  it("a writer that lands between our read and our write loses the head compare-and-set (409)", async () => {
    const { svc, store, hooks, id } = await seeded();
    let once = true;
    hooks.beforeReduce = async () => {
      if (!once) return;
      once = false;
      // A concurrent writer commits first.
      await svc.applyOp({
        blueprintId: id,
        op: insert("root", widget("rival", "V")),
        author: "bob",
      });
    };
    await expect(
      svc.applyOp({ blueprintId: id, op: insert("root", widget("w1", "W")), author: "alice" })
    ).rejects.toMatchObject({ status: 409 });
    const log = await store.listOperations(id);
    expect(log.map((o) => o.author)).toEqual(["bob"]); // alice's write left nothing behind
    expect(nodeIds(await headOf(svc, id))).toEqual(["root", "rival"]);
  });

  it("an invalid or refused op is { ok: false } and appends nothing", async () => {
    const { svc, store, id } = await seeded();
    const bad = await svc.applyOp({ blueprintId: id, op: { type: "nonsense" }, author: "alice" });
    expect(bad.ok).toBe(false);
    const missing = await svc.applyOp({
      blueprintId: id,
      op: { type: "removeNode", nodeId: "ghost" },
      author: "alice",
    });
    expect(missing.ok).toBe(false);
    expect(missing.finding?.severity).toBe("error");
    expect(await store.listOperations(id)).toEqual([]);
  });

  it("never grants declassify: a declassifyHandle op is refused and appends nothing", async () => {
    const { svc, store, id } = await seeded();
    const r = await svc.applyOp({
      blueprintId: id,
      op: { type: "declassifyHandle", handle: "h" },
      author: "alice",
    });
    expect(r.ok).toBe(false);
    expect(r.finding?.code).toBe("declassify-not-allowed");
    expect(await store.listOperations(id)).toEqual([]);
  });

  it("a provider whose script is not in the content store is a 422 and lands nothing", async () => {
    const { svc, store, id } = await seeded();
    const address = "sha256:".concat("0".repeat(64));
    await expect(
      svc.applyOp({
        blueprintId: id,
        op: { type: "remapProvider", handle: "h", spec: quickJsSpec("h", address) },
        author: "alice",
      })
    ).rejects.toMatchObject({ status: 422 });
    expect(await store.listOperations(id)).toEqual([]);
    // …and once the script exists the same op lands.
    const real = (store as InMemoryAuthoringStore).addScript("return input;");
    const ok = await svc.applyOp({
      blueprintId: id,
      op: { type: "remapProvider", handle: "h", spec: quickJsSpec("h", real) },
      author: "alice",
    });
    expect(ok.ok).toBe(true);
  });

  it("an unknown blueprint is a 404", async () => {
    const { svc } = await seeded();
    await expect(
      svc.applyOp({ blueprintId: "nope", op: insert("root", widget("w", "V")), author: "a" })
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("landRefinement", () => {
  it("lands the materialised primitives as ONE prompt op and one version; scrub replays it", async () => {
    const { svc, store, id } = await seeded();
    const r = await svc.landRefinement({
      blueprintId: id,
      instruction: "add two cards",
      materialized: [insert("root", widget("a", "V")), insert("root", widget("b", "W"))],
      summary: "added 2",
      author: "alice",
    });
    expect(r).toMatchObject({ ok: true, summary: "added 2", opCount: 2 });
    const log = await store.listOperations(id);
    expect(log.length).toBe(1);
    expect(log[0]?.op.type).toBe("prompt");
    expect(nodeIds(await headOf(svc, id))).toEqual(["root", "a", "b"]);
    expect((await svc.scrubBlueprint({ blueprintId: id })).matchesStored).toBe(true);
  });

  it("a primitive that does not apply lands nothing", async () => {
    const { svc, store, id } = await seeded();
    const r = await svc.landRefinement({
      blueprintId: id,
      instruction: "bad",
      materialized: [insert("root", widget("a", "V")), { type: "removeNode", nodeId: "ghost" }],
      author: "alice",
    });
    expect(r.ok).toBe(false);
    expect(await store.listOperations(id)).toEqual([]);
  });
});

describe("fork (U5: versions are stamped with the OWNING lineage)", () => {
  it("a fork's first edit is a version of the CHILD lineage, and scrub of the fork matches", async () => {
    const { svc, store, id: parentId } = await seeded();
    await svc.applyOp({
      blueprintId: parentId,
      op: insert("root", widget("w1", "V")),
      author: "alice",
    });
    const fork = await svc.forkBlueprint({ blueprintId: parentId, ownerId: "alice" });
    const childId = fork.lineage.id;
    expect(fork.lineage.forkedFrom).toBe(fork.lineage.genesisVersion);
    expect(fork.head.experienceId).toBe(parentId); // the barrier is the PARENT's version

    const edit = await svc.applyOp({
      blueprintId: childId,
      op: insert("root", widget("w2", "W")),
      author: "alice",
    });
    expect(edit.head?.experienceId).toBe(childId);
    expect(edit.head?.parents).toEqual([fork.head.versionHash]);

    // The defect this fixes, shown directly: loom-ui's apply alone keeps the parent's id.
    const raw = reduceAuthoringOp({ base: fork.head, op: insert("root", widget("w2", "W")) });
    expect(raw.ok && raw.experience.experienceId).toBe(parentId);

    // Listed under the child, never the parent.
    const childVersions = (await svc.graphOf(childId)).versions.map((v) => v.versionHash);
    expect(childVersions).toEqual([fork.head.versionHash, edit.versionHash]); // barrier first, then own
    const parentVersions = (await svc.graphOf(parentId)).versions.map((v) => v.versionHash);
    expect(parentVersions).not.toContain(edit.versionHash);

    const scrub = await svc.scrubBlueprint({ blueprintId: childId });
    expect(scrub.matchesStored).toBe(true);
    expect(scrub.storedVersion).toBe(edit.versionHash);
    expect(nodeIds(scrub.reconstructed)).toEqual(["root", "w1", "w2"]);
    // The parent is untouched.
    expect(nodeIds(await headOf(svc, parentId))).toEqual(["root", "w1"]);
    expect((await store.listOperations(parentId)).length).toBe(1);
  });

  it("forks at an older version of its own history, and at an ancestor's", async () => {
    const { svc, id, genesis } = await seeded();
    await svc.applyOp({ blueprintId: id, op: insert("root", widget("w1", "V")), author: "a" });
    const atGenesis = await svc.forkBlueprint({
      blueprintId: id,
      ownerId: "a",
      atVersion: genesis.versionHash,
    });
    expect(atGenesis.head.versionHash).toBe(genesis.versionHash);
    // A fork of the fork reaches the original barrier through its ancestry.
    const second = await svc.forkBlueprint({
      blueprintId: atGenesis.lineage.id,
      ownerId: "a",
    });
    expect(second.head.versionHash).toBe(genesis.versionHash);
  });

  it("refuses a barrier that is not in the parent's history (no reading another lineage by hash)", async () => {
    const { svc, id } = await seeded();
    const other = await svc.createBlueprint({ ownerId: "carol", title: "private" });
    await expect(
      svc.forkBlueprint({ blueprintId: id, ownerId: "bob", atVersion: other.head.versionHash })
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      svc.forkBlueprint({ blueprintId: id, ownerId: "bob", atVersion: "sha256:nope" })
    ).rejects.toMatchObject({ status: 404 });
    await expect(svc.forkBlueprint({ blueprintId: "nope", ownerId: "bob" })).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("scrub", () => {
  it("reproduces every stored hash with zero reducer-model calls; uptoSeq truncates", async () => {
    const { svc, id } = await seeded();
    const v1 = await svc.applyOp({
      blueprintId: id,
      op: insert("root", widget("w1", "V")),
      author: "a",
    });
    await svc.applyOp({ blueprintId: id, op: insert("root", widget("w2", "W")), author: "a" });
    await svc.applyOp({
      blueprintId: id,
      op: { type: "setLabel", nodeId: "w1", label: { key: "t", fallback: "Revenue" } },
      author: "a",
    });
    const full = await svc.scrubBlueprint({ blueprintId: id });
    expect(full).toMatchObject({ atSeq: 2, matchesStored: true });
    expect(full.storedVersion).toBe((await svc.loadHead(id)).lineage.headVersion);
    const part = await svc.scrubBlueprint({ blueprintId: id, uptoSeq: 0 });
    expect(part).toMatchObject({ atSeq: 0, matchesStored: true, storedVersion: v1.versionHash });
    expect(nodeIds(part.reconstructed)).toEqual(["root", "w1"]);
  });

  it("a record that made no version (base == result: a refine that changed nothing, kept by the migration) leaves the chain where it was", async () => {
    const { svc, store, id } = await seeded();
    const v1 = await svc.applyOp({
      blueprintId: id,
      op: insert("root", widget("w1", "V")),
      author: "a",
    });
    const log = (store as InMemoryAuthoringStore).ops.get(id) ?? [];
    log.push({
      ...(log[0] as (typeof log)[number]),
      id: "noop",
      seq: 1,
      baseVersion: v1.versionHash as string,
      resultVersion: v1.versionHash as string,
      op: { type: "prompt", text: "tidy", materialized: [] },
    });
    const s = await svc.scrubBlueprint({ blueprintId: id });
    expect(s.matchesStored).toBe(true);
    expect(s.atSeq).toBe(1);
    expect(s.storedVersion).toBe(v1.versionHash);
  });

  it("a base == result record is APPLIED, not skipped: an op that would really change the version fails matchesStored", async () => {
    const { svc, store, id } = await seeded();
    const v1 = await svc.applyOp({
      blueprintId: id,
      op: insert("root", widget("w1", "V")),
      author: "a",
    });
    const log = (store as InMemoryAuthoringStore).ops.get(id) ?? [];
    log.push({
      ...(log[0] as (typeof log)[number]),
      id: "lying-noop",
      seq: 1,
      baseVersion: v1.versionHash as string,
      resultVersion: v1.versionHash as string,
      op: insert("root", widget("w2", "V")),
    });
    const s = await svc.scrubBlueprint({ blueprintId: id });
    expect(s.matchesStored).toBe(false);
  });

  it("a lineage with no ops scrubs to its genesis at seq -1", async () => {
    const { svc, id, genesis } = await seeded();
    expect(await svc.scrubBlueprint({ blueprintId: id })).toMatchObject({
      atSeq: -1,
      matchesStored: true,
      storedVersion: genesis.versionHash,
    });
  });

  it("DETECTS a tampered history: a stored result hash that replay does not reproduce", async () => {
    const { svc, store, id } = await seeded();
    await svc.applyOp({ blueprintId: id, op: insert("root", widget("w1", "V")), author: "a" });
    const log = (store as InMemoryAuthoringStore).ops.get(id) ?? [];
    expect((await svc.scrubBlueprint({ blueprintId: id })).matchesStored).toBe(true); // not vacuous
    (log[0] as { resultVersion: string }).resultVersion = "sha256:forged";
    expect((await svc.scrubBlueprint({ blueprintId: id })).matchesStored).toBe(false);
  });

  it("a recorded bindProvider to an undeclared handle replays (legacyBind); a NEW write of it is refused", async () => {
    const { svc, store, id } = await seeded();
    const w = await svc.applyOp({
      blueprintId: id,
      op: insert("root", widget("w1", "V")),
      author: "a",
    });
    const bind = { type: "bindProvider", nodeId: "w1", handle: "ghost", priority: "P1" } as const;
    const strict = await svc.applyOp({ blueprintId: id, op: bind, author: "a" });
    expect(strict.ok).toBe(false);
    expect(strict.finding?.code).toBe("missing-provider");
    expect((await store.listOperations(id)).length).toBe(1);

    // History recorded before the strict rule: write it the way an old log holds it.
    const head = w.head as Experience;
    const old = reduceAuthoringOp({ base: head, op: bind, legacyBind: true });
    if (!old.ok) throw new Error("legacy bind must apply");
    const sealed = seal({ ...old.experience, experienceId: id });
    await store.land({
      lineageId: id,
      expectHead: head.versionHash,
      steps: [{ experience: sealed, op: { baseVersion: head.versionHash, op: bind, author: "a" } }],
      head: sealed.versionHash,
    });
    const scrub = await svc.scrubBlueprint({ blueprintId: id });
    expect(scrub).toMatchObject({
      atSeq: 1,
      matchesStored: true,
      storedVersion: sealed.versionHash,
    });
  });
});

describe("rebase", () => {
  it("replays a lineage's log onto a new base as a NEW lineage; the original is untouched", async () => {
    const { svc, id: aId } = await seeded();
    const fork = await svc.forkBlueprint({ blueprintId: aId, ownerId: "bob" });
    const bId = fork.lineage.id;
    await svc.applyOp({ blueprintId: bId, op: insert("root", widget("x", "V")), author: "bob" });
    await svc.applyOp({ blueprintId: bId, op: insert("root", widget("y", "W")), author: "bob" });
    // The trunk moves on.
    const z = await svc.applyOp({
      blueprintId: aId,
      op: insert("root", widget("z", "a")),
      author: "alice",
    });

    const r = await svc.rebaseBlueprint({
      blueprintId: bId,
      ontoVersion: z.versionHash as string,
      ownerId: "bob",
      author: "bob",
    });
    expect(r.ok).toBe(true);
    const newId = r.blueprintId as string;
    expect(newId).not.toBe(bId);
    const head = await headOf(svc, newId);
    expect(head.versionHash).toBe(r.headVersion);
    expect(head.experienceId).toBe(newId);
    expect(nodeIds(head).sort()).toEqual(["root", "x", "y", "z"]);
    const view = await svc.loadHead(newId);
    expect(view.lineage).toMatchObject({
      genesisVersion: z.versionHash,
      forkedFrom: z.versionHash,
      title: `${fork.lineage.title} (rebased)`,
    });
    expect((await svc.scrubBlueprint({ blueprintId: newId })).matchesStored).toBe(true);
    // Versions are new (rebased versions never inherit approval) and the original is intact.
    expect((await svc.graphOf(newId)).operations.length).toBe(2);
    expect(nodeIds(await headOf(svc, bId)).sort()).toEqual(["root", "x", "y"]);
    expect((await svc.loadHead(bId)).head.versionHash).not.toBe(head.versionHash);
  });

  it("a replay conflict returns the failing seq and leaves NO lineage behind", async () => {
    const { svc, store, id: aId } = await seeded();
    const fork = await svc.forkBlueprint({ blueprintId: aId, ownerId: "bob" });
    const bId = fork.lineage.id;
    await svc.applyOp({ blueprintId: bId, op: insert("root", widget("x", "V")), author: "bob" });
    await svc.applyOp({
      blueprintId: bId,
      op: { type: "setLabel", nodeId: "x", label: { key: "k", fallback: "X" } },
      author: "bob",
    });
    // The target lacks node x altogether: seq 0 inserts it, so make the conflict at seq 1 by
    // rebasing onto a version where x already exists with another parent shape.
    const trunk = await svc.applyOp({
      blueprintId: aId,
      op: insert("root", widget("x", "V")),
      author: "alice",
    });
    const before = (store as InMemoryAuthoringStore).lineages.size;
    const r = await svc.rebaseBlueprint({
      blueprintId: bId,
      ontoVersion: trunk.versionHash as string,
      ownerId: "bob",
      author: "bob",
    });
    expect(r).toMatchObject({ ok: false, conflictOpSeq: 0 }); // x already exists on the target
    expect(r.blueprintId).toBeUndefined();
    expect((store as InMemoryAuthoringStore).lineages.size).toBe(before);
  });

  it("rebase is STRICT: an op that fails strict validation on the target is a conflict at its seq, nothing lands", async () => {
    const { svc, store, id } = await seeded();
    const w = await svc.applyOp({
      blueprintId: id,
      op: insert("root", widget("w1", "V")),
      author: "a",
    });
    const bind = { type: "bindProvider", nodeId: "w1", handle: "ghost", priority: "P1" } as const;
    // Recorded history (legacyBind) holds a bind to a handle nobody declared.
    const head = w.head as Experience;
    const old = reduceAuthoringOp({ base: head, op: bind, legacyBind: true });
    if (!old.ok) throw new Error("legacy bind must apply");
    const sealed = seal({ ...old.experience, experienceId: id });
    await store.land({
      lineageId: id,
      expectHead: head.versionHash,
      steps: [{ experience: sealed, op: { baseVersion: head.versionHash, op: bind, author: "a" } }],
      head: sealed.versionHash,
    });
    const target = await svc.createBlueprint({ ownerId: "bob", title: "Target" });
    const before = (store as InMemoryAuthoringStore).lineages.size;
    const r = await svc.rebaseBlueprint({
      blueprintId: id,
      ontoVersion: target.head.versionHash,
      ownerId: "bob",
      author: "bob",
    });
    // seq 0 inserts w1 (fine); seq 1 is the undeclared bind: refused, so it is a conflict.
    expect(r).toMatchObject({ ok: false, conflictOpSeq: 1 });
    expect(r.error).toContain("ghost");
    expect(r.blueprintId).toBeUndefined();
    expect((store as InMemoryAuthoringStore).lineages.size).toBe(before);
  });

  it("rebasing a merge lineage, or one created with a supplied genesis root, is refused (rebase-unsupported), nothing lands", async () => {
    const { svc, store, id } = await seeded();
    const fa = await svc.forkBlueprint({ blueprintId: id, ownerId: "alice" });
    const fb = await svc.forkBlueprint({ blueprintId: id, ownerId: "bob" });
    const oa = await svc.applyOp({
      blueprintId: fa.lineage.id,
      op: insert("root", widget("na", "V")),
      author: "alice",
    });
    const ob = await svc.applyOp({
      blueprintId: fb.lineage.id,
      op: insert("root", widget("nb", "W")),
      author: "bob",
    });
    const m = await svc.mergeBlueprints({
      ourVersion: oa.versionHash as string,
      theirVersion: ob.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect(m.ok).toBe(true);
    const supplied = await svc.createBlueprint({
      ownerId: "alice",
      title: "Seeded root",
      root: {
        id: "root",
        order: "V",
        kind: "container",
        direction: "grid",
        span: 12,
        children: [widget("seed", "V")],
      },
    });
    const control = await svc.createBlueprint({ ownerId: "alice", title: "Plain" });
    const before = (store as InMemoryAuthoringStore).lineages.size;
    for (const source of [m.blueprintId as string, supplied.lineage.id]) {
      const r = await svc.rebaseBlueprint({
        blueprintId: source,
        ontoVersion: control.head.versionHash,
        ownerId: "alice",
        author: "alice",
      });
      expect(r).toMatchObject({ ok: false, code: "rebase-unsupported" });
      expect(r.blueprintId).toBeUndefined();
    }
    expect((store as InMemoryAuthoringStore).lineages.size).toBe(before);
    // Control: an ordinary lineage (empty default genesis) still rebases.
    const ok = await svc.rebaseBlueprint({
      blueprintId: control.lineage.id,
      ontoVersion: control.head.versionHash,
      ownerId: "alice",
      author: "alice",
    });
    expect(ok.ok).toBe(true);
    // A FORK of the merge lineage is an ordinary fork: its barrier is replaced by `onto`.
    const fm = await svc.forkBlueprint({ blueprintId: m.blueprintId as string, ownerId: "alice" });
    await svc.applyOp({
      blueprintId: fm.lineage.id,
      op: insert("root", widget("nf", "X")),
      author: "alice",
    });
    const fr = await svc.rebaseBlueprint({
      blueprintId: fm.lineage.id,
      ontoVersion: control.head.versionHash,
      ownerId: "alice",
      author: "alice",
    });
    expect(fr.ok).toBe(true);
    expect(nodeIds(await headOf(svc, fr.blueprintId as string)).sort()).toEqual(["nf", "root"]);
  });

  it("an unknown source or target is a 404", async () => {
    const { svc, id } = await seeded();
    await expect(
      svc.rebaseBlueprint({ blueprintId: "nope", ontoVersion: "x", ownerId: "a", author: "a" })
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      svc.rebaseBlueprint({
        blueprintId: id,
        ontoVersion: "sha256:nope",
        ownerId: "a",
        author: "a",
      })
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("merge", () => {
  async function twoForks() {
    const s = await seeded();
    const a = await s.svc.forkBlueprint({ blueprintId: s.id, ownerId: "alice", title: "ours" });
    const b = await s.svc.forkBlueprint({ blueprintId: s.id, ownerId: "bob", title: "theirs" });
    return { ...s, a: a.lineage.id, b: b.lineage.id };
  }

  it("a clean merge lands a 2-parent version as the genesis of a NEW lineage", async () => {
    const { svc, a, b } = await twoForks();
    const oa = await svc.applyOp({
      blueprintId: a,
      op: insert("root", widget("na", "V")),
      author: "alice",
    });
    const ob = await svc.applyOp({
      blueprintId: b,
      op: insert("root", widget("nb", "W")),
      author: "bob",
    });
    const m = await svc.mergeBlueprints({
      ourVersion: oa.versionHash as string,
      theirVersion: ob.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect(m.ok).toBe(true);
    expect(m.conflicts).toEqual([]);
    const view = await svc.loadHead(m.blueprintId as string);
    expect(view.lineage).toMatchObject({
      sourceKind: "merge",
      forkedFrom: oa.versionHash,
      genesisVersion: m.versionHash,
      // "theirs" is bob's lineage: the auto-title never lends a title the caller does not own.
      title: "ours + branch (merge)",
    });
    expect(view.head.parents).toEqual([oa.versionHash, ob.versionHash]);
    expect(view.head.experienceId).toBe(m.blueprintId);
    expect(nodeIds(view.head).sort()).toEqual(["na", "nb", "root"]);
    expect(view.head.intent).toEqual((await headOf(svc, a)).intent); // family intent, unchanged
  });

  it("the auto-title names both lineages only when the caller owns both", async () => {
    const s = await seeded();
    const a = await s.svc.forkBlueprint({ blueprintId: s.id, ownerId: "alice", title: "ours" });
    const b = await s.svc.forkBlueprint({ blueprintId: s.id, ownerId: "alice", title: "mine too" });
    const oa = await s.svc.applyOp({
      blueprintId: a.lineage.id,
      op: insert("root", widget("na", "V")),
      author: "alice",
    });
    const ob = await s.svc.applyOp({
      blueprintId: b.lineage.id,
      op: insert("root", widget("nb", "W")),
      author: "alice",
    });
    const m = await s.svc.mergeBlueprints({
      ourVersion: oa.versionHash as string,
      theirVersion: ob.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect((await s.svc.loadHead(m.blueprintId as string)).lineage.title).toBe(
      "ours + mine too (merge)"
    );
    // A third party merging the same operands learns neither title.
    const leaked = await s.svc.mergeBlueprints({
      ourVersion: oa.versionHash as string,
      theirVersion: ob.versionHash as string,
      ownerId: "mallory",
      author: "mallory",
    });
    expect((await s.svc.loadHead(leaked.blueprintId as string)).lineage.title).toBe(
      "branch + branch (merge)"
    );
  });

  it("an edit/edit conflict is returned with the ours-biased partial and NOTHING lands", async () => {
    const { svc, store, id } = await seeded();
    await svc.applyOp({ blueprintId: id, op: insert("root", widget("n", "V")), author: "x" });
    const fa = await svc.forkBlueprint({ blueprintId: id, ownerId: "alice" });
    const fb = await svc.forkBlueprint({ blueprintId: id, ownerId: "alice" });
    const oa = await svc.applyOp({
      blueprintId: fa.lineage.id,
      op: { type: "setLabel", nodeId: "n", label: { key: "k1", fallback: "Ours" } },
      author: "alice",
    });
    const ob = await svc.applyOp({
      blueprintId: fb.lineage.id,
      op: { type: "setLabel", nodeId: "n", label: { key: "k2", fallback: "Theirs" } },
      author: "bob",
    });
    const before = (store as InMemoryAuthoringStore).lineages.size;
    const m = await svc.mergeBlueprints({
      ourVersion: oa.versionHash as string,
      theirVersion: ob.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect(m.ok).toBe(false);
    expect(m.conflicts.map((c) => `${c.kind}:${c.ref}`)).toContain("edit/edit:n");
    expect(m.blueprintId).toBeUndefined();
    expect((store as InMemoryAuthoringStore).lineages.size).toBe(before);
    const label = m.partial && (m.partial.root.kind === "container" ? m.partial.root.children : []);
    expect(JSON.stringify(label)).toContain("Ours"); // ours wins in the partial
  });

  it("a localization KEY conflict (one key, two texts, from different nodes) blocks the merge", async () => {
    const { svc, store, a, b } = await twoForks();
    const oa = await svc.applyOp({
      blueprintId: a,
      op: insert("root", widget("na", "V", { label: { key: "title", fallback: "One" } })),
      author: "alice",
    });
    const ob = await svc.applyOp({
      blueprintId: b,
      op: insert("root", widget("nb", "W", { label: { key: "title", fallback: "Two" } })),
      author: "bob",
    });
    const before = (store as InMemoryAuthoringStore).lineages.size;
    const m = await svc.mergeBlueprints({
      ourVersion: oa.versionHash as string,
      theirVersion: ob.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect(m.ok).toBe(false);
    expect(m.conflicts.some((c) => c.kind === "message/message" && c.ref === "title")).toBe(true);
    expect((store as InMemoryAuthoringStore).lineages.size).toBe(before);
  });

  async function unrelated(titleA: string, titleB: string) {
    const t = testService();
    const one = await t.svc.createBlueprint({ ownerId: "alice", title: titleA });
    const two = await t.svc.createBlueprint({ ownerId: "bob", title: titleB });
    return { ...t, one: one.lineage.id, two: two.lineage.id };
  }
  const rootTitle = (e: Experience): unknown =>
    e.root.kind === "container" ? (e.root as { title?: unknown }).title : undefined;

  it("with no common ancestor the base is NEUTRAL: both sides' nodes merge as additions (same intent)", async () => {
    const t = await unrelated("Board", "Board");
    const o1 = await t.svc.applyOp({
      blueprintId: t.one,
      op: insert("root", widget("p", "V")),
      author: "alice",
    });
    const o2 = await t.svc.applyOp({
      blueprintId: t.two,
      op: insert("root", widget("q", "W")),
      author: "bob",
    });
    const m = await t.svc.mergeBlueprints({
      ourVersion: o1.versionHash as string,
      theirVersion: o2.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect(m.ok).toBe(true);
    expect(m.conflicts).toEqual([]);
    const head = (await t.svc.loadHead(m.blueprintId as string)).head;
    expect(nodeIds(head).sort()).toEqual(["p", "q", "root"]);
    expect(head.intent.objective).toBe("Board");
  });

  it("no ancestor: a root edit only ONE side made lands, from either side", async () => {
    const t = await unrelated("Board", "Board");
    const edited = await t.svc.applyOp({
      blueprintId: t.one,
      op: { type: "setTitle", nodeId: "root", title: { key: "t", fallback: "EDITED" } },
      author: "alice",
    });
    const plain = (await headOf(t.svc, t.two)).versionHash;
    for (const [ourVersion, theirVersion] of [
      [edited.versionHash as string, plain],
      [plain, edited.versionHash as string],
    ] as const) {
      const m = await t.svc.mergeBlueprints({
        ourVersion,
        theirVersion,
        ownerId: "alice",
        author: "alice",
      });
      expect(m.conflicts).toEqual([]);
      expect(m.ok).toBe(true);
      const head = (await t.svc.loadHead(m.blueprintId as string)).head;
      expect(rootTitle(head)).toEqual({ key: "t", fallback: "EDITED" }); // never dropped
    }
  });

  it("no ancestor: a root field both sides set DIFFERENTLY conflicts, nothing lands, ours is the partial", async () => {
    const t = await unrelated("Board", "Board");
    const ours = await t.svc.applyOp({
      blueprintId: t.one,
      op: { type: "setTitle", nodeId: "root", title: { key: "t", fallback: "OURS" } },
      author: "alice",
    });
    const theirs = await t.svc.applyOp({
      blueprintId: t.two,
      op: { type: "setTitle", nodeId: "root", title: { key: "t2", fallback: "THEIRS" } },
      author: "bob",
    });
    const before = (t.store as InMemoryAuthoringStore).lineages.size;
    const m = await t.svc.mergeBlueprints({
      ourVersion: ours.versionHash as string,
      theirVersion: theirs.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect(m.ok).toBe(false);
    expect(m.conflicts.map((c) => `${c.kind}:${c.ref}`)).toContain("edit/edit:root");
    expect(m.blueprintId).toBeUndefined();
    expect((t.store as InMemoryAuthoringStore).lineages.size).toBe(before);
    expect(rootTitle(m.partial as Experience)).toEqual({ key: "t", fallback: "OURS" });
  });

  it("no ancestor: a differing intent is a conflict (intent/intent), not silently ours'", async () => {
    const t = await unrelated("First", "Second");
    const m = await t.svc.mergeBlueprints({
      ourVersion: (await headOf(t.svc, t.one)).versionHash,
      theirVersion: (await headOf(t.svc, t.two)).versionHash,
      ownerId: "alice",
      author: "alice",
    });
    expect(m.ok).toBe(false);
    expect(m.conflicts.map((c) => `${c.kind}:${c.ref}`)).toContain("intent/intent:objective");
    expect(m.partial?.intent.objective).toBe("First");
  });

  it("unknown operands are a 404", async () => {
    const { svc } = await seeded();
    await expect(
      svc.mergeBlueprints({ ourVersion: "a", theirVersion: "b", ownerId: "a", author: "a" })
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("read model", () => {
  it("graphOf counts nodes and lists versions oldest first; listBlueprints is per owner", async () => {
    const { svc, id, genesis } = await seeded();
    const r = await svc.applyOp({
      blueprintId: id,
      op: insert("root", widget("w", "V")),
      author: "a",
    });
    const g = await svc.graphOf(id);
    expect(g.nodeCount).toBe(2);
    expect(g.versions.map((v) => v.versionHash)).toEqual([genesis.versionHash, r.versionHash]);
    expect(g.operations.length).toBe(1);
    expect((await svc.listBlueprints("alice")).map((l) => l.id)).toEqual([id]);
    expect(await svc.listBlueprints("nobody")).toEqual([]);
  });
});

describe("pre-flip cross-owner history (owner-bounded reads)", () => {
  /** bob's lineage with a node `secret`, forked by alice TWICE (the old unchecked fork). */
  async function crossOwner() {
    const t = testService();
    const bob = await t.svc.createBlueprint({ ownerId: "bob", title: "Bob board" });
    const put = await t.svc.applyOp({
      blueprintId: bob.lineage.id,
      op: insert("root", widget("secret", "V")),
      author: "bob",
    });
    const f1 = await t.svc.forkBlueprint({ blueprintId: bob.lineage.id, ownerId: "alice" });
    const f2 = await t.svc.forkBlueprint({ blueprintId: bob.lineage.id, ownerId: "alice" });
    return { ...t, bob, f1, f2, bobHead: put.versionHash as string };
  }

  it("a FOREIGN common ancestor is never the merge base: the neutral base is used", async () => {
    const { svc, f1, f2 } = await crossOwner();
    // theirs removes bob's node; ours keeps it. Against bob's version as base that reads as
    // "theirs deleted it" and the merge DROPS it; against the neutral base `secret` is simply an
    // addition on ours' side and stays.
    const removed = await svc.applyOp({
      blueprintId: f1.lineage.id,
      op: { type: "removeNode", nodeId: "secret" },
      author: "alice",
    });
    const kept = await svc.applyOp({
      blueprintId: f2.lineage.id,
      op: insert("root", widget("mine", "W")),
      author: "alice",
    });
    const m = await svc.mergeBlueprints({
      ourVersion: kept.versionHash as string,
      theirVersion: removed.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect(m.ok).toBe(true);
    expect(nodeIds(m.partial as Experience)).toContain("secret");
  });

  it("an OWNED common ancestor is still the base (the same shape inside one owner)", async () => {
    const t = testService();
    const a = await t.svc.createBlueprint({ ownerId: "alice", title: "A" });
    await t.svc.applyOp({
      blueprintId: a.lineage.id,
      op: insert("root", widget("secret", "V")),
      author: "alice",
    });
    const f1 = await t.svc.forkBlueprint({ blueprintId: a.lineage.id, ownerId: "alice" });
    const f2 = await t.svc.forkBlueprint({ blueprintId: a.lineage.id, ownerId: "alice" });
    const removed = await t.svc.applyOp({
      blueprintId: f1.lineage.id,
      op: { type: "removeNode", nodeId: "secret" },
      author: "alice",
    });
    const kept = await t.svc.applyOp({
      blueprintId: f2.lineage.id,
      op: insert("root", widget("mine", "W")),
      author: "alice",
    });
    const m = await t.svc.mergeBlueprints({
      ourVersion: kept.versionHash as string,
      theirVersion: removed.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect(m.ok).toBe(true);
    expect(nodeIds(m.partial as Experience)).not.toContain("secret");
  });

  it("graphOf on a lineage whose head is filed under another owner is REDACTED (no head, no foreign entries)", async () => {
    const { svc, f1, bobHead } = await crossOwner();
    const g = await svc.graphOf(f1.lineage.id);
    expect(g.headForeign).toBe(true);
    expect(g.head).toBeUndefined();
    expect(g.versions).toEqual([]);
    expect(g.operations).toEqual([]);
    // the lineage ROW is the caller's own record (the list returns it too); no graph entry names it
    expect(JSON.stringify([g.versions, g.operations])).not.toContain(bobHead);
  });

  it("graphOf keeps the genesis entry when the fork's parent is the same owner's", async () => {
    const t = testService();
    const a = await t.svc.createBlueprint({ ownerId: "alice", title: "A" });
    const f = await t.svc.forkBlueprint({ blueprintId: a.lineage.id, ownerId: "alice" });
    const g = await t.svc.graphOf(f.lineage.id);
    expect(g.headForeign).toBeUndefined();
    expect(g.head).toBeDefined();
    expect(g.versions.map((v) => v.versionHash)).toContain(a.head.versionHash);
  });
});
