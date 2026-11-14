import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Experience } from "@loomwork/ui-core";
import { genesis } from "@loomwork/ui-core";
import { seal } from "@loomwork/ui-core/log";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { putAuthoringVersion } from "../app/store/authoringVersions";
import { PgContentStore } from "../app/store/content";
import { experienceBlobs } from "../app/store/experiences";
import { migrateLoomDb, resetAppTables } from "./db";
import { assertNoLegacyHashes } from "./legacyHashCensus";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// Slice 6.2 / A4b against the REAL server: the authoring routes on the new store.
//
// What this file defends, per route: AUTHORIZATION (a stranger's lineage is a 404 identical to a
// missing one; a version hash outside the readable ancestry is refused even when it exists), the
// OP ALLOWLIST (a refused op appends nothing), the BOOT GUARD (503 before the migration is
// recorded and while anything is quarantined), AUTHORITY (a superseded approval and an uncarried
// promotion grant nothing), the migrated vocabulary floor, refine end to end, bind-to-tool with both
// reshaper kinds, and the public page in two locales. Servers are booted per phase: a guard test
// needs the database in a state the first phase must never see.

let pool: Pool;
let baseUrl: string;
let close: () => Promise<void>;
let logs: () => string;
let alice: ApiClient;
let bob: ApiClient;
let localesDir: string;

const RUN = Date.now().toString(36);
const widgetNode = (id: string, order: string, label?: string, type = "metric_card") => ({
  id,
  order,
  kind: "semantic",
  span: 6,
  type,
  typeVersion: "1.0.0",
  ...(label !== undefined && { label: { key: label, fallback: label } }),
  props: {},
});
const insertOp = (id: string, order: string, label?: string, type = "metric_card") => ({
  type: "insertNode",
  parentId: "root",
  node: widgetNode(id, order, label, type),
});

interface View {
  lineage: {
    id: string;
    ownerId: string;
    title: string;
    headVersion: string;
    genesisVersion: string;
  };
  head: Experience;
  versions: { versionHash: string; lineageId: string }[];
  operations: { seq: number; author: string; op: { type: string } }[];
  headForeign: boolean;
  nodeCount: number;
}

const create = async (who: ApiClient, title: string): Promise<View["lineage"]> =>
  (await who.json<{ lineage: View["lineage"] }>("POST", "/api/authoring/blueprints", { title }))
    .lineage;
const view = (who: ApiClient, id: string): Promise<View> =>
  who.json<View>("GET", `/api/authoring/blueprints/${id}`);
const op = (who: ApiClient, id: string, body: unknown): Promise<Response> =>
  who("POST", `/api/authoring/blueprints/${id}/op`, body);
const sql = async <T = Record<string, unknown>>(q: string, p: unknown[] = []): Promise<T[]> =>
  (await pool.query(q, p)).rows as T[];
const count = async (q: string, p: unknown[] = []): Promise<number> =>
  Number(((await sql<{ n: string }>(q, p))[0] as { n: string }).n);

async function boot(): Promise<void> {
  const server = await startTestServer({ localesDir });
  baseUrl = server.baseUrl;
  close = server.close;
  logs = server.logs;
  alice = apiClient(baseUrl, await login(baseUrl, "alice"));
  bob = apiClient(baseUrl, await login(baseUrl, "bob"));
}

