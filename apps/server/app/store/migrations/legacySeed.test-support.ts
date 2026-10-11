import { type Blueprint, type Operation as OldOperation, applyOperation } from "@genui/shared";
import type { Pool } from "pg";
import {
  type Scenario,
  container,
  draft,
  hashOf,
  scenarios,
  stamp,
  widget,
} from "../../authoring/fixtures.test-support";
import { rehashReport } from "./authoringCarry";

// ── A LEGACY authoring database, written the way the OLD services wrote it ───
// Versions are produced by genUI's OLD reducer (`applyOperation`) and addressed with the real
// `v_<40 hex>` content address (the algorithm of store/blueprints.ts `hashBlueprint`); the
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
): { genesis: Blueprint; ops: OldOperation[]; scenario: Scenario } {
  const s = scenarios.find((x) => x.name === name);
  if (s === undefined) throw new Error(`no scenario ${name}`);
  return { genesis: stamp({ ...s.genesis, blueprintId: id }), ops: s.ops, scenario: s };
}

export class LegacyWorld {
  constructor(readonly pool: Pool) {}

  /** Insert a version under its real old content address. `override` lets a test store something ELSE under it (tampering). */
  async version(bp: Blueprint, override?: Partial<Blueprint>): Promise<Blueprint> {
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
    op: OldOperation,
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
    genesis: Blueprint;
    ops: OldOperation[];
    author?: string;
    forkedFrom?: string;
    sourceKind?: string;
    /** Do not insert the genesis row (a fork's barrier already exists). */
    genesisExists?: boolean;
  }): Promise<Blueprint[]> {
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
    const versions: Blueprint[] = [g];
    let cur = g;
    for (const [i, op] of input.ops.entries()) {
      const r = applyOperation(cur, op);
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
  versions: Record<string, Blueprint[]>;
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
    await approve("ap_l1_rej", "bp_l1", (v[2] as Blueprint).versionHash, "rejected", [
      { approver: "bob", decision: "reject" },
    ]);
    await approve("ap_l1_pend", "bp_l1", (v[3] as Blueprint).versionHash, "pending");
    const rep = await approve("ap_l1_ok", "bp_l1", (v[4] as Blueprint).versionHash, "approved", [
      { approver: "bob", decision: "approve" },
      { approver: "alice", decision: "approve" },
    ]);
    await w.promotion({
      id: "promo_l1",
      lineage: "bp_l1",
      version: (v[4] as Blueprint).versionHash,
      reportHash: rep,
      approvalId: "ap_l1_ok",
    });
    await w.publicLink("tok_l1", "bp_l1");
  }

  // L2: a fork of L1 at v2. The old applyOp kept the PARENT's blueprint id on the child's versions.
  {
    const parent = versions.bp_l1 as Blueprint[];
    const barrier = parent[2] as Blueprint;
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
    await approve("ap_l2_ok", "bp_l2", (v[2] as Blueprint).versionHash, "approved");
  }

  // L3: a merge of L1's head and L2's head: its own lineage, two parents, the floors merged.
  {
    const ours = (versions.bp_l1 as Blueprint[])[4] as Blueprint;
    const theirs = (versions.bp_l2 as Blueprint[])[2] as Blueprint;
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
    const rep = await approve("ap_l4_ok", "bp_l4", (v[0] as Blueprint).versionHash, "approved");
    await w.promotion({
      id: "promo_l4",
      lineage: "bp_l4",
      version: (v[0] as Blueprint).versionHash,
      reportHash: rep,
      approvalId: "ap_l4_ok",
    });
  }

  // L5: a message with `params` (outside the conversion): UNPROVEN.
  {
    const { genesis, ops } = scenarioHistory("message-with-params", "bp_l5");
    const v = await w.history({ id: "bp_l5", title: "Params", owner: "alice", genesis, ops });
    versions.bp_l5 = v;
    await approve("ap_l5_ok", "bp_l5", (v[0] as Blueprint).versionHash, "approved");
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
    const v1 = v[1] as Blueprint;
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
    const w1 = v[1] as Blueprint;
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
    await approve("ap_l9_ok", "bp_l9", (v[v.length - 1] as Blueprint).versionHash, "approved");
  }

  // L10: a non-base-62 order key (re-keyed, order preserved), approved.
  {
    const { genesis, ops } = scenarioHistory("non-base-62-order-key-remapped", "bp_l10");
    const v = await w.history({ id: "bp_l10", title: "Rekeyed", owner: "alice", genesis, ops });
    versions.bp_l10 = v;
    await approve("ap_l10_ok", "bp_l10", (v[v.length - 1] as Blueprint).versionHash, "approved");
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
): Promise<{ healthy: Blueprint[]; badGenesis: string; forkGenesis: string }> {
  const { genesis, ops } = scenarioHistory("bound-builtin-reshaper", "bp_ok");
  const healthy = await w.history({ id: "bp_ok", title: "Healthy", owner: "alice", genesis, ops });
  await w.approval({
    id: "ap_ok",
    lineage: "bp_ok",
    version: (healthy[healthy.length - 1] as Blueprint).versionHash,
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

export { hashOf };
