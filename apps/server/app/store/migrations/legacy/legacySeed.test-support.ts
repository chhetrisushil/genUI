import type { Pool } from "pg";
import { rehashReport } from "../authoringCarry";
import { applyLegacyOperation } from "./apply";
import {
  type Scenario,
  container,
  draft,
  hashOf,
  scenarios,
  stamp,
  widget,
} from "./fixtures.test-support";
import type { LegacyBlueprint, LegacyOperation } from "./model";

// ── A LEGACY authoring database, written the way the OLD services wrote it ───
// Versions are produced by genUI's OLD reducer (`applyOperation`) and addressed with the real
// `v_<40 hex>` content address (the algorithm of `hashLegacyBlueprint`, `./model`); the
// governance rows carry the real `r_` report hash. Rows go in by plain SQL so the seed does not
// depend on any pool but the one it is handed. A fork's versions keep the PARENT's blueprint id:
// that is the defect U5 corrects, and the migration must correct it.

let tick = 0;
const stampTime = (): string =>
  new Date(Date.UTC(2026, 9, 1, 0, 0, 0) + ++tick * 1000).toISOString();

/** A fixture scenario's genesis + ops re-identified as lineage `id` (the blueprint id is in the hash). */
export function scenarioHistory(
  name: string,
  id: string
): { genesis: LegacyBlueprint; ops: LegacyOperation[]; scenario: Scenario } {
  const s = scenarios.find((x) => x.name === name);
  if (s === undefined) throw new Error(`no scenario ${name}`);
  return { genesis: stamp({ ...s.genesis, blueprintId: id }), ops: s.ops, scenario: s };
}

export class LegacyWorld {
  constructor(readonly pool: Pool) {}

  /** Insert a version under its real old content address. `override` lets a test store something ELSE under it (tampering). */
  async version(
    bp: LegacyBlueprint,
    override?: Partial<LegacyBlueprint>
  ): Promise<LegacyBlueprint> {
    const stamped = stamp(bp);
    const stored = { ...stamped, ...override };
    await this.pool.query(
      `INSERT INTO app.blueprint_versions
         (version_hash, blueprint_id, parents, layout, providers, vocabulary_floor, meta, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (version_hash) DO NOTHING`,
      [
        stamped.versionHash,
        stored.blueprintId,
        JSON.stringify(stored.parents),
        JSON.stringify(stored.layout),
        JSON.stringify(stored.providers),
        JSON.stringify(stored.vocabularyFloor),
        JSON.stringify(stored.meta),
        stampTime(),
      ]
    );
    return stamped;
  }

