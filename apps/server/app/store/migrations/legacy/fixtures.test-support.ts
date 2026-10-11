// apps/server/app/store/migrations/legacy/fixtures.test-support.ts
// FROZEN (6.3 E1): the golden corpus of legacy authoring rows, moved out of `authoring/` with the proof machinery. Never extend.
import { createHash } from "node:crypto";
import { type IngestIR, heuristicTextToIR } from "@genui/shared";
import { applyLegacyOperation } from "./apply";
import { irToLegacyBlueprint } from "./ingest";
import {
  type LegacyBlueprint,
  type LegacyLayoutNode,
  type LegacyOperation,
  legacyBlueprintArtifact,
  legacyStableStringify,
} from "./model";

// ── The golden corpus: every STORED-ROW shape of the authoring tables ────────
// A scenario is a genesis plus the recorded ops applied to it by the OLD reducer (so every
// version is exactly what `blueprint_versions` would hold, with the real `v_<40 hex>` content
// address). A scenario lists the blocking finding codes its conversion MUST report; one with
// none must round-trip clean on every version and replay to the same hash on every op.

/** The old content address: sha256 of the canonical artifact, `v_` + 40 hex (`hashLegacyBlueprint` in `./model`; this is a deliberate COPY, pinned to it by `legacyHash.test.ts`). */
export function hashOf(bp: LegacyBlueprint): string {
  return `v_${createHash("sha256")
    .update(legacyStableStringify(legacyBlueprintArtifact(bp)))
    .digest("hex")
    .slice(0, 40)}`;
}
export const stamp = (bp: LegacyBlueprint): LegacyBlueprint => ({ ...bp, versionHash: hashOf(bp) });

export interface Scenario {
  name: string;
  ownerId?: string;
  genesis: LegacyBlueprint;
  /** Recorded ops, applied in order by the OLD reducer. */
  ops: LegacyOperation[];
  /** Blocking codes the forward pass must report on at least one version. Absent ⇒ clean everywhere. */
  blocking?: string[];
  /** Extra versions that are not an op's result (a fork barrier, a merge): stored rows with their own parents. */
  extra?: LegacyBlueprint[];
  /** Run the order-key remap over the scenario's keys before converting. */
  remapOrderKeys?: boolean;
  /** Skip the op-by-op replay check (the scenario is about a snapshot shape). */
  snapshotOnly?: boolean;
}

export const META = {
  author: "alice",
  createdAt: "2026-10-01T00:00:00.000Z",
  sourceKind: "prompt" as const,
};
export const FLOOR = { minSdkVersion: "1.0.0", components: [] };

export const widget = (
  id: string,
  order: string,
  extra: Partial<Extract<LegacyLayoutNode, { kind: "widget" }>> = {}
): LegacyLayoutNode => ({
  id,
  order,
  kind: "widget",
  span: 6,
  component: { name: "metric_card", version: "1.0.0" },
  props: {},
  ...extra,
});
export const container = (
  id: string,
  order: string,
  children: LegacyLayoutNode[],
  extra: Partial<Extract<LegacyLayoutNode, { kind: "container" }>> = {}
): LegacyLayoutNode => ({
  id,
  order,
  kind: "container",
  direction: "grid",
  span: 12,
  children,
  ...extra,
});

export const draft = (
  layout: LegacyLayoutNode,
  extra: Partial<LegacyBlueprint> = {}
): LegacyBlueprint =>
  stamp({
    blueprintId: "bp1",
    versionHash: "",
    parents: [],
    layout,
    providers: {},
    vocabularyFloor: FLOOR,
    meta: META,
    ...extra,
  });

const step = (
  stepId: string,
  toolName: string,
  extra: Partial<LegacyBlueprint["providers"][string]["executionGraph"][number]> = {}
): LegacyBlueprint["providers"][string]["executionGraph"][number] => ({
  stepId,
  toolName,
  toolVersion: "1.0.0",
  toolSchemaHash: `hash-${toolName}`,
  arguments: {},
  dependsOn: [],
  idempotent: true,
  ...extra,
});