beforeAll(async () => {
  pool = await migrateLoomDb();
  experienceBlobs.attach(new PgContentStore(pool));
  await resetAppTables(pool);
  localesDir = fs.mkdtempSync(path.join(os.tmpdir(), "genui-authoring-i18n-"));
  fs.mkdirSync(path.join(localesDir, "de"), { recursive: true });
  fs.mkdirSync(path.join(localesDir, "en"), { recursive: true });
  fs.writeFileSync(
    path.join(localesDir, "de", "genui.json"),
    JSON.stringify({ Revenue: "[de] Umsatz", "Revenue board": "[de] Umsatz-Tafel" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(localesDir, "en", "genui.json"),
    JSON.stringify({ Publish: "Publish" }),
    "utf8"
  );
  await boot();
}, 120_000);

afterAll(async () => {
  await close?.();
  if (pool !== undefined) {
    // G-H (runtime): every authoring route has been exercised; no legacy v_<sha1> may remain.
    await assertNoLegacyHashes(pool);
    await resetAppTables(pool);
    await pool.end();
  }
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
/** The digest the approver is shown for an approval (ADR 0117), as that approver: the preview's
 * `viewDigest`. A preview the caller may not open (not pending, not an approver) yields a
 * placeholder — castVote refuses those on status/membership BEFORE it looks at the digest. */
async function shownDigest(who: ApiClient, approvalId: string): Promise<string> {
  const res = await who("GET", `/api/authoring/approvals/${approvalId}/preview`);
  if (res.status !== 200) return "v2:not-shown";
  return ((await res.json()) as { viewDigest: string }).viewDigest;
}

describe("a clean store: the routes, and who may call them", () => {
  let A: View["lineage"]; // alice's
  let B: View["lineage"]; // bob's

  it("create / list / view: the owner is the principal, never a field of the body", async () => {
    const res = await alice("POST", "/api/authoring/blueprints", {
      title: `Revenue board ${RUN}`,
      ownerId: "bob",
      author: "bob",
      sourceKind: "merge", // not creatable by hand: falls back to the default
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      lineage: View["lineage"] & { sourceKind: string };
      head: Experience;
    };
    A = body.lineage;
    expect(A.ownerId).toBe("alice");
    expect(body.lineage.sourceKind).toBe("prompt");
    expect(body.head.experienceId).toBe(A.id);
    expect(body.head.meta.author).toBe("alice");
    B = await create(bob, `Bob's ${RUN}`);

    const list = await alice.json<{ blueprints: { id: string }[] }>(
      "GET",
      "/api/authoring/blueprints"
    );
    expect(list.blueprints.map((b) => b.id)).toContain(A.id);
    expect(list.blueprints.map((b) => b.id)).not.toContain(B.id);

    const v = await view(alice, A.id);
    expect(v.head.versionHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(v.headForeign).toBe(false);
    expect(v.nodeCount).toBe(1);
    expect(v.operations).toEqual([]);
  });

  it("op: lands on the head, author = the principal, a stale base is a 409, a bad shape a 422", async () => {
    const before = await view(alice, A.id);
    const res = await op(alice, A.id, {
      op: insertOp("w1", "a0", "Revenue"),
      author: "mallory", // ignored
      expectedHead: before.head.versionHash,
    });
    expect(res.status).toBe(200);
    const landed = (await res.json()) as { ok: boolean; versionHash: string; head: Experience };
    expect(landed.ok).toBe(true);
    expect(landed.head.experienceId).toBe(A.id);
    const after = await view(alice, A.id);
    expect(after.operations.map((o) => [o.op.type, o.author])).toEqual([["insertNode", "alice"]]);
    expect(after.head.meta.author).toBe("alice");

    // a head that has moved since the caller read it
    const stale = await op(alice, A.id, {
      op: insertOp("w2", "b0"),
      expectedHead: before.head.versionHash,
    });
    expect(stale.status).toBe(409);
    expect((await view(alice, A.id)).operations).toHaveLength(1);

    expect((await op(alice, A.id, {})).status).toBe(400);
    const bad = await op(alice, A.id, { op: { type: "nope" } });
    expect(bad.status).toBe(422);
    const refused = await op(alice, A.id, { op: { type: "removeNode", nodeId: "ghost" } });
    expect(refused.status).toBe(422); // a typed finding, not a throw
    expect(((await refused.json()) as { ok: boolean }).ok).toBe(false);
  });

  it("op: the allowlist refuses declassify*, bindProjection and setRole — top level, in a prompt, in an inserted node — and appends NOTHING", async () => {
    const baseline = await view(alice, A.id);
    const refusedOps: unknown[] = [
      { type: "declassifyHandle", handle: "h", to: "internal" },
      { type: "declassifyProjection", projection: "p" },
      {
        type: "bindProjection",
        nodeId: "w1",
        projection: { id: "p", path: "x", version: "1" },
      },
      { type: "setRole", nodeId: "root", role: "tabs" },
      {
        type: "prompt",
        text: "sneaky",
        materialized: [{ type: "setRole", nodeId: "root", role: "tabs" }],
      },
      {
        type: "prompt",
        text: "sneaky",
        materialized: [{ type: "declassifyHandle", handle: "h" }],
      },
      {
        type: "insertNode",
        parentId: "root",
        node: {
          id: "c9",
          order: "z0",
          kind: "container",
          direction: "row",
          span: 12,
          role: "tabs",
          children: [],
        },
      },
      {
        type: "insertNode",
        parentId: "root",
        node: { ...widgetNode("w9", "z1"), projection: { id: "p", path: "x", version: "1" } },
      },
    ];
    for (const refusedOp of refusedOps) {
      const res = await op(alice, A.id, { op: refusedOp });
      expect(res.status, JSON.stringify(refusedOp)).toBe(422);
      const body = (await res.json()) as { ok: boolean; code: string };
      expect(body.ok).toBe(false);
      expect(["op-not-allowed", "node-not-allowed"]).toContain(body.code);
    }
    const after = await view(alice, A.id);
    expect(after.operations).toEqual(baseline.operations);
    expect(after.head.versionHash).toBe(baseline.head.versionHash);
    // the allowed twelve really are reachable (spot-check the wide ones)
    for (const allowed of [
      { type: "setLabel", nodeId: "w1", label: { key: "Revenue", fallback: "Revenue" } },
      { type: "setPlacement", nodeId: "w1", span: 12 },
      { type: "setProps", nodeId: "w1", patch: { unit: "USD" } },
    ])
      expect((await op(alice, A.id, { op: allowed })).status).toBe(200);
  });

  it("a stranger gets the same 404 as a missing blueprint on EVERY lineage route", async () => {
    const hash = (await view(alice, A.id)).head.versionHash;
    const routes: Array<[string, string, unknown?]> = [
      ["GET", ""],
      ["POST", "/op", { op: { type: "removeNode", nodeId: "w1" } }],
      ["POST", "/refine", { instruction: "add a table" }],
      ["POST", "/fork", {}],
      ["POST", "/scrub", {}],
      ["POST", "/rebase", { ontoVersion: hash }],
      ["GET", "/governance"],
      ["POST", "/presubmit", {}],
      ["POST", "/approvals", {}],
      ["GET", "/release-locales"],
      ["POST", "/promote", {}],
      ["POST", "/rollback", { versionHash: hash }],
      ["POST", "/publish", {}],
      ["POST", "/bind-tool", { nodeId: "w1", toolName: "sales.summary" }],
      ["POST", "/hydrate", {}],
      ["GET", "/preview"],
    ];
    const opsBefore = (await view(alice, A.id)).operations.length;
    for (const [method, sub, body] of routes) {
      const foreign = await bob(method, `/api/authoring/blueprints/${A.id}${sub}`, body);
      const missing = await bob(method, `/api/authoring/blueprints/bp_nope_${RUN}${sub}`, body);
      expect(foreign.status, `${method} ${sub}`).toBe(404);
      expect(missing.status, `${method} ${sub} (missing)`).toBe(404);
      // the body is the same too: an id is not probeable
      expect(await foreign.text()).toBe(await missing.text());
    }
    expect((await view(alice, A.id)).operations).toHaveLength(opsBefore);
    const sv = await bob("GET", `/api/authoring/versions/${encodeURIComponent(hash)}`);
    expect(sv.status).toBe(404);
    // ... while the owner reads it
    expect((await alice("GET", `/api/authoring/versions/${encodeURIComponent(hash)}`)).status).toBe(
      200
    );
  });

  it("a hash outside the READABLE ancestry is refused even though it exists: merge, rebase, fork, and the governance subject", async () => {
    const aHead = (await view(alice, A.id)).head.versionHash;
    const bHead = (await view(bob, B.id)).head.versionHash;
    // an authoring version that exists but belongs to NO lineage's history
    const orphanExp = seal(
      genesis({
        experienceId: `orphan-${RUN}`,
        intent: { objective: "orphan", source: "user" },
        meta: { author: "alice", createdAt: "2026-10-11T00:00:00Z", sourceKind: "prompt" },
      })
    );
    await putAuthoringVersion(orphanExp);
    const lineagesBefore = await count("SELECT count(*) AS n FROM app.blueprint_lineages");

    for (const foreign of [bHead, orphanExp.versionHash, `sha256:${"0".repeat(64)}`, ""]) {
      const label = foreign.slice(0, 14) || "(empty)";
      const m1 = await alice("POST", "/api/authoring/merge", {
        ourVersion: aHead,
        theirVersion: foreign,
      });
      const m2 = await alice("POST", "/api/authoring/merge", {
        ourVersion: foreign,
        theirVersion: aHead,
      });
      expect([m1.status, m2.status], `merge ${label}`).toEqual(
        foreign === "" ? [400, 400] : [404, 404]
      );
      if (foreign !== "") {
        expect(await m1.text()).toContain("version not found");
        expect(await m2.text()).toContain("version not found");
      }
      if (foreign === "") continue;
      expect(
        (await alice("POST", `/api/authoring/blueprints/${A.id}/rebase`, { ontoVersion: foreign }))
          .status,
        `rebase ${label}`
      ).toBe(404);
      expect(
        (await alice("POST", `/api/authoring/blueprints/${A.id}/fork`, { atVersion: foreign }))
          .status,
        `fork ${label}`
      ).toBe(404);
      for (const [method, sub, body] of [
        ["POST", "/presubmit", { versionHash: foreign }],
        ["POST", "/approvals", { versionHash: foreign }],
        ["POST", "/promote", { versionHash: foreign }],
        ["POST", "/rollback", { versionHash: foreign }],
        ["POST", "/hydrate", { versionHash: foreign }],
        ["GET", `/release-locales?versionHash=${encodeURIComponent(foreign)}`, undefined],
      ] as const) {
        const res = await alice(method, `/api/authoring/blueprints/${A.id}${sub}`, body);
        expect(res.status, `${method} ${sub} ${label}`).toBe(404);
        expect(await res.text()).toContain("version not found");
      }
      expect(
        (await alice("GET", `/api/authoring/versions/${encodeURIComponent(foreign)}`)).status
      ).toBe(404);
    }
    // nothing was created by any refused call
    expect(await count("SELECT count(*) AS n FROM app.blueprint_lineages")).toBe(lineagesBefore);
    expect(
      await count("SELECT count(*) AS n FROM app.presubmit_reports WHERE blueprint_id = $1", [A.id])
    ).toBe(0);
  });

  it("merge never lends the title of a lineage the caller does not own: a version filed under another owner's lineage is not an operand at all", async () => {
    // alice forks her board; the PARENT then belongs to someone else (a migrated or transferred
    // lineage). The barrier is filed under that lineage: the ownership boundary of the ancestry
    // walk (A4b review P2-2) refuses it as an operand BEFORE any title could be lent.
    const parent = await create(alice, `Secret parent ${RUN}`);
    await op(alice, parent.id, { op: insertOp("p1", "a0", "P") });
    const fork = (
      await alice.json<{ lineage: View["lineage"] }>(
        "POST",
        `/api/authoring/blueprints/${parent.id}/fork`,
        {
          title: `Fork ${RUN}`,
        }
      )
    ).lineage;
    await op(alice, fork.id, { op: insertOp("f1", "b0", "F") });
    const barrier = fork.genesisVersion;
    const forkHead = (await view(alice, fork.id)).head.versionHash;
    const merge = (body: Record<string, unknown>) =>
      alice("POST", "/api/authoring/merge", {
        ourVersion: barrier,
        theirVersion: forkHead,
        ...body,
      });
    // while she owns the parent the barrier is hers and the merge lands
    expect((await merge({})).status).toBe(200);
    await sql("UPDATE app.blueprint_lineages SET owner_id = 'bob' WHERE id = $1", [parent.id]);
    const lineagesBefore = await count("SELECT count(*) AS n FROM app.blueprint_lineages");
    const refused = await merge({});
    expect(refused.status).toBe(404);
    expect(await refused.text()).not.toContain("Secret parent");
    expect(await merge({ title: "chosen" })).toHaveProperty("status", 404);
    expect(await count("SELECT count(*) AS n FROM app.blueprint_lineages")).toBe(lineagesBefore);
  });

  it("two authors appending after the same last sibling (a fork and its parent) mint salted keys: no ties after the merge, one deterministic order", async () => {
    const parent = await create(alice, `Salt ${RUN}`);
    await op(alice, parent.id, { op: insertOp("base", "a0", "Base") });
    const fork = (
      await alice.json<{ lineage: View["lineage"] }>(
        "POST",
        `/api/authoring/blueprints/${parent.id}/fork`,
        { title: "salt-fork" }
      )
    ).lineage;
    // The client's key is only a POSITION hint: both authors send the SAME unsalted key ("b0",
    // what orderKeyAfterAll(["a0"]) gives), after the same last sibling.
    const mine = await alice.json<{ ok: boolean; versionHash: string }>(
      "POST",
      `/api/authoring/blueprints/${parent.id}/op`,
      { op: insertOp("by-alice", "b0", "Alice") }
    );
    expect(mine.ok).toBe(true);
    // the fork is bob's for his edit (the principal is the author), then alice's again to merge
    await sql("UPDATE app.blueprint_lineages SET owner_id = 'bob' WHERE id = $1", [fork.id]);
    const theirs = await bob.json<{ ok: boolean; versionHash: string }>(
      "POST",
      `/api/authoring/blueprints/${fork.id}/op`,
      { op: insertOp("by-bob", "b0", "Bob") }
    );
    expect(theirs.ok).toBe(true);
    await sql("UPDATE app.blueprint_lineages SET owner_id = 'alice' WHERE id = $1", [fork.id]);

    const keysOf = async (id: string): Promise<{ id: string; order: string }[]> => {
      const head = (await view(alice, id)).head;
      return (head.root as { children: { id: string; order: string }[] }).children.map((c) => ({
        id: c.id,
        order: c.order,
      }));
    };
    const [a] = (await keysOf(parent.id)).filter((c) => c.id === "by-alice");
    const [b] = (await keysOf(fork.id)).filter((c) => c.id === "by-bob");
    expect(a?.order).not.toBe(b?.order); // the unsalted hint would have been identical
    expect(a?.order > "a0" && b?.order > "a0").toBe(true); // both still land AFTER the sibling

    const merged = await alice.json<{ ok: boolean; blueprintId: string }>(
      "POST",
      "/api/authoring/merge",
      { ourVersion: mine.versionHash, theirVersion: theirs.versionHash }
    );
    expect(merged.ok).toBe(true);
    expect(JSON.stringify(merged)).not.toContain("tied-order");
    const children = await keysOf(merged.blueprintId);
    const orders = children.map((c) => c.order);
    expect(new Set(orders).size).toBe(orders.length); // no tied keys
    expect([...orders].sort()).toEqual(orders); // stored in key order
    const first = children.map((c) => c.id);
    expect(first[0]).toBe("base");
    expect(first.slice(1).sort()).toEqual(["by-alice", "by-bob"]);
    // deterministic: re-reading yields the same order
    expect((await keysOf(merged.blueprintId)).map((c) => c.id)).toEqual(first);
  }, 60_000);

  it("fork / scrub / rebase / merge: the fork fix, replay, conflicts and a clean merge", async () => {
    const root = await create(alice, `VCS ${RUN}`);
    await op(alice, root.id, { op: insertOp("n", "a0", "Base") });
    const fa = (
      await alice.json<{ lineage: View["lineage"] }>(
        "POST",
        `/api/authoring/blueprints/${root.id}/fork`,
        { title: "ours" }
      )
    ).lineage;
    const fb = (
      await alice.json<{ lineage: View["lineage"] }>(
        "POST",
        `/api/authoring/blueprints/${root.id}/fork`,
        { title: "theirs" }
      )
    ).lineage;
    // a fork with no edit yet carries the PARENT's id: flagged, and (below) not promotable
    expect((await view(alice, fa.id)).headForeign).toBe(true);
    const listed = await alice.json<{ blueprints: { id: string; headForeign: boolean }[] }>(
      "GET",
      "/api/authoring/blueprints"
    );
    expect(listed.blueprints.find((b) => b.id === fa.id)?.headForeign).toBe(true);
    expect(listed.blueprints.find((b) => b.id === root.id)?.headForeign).toBe(false);
    const ea = await alice.json<{ versionHash: string }>(
      "POST",
      `/api/authoring/blueprints/${fa.id}/op`,
      {
        op: { type: "setLabel", nodeId: "n", label: { key: "k1", fallback: "Ours" } },
      }
    );
    const eb = await alice.json<{ versionHash: string }>(
      "POST",
      `/api/authoring/blueprints/${fb.id}/op`,
      {
        op: { type: "setLabel", nodeId: "n", label: { key: "k2", fallback: "Theirs" } },
      }
    );
    const faView = await view(alice, fa.id);
    expect(faView.headForeign).toBe(false);
    expect(faView.head.experienceId).toBe(fa.id); // the fork fix: filed under the FORK
    const scrub = await alice.json<{ matchesStored: boolean }>(
      "POST",
      `/api/authoring/blueprints/${fa.id}/scrub`,
      {}
    );
    expect(scrub.matchesStored).toBe(true);
    expect(
      (await alice("POST", `/api/authoring/blueprints/${fa.id}/scrub`, { uptoSeq: -1 })).status
    ).toBe(400);

    // edit/edit conflict: returned, NOTHING lands
    const lineages = await count("SELECT count(*) AS n FROM app.blueprint_lineages");
    const conflict = await alice.json<{ ok: boolean; conflicts: unknown[]; partial: unknown }>(
      "POST",
      "/api/authoring/merge",
      {
        ourVersion: ea.versionHash,
        theirVersion: eb.versionHash,
      }
    );
    expect(conflict.ok).toBe(false);
    expect(conflict.conflicts.length).toBeGreaterThan(0);
    expect(conflict.partial).toBeDefined();
    expect(await count("SELECT count(*) AS n FROM app.blueprint_lineages")).toBe(lineages);

    // a clean merge: disjoint edits land as a NEW lineage with two parents
    const fc = (
      await alice.json<{ lineage: View["lineage"] }>(
        "POST",
        `/api/authoring/blueprints/${root.id}/fork`,
        { title: "c" }
      )
    ).lineage;
    const ec = await alice.json<{ versionHash: string }>(
      "POST",
      `/api/authoring/blueprints/${fc.id}/op`,
      {
        op: insertOp("extra", "b0", "Extra"),
      }
    );
    const clean = await alice.json<{ ok: boolean; blueprintId: string; versionHash: string }>(
      "POST",
      "/api/authoring/merge",
      {
        ourVersion: ea.versionHash,
        theirVersion: ec.versionHash,
      }
    );
    expect(clean.ok).toBe(true);
    const merged = await view(alice, clean.blueprintId);
    expect(merged.head.parents).toEqual([ea.versionHash, ec.versionHash]);
    expect(merged.head.experienceId).toBe(clean.blueprintId);

    // rebase the ours-fork onto another readable version: a NEW lineage, replayed
    const rb = await alice.json<{ ok: boolean; blueprintId: string; headVersion: string }>(
      "POST",
      `/api/authoring/blueprints/${fa.id}/rebase`,
      {
        ontoVersion: ec.versionHash,
        title: "rebased",
      }
    );
    expect(rb.ok).toBe(true);
    const rebased = await view(alice, rb.blueprintId);
    expect(rebased.head.experienceId).toBe(rb.blueprintId);
    expect(rebased.lineage.ownerId).toBe("alice");
    expect(
      (
        await alice.json<{ matchesStored: boolean }>(
          "POST",
          `/api/authoring/blueprints/${rb.blueprintId}/scrub`,
          {}
        )
      ).matchesStored
    ).toBe(true);
  });

  it("refine, end to end: model call -> materialised loom-ui ops -> ONE prompt op; scrub replays it with no model", async () => {
    const r = await create(alice, `Refine ${RUN}`);
    await op(alice, r.id, { op: insertOp("w1", "a0", "Revenue") });
    const before = await view(alice, r.id);
    const res = await alice("POST", `/api/authoring/blueprints/${r.id}/refine`, {
      instruction: "add Top products table",
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      ok: boolean;
      opCount: number;
      head: Experience;
      summary: string;
    };
    expect(out.ok).toBe(true);
    expect(out.opCount).toBe(1);
    const after = await view(alice, r.id);
    expect(after.operations.at(-1)?.op.type).toBe("prompt");
    expect(after.operations.at(-1)?.author).toBe("alice");
    expect(after.nodeCount).toBe(before.nodeCount + 1);
    // the added node is unbound, labelled, and its order key is salted (the author's)
    const added = JSON.stringify(after.head.root);
    expect(added).toContain("Top products table");
    expect(added).not.toContain('"binding"');
    const scrub = await alice.json<{ matchesStored: boolean }>(
      "POST",
      `/api/authoring/blueprints/${r.id}/scrub`,
      {}
    );
    expect(scrub.matchesStored).toBe(true);

    // rename and remove, by node id
    expect(
      (
        await alice("POST", `/api/authoring/blueprints/${r.id}/refine`, {
          instruction: "rename w1 to Gross revenue",
        })
      ).status
    ).toBe(200);
    expect((await view(alice, r.id)).head.root).toMatchObject({});
    expect(JSON.stringify((await view(alice, r.id)).head.root)).toContain("Gross revenue");
    expect(
      (
        await alice("POST", `/api/authoring/blueprints/${r.id}/refine`, {
          instruction: "remove w1",
        })
      ).status
    ).toBe(200);

    // an instruction the offline model cannot map is a typed failure and NOTHING lands
    const nothing = (await view(alice, r.id)).operations.length;
    const fail = await alice("POST", `/api/authoring/blueprints/${r.id}/refine`, {
      instruction: "make it more delightful",
    });
    expect(fail.status).toBe(422);
    expect(((await fail.json()) as { ok: boolean }).ok).toBe(false);
    expect((await view(alice, r.id)).operations).toHaveLength(nothing);
    expect((await alice("POST", `/api/authoring/blueprints/${r.id}/refine`, {})).status).toBe(400);
  });

  it("ingest: the IR pipeline is unchanged, its output is an unbound Experience owned by the principal", async () => {
    const res = await alice("POST", "/api/authoring/ingest", {
      kind: "prompt",
      text: "# Overview\n- Revenue trend over time\n- Breakdown by region\n- Recent orders table",
      title: `Ingested ${RUN}`,
      ownerId: "bob",
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      lineage: View["lineage"] & { sourceKind: string };
      head: Experience;
    };
    expect(out.lineage.ownerId).toBe("alice");
    expect(out.lineage.sourceKind).toBe("prompt");
    expect(out.head.experienceId).toBe(out.lineage.id);
    const text = JSON.stringify(out.head.root);
    expect(text).toContain('"kind":"semantic"');
    expect(text).not.toContain('"binding"');
    expect(Object.keys(out.head.providers)).toEqual([]);
    expect((await alice("POST", "/api/authoring/ingest", { kind: "nope" })).status).toBe(400);
  });

  it("bind-tool with BOTH reshaper kinds, and hydrate: one interpreter, content-addressed scripts", async () => {
    const h = await create(alice, `Bind ${RUN}`);
    await op(alice, h.id, { op: insertOp("kpi", "a0", "Revenue", "metric_card") });
    await op(alice, h.id, { op: insertOp("stock", "b0", "Stock", "status_card") });
    const tools = await alice.json<{ tools: { name: string; builtin: boolean }[] }>(
      "GET",
      "/api/authoring/tools?component=metric_card"
    );
    expect(tools.tools.find((t) => t.name === "sales.summary")?.builtin).toBe(true);

    const builtin = await alice.json<{ ok: boolean; handle: string; generated: boolean }>(
      "POST",
      `/api/authoring/blueprints/${h.id}/bind-tool`,
      { nodeId: "kpi", toolName: "sales.summary" }
    );
    expect(builtin).toMatchObject({ ok: true, generated: false });
    const scripted = await alice.json<{ ok: boolean; handle: string; generated: boolean }>(
      "POST",
      `/api/authoring/blueprints/${h.id}/bind-tool`,
      { nodeId: "stock", toolName: "inventory.levels" }
    );
    expect(scripted).toMatchObject({ ok: true, generated: true });

    const v = await view(alice, h.id);
    const b = v.head.providers[builtin.handle] as {
      reshaping: { engine: string; scriptRef: string };
      outputCheck?: string;
      outputShapeHash: string;
    };
    expect(b.reshaping).toEqual({ engine: "Named", scriptRef: "sales.summary|metric_card" });
    expect(b.outputCheck).toBe("contract");
    expect(b.outputShapeHash).toBe("");
    const s = v.head.providers[scripted.handle] as {
      reshaping: { engine: string; scriptRef: string };
    };
    expect(s.reshaping.engine).toBe("QuickJS");
    // content-addressed: the provider names an ADDRESS, and the bytes are in the content store
    expect(s.reshaping.scriptRef).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      await count("SELECT count(*) AS n FROM app.content_blobs WHERE address = $1", [
        s.reshaping.scriptRef,
      ])
    ).toBe(1);
    expect(
      await count("SELECT count(*) AS n FROM app.authoring_version_refs WHERE blob_address = $1", [
        s.reshaping.scriptRef,
      ])
    ).toBeGreaterThan(0);

    const hydrated = await alice.json<{
      data: Record<string, { type: string }>;
      errors: Record<string, string>;
    }>("POST", `/api/authoring/blueprints/${h.id}/hydrate`, {});
    expect(hydrated.errors).toEqual({});
    expect(hydrated.data[builtin.handle]?.type).toBe("metric");
    expect(hydrated.data[scripted.handle]?.type).toBe("status");
    // an explicit handle list narrows it; an unknown handle is simply absent
    const only = await alice.json<{ data: Record<string, unknown> }>(
      "POST",
      `/api/authoring/blueprints/${h.id}/hydrate`,
      { handles: [builtin.handle, "OPQ_nope"] }
    );
    expect(Object.keys(only.data)).toEqual([builtin.handle]);

    // BEHAVIOUR CHANGE: a non-empty outputShapeHash is now an ENFORCED shape check
    const spec = v.head.providers[builtin.handle] as Record<string, unknown>;
    const remap = await op(alice, h.id, {
      op: {
        type: "remapProvider",
        handle: builtin.handle,
        spec: { ...spec, outputShapeHash: `sha256:${"0".repeat(64)}`, outputCheck: undefined },
      },
    });
    expect(remap.status).toBe(200);
    const enforced = await alice.json<{
      data: Record<string, unknown>;
      errors: Record<string, string>;
    }>("POST", `/api/authoring/blueprints/${h.id}/hydrate`, { handles: [builtin.handle] });
    expect(enforced.data[builtin.handle]).toBeUndefined();
    expect(enforced.errors[builtin.handle]).toMatch(/shape/i);

    // an unknown widget / tool: typed refusals, nothing written
    const opsBefore = (await view(alice, h.id)).operations.length;
    expect(
      (
        await alice("POST", `/api/authoring/blueprints/${h.id}/bind-tool`, {
          nodeId: "ghost",
          toolName: "sales.summary",
        })
      ).status
    ).toBe(404);
    expect(
      (
        await alice("POST", `/api/authoring/blueprints/${h.id}/bind-tool`, {
          nodeId: "kpi",
          toolName: "no.such",
        })
      ).status
    ).toBe(404);
    expect(
      (await alice("POST", `/api/authoring/blueprints/${h.id}/bind-tool`, { nodeId: "kpi" })).status
    ).toBe(400);
    expect((await view(alice, h.id)).operations).toHaveLength(opsBefore);
  }, 90_000);

  it("preview: the compiled canvas payload — samples for UNBOUND data nodes under preview-only handles, a bound node left to hydrate, nothing persisted", async () => {
    const h = await create(alice, `Preview ${RUN}`);
    await op(alice, h.id, { op: insertOp("kpi", "a0", "Revenue", "metric_card") });
    await op(alice, h.id, { op: insertOp("tbl", "b0", "Orders", "data_table") });
    await op(alice, h.id, { op: insertOp("note", "c0", "About", "note") });
    const bound = await alice.json<{ ok: boolean; handle: string }>(
      "POST",
      `/api/authoring/blueprints/${h.id}/bind-tool`,
      { nodeId: "kpi", toolName: "sales.summary" }
    );
    const before = await view(alice, h.id);

    interface Preview {
      versionHash: string;
      title: string;
      blueprint: { layout: unknown };
      inventory: { handles: { handle: string }[] };
      samples: Record<string, { type: string }>;
    }
    const p = await alice.json<Preview>("GET", `/api/authoring/blueprints/${h.id}/preview`);
    expect(p.versionHash).toBe(before.head.versionHash);
    expect(p.title).toBe(`Preview ${RUN}`);
    // the bound node's handle is the real inventory; the sample is for the UNBOUND data node only
    expect(p.inventory.handles.map((x) => x.handle)).toEqual([bound.handle]);
    expect(Object.keys(p.samples)).toEqual(["preview_tbl"]);
    expect(p.samples.preview_tbl?.type).toBe("table");
    const wire = JSON.stringify(p.blueprint);
    expect(wire).toContain("values.preview_tbl");
    expect(wire).toContain(`values.${bound.handle}`);
    expect(wire).not.toContain("values.preview_note"); // a static widget takes no data
    // never a provider, tool or script in the payload
    // (the same regex and key set the public payload is held to in e2e/journeys/authoring.spec.ts)
    const payloadText = JSON.stringify(p);
    expect(payloadText).not.toMatch(/sales\.summary|scriptRef|reshaping|"providers"/);
    expect(Object.keys(p).sort()).toEqual([
      "blueprint",
      "inventory",
      "samples",
      "title",
      "versionHash",
    ]);
    // nothing persisted: the head, its op log and its providers are untouched
    const after = await view(alice, h.id);
    expect(after.head.versionHash).toBe(before.head.versionHash);
    expect(after.operations).toHaveLength(before.operations.length);
    expect(Object.keys(after.head.providers)).toEqual([bound.handle]);

    // an older version of the lineage previews (scrub / inspect); a hash outside the history is the 404
    const first = before.versions[0] as { versionHash: string };
    const old = await alice.json<Preview>(
      "GET",
      `/api/authoring/blueprints/${h.id}/preview?version=${encodeURIComponent(first.versionHash)}`
    );
    expect(old.versionHash).toBe(first.versionHash);
    expect(Object.keys(old.samples)).toEqual([]);
    const ghost = await alice(
      "GET",
      `/api/authoring/blueprints/${h.id}/preview?version=sha256:${"0".repeat(64)}`
    );
    expect(ghost.status).toBe(404);
  }, 60_000);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
describe("governance on the new store: presubmit, approval, promote, publish, and what is NOT authority", () => {
  let G: View["lineage"];
  let approvalId: string;
  let token: string;

  const bindRevenue = async (id: string, label = "Revenue", nodeId = "kpi") => {
    await op(alice, id, { op: insertOp(nodeId, "a0", label) });
    return alice.json<{ ok: boolean; handle: string }>(
      "POST",
      `/api/authoring/blueprints/${id}/bind-tool`,
      {
        nodeId,
        toolName: "sales.summary",
      }
    );
  };
  const governance = (id: string) =>
    alice.json<{
      production?: { versionHash: string };
      approvals: { id: string; status: string }[];
      promotions: unknown[];
      headForeign: boolean;
      publicToken?: string;
    }>("GET", `/api/authoring/blueprints/${id}/governance`);

  it("presubmit -> approval -> vote -> promote -> publish -> the public page, in two locales", async () => {
    G = await create(alice, "Revenue board");
    await bindRevenue(G.id);
    const report = await alice.json<{
      verdict: string;
      checks: { id: string; status: string }[];
      reportHash: string;
    }>("POST", `/api/authoring/blueprints/${G.id}/presubmit`, {});
    expect(report.verdict).toBe("pass");
    expect(report.checks.map((c) => c.id)).toContain("renderer-coverage");
    expect(report.checks.map((c) => c.id)).not.toContain("vocabulary-floor");
    expect(report.reportHash).toMatch(/^r_[0-9a-f]{40}$/);

    // promote needs an approved approval
    expect((await alice("POST", `/api/authoring/blueprints/${G.id}/promote`, {})).status).toBe(422);
    const submitted = await alice.json<{ ok: boolean; approval: { id: string } }>(
      "POST",
      `/api/authoring/blueprints/${G.id}/approvals`,
      { quorum: 1, approvers: ["bob"] }
    );
    approvalId = submitted.approval.id;
    // only a named approver may vote; the voter need not own the lineage
    // a non-approver gets the SAME 404 as an unknown id, before any status is revealed
    const stranger = await alice("POST", `/api/authoring/approvals/${approvalId}/vote`, {
      decision: "approve",
    });
    const unknownVote = await alice("POST", `/api/authoring/approvals/appr_nope_${RUN}/vote`, {
      decision: "approve",
    });
    // The unvoted-approval attack: resuming the promotion gate through the wizard route with a
    // bare decision. It is a 404 (not our run), the gate stays parked, and the real vote below
    // still works.
    const attack = await bob("POST", "/api/wizards/respond", {
      executionId: `approval-${approvalId}`,
      values: { status: "approved", votes: [], viewDigest: "v2:x" },
    });
    expect(attack.status).toBe(404);
    expect(stranger.status).toBe(404);
    expect(unknownVote.status).toBe(404);
    expect(await stranger.text()).toBe(await unknownVote.text());
    expect(
      (await bob("POST", `/api/authoring/approvals/${approvalId}/vote`, { decision: "maybe" }))
        .status
    ).toBe(400);
    const vote = await bob.json<{ status: string }>(
      "POST",
      `/api/authoring/approvals/${approvalId}/vote`,
      { decision: "approve", viewDigest: await shownDigest(bob, approvalId) }
    );
    expect(vote.status).toBe("approved");
    expect(
      (await bob("POST", `/api/authoring/approvals/${approvalId}/vote`, { decision: "approve" }))
        .status
    ).toBe(409);

    const promoted = await alice.json<{ production: { versionHash: string; action: string } }>(
      "POST",
      `/api/authoring/blueprints/${G.id}/promote`,
      {}
    );
    expect(promoted.production.action).toBe("promote");
    token = (
      await alice.json<{ token: string }>("POST", `/api/authoring/blueprints/${G.id}/publish`)
    ).token;

    const en = await fetch(`${baseUrl}/api/authoring/public/${token}?locale=en`);
    expect(en.status).toBe(200);
    const enPage = (await en.json()) as {
      title: string;
      blueprint: { layout: unknown };
      inventory: { handles: unknown[] };
      data: Record<string, unknown>;
    };
    expect(enPage.title).toBe("Revenue board");
    expect(JSON.stringify(enPage.blueprint)).toContain("Revenue");
    expect(Object.keys(enPage.data)).toHaveLength(1);
    const de = await fetch(`${baseUrl}/api/authoring/public/${token}?locale=de`);
    const dePage = (await de.json()) as typeof enPage;
    expect(dePage.title).toBe("[de] Umsatz-Tafel");
    expect(JSON.stringify(dePage.blueprint)).toContain("[de] Umsatz");
    // the stored version is untouched: the same address in both languages
    expect(
      (
        (await (await fetch(`${baseUrl}/api/authoring/public/${token}?locale=de`)).json()) as {
          versionHash: string;
        }
      ).versionHash
    ).toBe(promoted.production.versionHash);
    // a bad token is a plain 404
    expect((await fetch(`${baseUrl}/api/authoring/public/nope`)).status).toBe(404);

    const g = await governance(G.id);
    expect(g.production?.versionHash).toBe(promoted.production.versionHash);
    expect(g.publicToken).toBe(token);
    expect(g.headForeign).toBe(false);
    const rl = await alice.json<{ policy: unknown; versionHash: string }>(
      "GET",
      `/api/authoring/blueprints/${G.id}/release-locales`
    );
    expect(rl.versionHash).toBe(promoted.production.versionHash);
  }, 90_000);

  it("a SUPERSEDED approval is not authority: the public page, publish, promote, rollback and vote all refuse it", async () => {
    await sql("UPDATE app.approvals SET status = 'superseded' WHERE id = $1", [approvalId]);
    try {
      expect((await fetch(`${baseUrl}/api/authoring/public/${token}`)).status).toBe(404);
      expect((await alice("POST", `/api/authoring/blueprints/${G.id}/publish`)).status).toBe(422);
      expect((await alice("POST", `/api/authoring/blueprints/${G.id}/promote`, {})).status).toBe(
        422
      );
      expect((await governance(G.id)).production).toBeUndefined();
      expect((await governance(G.id)).approvals.find((a) => a.id === approvalId)?.status).toBe(
        "superseded"
      );
      expect(
        (await bob("POST", `/api/authoring/approvals/${approvalId}/vote`, { decision: "approve" }))
          .status
      ).toBe(409);
      const head = (await view(alice, G.id)).head.versionHash;
      expect(
        (await alice("POST", `/api/authoring/blueprints/${G.id}/rollback`, { versionHash: head }))
          .status
      ).toBe(422);
    } finally {
      await sql("UPDATE app.approvals SET status = 'approved' WHERE id = $1", [approvalId]);
    }
    expect((await fetch(`${baseUrl}/api/authoring/public/${token}`)).status).toBe(200);
  });

  it("an UNCARRIED promotion is history, never authority", async () => {
    await sql(
      "UPDATE app.blueprint_promotions SET migration_status = 'uncarried' WHERE blueprint_id = $1",
      [G.id]
    );
    try {
      expect((await fetch(`${baseUrl}/api/authoring/public/${token}`)).status).toBe(404);
      expect((await alice("POST", `/api/authoring/blueprints/${G.id}/publish`)).status).toBe(422);
      expect((await governance(G.id)).production).toBeUndefined();
      const head = (await view(alice, G.id)).head.versionHash;
      expect(
        (await alice("POST", `/api/authoring/blueprints/${G.id}/rollback`, { versionHash: head }))
          .status
      ).toBe(422);
    } finally {
      await sql(
        "UPDATE app.blueprint_promotions SET migration_status = NULL WHERE blueprint_id = $1",
        [G.id]
      );
    }
    expect((await fetch(`${baseUrl}/api/authoring/public/${token}`)).status).toBe(200);
  });

  it("promote re-verifies the MIGRATED vocabulary floor (authoring_hash_map.legacy_floor), which the Experience's own {types: []} floor cannot", async () => {
    const F = await create(alice, `Floor ${RUN}`);
    await bindRevenue(F.id, "Floor KPI");
    const head = (await view(alice, F.id)).head.versionHash;
    const sub = await alice.json<{ approval: { id: string } }>(
      "POST",
      `/api/authoring/blueprints/${F.id}/approvals`,
      { quorum: 1, approvers: ["bob"] }
    );
    await bob.json("POST", `/api/authoring/approvals/${sub.approval.id}/vote`, {
      decision: "approve",
      viewDigest: await shownDigest(bob, sub.approval.id),
    });
    // the rehash recorded an old floor that asks for a newer SDK than the deployed client has
    await sql(
      `INSERT INTO app.authoring_hash_map (old_hash, new_hash, lineage_id, legacy_floor, findings)
       VALUES ($1, $2, $3, $4, '[]')`,
      [
        `v_${RUN.padEnd(40, "0")}`,
        head,
        F.id,
        JSON.stringify({ minSdkVersion: "9.0.0", components: [] }),
      ]
    );
    const refused = await alice("POST", `/api/authoring/blueprints/${F.id}/promote`, {});
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("vocabulary floor");
    expect((await governance(F.id)).production).toBeUndefined();
    // and when the recorded floor is satisfiable, it promotes
    await sql("UPDATE app.authoring_hash_map SET legacy_floor = $2 WHERE new_hash = $1", [
      head,
      JSON.stringify({ minSdkVersion: "1.0.0", components: [] }),
    ]);
    expect((await alice("POST", `/api/authoring/blueprints/${F.id}/promote`, {})).status).toBe(200);
  });

  it("promote re-verifies pin freshness: a tool whose schema drifted since approval blocks it", async () => {
    const D = await create(alice, `Drift ${RUN}`);
    const bound = await bindRevenue(D.id, "Drift KPI");
    const sub = await alice.json<{ approval: { id: string } }>(
      "POST",
      `/api/authoring/blueprints/${D.id}/approvals`,
      { quorum: 1, approvers: ["bob"] }
    );
    await bob.json("POST", `/api/authoring/approvals/${sub.approval.id}/vote`, {
      decision: "approve",
      viewDigest: await shownDigest(bob, sub.approval.id),
    });
    // re-pin the provider to a schema the registry does not serve: the approval is now stale evidence
    const spec = (await view(alice, D.id)).head.providers[bound.handle] as {
      executionGraph: Record<string, unknown>[];
    };
    const drifted = {
      ...spec,
      executionGraph: spec.executionGraph.map((s) => ({ ...s, toolSchemaHash: "sha256:drifted" })),
    };
    // the approval was bound to the OLD version, so the new head has none: promote the approved version itself
    const approvedVersion = (await view(alice, D.id)).head.versionHash;
    await op(alice, D.id, { op: { type: "remapProvider", handle: bound.handle, spec: drifted } });
    const stale = await alice("POST", `/api/authoring/blueprints/${D.id}/promote`, {
      versionHash: approvedVersion,
    });
    expect(stale.status).toBe(200); // the approved version itself still has its own (fresh) pin
    const headNow = (await view(alice, D.id)).head.versionHash;
    expect(
      (await alice("POST", `/api/authoring/blueprints/${D.id}/promote`, { versionHash: headNow }))
        .status
    ).toBe(422);
  });

  it("a head that carries ANOTHER lineage's id is flagged and cannot be submitted or promoted", async () => {
    const parent = await create(alice, `Parent ${RUN}`);
    await bindRevenue(parent.id, "Parent KPI");
    const fork = (
      await alice.json<{ lineage: View["lineage"] }>(
        "POST",
        `/api/authoring/blueprints/${parent.id}/fork`,
        {}
      )
    ).lineage;
    const g = await governance(fork.id);
    expect(g.headForeign).toBe(true);
    expect((await view(alice, fork.id)).headForeign).toBe(true);
    const res = await alice("POST", `/api/authoring/blueprints/${fork.id}/approvals`, {
      quorum: 1,
    });
    expect(res.status).toBe(422);
    expect(await res.text()).toContain("another lineage");
    expect((await alice("POST", `/api/authoring/blueprints/${fork.id}/promote`, {})).status).toBe(
      422
    );
    // an edit of its own makes it the fork's
    await op(alice, fork.id, { op: insertOp("own", "z0", "Own") });
    expect((await view(alice, fork.id)).headForeign).toBe(false);
  });

  it("presubmit fails a blueprint whose provider no longer matches the registry, and approval needs a pass", async () => {
    const P = await create(alice, `Fail ${RUN}`);
    const bound = await bindRevenue(P.id, "Fail KPI");
    const spec = (await view(alice, P.id)).head.providers[bound.handle] as {
      executionGraph: Record<string, unknown>[];
    };
    await op(alice, P.id, {
      op: {
        type: "remapProvider",
        handle: bound.handle,
        spec: {
          ...spec,
          executionGraph: spec.executionGraph.map((s) => ({
            ...s,
            toolSchemaHash: "sha256:drifted",
          })),
        },
      },
    });
    const rep = await alice.json<{ verdict: string; checks: { id: string; status: string }[] }>(
      "POST",
      `/api/authoring/blueprints/${P.id}/presubmit`,
      {}
    );
    expect(rep.verdict).toBe("fail");
    expect(rep.checks.find((c) => c.id === "pin-freshness")?.status).toBe("fail");
    const res = await alice("POST", `/api/authoring/blueprints/${P.id}/approvals`, { quorum: 1 });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(false);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
describe("the parked execution of a superseded approval is cancelled at boot", () => {
  it("a pending gate parked by this server is cancelled by the NEXT boot once its approval is superseded", async () => {
    const lineage = await create(alice, `Parked ${RUN}`);
    await op(alice, lineage.id, { op: insertOp("kpi", "a0", "Parked KPI") });
    const sub = await alice.json<{ approval: { id: string; executionId: string } }>(
      "POST",
      `/api/authoring/blueprints/${lineage.id}/approvals`,
      { quorum: 1, approvers: ["bob"] }
    );
    const execution = sub.approval.executionId;
    const events = async (): Promise<string[]> =>
      (
        await sql<{ event_type: string }>(
          "SELECT event_type FROM events WHERE execution_id = $1 ORDER BY sequence",
          [execution]
        )
      ).map((r) => r.event_type);
    expect(await events()).not.toContain("EXECUTION_CANCELLED"); // parked, waiting for a vote
    await sql("UPDATE app.approvals SET status = 'superseded' WHERE id = $1", [sub.approval.id]);

    await close();
    await boot();
    // the boot step runs after the listener is up: wait on the CONDITION, not a sleep
    const deadline = Date.now() + 20_000;
    while (!(await events()).includes("EXECUTION_CANCELLED") && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 200));
    expect(await events()).toContain("EXECUTION_CANCELLED");
    expect(logs()).toContain(`cancelled the parked execution ${execution}`);
    // and the vote that would have resumed it is refused (the approval is not pending)
    expect(
      (
        await bob("POST", `/api/authoring/approvals/${sub.approval.id}/vote`, {
          decision: "approve",
        })
      ).status
    ).toBe(409);
  }, 120_000);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
describe("author inputs that forge history or reach another tenant's bytes", () => {
  it("a client-sent `prompt` op is refused (refine alone mints one) and appends nothing", async () => {
    await resetAppTables(pool);
    const g = await create(alice, `Prompt ${RUN}`);
    await op(alice, g.id, { op: insertOp("w1", "a0", "Revenue") });
    const before = (await view(alice, g.id)).operations.length;
    for (const materialized of [[], [{ type: "removeNode", nodeId: "w1" }]]) {
      const res = await op(alice, g.id, { op: { type: "prompt", text: "forged", materialized } });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ ok: false, code: "op-not-allowed" });
    }
    const after = await view(alice, g.id);
    expect(after.operations).toHaveLength(before);
    expect(after.nodeCount).toBe((await view(alice, g.id)).nodeCount);
    // refine still lands its prompt op (server-side)
    const refined = await alice("POST", `/api/authoring/blueprints/${g.id}/refine`, {
      instruction: "add Top products table",
    });
    expect(refined.status).toBe(200);
    expect((await view(alice, g.id)).operations.at(-1)?.op.type).toBe("prompt");
  });

  it("a client remapProvider scriptRef must be a script the caller can read: another tenant's blob is the SAME 422 as a missing one", async () => {
    await resetAppTables(pool);
    const a = await create(alice, `Scripts A ${RUN}`);
    const b = await create(bob, `Scripts B ${RUN}`);
    await op(alice, a.id, { op: insertOp("kpi", "a0", "Stock", "status_card") });
    await op(alice, a.id, { op: insertOp("kpi2", "a1", "Revenue") });
    await op(bob, b.id, { op: insertOp("kpi", "a0", "Revenue") });
    const scripted = await alice.json<{ handle: string; generated: boolean }>(
      "POST",
      `/api/authoring/blueprints/${a.id}/bind-tool`,
      { nodeId: "kpi", toolName: "inventory.levels" }
    );
    expect(scripted.generated).toBe(true);
    const own = await alice.json<{ handle: string }>(
      "POST",
      `/api/authoring/blueprints/${a.id}/bind-tool`,
      { nodeId: "kpi2", toolName: "sales.summary" }
    );
    const bBound = await bob.json<{ handle: string }>(
      "POST",
      `/api/authoring/blueprints/${b.id}/bind-tool`,
      { nodeId: "kpi", toolName: "sales.summary" }
    );
    type Spec = { reshaping: { engine: string; scriptRef: string } } & Record<string, unknown>;
    const aSpec = (await view(alice, a.id)).head.providers[scripted.handle] as unknown as Spec;
    const scriptRef = aSpec.reshaping.scriptRef;
    const bSpec = (await view(bob, b.id)).head.providers[bBound.handle] as unknown as Spec;
    const withRef = (spec: Spec, ref: string) => ({
      ...spec,
      reshaping: { engine: "QuickJS", scriptRef: ref },
    });
    const remap = (who: ApiClient, id: string, handle: string, spec: Spec) =>
      op(who, id, { op: { type: "remapProvider", handle, spec } });

    const stolen = await remap(bob, b.id, bBound.handle, withRef(bSpec, scriptRef));
    const ghostRef = `sha256:${"0".repeat(64)}`;
    const missing = await remap(bob, b.id, bBound.handle, withRef(bSpec, ghostRef));
    expect(stolen.status).toBe(422);
    expect(missing.status).toBe(422);
    const norm = (t: string, ref: string) => t.split(ref).join("<ref>");
    expect(norm(await stolen.text(), scriptRef)).toBe(norm(await missing.text(), ghostRef));
    // bob's head is untouched
    expect((await view(bob, b.id)).head.providers[bBound.handle]).toEqual(bSpec);
    // the owner may reuse her own script
    const ownSpec = (await view(alice, a.id)).head.providers[own.handle] as unknown as Spec;
    const reuse = await remap(alice, a.id, own.handle, withRef(ownSpec, scriptRef));
    expect(reuse.status).toBe(200);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
describe("the two-person rule (default) and its GENUI_ALLOW_SELF_APPROVAL opt-out", () => {
  const board = async (title: string): Promise<string> => {
    const g = await create(alice, `${title} ${RUN}`);
    await op(alice, g.id, { op: insertOp("kpi", "a0", "Revenue") });
    await alice.json("POST", `/api/authoring/blueprints/${g.id}/bind-tool`, {
      nodeId: "kpi",
      toolName: "sales.summary",
    });
    return g.id;
  };
  const submit = (id: string, body: Record<string, unknown>) =>
    alice("POST", `/api/authoring/blueprints/${id}/approvals`, { quorum: 1, ...body });
  const vote = async (who: ApiClient, approvalId: string, decision: string) =>
    who("POST", `/api/authoring/approvals/${approvalId}/vote`, {
      decision,
      viewDigest: await shownDigest(who, approvalId),
    });

  it("default: empty approvers, and approvers that are only the creator, are refused (422)", async () => {
    await resetAppTables(pool);
    const id = await board("Two person");
    for (const body of [{}, { approvers: [] }, { approvers: ["alice"] }]) {
      const res = await submit(id, body);
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(await res.text()).toContain("approver other than yourself");
    }
    expect(
      (
        await alice.json<{ approvals: unknown[] }>(
          "GET",
          `/api/authoring/blueprints/${id}/governance`
        )
      ).approvals
    ).toHaveLength(0);
  });

  it("default: the creator's own vote and a non-approver's reject are the SAME 404 as an unknown id; a listed approver votes", async () => {
    const id = await board("Two person votes");
    const made = await submit(id, { approvers: ["alice", "bob"] });
    expect(made.status).toBe(200);
    const approvalId = ((await made.json()) as { approval: { id: string } }).approval.id;
    const unknown = await vote(alice, "appr_nope", "approve");
    for (const [who, decision] of [
      [alice, "approve"], // self-vote, although she is listed
      [alice, "reject"],
    ] as const) {
      const r = await vote(who, approvalId, decision);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe(await unknown.clone().text());
    }
    await pool.query(
      "INSERT INTO app.users (id, name, allowed_regions) VALUES ('mallory', 'Mallory', ARRAY['NA']) ON CONFLICT DO NOTHING"
    );
    const mallory = apiClient(baseUrl, await login(baseUrl, "mallory"));
    expect((await vote(mallory, approvalId, "reject")).status).toBe(404); // a non-approver cannot reject
    expect(
      (
        await alice.json<{ approvals: { status: string }[] }>(
          "GET",
          `/api/authoring/blueprints/${id}/governance`
        )
      ).approvals[0]?.status
    ).toBe("pending");
    expect((await vote(bob, approvalId, "approve")).status).toBe(200);
  });

  // An approval can be `approved` with NO second person behind it: minted under the opt-out era,
  // or carried by the A3 migration. promote/rollback re-check the votes, they do not trust status.
  const selfApprove = async (id: string, approvalId: string): Promise<void> => {
    await sql("DELETE FROM app.approval_votes WHERE approval_id = $1", [approvalId]);
    await sql(
      "INSERT INTO app.approval_votes (id, approval_id, approver, decision) VALUES ($1, $2, 'alice', 'approve')",
      [`vote_self_${approvalId}`, approvalId]
    );
    void id;
  };
  const approveAsBob = async (id: string): Promise<string> => {
    const made = await submit(id, { approvers: ["alice", "bob"] });
    expect(made.status).toBe(200);
    const approvalId = ((await made.json()) as { approval: { id: string } }).approval.id;
    expect((await vote(bob, approvalId, "approve")).status).toBe(200);
    return approvalId;
  };
  const promote = (id: string) => alice("POST", `/api/authoring/blueprints/${id}/promote`, {});

  it("default: promote refuses a self-voted approved approval (422), and allows one with a second person's vote", async () => {
    await resetAppTables(pool);
    const id = await board("Promote provenance");
    const approvalId = await approveAsBob(id);
    await selfApprove(id, approvalId); // only the creator's own approve is left on the record
    const refused = await promote(id);
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("two-person rule");
    expect(await count("SELECT count(*) AS n FROM app.blueprint_promotions")).toBe(0);
    // the second person's vote restores it
    await sql(
      "INSERT INTO app.approval_votes (id, approval_id, approver, decision) VALUES ('vote_bob_x', $1, 'bob', 'approve')",
      [approvalId]
    );
    expect((await promote(id)).status).toBe(200);
  }, 120_000);

  it("default: rollback refuses to re-spend a promotion whose approval has no second-person vote (422)", async () => {
    await resetAppTables(pool);
    const id = await board("Rollback provenance");
    const a1 = await approveAsBob(id);
    expect((await promote(id)).status).toBe(200);
    const v1 = (
      await alice.json<{ production: { versionHash: string } }>(
        "GET",
        `/api/authoring/blueprints/${id}/governance`
      )
    ).production.versionHash;
    await op(alice, id, { op: insertOp("kpi2", "a1", "Costs") });
    await alice.json("POST", `/api/authoring/blueprints/${id}/bind-tool`, {
      nodeId: "kpi2",
      toolName: "sales.summary",
    });
    await approveAsBob(id);
    expect((await promote(id)).status).toBe(200);
    const rollback = () =>
      alice("POST", `/api/authoring/blueprints/${id}/rollback`, { versionHash: v1 });
    await selfApprove(id, a1);
    const refused = await rollback();
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("two-person rule");
    await sql(
      "INSERT INTO app.approval_votes (id, approval_id, approver, decision) VALUES ('vote_bob_y', $1, 'bob', 'approve')",
      [a1]
    );
    expect((await rollback()).status).toBe(200);
  }, 120_000);

  it("opt-out (GENUI_ALLOW_SELF_APPROVAL=1): empty approvers means any signed-in user, self-votes count, and the boot logs it", async () => {
    await close();
    process.env.GENUI_ALLOW_SELF_APPROVAL = "1";
    try {
      await boot();
      expect(logs()).toContain("GENUI_ALLOW_SELF_APPROVAL=1");
      const id = await board("Self approval");
      const made = await submit(id, {});
      expect(made.status).toBe(200);
      const approvalId = ((await made.json()) as { approval: { id: string } }).approval.id;
      const own = await vote(alice, approvalId, "approve");
      expect(own.status).toBe(200);
      expect(((await own.json()) as { status: string }).status).toBe("approved");
      // and the promote re-check is moot while the opt-out is on: the self-voted approval promotes
      expect((await promote(id)).status).toBe(200);
    } finally {
      await close();
      // biome-ignore lint/performance/noDelete: an env var set to undefined becomes the string "undefined"
      delete process.env.GENUI_ALLOW_SELF_APPROVAL;
      await boot();
    }
  }, 120_000);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
describe("the approver inbox, the approver-scoped preview, and the policy route (F1)", () => {
  let mallory: ApiClient;
  let carol: ApiClient;
  const inbox = (who: ApiClient, qs = "") =>
    who("GET", `/api/authoring/approvals?pendingFor=me${qs}`);
  interface InboxBody {
    items: {
      approvalId: string;
      lineageId: string;
      lineageTitle: string;
      versionHash: string;
      creatorName: string;
      createdAt: string;
      quorum: number;
      votes: { approver: string; decision: string }[];
    }[];
    next?: string;
  }
  const page = async (who: ApiClient, qs = ""): Promise<InboxBody> =>
    (await (await inbox(who, qs)).json()) as InboxBody;
  const ids = async (who: ApiClient, qs = ""): Promise<string[]> =>
    (await page(who, qs)).items.map((i) => i.approvalId);

  const board = async (title: string): Promise<string> => {
    const g = await create(alice, `${title} ${RUN}`);
    await op(alice, g.id, { op: insertOp("kpi", "a0", "Revenue") });
    await alice.json("POST", `/api/authoring/blueprints/${g.id}/bind-tool`, {
      nodeId: "kpi",
      toolName: "sales.summary",
    });
    return g.id;
  };
  const submit = async (
    id: string,
    body: Record<string, unknown>,
    who: ApiClient = alice
  ): Promise<string> => {
    const res = await who("POST", `/api/authoring/blueprints/${id}/approvals`, {
      quorum: 1,
      ...body,
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { approval: { id: string } }).approval.id;
  };
  const vote = async (who: ApiClient, approvalId: string, decision: string) =>
    who("POST", `/api/authoring/approvals/${approvalId}/vote`, {
      decision,
      viewDigest: await shownDigest(who, approvalId),
    });
  const preview = (who: ApiClient, approvalId: string) =>
    who("GET", `/api/authoring/approvals/${approvalId}/preview`);

  beforeAll(async () => {
    await pool.query(
      "INSERT INTO app.users (id, name, allowed_regions) VALUES ('mallory', 'Mallory', ARRAY['NA']), ('carol', 'Carol', ARRAY['NA']) ON CONFLICT DO NOTHING"
    );
    mallory = apiClient(baseUrl, await login(baseUrl, "mallory"));
    carol = apiClient(baseUrl, await login(baseUrl, "carol"));
  });

  it("policy route: signed-in only, default false", async () => {
    const res = await alice("GET", "/api/authoring/policy");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ selfApprovalAllowed: false });
    expect((await fetch(`${baseUrl}/api/authoring/policy`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/authoring/approvals?pendingFor=me`)).status).toBe(401);
  });

  it("inbox contents: a listed approver sees it; the creator, a non-approver and a stranger see nothing", async () => {
    await resetAppTables(pool);
    const a = await board("Inbox A");
    const approvalA = await submit(a, { approvers: ["alice", "bob"] }); // creator listed too
    const b = await board("Inbox B");
    const approvalB = await submit(b, { approvers: ["bob"] });

    const bobBody = await page(bob);
    expect(bobBody.items.map((i) => i.approvalId)).toEqual([approvalB, approvalA]); // newest first
    const item = bobBody.items[0];
    expect(Object.keys(item as object).sort()).toEqual([
      "approvalId",
      "createdAt",
      "creatorName",
      "lineageId",
      "lineageTitle",
      "quorum",
      "versionHash",
      "votes",
    ]);
    expect(item).toMatchObject({
      lineageId: b,
      lineageTitle: `Inbox B ${RUN}`,
      creatorName: "Alice",
      quorum: 1,
      votes: [],
    });
    // exactly the set castVote would accept: the creator's own request is not hers to vote on,
    // even though she is listed on A
    expect(await ids(alice)).toEqual([]);
    expect(await ids(mallory)).toEqual([]);
    expect((await vote(alice, approvalA, "approve")).status).toBe(404);
  });

  it("no leakage: a response never names a lineage, title or version the caller is not an approver of", async () => {
    const text = await (await inbox(mallory)).text();
    expect(JSON.parse(text)).toEqual({ items: [] });
    expect(text).not.toContain("Inbox");
    // bob is NOT shown the other fields of a lineage he cannot read (no owner, head, approver list)
    const bobText = await (await inbox(bob)).text();
    for (const leaked of ["ownerId", "headVersion", "approvers", "reportHash", "executionId"])
      expect(bobText).not.toContain(leaked);
    // and being an approver is no read access to the lineage itself
    const first = (JSON.parse(bobText) as InboxBody).items[0];
    expect((await bob("GET", `/api/authoring/blueprints/${first?.lineageId}`)).status).toBe(404);
  });

  it("keyset pagination: bounded pages, no gaps or duplicates, malformed input is a 400", async () => {
    await resetAppTables(pool);
    const made: string[] = [];
    for (let i = 0; i < 5; i++)
      made.push(await submit(await board(`Page ${i}`), { approvers: ["bob"] }));
    const seen: string[] = [];
    let after: string | undefined;
    let pages = 0;
    do {
      const body = await page(bob, `&limit=2${after ? `&after=${after}` : ""}`);
      expect(body.items.length).toBeLessThanOrEqual(2);
      seen.push(...body.items.map((i) => i.approvalId));
      after = body.next;
      pages++;
    } while (after !== undefined && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual([...made].reverse());
    // a new approval between pages is neither a duplicate nor a gap in what was already walked
    const first = await page(bob, "&limit=2");
    const extra = await submit(await board("Page extra"), { approvers: ["bob"] });
    const rest = await page(bob, `&limit=10&after=${first.next}`);
    expect(rest.items.map((i) => i.approvalId)).toEqual([...made].reverse().slice(2));
    expect(await ids(bob, "&limit=1")).toEqual([extra]);
    // the page size is bounded; bad input is refused
    expect((await inbox(bob, "&limit=100000")).status).toBe(200);
    for (const qs of ["&limit=0", "&limit=abc", "&limit=1.5", "&after=%25%25%25", "&after=e30"])
      expect((await inbox(bob, qs)).status, qs).toBe(400);
    expect((await alice("GET", "/api/authoring/approvals")).status).toBe(400);
    expect((await alice("GET", "/api/authoring/approvals?pendingFor=alice")).status).toBe(400);
  }, 120_000);

  it("a flood of pending rows that are not the caller's costs a bounded scan, and the cursor still walks to the caller's own", async () => {
    await resetAppTables(pool);
    const mine = await submit(await board("Flood mine"), { approvers: ["bob"] });
    const other = await submit(await board("Flood other"), { approvers: ["carol"] });
    // 1,500 NEWER pending rows listing only carol: the exact SQL prefilter never returns them to bob
    await pool.query(
      `INSERT INTO app.approvals (id, blueprint_id, version_hash, report_hash, approvers, execution_id, created_by, created_at)
       SELECT 'flood_' || g, blueprint_id, version_hash, report_hash, '["carol"]'::jsonb, execution_id, created_by,
              now() + (g || ' seconds')::interval
         FROM app.approvals, generate_series(1, 1500) g WHERE id = $1`,
      [other]
    );
    expect(await ids(bob)).toEqual([mine]);
    expect(await ids(mallory)).toEqual([]);
    // crafted cursors are a 400 on the real route
    for (const at of ["1", "Oct 1"]) {
      const after = Buffer.from(JSON.stringify({ at, id: "appr_x" })).toString("base64url");
      expect((await inbox(bob, `&after=${after}`)).status, at).toBe(400);
    }
    const idx = await pool.query(
      "SELECT 1 FROM pg_indexes WHERE schemaname = 'app' AND indexname = 'idx_approvals_pending_inbox'"
    );
    expect(idx.rowCount).toBe(1);
  }, 120_000);

  it("settled, superseded and already-voted approvals leave the inbox", async () => {
    await resetAppTables(pool);
    const solo = await submit(await board("Solo"), { approvers: ["bob"] });
    const quorum2 = await submit(await board("Quorum2"), {
      approvers: ["bob", "carol"],
      quorum: 2,
    });
    const stale = await submit(await board("Stale"), { approvers: ["bob"] });
    const rej = await submit(await board("Rej"), { approvers: ["bob"] });
    expect(new Set(await ids(bob))).toEqual(new Set([solo, quorum2, stale, rej]));

    expect((await vote(bob, solo, "approve")).status).toBe(200); // settles
    expect((await vote(bob, rej, "reject")).status).toBe(200); // settles
    await sql("UPDATE app.approvals SET status = 'superseded' WHERE id = $1", [stale]);
    expect((await vote(bob, quorum2, "approve")).status).toBe(200); // pending, but bob is done
    expect(await ids(bob)).toEqual([]);
    expect(await ids(carol)).toEqual([quorum2]); // the second approver still sees it, with the tally
    const tally = (await page(carol)).items[0];
    expect(tally?.votes).toEqual([{ approver: "bob", decision: "approve" }]);
    expect(tally?.quorum).toBe(2);
  }, 120_000);

  it("approver preview: an approver who does not own the lineage draws the bound version; everyone else gets the vote route's 404", async () => {
    await resetAppTables(pool);
    const id = await board("Preview");
    const approvalId = await submit(id, { approvers: ["alice", "bob"] });
    const res = await preview(bob, approvalId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      versionHash: string;
      title: string;
      blueprint: unknown;
    };
    expect(body.title).toBe(`Preview ${RUN}`);
    expect(body.versionHash).toMatch(/^sha256:/);
    expect(body.blueprint).toBeDefined();
    expect(JSON.stringify(body)).not.toContain("ownerId");
    // ... and that grants nothing on the lineage routes
    expect((await bob("GET", `/api/authoring/blueprints/${id}/preview`)).status).toBe(404);
    expect((await bob("GET", `/api/authoring/blueprints/${id}/governance`)).status).toBe(404);
    // creator (two-person rule), a non-approver and an unknown id: ONE indistinguishable 404
    const unknown = await preview(alice, "appr_nope");
    expect(unknown.status).toBe(404);
    for (const who of [alice, mallory]) {
      const r = await preview(who, approvalId);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe(await unknown.clone().text());
    }
    // once it is settled (or superseded) the preview closes too
    expect((await vote(bob, approvalId, "approve")).status).toBe(200);
    expect((await preview(bob, approvalId)).status).toBe(404);
    const other = await submit(await board("Preview 2"), { approvers: ["bob"] });
    await sql("UPDATE app.approvals SET status = 'superseded' WHERE id = $1", [other]);
    expect((await preview(bob, other)).status).toBe(404);
  }, 120_000);

  it("opt-out (GENUI_ALLOW_SELF_APPROVAL=1): the policy says so, and the inbox mirrors castVote (creator included, empty list open)", async () => {
    await close();
    process.env.GENUI_ALLOW_SELF_APPROVAL = "1";
    try {
      await boot();
      mallory = apiClient(baseUrl, await login(baseUrl, "mallory"));
      expect(await (await alice("GET", "/api/authoring/policy")).json()).toEqual({
        selfApprovalAllowed: true,
      });
      await resetAppTables(pool);
      const own = await submit(await board("Own"), { approvers: ["alice"] });
      const open = await submit(await board("Open"), {}); // empty list: any signed-in user
      const bobOnly = await submit(await board("BobOnly"), { approvers: ["bob"] });
      expect(new Set(await ids(alice))).toEqual(new Set([own, open]));
      // an open list is VOTABLE by anyone but is not DISCOVERABLE: strangers see nothing
      expect(await ids(mallory)).toEqual([]);
      expect(new Set(await ids(bob))).toEqual(new Set([bobOnly]));
      expect((await preview(mallory, open)).status).toBe(404);
      expect((await preview(alice, open)).status).toBe(200); // the creator sees their own
      expect((await preview(alice, own)).status).toBe(200);
      expect((await preview(mallory, bobOnly)).status).toBe(404);
      expect((await vote(mallory, bobOnly, "approve")).status).toBe(404);
      expect((await vote(alice, own, "approve")).status).toBe(200);
      expect(new Set(await ids(alice))).toEqual(new Set([open]));
      // a crafted cursor is a 400, never a 500
      for (const at of ["1", "Oct 1"]) {
        const after = Buffer.from(JSON.stringify({ at, id: "appr_x" })).toString("base64url");
        expect((await inbox(alice, `&after=${after}`)).status).toBe(400);
      }
    } finally {
      await close();
      // biome-ignore lint/performance/noDelete: an env var set to undefined becomes the string "undefined"
      delete process.env.GENUI_ALLOW_SELF_APPROVAL;
      await boot();
    }
  }, 120_000);
});