  async lineage(input: {
    id: string;
    title: string;
    owner: string;
    genesis: string;
    head?: string;
    forkedFrom?: string;
    sourceKind?: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO app.blueprint_lineages
         (id, title, owner_id, genesis_version, head_version, forked_from, source_kind, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
      [
        input.id,
        input.title,
        input.owner,
        input.genesis,
        input.head ?? input.genesis,
        input.forkedFrom ?? null,
        input.sourceKind ?? "prompt",
        stampTime(),
      ]
    );
  }

  async op(
    lineage: string,
    seq: number,
    base: string,
    result: string,
    op: LegacyOperation,
    author: string
  ): Promise<string> {
    const id = `op_${lineage}_${seq}`;
    await this.pool.query(
      `INSERT INTO app.blueprint_operations (id, blueprint_id, seq, base_version, result_version, op, author, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, lineage, seq, base, result, JSON.stringify(op), author, stampTime()]
    );
    return id;
  }

  /**
   * A lineage grown the way the OLD `applyOp` grew it: genesis, then each op through the old reducer;
   * every result is stored (parents = the base, meta restamped) and the head follows. A fork passes
   * the PARENT's genesis row, so the stored blueprint id stays the parent's (the U5 defect).
   */
  async history(input: {
    id: string;
    title: string;
    owner: string;
    genesis: LegacyBlueprint;
    ops: LegacyOperation[];
    author?: string;
    forkedFrom?: string;
    sourceKind?: string;
    /** Do not insert the genesis row (a fork's barrier already exists). */
    genesisExists?: boolean;
  }): Promise<LegacyBlueprint[]> {
    const author = input.author ?? input.owner;
    const g = input.genesisExists ? input.genesis : await this.version(input.genesis);
    await this.lineage({
      id: input.id,
      title: input.title,
      owner: input.owner,
      genesis: g.versionHash,
      ...(input.forkedFrom !== undefined && { forkedFrom: input.forkedFrom }),
      ...(input.sourceKind !== undefined && { sourceKind: input.sourceKind }),
    });
    const versions: LegacyBlueprint[] = [g];
    let cur = g;
    for (const [i, op] of input.ops.entries()) {
      const r = applyLegacyOperation(cur, op);
      if (!r.ok) throw new Error(`seed ${input.id}: ${op.type}: ${r.error}`);
      const unchanged = r.value.versionHash === cur.versionHash;
      const next = unchanged
        ? cur
        : await this.version({
            ...r.value,
            parents: [cur.versionHash],
            meta: { ...cur.meta, author },
          });
      await this.op(input.id, i, cur.versionHash, next.versionHash, op, author);
      versions.push(next);
      cur = next;
    }
    await this.pool.query("UPDATE app.blueprint_lineages SET head_version = $2 WHERE id = $1", [
      input.id,
      cur.versionHash,
    ]);
    return versions;
  }

  /** A presubmit report about `version`, addressed the way the old store addressed it. */
  async report(
    lineage: string,
    version: string,
    verdict: "pass" | "fail" = "pass"
  ): Promise<string> {
    const checks = [
      { id: "schema-dag", status: "pass", detail: "ok" },
      { id: "binding-completeness", status: "warn", detail: "2 unbound" },
    ];
    const reportHash = rehashReport({ verdict, checks: checks as never }, version);
    await this.pool.query(
      `INSERT INTO app.presubmit_reports (report_hash, blueprint_id, version_hash, verdict, checks, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,'alice',$6) ON CONFLICT (report_hash) DO NOTHING`,
      [reportHash, lineage, version, verdict, JSON.stringify(checks), stampTime()]
    );
    return reportHash;
  }

  async approval(input: {
    id: string;
    lineage: string;
    version: string;
    status: "pending" | "approved" | "rejected";
    votes?: { approver: string; decision: "approve" | "reject" }[];
    reportHash?: string;
  }): Promise<string> {
    const reportHash = input.reportHash ?? (await this.report(input.lineage, input.version));
    await this.pool.query(
      `INSERT INTO app.approvals (id, blueprint_id, version_hash, report_hash, status, required_quorum, approvers, execution_id, created_by, created_at, decided_at)
       VALUES ($1,$2,$3,$4,$5,1,'[]',$6,'alice',$7,$8)`,
      [
        input.id,
        input.lineage,
        input.version,
        reportHash,
        input.status,
        `approval-${input.id}`,
        stampTime(),
        input.status === "pending" ? null : stampTime(),
      ]
    );
    for (const [i, v] of (input.votes ?? []).entries())
      await this.pool.query(
        "INSERT INTO app.approval_votes (id, approval_id, approver, decision) VALUES ($1,$2,$3,$4)",
        [`vote_${input.id}_${i}`, input.id, v.approver, v.decision]
      );
    return reportHash;
  }

  async promotion(input: {
    id: string;
    lineage: string;
    version: string;
    reportHash: string;
    approvalId: string;
    action?: "promote" | "rollback";
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO app.blueprint_promotions (id, blueprint_id, version_hash, report_hash, approval_id, action, actor, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,'alice',$7)`,
      [
        input.id,
        input.lineage,
        input.version,
        input.reportHash,
        input.approvalId,
        input.action ?? "promote",
        stampTime(),
      ]
    );
  }

  async publicLink(token: string, lineage: string): Promise<void> {
    await this.pool.query(
      "INSERT INTO app.authoring_public_links (token, blueprint_id, publisher_id) VALUES ($1,$2,'alice')",
      [token, lineage]
    );
  }
}

export const OLD_FLOOR_A = { minSdkVersion: "1.0.0", components: [] };
export const OLD_FLOOR_B = {
  minSdkVersion: "1.2.0",
  components: [{ name: "metric_card", version: "1.0.0" }],
};

export interface MainWorld {
  /** lineage id -> its stored versions (old hashes), genesis first. */
  versions: Record<string, LegacyBlueprint[]>;
  approvals: Record<string, { id: string; version: string; report: string }>;
  /** A new-world (sha256) lineage the migration must leave alone. */
  newWorld: { lineage: string; genesis: string };
  /** Old hashes of the two colliding groups. */
  collisions: { disagree: [string, string]; agree: [string, string] };
  tampered: string;
}

const NEW_GENESIS = `sha256:${"a".repeat(64)}`;
const NEW_HEAD = `sha256:${"b".repeat(64)}`;

/**
 * The main seeded world: forks, a merge, a reshaper, an inline QuickJS script, a re-keyed order key,
 * and approvals / votes / promotions / a public link on top; a version that cannot be proven in three
 * different ways (a reorder, `params`, a tampered row), and two old->new COLLISIONS (one whose members
 * disagree about approval, one whose members agree). Everything converts: nothing is quarantined.
 */
export async function seedMainWorld(w: LegacyWorld): Promise<MainWorld> {
  const versions: MainWorld["versions"] = {};
  const approvals: MainWorld["approvals"] = {};
  const approve = async (
    id: string,
    lineage: string,
    version: string,
    status: "pending" | "approved" | "rejected",
    votes: { approver: string; decision: "approve" | "reject" }[] = []
  ): Promise<string> => {
    const report = await w.approval({ id, lineage, version, status, votes });
    approvals[id] = { id, version, report };
    return report;
  };

  // L1: a reshaper lineage with approvals (rejected, pending, approved + promoted), votes, a link,
  // and a no-op refine record at the end (base == result).
  {
    const { genesis, ops } = scenarioHistory("bound-builtin-reshaper", "bp_l1");
    const v = await w.history({
      id: "bp_l1",
      title: "Revenue overview",
      owner: "alice",
      genesis,
      ops: [...ops, { type: "prompt", text: "tidy", materialized: [] }],
    });
    versions.bp_l1 = v;
    await approve("ap_l1_rej", "bp_l1", (v[2] as LegacyBlueprint).versionHash, "rejected", [
      { approver: "bob", decision: "reject" },
    ]);
    await approve("ap_l1_pend", "bp_l1", (v[3] as LegacyBlueprint).versionHash, "pending");
    const rep = await approve(
      "ap_l1_ok",
      "bp_l1",
      (v[4] as LegacyBlueprint).versionHash,
      "approved",
      [
        { approver: "bob", decision: "approve" },
        { approver: "alice", decision: "approve" },
      ]
    );
    await w.promotion({
      id: "promo_l1",
      lineage: "bp_l1",
      version: (v[4] as LegacyBlueprint).versionHash,
      reportHash: rep,
      approvalId: "ap_l1_ok",
    });
    await w.publicLink("tok_l1", "bp_l1");
  }

  // L2: a fork of L1 at v2. The old applyOp kept the PARENT's blueprint id on the child's versions.
  {
    const parent = versions.bp_l1 as LegacyBlueprint[];
    const barrier = parent[2] as LegacyBlueprint;
    const v = await w.history({
      id: "bp_l2",
      title: "Revenue overview (fork)",
      owner: "alice",
      genesis: barrier,
      genesisExists: true,
      forkedFrom: barrier.versionHash,
      ops: [
        { type: "setProps", nodeId: "m1", patch: { title: "Revenue (fork)" } },
        {
          type: "insertNode",
          parentId: "root",
          node: widget("fk", "Z", { props: { title: "Forked card" } }),
        },
      ],
    });
    versions.bp_l2 = v;
    await approve("ap_l2_ok", "bp_l2", (v[2] as LegacyBlueprint).versionHash, "approved");
  }

  // L3: a merge of L1's head and L2's head: its own lineage, two parents, the floors merged.
  {
    const ours = (versions.bp_l1 as LegacyBlueprint[])[4] as LegacyBlueprint;
    const theirs = (versions.bp_l2 as LegacyBlueprint[])[2] as LegacyBlueprint;
    const merged = await w.version({
      blueprintId: "bp_l3",
      versionHash: "",
      parents: [ours.versionHash, theirs.versionHash],
      layout: theirs.layout,
      providers: ours.providers,
      vocabularyFloor: OLD_FLOOR_B,
      meta: { author: "alice", createdAt: "2026-10-01T00:00:00.000Z", sourceKind: "merge" },
    });
    await w.lineage({
      id: "bp_l3",
      title: "branch + branch (merge)",
      owner: "alice",
      genesis: merged.versionHash,
      forkedFrom: ours.versionHash,
      sourceKind: "merge",
    });
    versions.bp_l3 = [merged];
    await approve("ap_l3_ok", "bp_l3", merged.versionHash, "approved");
  }

  // L4: siblings stored out of id order (loom-ui would draw them differently): UNPROVEN.
  {
    const { genesis, ops } = scenarioHistory("tied-order-keys-reorders", "bp_l4");
    const v = await w.history({ id: "bp_l4", title: "Tied keys", owner: "bob", genesis, ops });
    versions.bp_l4 = v;
    const rep = await approve(
      "ap_l4_ok",
      "bp_l4",
      (v[0] as LegacyBlueprint).versionHash,
      "approved"
    );
    await w.promotion({
      id: "promo_l4",
      lineage: "bp_l4",
      version: (v[0] as LegacyBlueprint).versionHash,
      reportHash: rep,
      approvalId: "ap_l4_ok",
    });
  }

  // L5: a message with `params` (outside the conversion): UNPROVEN.
  {
    const { genesis, ops } = scenarioHistory("message-with-params", "bp_l5");
    const v = await w.history({ id: "bp_l5", title: "Params", owner: "alice", genesis, ops });
    versions.bp_l5 = v;
    await approve("ap_l5_ok", "bp_l5", (v[0] as LegacyBlueprint).versionHash, "approved");
  }

  // L6: a TAMPERED row: stored under the address of one layout, holding another.
  let tampered = "";
  {
    const g = stamp(
      draft(container("root", "U", [widget("m1", "G", { props: { title: "Revenue" } })]), {
        blueprintId: "bp_l6",
      })
    );
    const evil = container("root", "U", [
      widget("m1", "G", { props: { title: "Revenue (edited after approval)" } }),
    ]);
    await w.version(g, { layout: evil });
    await w.lineage({ id: "bp_l6", title: "Tampered", owner: "alice", genesis: g.versionHash });
    versions.bp_l6 = [g];
    tampered = g.versionHash;
    await approve("ap_l6_ok", "bp_l6", g.versionHash, "approved");
  }

  // L7: a COLLISION whose members DISAGREE: V1 is approved, V1b (same content, another floor) is not.
  let disagree: [string, string] = ["", ""];
  {
    const g = stamp(
      draft(container("root", "U", [widget("m1", "G", { props: { title: "Revenue" } })]), {
        blueprintId: "bp_l7",
      })
    );
    const v = await w.history({
      id: "bp_l7",
      title: "Collision (disagree)",
      owner: "alice",
      genesis: g,
      ops: [
        {
          type: "insertNode",
          parentId: "root",
          node: widget("m2", "H", { props: { title: "Orders" } }),
        },
      ],
    });
    const v1 = v[1] as LegacyBlueprint;
    const v1b = await w.version({ ...v1, vocabularyFloor: OLD_FLOOR_B });
    versions.bp_l7 = [...v, v1b];
    disagree = [v1.versionHash, v1b.versionHash];
    await approve("ap_l7_ok", "bp_l7", v1.versionHash, "approved");
  }

  // L8: a COLLISION whose members AGREE: a bare title and the same title as a keyed message.
  let agree: [string, string] = ["", ""];
  {
    const g = stamp(
      draft(container("root", "U", [widget("m1", "G", { props: { title: "Revenue" } })]), {
        blueprintId: "bp_l8",
      })
    );
    const v = await w.history({
      id: "bp_l8",
      title: "Collision (agree)",
      owner: "alice",
      genesis: g,
      ops: [
        {
          type: "insertNode",
          parentId: "root",
          node: widget("m2", "H", { props: { title: "Orders" } }),
        },
      ],
    });
    const w1 = v[1] as LegacyBlueprint;
    const keyed = (w1.layout.kind === "container" ? w1.layout.children : []).map((c) =>
      c.kind === "widget" && c.id === "m2"
        ? {
            ...c,
            props: {
              ...c.props,
              title: { kind: "localized", key: "Orders", defaultMessage: "Orders" },
            },
          }
        : c
    );
    const w1b = await w.version({ ...w1, layout: { ...w1.layout, children: keyed } as never });
    versions.bp_l8 = [...v, w1b];
    agree = [w1.versionHash, w1b.versionHash];
    await approve("ap_l8_a", "bp_l8", w1.versionHash, "approved");
    await approve("ap_l8_b", "bp_l8", w1b.versionHash, "approved");
  }

  // L9: an inline QuickJS source (read back from the content store by the proof), approved.
  {
    const { genesis, ops } = scenarioHistory("inline-quickjs-script", "bp_l9");
    const v = await w.history({ id: "bp_l9", title: "Scripted", owner: "alice", genesis, ops });
    versions.bp_l9 = v;
    await approve(
      "ap_l9_ok",
      "bp_l9",
      (v[v.length - 1] as LegacyBlueprint).versionHash,
      "approved"
    );
  }

  // L10: a non-base-62 order key (re-keyed, order preserved), approved.
  {
    const { genesis, ops } = scenarioHistory("non-base-62-order-key-remapped", "bp_l10");
    const v = await w.history({ id: "bp_l10", title: "Rekeyed", owner: "alice", genesis, ops });
    versions.bp_l10 = v;
    await approve(
      "ap_l10_ok",
      "bp_l10",
      (v[v.length - 1] as LegacyBlueprint).versionHash,
      "approved"
    );
  }

  // L11: already in the NEW world (what the itests leave in the dev DB): must be left exactly as it is.
  await w.pool.query(
    `INSERT INTO app.blueprint_lineages (id, title, owner_id, genesis_version, head_version, source_kind)
     VALUES ('lin_new', 'New world', 'alice', $1, $2, 'prompt')`,
    [NEW_GENESIS, NEW_HEAD]
  );
  await w.pool.query(
    `INSERT INTO app.blueprint_operations (id, blueprint_id, seq, base_version, result_version, op, author)
     VALUES ('op_new_0', 'lin_new', 0, $1, $2, '{"type":"setLabel","nodeId":"root","label":{"key":"k","fallback":"K"}}', 'alice')`,
    [NEW_GENESIS, NEW_HEAD]
  );
  await w.pool.query(
    `INSERT INTO app.approvals (id, blueprint_id, version_hash, report_hash, status, execution_id, created_by)
     VALUES ('ap_new', 'lin_new', $1, 'r_new', 'approved', 'approval-ap_new', 'alice')`,
    [NEW_HEAD]
  );
  await w.pool.query(
    `INSERT INTO app.blueprint_promotions (id, blueprint_id, version_hash, report_hash, approval_id, action, actor)
     VALUES ('promo_new', 'lin_new', $1, 'r_new', 'ap_new', 'promote', 'alice')`,
    [NEW_HEAD]
  );

  return {
    versions,
    approvals,
    newWorld: { lineage: "lin_new", genesis: NEW_GENESIS },
    collisions: { disagree, agree },
    tampered,
  };
}

/** A world with one lineage that cannot be converted (and one forked from it) beside a healthy one. */
export async function seedQuarantineWorld(
  w: LegacyWorld
): Promise<{ healthy: LegacyBlueprint[]; badGenesis: string; forkGenesis: string }> {
  const { genesis, ops } = scenarioHistory("bound-builtin-reshaper", "bp_ok");
  const healthy = await w.history({ id: "bp_ok", title: "Healthy", owner: "alice", genesis, ops });
  await w.approval({
    id: "ap_ok",
    lineage: "bp_ok",
    version: (healthy[healthy.length - 1] as LegacyBlueprint).versionHash,
    status: "approved",
  });

  // A row no converter can read: the layout is not a tree.
  const good = stamp(draft(container("root", "U", []), { blueprintId: "bp_bad" }));
  await w.version(good, { layout: { kind: "weird" } as never });
  await w.lineage({ id: "bp_bad", title: "Broken", owner: "alice", genesis: good.versionHash });
  await w.approval({
    id: "ap_bad",
    lineage: "bp_bad",
    version: good.versionHash,
    status: "approved",
  });
  // A fork of the broken genesis: its only version is the broken barrier, so it cannot migrate either.
  await w.lineage({
    id: "bp_forkbad",
    title: "Broken (fork)",
    owner: "bob",
    genesis: good.versionHash,
    forkedFrom: good.versionHash,
  });
  return { healthy, badGenesis: good.versionHash, forkGenesis: good.versionHash };
}

export interface AuthorityWorld {
  /** lineage -> versions (old hashes), genesis first. */
  v: Record<string, LegacyBlueprint[]>;
  /** The old hash the dangling approval / promotion name (no such version exists). */
  ghost: string;
  /** The two colliding old hashes where one is unproven (every member approved). */
  unprovenCollision: [string, string];
}

/**
 * The AUTHORITY world: one case per carry gate, so that a gate removed from the wiring fails a test.
 * Every version below converts; what differs is what stands between an approval / promotion and its
 * carry. (Each lineage uses its OWN rows; the main world is left alone.)
 *   bp_ev     evidence: an approval whose report is MISSING, one whose report is about ANOTHER
 *             version, a clean control; a promotion whose ONLY failing gate is its approval not
 *             being carried; a promotion citing an approval about ANOTHER version
 *   bp_s1/s2  the shared-old-hash pair: the second lineage reaches the first one's version
 *   bp_chain  a lineage whose op chain is broken (replay mismatch) holding an approved, proven head
 *   bp_cu     a collision where every member is approved but one is UNPROVEN (a tampered address)
 *   bp_rb     two carried promotions, for the rollback tests
 *   dangling  an approval and a promotion naming a version that does not exist
 */
export async function seedAuthorityWorld(w: LegacyWorld): Promise<AuthorityWorld> {
  const v: AuthorityWorld["v"] = {};
  const mk = (id: string): LegacyBlueprint =>
    stamp(
      draft(container("root", "U", [widget("m1", "G", { props: { title: "Revenue" } })]), {
        blueprintId: id,
      })
    );
  const ins = (nid: string, order: string, title: string): LegacyOperation => ({
    type: "insertNode",
    parentId: "root",
    node: widget(nid, order, { props: { title } }),
  });

  // bp_ev
  {
    const e = await w.history({
      id: "bp_ev",
      title: "Evidence",
      owner: "alice",
      genesis: mk("bp_ev"),
      ops: [ins("m2", "H", "Orders"), ins("m3", "I", "Refunds"), ins("m4", "J", "Churn")],
    });
    v.bp_ev = e;
    const h = (i: number) => (e[i] as LegacyBlueprint).versionHash;
    // report MISSING
    await w.approval({
      id: "ap_ev_missing",
      lineage: "bp_ev",
      version: h(1),
      status: "approved",
      reportHash: `r_${"0".repeat(40)}`,
    });
    // report about ANOTHER version (e1's report cited for e2)
    await w.approval({
      id: "ap_ev_other",
      lineage: "bp_ev",
      version: h(2),
      status: "approved",
      reportHash: await w.report("bp_ev", h(1)),
    });
    // the control: carried
    const goodReport = await w.approval({
      id: "ap_ev_good",
      lineage: "bp_ev",
      version: h(3),
      status: "approved",
    });
    await w.promotion({
      id: "promo_ev_good",
      lineage: "bp_ev",
      version: h(3),
      reportHash: goodReport,
      approvalId: "ap_ev_good",
    });
    // gated ONLY by approvalCarried: version e1 is proven and replays, the approval it cites is not carried
    await w.promotion({
      id: "promo_ev_gate",
      lineage: "bp_ev",
      version: h(1),
      reportHash: await w.report("bp_ev", h(1)),
      approvalId: "ap_ev_missing",
    });
    // cites a CARRIED approval, but one about ANOTHER version (e3's, for e2)
    await w.promotion({
      id: "promo_ev_xver",
      lineage: "bp_ev",
      version: h(2),
      reportHash: await w.report("bp_ev", h(2)),
      approvalId: "ap_ev_good",
    });
  }

  // bp_s1 / bp_s2: the SAME old hash made twice (a fork of the genesis applying the same op)
  {
    const g = mk("bp_s1");
    const s1 = await w.history({
      id: "bp_s1",
      title: "Shared",
      owner: "alice",
      genesis: g,
      ops: [ins("m2", "H", "Orders")],
    });
    const s2 = await w.history({
      id: "bp_s2",
      title: "Shared (second)",
      owner: "alice",
      genesis: g,
      genesisExists: true,
      forkedFrom: g.versionHash,
      ops: [ins("m2", "H", "Orders")],
    });
    v.bp_s1 = s1;
    v.bp_s2 = s2;
    const head = (s1[1] as LegacyBlueprint).versionHash;
    if ((s2[1] as LegacyBlueprint).versionHash !== head)
      throw new Error("seed: shared hash not shared");
    const r1 = await w.approval({
      id: "ap_s1",
      lineage: "bp_s1",
      version: head,
      status: "approved",
    });
    await w.promotion({
      id: "promo_s1",
      lineage: "bp_s1",
      version: head,
      reportHash: r1,
      approvalId: "ap_s1",
    });
    const r2 = await w.approval({
      id: "ap_s2",
      lineage: "bp_s2",
      version: head,
      status: "approved",
      reportHash: r1,
    });
    await w.promotion({
      id: "promo_s2",
      lineage: "bp_s2",
      version: head,
      reportHash: r2,
      approvalId: "ap_s2",
    });
  }

  // bp_chain: the second op's recorded base is the genesis, not the first result
  {
    const c = await w.history({
      id: "bp_chain",
      title: "Broken chain",
      owner: "alice",
      genesis: mk("bp_chain"),
      ops: [ins("m2", "H", "Orders"), ins("m3", "I", "Refunds")],
    });
    v.bp_chain = c;
    await w.pool.query("UPDATE app.blueprint_operations SET base_version = $1 WHERE id = $2", [
      (c[0] as LegacyBlueprint).versionHash,
      "op_bp_chain_1",
    ]);
    const head = (c[2] as LegacyBlueprint).versionHash;
    const r = await w.approval({
      id: "ap_chain",
      lineage: "bp_chain",
      version: head,
      status: "approved",
    });
    await w.promotion({
      id: "promo_chain",
      lineage: "bp_chain",
      version: head,
      reportHash: r,
      approvalId: "ap_chain",
    });
  }

  // bp_cu: the same stored content under TWO addresses; the second address is not its content's (unproven)
  let unprovenCollision: [string, string] = ["", ""];
  {
    const c = await w.history({
      id: "bp_cu",
      title: "Collision (one unproven)",
      owner: "alice",
      genesis: mk("bp_cu"),
      ops: [ins("m2", "H", "Orders")],
    });
    v.bp_cu = c;
    const good = c[1] as LegacyBlueprint;
    // addressed as if it had another floor, but STORED with the same content as `good`
    const twin = await w.version(
      { ...good, vocabularyFloor: OLD_FLOOR_B },
      { vocabularyFloor: good.vocabularyFloor }
    );
    unprovenCollision = [good.versionHash, twin.versionHash];
    await w.approval({
      id: "ap_cu_good",
      lineage: "bp_cu",
      version: good.versionHash,
      status: "approved",
    });
    await w.approval({
      id: "ap_cu_twin",
      lineage: "bp_cu",
      version: twin.versionHash,
      status: "approved",
    });
  }

  // bp_rb: two carried promotions (rollback target = the first)
  {
    const r = await w.history({
      id: "bp_rb",
      title: "Rollback",
      owner: "alice",
      genesis: mk("bp_rb"),
      ops: [ins("m2", "H", "Orders"), ins("m3", "I", "Refunds")],
    });
    v.bp_rb = r;
    for (const [i, id] of [
      [1, "rb1"],
      [2, "rb2"],
    ] as const) {
      const ver = (r[i] as LegacyBlueprint).versionHash;
      const rep = await w.approval({
        id: `ap_${id}`,
        lineage: "bp_rb",
        version: ver,
        status: "approved",
      });
      await w.promotion({
        id: `promo_${id}`,
        lineage: "bp_rb",
        version: ver,
        reportHash: rep,
        approvalId: `ap_${id}`,
      });
    }
  }

  // dangling: an approval and a promotion about a version that was never stored
  const ghost = `v_${"d".repeat(40)}`;
  await w.approval({
    id: "ap_ghost",
    lineage: "bp_cu",
    version: ghost,
    status: "approved",
  });
  await w.approval({
    id: "ap_ghost_pend",
    lineage: "bp_cu",
    version: ghost,
    status: "pending",
    reportHash: await w.report("bp_cu", ghost),
  });
  await w.promotion({
    id: "promo_ghost",
    lineage: "bp_cu",
    version: ghost,
    reportHash: await w.report("bp_cu", ghost),
    approvalId: "ap_ghost",
  });
  return { v, ghost, unprovenCollision };
}

export { hashOf };