export const builtinSpec = (
  handle: string,
  tool: string
): LegacyBlueprint["providers"][string] => ({
  opaqueHandle: handle,
  executionGraph: [step("s0", tool, { arguments: { from: "$now-90d", to: "$now" } })],
  reshaping: { engine: "JSONPath", scriptRef: "" },
  outputShapeHash: "",
  cachePolicy: { ttlSeconds: 30, scope: "principal" },
});
export const scriptSpec = (
  handle: string,
  tool: string,
  source: string
): LegacyBlueprint["providers"][string] => ({
  ...builtinSpec(handle, tool),
  reshaping: { engine: "QuickJS", scriptRef: source },
});

const IR: IngestIR = {
  title: "Ops overview",
  root: {
    kind: "container",
    direction: "grid",
    children: [
      {
        kind: "container",
        direction: "row",
        label: "Top",
        span: 12,
        children: [
          { kind: "slot", label: "Revenue", component: "metric_card", span: 4 },
          { kind: "slot", label: "Orders over time", component: "timeseries_chart", span: 8 },
        ],
      },
      {
        kind: "container",
        direction: "column",
        label: "Detail",
        children: [
          { kind: "slot", label: "Top products", component: "data_table", role: "why" },
          { kind: "slot", label: "Stock", component: "status_card", role: "what" },
        ],
      },
    ],
  },
};

const ingested = (): LegacyBlueprint =>
  stamp({
    ...irToLegacyBlueprint(IR, {
      blueprintId: "bp_ingest",
      author: "alice",
      sourceKind: "prompt",
      createdAt: META.createdAt,
    }),
    versionHash: "",
  });

const base = (): LegacyBlueprint =>
  draft(
    container("root", "U", [
      widget("m1", "G", { props: { title: "Revenue" } }),
      widget("d1", "T", {
        component: { name: "data_table", version: "1.0.0" },
        props: { title: "Top products" },
      }),
    ])
  );

/** A PRD pasted as text: the heuristic IR path (sections, bullets, inferred components). */
const prdIngested = (): LegacyBlueprint =>
  stamp({
    ...irToLegacyBlueprint(
      heuristicTextToIR(
        "# Sales cockpit\n## Revenue\n- Revenue over time\n- Orders by region\n## Inventory\n- Low stock items\n- Top products table",
        "Sales cockpit"
      ),
      {
        blueprintId: "bp_prd",
        author: "bob",
        sourceKind: "prd",
        createdAt: META.createdAt,
      }
    ),
    versionHash: "",
  });

export const scenarios: Scenario[] = [
  {
    name: "genesis-only",
    genesis: draft(container("root", "U", [])),
    ops: [],
  },
  { name: "ingest-ir-tree", genesis: ingested(), ops: [] },
  { name: "ingest-prd-heuristic-tree", genesis: prdIngested(), ops: [] },
  {
    name: "ingest-then-edits",
    genesis: ingested(),
    ops: [
      { type: "setProps", nodeId: "n2", patch: { title: "Revenue (USD)", unit: "USD" } },
      { type: "removeNode", nodeId: "n3" },
      { type: "moveNode", nodeId: "n6", newParentId: "n1", newOrder: "k" },
    ],
  },
  {
    name: "bound-builtin-reshaper",
    genesis: base(),
    ops: [
      { type: "remapProvider", opaqueHandle: "OPQ_a", spec: builtinSpec("OPQ_a", "sales.summary") },
      { type: "bindProvider", nodeId: "m1", opaqueHandle: "OPQ_a", priority: "P0" },
      {
        type: "remapProvider",
        opaqueHandle: "OPQ_b",
        spec: builtinSpec("OPQ_b", "sales.top_products"),
      },
      { type: "bindProvider", nodeId: "d1", opaqueHandle: "OPQ_b" },
    ],
  },
  {
    // remap BEFORE bind (the bind-to-tool flow): the handle is unbound, then a data_table binds it —
    // the built-in key follows the widget type, so the bind must be followed by a remap.
    name: "builtin-key-follows-the-bound-widget",
    genesis: base(),
    ops: [
      {
        type: "remapProvider",
        opaqueHandle: "OPQ_b",
        spec: builtinSpec("OPQ_b", "inventory.levels"),
      },
      { type: "bindProvider", nodeId: "d1", opaqueHandle: "OPQ_b" },
      {
        type: "insertNode",
        parentId: "root",
        node: widget("d2", "Z", {
          component: { name: "data_table", version: "1.0.0" },
          binding: { opaqueHandle: "OPQ_b", priority: "P2" },
        }),
      },
      { type: "removeNode", nodeId: "d1" },
      { type: "removeNode", nodeId: "d2" },
    ],
  },
  {
    name: "inline-quickjs-script",
    genesis: base(),
    ops: [
      {
        type: "remapProvider",
        opaqueHandle: "OPQ_s",
        spec: scriptSpec(
          "OPQ_s",
          "sales.summary",
          "(() => ({ type: 'metric', value: input.total, unit: 'USD' }))()"
        ),
      },
      { type: "bindProvider", nodeId: "m1", opaqueHandle: "OPQ_s" },
      {
        type: "remapProvider",
        opaqueHandle: "OPQ_s",
        spec: scriptSpec("OPQ_s", "sales.summary", "(() => ({ type: 'metric', value: 0 }))()"),
      },
    ],
  },
  {
    name: "multi-step-provider-with-templates",
    genesis: base(),
    ops: [
      {
        type: "remapProvider",
        opaqueHandle: "OPQ_m",
        spec: {
          ...builtinSpec("OPQ_m", "inventory.levels"),
          executionGraph: [
            step("s0", "products.list"),
            step("s1", "inventory.levels", {
              arguments: { skus: "{{steps.s0.output.rows}}", n: 3 },
              dependsOn: ["s0"],
            }),
          ],
        },
      },
      { type: "bindProvider", nodeId: "d1", opaqueHandle: "OPQ_m", priority: "P1" },
    ],
  },
  {
    name: "setprops-with-and-without-title",
    genesis: base(),
    ops: [
      { type: "setProps", nodeId: "m1", patch: { title: "Revenue 2" } },
      { type: "setProps", nodeId: "m1", patch: { unit: "USD", format: "currency" } },
      { type: "setProps", nodeId: "m1", patch: { title: "Revenue 3", unit: "EUR" } },
      {
        type: "setProps",
        nodeId: "m1",
        patch: { title: { kind: "localized", key: "kpi.revenue", defaultMessage: "Revenue" } },
      },
      { type: "setProps", nodeId: "m1", patch: { role: "why" } },
      { type: "setProps", nodeId: "m1", patch: {} },
    ],
  },
  {
    name: "prompt-op-with-materialized-primitives",
    genesis: base(),
    ops: [
      {
        type: "prompt",
        text: "add a stock card and call the table Products",
        scopeNodeIds: ["root"],
        materialized: [
          {
            type: "insertNode",
            parentId: "root",
            node: widget("s1", "Z", {
              component: { name: "status_card", version: "1.0.0" },
              props: { title: "Stock" },
            }),
          },
          { type: "setProps", nodeId: "d1", patch: { title: "Products" } },
          {
            type: "remapProvider",
            opaqueHandle: "OPQ_p",
            spec: builtinSpec("OPQ_p", "sales.top_products"),
          },
          { type: "bindProvider", nodeId: "d1", opaqueHandle: "OPQ_p" },
        ],
      },
      { type: "prompt", text: "nothing to do", materialized: [] },
    ],
  },
  {
    name: "fork-barrier-and-merge-rows",
    genesis: base(),
    ops: [{ type: "setProps", nodeId: "m1", patch: { title: "On the fork" } }],
    snapshotOnly: true,
    extra: [
      // a fork barrier is a version whose parent is on ANOTHER lineage; a merge has two parents
      stamp({
        ...base(),
        blueprintId: "bp_parent",
        parents: ["v_00000000000000000000000000000000000000aa"],
        meta: { ...META, sourceKind: "merge" },
      }),
      stamp({
        ...base(),
        blueprintId: "bp_merge",
        parents: [
          "v_00000000000000000000000000000000000000aa",
          "v_00000000000000000000000000000000000000bb",
        ],
        meta: { ...META, sourceKind: "merge" },
      }),
    ],
  },
  {
    // Tied keys stored in id order: loom-ui's (order, id) render order IS the stored order.
    name: "tied-order-keys",
    genesis: draft(
      container("root", "U", [
        widget("a", "M", { props: { title: "a" } }),
        widget("b", "M", { props: { title: "b" } }),
        widget("c", "M", { props: { title: "c" } }),
      ])
    ),
    ops: [
      { type: "insertNode", parentId: "root", node: widget("d", "M", { props: { title: "d" } }) },
    ],
  },
  {
    // Tied keys stored OUT of id order: the old preview drew c,a,b; loom-ui draws a,b,c. Refused.
    name: "tied-order-keys-reorders",
    genesis: draft(
      container("root", "U", [
        widget("c", "M", { props: { title: "c" } }),
        widget("a", "M", { props: { title: "a" } }),
        widget("b", "M", { props: { title: "b" } }),
      ])
    ),
    ops: [],
    blocking: ["tied-order-reorders"],
  },
  {
    name: "non-base-62-order-key-remapped",
    genesis: draft(
      container("root", "U", [
        widget("a", "G"),
        widget("b", "a-b"),
        widget("c", "a_c"),
        widget("d", "t"),
      ])
    ),
    ops: [{ type: "moveNode", nodeId: "a", newParentId: "root", newOrder: "!x" }],
    remapOrderKeys: true,
  },
  {
    name: "non-base-62-order-key-unmapped",
    genesis: draft(container("root", "U", [widget("a", "G"), widget("b", "a-b")])),
    ops: [],
    blocking: ["order-key-invalid", "invalid-experience"],
  },
  {
    name: "message-with-params",
    genesis: draft(
      container("root", "U", [
        widget("a", "G", {
          props: {
            title: {
              kind: "localized",
              key: "greet",
              defaultMessage: "Hi {n}",
              params: { n: { value: 3 } },
            },
          },
        }),
      ])
    ),
    ops: [],
    blocking: ["message-params-unsupported"],
  },
  {
    name: "unknown-component-type",
    genesis: draft(
      container("root", "U", [
        widget("a", "G", { component: { name: "fancy_gauge", version: "1.0.0" } }),
      ])
    ),
    ops: [],
    blocking: ["unknown-type"],
  },
  {
    name: "unknown-type-version",
    genesis: draft(
      container("root", "U", [
        widget("a", "G", { component: { name: "metric_card", version: "2.0.0" } }),
      ])
    ),
    ops: [],
    blocking: ["unknown-type-version"],
  },
  {
    name: "undeclared-prop",
    genesis: draft(
      container("root", "U", [widget("a", "G", { props: { title: "A", sparkline: true } })])
    ),
    ops: [],
    blocking: ["undeclared-prop"],
  },
  {
    name: "empty-title",
    genesis: draft(container("root", "U", [widget("a", "G", { props: { title: "" } })])),
    ops: [],
    blocking: ["invalid-text"],
  },
  {
    name: "text-prop-on-a-note",
    genesis: draft(
      container("root", "U", [
        widget("n", "G", {
          component: { name: "note", version: "1.0.0" },
          props: {
            title: "Notes",
            text: { kind: "localized", key: "note.body", defaultMessage: "Read me" },
          },
        }),
        widget("k", "H", {
          component: { name: "note", version: "1.0.0" },
          props: { text: "Plain text" },
        }),
      ])
    ),
    ops: [],
  },
  {
    name: "unpinned-tool-step",
    genesis: base(),
    ops: [
      {
        type: "remapProvider",
        opaqueHandle: "OPQ_u",
        spec: {
          ...builtinSpec("OPQ_u", "sales.summary"),
          executionGraph: [step("s0", "sales.summary", { toolSchemaHash: "" })],
        },
      },
    ],
    blocking: ["schema-unpinned"],
  },
  {
    name: "builtin-reshaper-missing-for-the-bound-widget",
    genesis: base(),
    ops: [
      { type: "remapProvider", opaqueHandle: "OPQ_x", spec: builtinSpec("OPQ_x", "sales.summary") },
      { type: "bindProvider", nodeId: "d1", opaqueHandle: "OPQ_x" },
    ],
    blocking: ["no-builtin-reshaper"],
  },
  {
    name: "ambiguous-builtin-reshaper-type",
    genesis: draft(
      container("root", "U", [
        widget("a", "G", { binding: { opaqueHandle: "OPQ_y", priority: "P1" } }),
        widget("b", "H", {
          component: { name: "data_table", version: "1.0.0" },
          binding: { opaqueHandle: "OPQ_y", priority: "P1" },
        }),
      ]),
      { providers: { OPQ_y: builtinSpec("OPQ_y", "sales.summary") } }
    ),
    ops: [],
    blocking: ["ambiguous-reshaper-type"],
  },
  {
    name: "engine-normalised-to-the-runtime-meaning",
    genesis: draft(
      container("root", "U", [
        widget("a", "G", { binding: { opaqueHandle: "OPQ_e", priority: "P1" } }),
      ]),
      {
        providers: {
          OPQ_e: {
            ...builtinSpec("OPQ_e", "sales.summary"),
            reshaping: { engine: "JSONPath", scriptRef: "() => 1" },
          },
        },
      }
    ),
    ops: [],
    snapshotOnly: true,
  },
  {
    name: "shape-checked-provider-keeps-its-hash",
    genesis: draft(
      container("root", "U", [
        widget("a", "G", { binding: { opaqueHandle: "OPQ_h", priority: "P1" } }),
      ]),
      {
        providers: {
          OPQ_h: { ...builtinSpec("OPQ_h", "sales.summary"), outputShapeHash: "shape-abc" },
        },
      }
    ),
    ops: [],
  },
  {
    name: "gap-and-nested-containers",
    genesis: draft(
      container("root", "U", [
        container("row1", "G", [widget("a", "G"), widget("b", "T")], {
          direction: "row",
          gap: 8,
          span: 6,
        }),
        container(
          "col1",
          "T",
          [container("inner", "M", [widget("c", "G")], { direction: "column" })],
          { direction: "column", span: 6 }
        ),
      ])
    ),
    ops: [{ type: "moveNode", nodeId: "c", newParentId: "row1", newOrder: "k" }],
  },
];

/** The versions a scenario stores, genesis first, each stamped with its old content address. */
export function historyOf(s: Scenario): { versions: LegacyBlueprint[]; ops: LegacyOperation[] } {
  const versions: LegacyBlueprint[] = [s.genesis];
  const ops: LegacyOperation[] = [];
  let cur = s.genesis;
  for (const op of s.ops) {
    const r = applyLegacyOperation(cur, op);
    if (!r.ok) throw new Error(`fixture "${s.name}": ${op.type}: ${r.error}`);
    // `prompt` with no primitives folds to the base itself: no new version.
    const next = stamp({
      ...r.value,
      parents: r.value.versionHash === cur.versionHash ? cur.parents : [cur.versionHash],
    });
    ops.push(op);
    versions.push(next);
    cur = next;
  }
  return { versions, ops };
}
