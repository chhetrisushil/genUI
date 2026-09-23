// apps/server/app/experience/convert.ts
import type { MessageLike } from "@genui/i18n";
import type {
  FilterCatalogue,
  PublicLayoutSchema,
  TimeRange,
  UIComponent,
  View,
} from "@genui/shared";
import {
  type ContainerNode,
  type Experience,
  type ExperienceNode,
  type Finding,
  type Intent,
  type MCPToolNode,
  type Operation,
  type ProviderSpec,
  type SemanticNode,
  genesis,
  isContainer,
  orderKeyAfterAll,
  replay,
  walk,
} from "@loom-ui/core";
import { seal } from "@loom-ui/core/log";
import { canonicalJson } from "@loom/core";
import { contentAddress } from "@loom/plugin-content";
import type { ManifestNode, PrivateExecutionManifest } from "../compose/manifest";
import { hasBuiltin } from "../compose/reshapers";
import { TYPE_VERSION, catalogFor } from "./catalog";
import { toLocalizedText } from "./text";

// ── PublicLayout + manifest → Experience ────────────────────────────────────
// The mapping the migration (Part G), the dual-write bridge (Part D) and the planner's
// materialisation (Part C) all share, so a stored legacy row, a freshly generated plan and a
// refine diff all land as the SAME Experience shape. Node ids and opaque handles are
// preserved (comment pins, experiment variants and share links key on them); a view becomes a
// container `view:<id>`; positions become placement (Decision 4) exactly as stored — no
// re-normalisation, so the Experience draws where the legacy row drew; providers inline their
// dependency closure (Decision 6). Findings, never throws.

export interface DashboardFields {
  title: MessageLike;
  timeRange?: TimeRange;
  filters?: FilterCatalogue;
  views?: View[];
}

export function fieldsOf(layout: PublicLayoutSchema): DashboardFields {
  return {
    title: layout.title,
    ...(layout.timeRange !== undefined && { timeRange: layout.timeRange }),
    ...(layout.filters !== undefined && { filters: layout.filters }),
    ...(layout.views !== undefined && layout.views.length > 0 && { views: layout.views }),
  };
}

export interface ConvertInput {
  dashboardId: string;
  ownerId: string;
  layout: PublicLayoutSchema;
  manifest: PrivateExecutionManifest;
}
export interface ConvertResult {
  ops: Operation[];
  findings: Finding[];
  /** QuickJS `scriptRef` → source. The caller persists these into the content store. */
  scripts: Map<string, string>;
}

export const VIEW_PREFIX = "view:";
export function viewContainerId(viewId: string): string {
  return `${VIEW_PREFIX}${viewId}`;
}
/**
 * The Layout `role` (loom Blueprint IR 2.2.0, ADR 0099; loom-ui `ContainerNode.role`, gap G2) a
 * `wizard` view's container carries. genUI's web registers its Back/Next container renderer for
 * this role on `DomRenderOptions.containers` (Part E); every other surface draws the plain
 * column. The other flow kinds (form/doc/stack) need no role: they ARE the plain column.
 */
export const WIZARD_ROLE = "wizard";

const NODE_TEMPLATE = /^\{\{nodes\.([^.}]+)\.output(\.[^}]*)?\}\}$/;

/** `{{nodes.<id>.output.<path>}}` → `{{steps.<id>.output.<path>}}` at every string leaf. */
export function rewriteTemplates(value: unknown): unknown {
  if (typeof value === "string") {
    const m = NODE_TEMPLATE.exec(value);
    return m ? `{{steps.${m[1]}.output${m[2] ?? ""}}}` : value;
  }
  if (Array.isArray(value)) return value.map(rewriteTemplates);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewriteTemplates(v)]));
  return value;
}

function templateTargets(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    const m = NODE_TEMPLATE.exec(value);
    if (m) out.add(m[1]);
  } else if (Array.isArray(value)) for (const v of value) templateTargets(v, out);
  else if (value !== null && typeof value === "object")
    for (const v of Object.values(value)) templateTargets(v, out);
}

const isTemplated = (v: unknown): boolean => {
  const s = new Set<string>();
  templateTargets(v, s);
  return s.size > 0;
};

/** The argument names a load may override on this step: its own literal / `$now` arguments plus the tool's filterable params; never a templated argument, never `__user`. */
function overridableOf(node: ManifestNode): string[] {
  const names = new Set<string>();
  for (const [k, v] of Object.entries(node.params))
    if (k !== "__user" && !isTemplated(v)) names.add(k);
  for (const k of node.filterable ?? []) if (k !== "__user") names.add(k);
  return [...names].sort();
}

const err = (code: string, message: string, nodeId?: string): Finding => ({
  code,
  severity: "error",
  message,
  ...(nodeId !== undefined && { nodeId }),
});

function stepFor(node: ManifestNode, dependsOn: string[]): MCPToolNode {
  const overridable = overridableOf(node);
  return {
    stepId: node.id,
    toolName: node.tool,
    toolVersion: "1.0.0",
    toolSchemaHash: node.expectedSchemaHash,
    arguments: rewriteTemplates(node.params) as Record<string, unknown>,
    dependsOn,
    idempotent: true,
    ...(overridable.length > 0 && { overridable }),
  };
}

/**
 * One provider per data component: its own step plus the inlined transitive dependency closure.
 * `spec` is absent when a step has no schema pin (`expectedSchemaHash: ""`): loom-ui requires
 * one (`toolSchemaHash` min 1) and a pin is never invented — the row is a `schema-unpinned`
 * finding the migration's dry run counts.
 */
export function providerFor(
  node: ManifestNode,
  byId: Map<string, ManifestNode>
): { spec?: ProviderSpec; findings: Finding[]; script?: string } {
  const findings: Finding[] = [];
  const steps = new Map<string, MCPToolNode>();
  let unpinned = false;
  const visit = (n: ManifestNode): void => {
    if (steps.has(n.id)) return;
    if (n.expectedSchemaHash === "") {
      unpinned = true;
      findings.push(
        err(
          "schema-unpinned",
          `node "${n.id}": tool ${n.tool} has no schema pin, and a pin is never invented`,
          node.componentId
        )
      );
    }
    const deps: string[] = [];
    const wanted = new Set(n.dependsOn);
    templateTargets(n.params, wanted);
    for (const dep of [...wanted].sort()) {
      const d = byId.get(dep);
      if (d === undefined) {
        findings.push(
          err(
            "unresolved-template",
            `node "${n.id}" depends on "${dep}", which is not a data node of this dashboard; its template cannot resolve`,
            node.componentId
          )
        );
        continue;
      }
      deps.push(dep);
      visit(d);
    }
    steps.set(n.id, stepFor(n, deps));
  };
  visit(node);
  const script = node.reshape.script;
  const reshaping: ProviderSpec["reshaping"] =
    script !== undefined && script !== ""
      ? { engine: "QuickJS", scriptRef: contentAddress(new TextEncoder().encode(script)) }
      : { engine: "Named", scriptRef: `${node.tool}|${node.componentType}` };
  if (reshaping.engine === "Named" && !hasBuiltin(node.tool, node.componentType))
    findings.push(
      err(
        "no-reshaper",
        `node "${node.id}": no built-in reshaper for ${node.tool} → ${node.componentType} and no script`,
        node.componentId
      )
    );
  if (unpinned) return { findings };
  // Graph order: the node's own step LAST, dependencies before it, each once.
  const ordered = [...steps.values()].filter((s) => s.stepId !== node.id);
  ordered.push(steps.get(node.id) as MCPToolNode);
  return {
    spec: {
      handle: node.outputHandle,
      executionGraph: ordered,
      reshaping,
      outputShapeHash: "",
      outputCheck: "contract",
      cachePolicy: { ttlSeconds: 0, scope: "principal" },
    },
    findings,
    ...(script !== undefined && script !== "" && { script }),
  };
}

/** Render definitions injected at serve time from the owner's registry, never stored. */
const INJECTED_CONFIG = new Set(["a2uiView", "a2uiCode"]);
/** Stored `config` key → Experience prop, where the names differ (Decision 7). */
const CONFIG_TO_PROP: Readonly<Record<string, string>> = { a2uiData: "data" };

function propsOf(
  c: UIComponent,
  allowed: ReadonlySet<string>,
  findings: Finding[]
): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(c.config ?? {})) {
    if (INJECTED_CONFIG.has(key)) continue;
    const k = CONFIG_TO_PROP[key] ?? key;
    if (!allowed.has(k)) {
      findings.push({
        code: "undeclared-prop",
        severity: "warn",
        message: `component "${c.id}": config "${key}" is not a prop of ${c.type}; dropped`,
        nodeId: c.id,
      });
      continue;
    }
    props[k] = k === "text" && typeof v === "string" ? toLocalizedText(v) : v;
  }
  if (c.role !== undefined) props.role = c.role;
  return props;
}

function semanticNode(
  c: UIComponent,
  order: string,
  placed: boolean,
  allowed: ReadonlySet<string>,
  findings: Finding[]
): SemanticNode {
  const w = Math.min(c.position.w, 12 - c.position.x);
  return {
    id: c.id,
    order,
    kind: "semantic",
    type: c.type,
    typeVersion: TYPE_VERSION,
    span: Math.max(1, w),
    ...(placed && {
      row: c.position.y + 1,
      rowSpan: Math.max(1, c.position.h),
      column: c.position.x + 1,
    }),
    ...(c.title !== undefined && { label: toLocalizedText(c.title) }),
    props: propsOf(c, allowed, findings),
    ...(c.opaqueHandle !== undefined && {
      binding: { handle: c.opaqueHandle, priority: c.priority },
    }),
  };
}

/**
 * The tree the artifacts describe: a container per view; a grid view's children placed where
 * they are stored (no normalisation — stored rows were normalised by `planToArtifacts`, and later
 * edits are what the legacy web drew) in reading (y, x) order; a flow view's children unplaced,
 * in the ARRAY order `renderStack` draws them.
 */
function treeOf(input: ConvertInput, findings: Finding[]): ContainerNode {
  const catalog = catalogFor(input.ownerId);
  const byName = new Map(catalog.entries.map((e) => [e.name, e]));
  const allowedFor = (type: string): ReadonlySet<string> => new Set(byName.get(type)?.props ?? []);
  const components = input.layout.components;
  const byReading = (a: UIComponent, b: UIComponent) =>
    a.position.y - b.position.y || a.position.x - b.position.x;
  const children = (cs: UIComponent[], placed: boolean): SemanticNode[] => {
    const siblings: { order: string }[] = [];
    return (placed ? [...cs].sort(byReading) : cs).map((c) => {
      if (!byName.has(c.type))
        findings.push(
          err(
            "unknown-type",
            `component "${c.id}" has type "${c.type}", which is not in the owner's catalogue`,
            c.id
          )
        );
      const node = semanticNode(
        c,
        orderKeyAfterAll(siblings),
        placed,
        allowedFor(c.type),
        findings
      );
      siblings.push(node);
      return node;
    });
  };
  const root: ContainerNode = {
    id: "root",
    order: "V",
    kind: "container",
    direction: "grid",
    span: 12,
    children: [],
  };
  const views = input.layout.views ?? [];
  if (views.length === 0) {
    root.children = children(components, true);
    return root;
  }
  const firstId = views[0].id;
  const siblings: { order: string }[] = [];
  for (const view of views) {
    const own = components.filter((c) => (c.viewId ?? firstId) === view.id);
    const grid = view.kind === "grid";
    const container: ContainerNode = {
      id: viewContainerId(view.id),
      order: orderKeyAfterAll(siblings),
      kind: "container",
      direction: grid ? "grid" : "column",
      span: 12,
      ...(view.title !== undefined && { title: toLocalizedText(view.title) }),
      ...(view.kind === "wizard" && { role: WIZARD_ROLE }),
      children: children(own, grid),
    };
    siblings.push(container);
    root.children.push(container);
  }
  return root;
}

function providersOf(
  manifest: PrivateExecutionManifest,
  findings: Finding[],
  scripts: Map<string, string>
): Record<string, ProviderSpec> {
  const byId = new Map(manifest.nodes.map((n) => [n.id, n]));
  const providers: Record<string, ProviderSpec> = {};
  for (const node of manifest.nodes) {
    const p = providerFor(node, byId);
    findings.push(...p.findings);
    if (p.spec === undefined) continue;
    if (p.script !== undefined) scripts.set(p.spec.reshaping.scriptRef, p.script);
    providers[node.outputHandle] = p.spec;
  }
  return providers;
}

/** Structural equality; `undefined` (an absent provider, title or label) equals only itself — canonicalJson refuses it. */
const same = (a: unknown, b: unknown): boolean =>
  a === undefined || b === undefined ? a === b : canonicalJson(a) === canonicalJson(b);

type SetPlacement = Extract<Operation, { type: "setPlacement" }>;

/** The placement edit that takes `cur` to `n`, or undefined when they already agree. */
function placementOp(cur: ExperienceNode, n: ExperienceNode): SetPlacement | undefined {
  const op: SetPlacement = { type: "setPlacement", nodeId: n.id };
  if (cur.span !== n.span) op.span = n.span;
  for (const k of ["row", "rowSpan", "column"] as const) if (cur[k] !== n[k]) op[k] = n[k] ?? null;
  return Object.keys(op).length > 2 ? op : undefined;
}

/**
 * The ops that take `base` to the tree + providers the artifacts describe. Node ids are the join
 * key. O(n): one index of the base, one walk of the target.
 */
export function diffArtifacts(base: Experience, input: ConvertInput): ConvertResult {
  const findings: Finding[] = [];
  const scripts = new Map<string, string>();
  const target = treeOf(input, findings);
  const providers = providersOf(input.manifest, findings, scripts);
  const ops: Operation[] = [];
  // Providers first: an insertNode/bindProvider may name a handle declared in the same diff.
  for (const [handle, spec] of Object.entries(providers))
    if (!same(base.providers[handle], spec)) ops.push({ type: "remapProvider", handle, spec });
  // The base, indexed once: node by id, and each node's CURRENT parent (updated as ops move things).
  const baseNode = new Map<string, ExperienceNode>();
  const parentOf = new Map<string, string>();
  walk(base.root, (n, p) => {
    baseNode.set(n.id, n);
    if (p) parentOf.set(n.id, p.id);
  });
  const rootOrders: { order: string }[] = isContainer(base.root) ? [...base.root.children] : [];
  const targetDirection = new Map<string, ContainerNode["direction"]>();
  walk(target, (n) => {
    if (isContainer(n)) targetDirection.set(n.id, n.direction);
  });
  const seen = new Set<string>();
  walk(target, (n, parent) => {
    if (parent === null) return;
    seen.add(n.id);
    const cur = baseNode.get(n.id);
    if (cur === undefined) {
      ops.push({
        type: "insertNode",
        parentId: parent.id,
        node: isContainer(n) ? { ...n, children: [] } : n,
      });
      return;
    }
    if (cur.kind !== n.kind) {
      findings.push(
        err("kind-changed", `node "${n.id}" changed kind; remove + insert is needed`, n.id)
      );
      return;
    }
    if (isContainer(n) && isContainer(cur)) {
      if (cur.direction !== n.direction) {
        // A container's direction is fixed at insert (a view changed kind, e.g. grid ↔ wizard):
        // park its children on the root, re-create it, and let the walk move them back.
        for (const child of cur.children) {
          const order = orderKeyAfterAll(rootOrders);
          rootOrders.push({ order });
          ops.push({
            type: "moveNode",
            nodeId: child.id,
            newParentId: base.root.id,
            newOrder: order,
          });
          parentOf.set(child.id, base.root.id);
        }
        ops.push({ type: "removeNode", nodeId: n.id });
        ops.push({ type: "insertNode", parentId: parent.id, node: { ...n, children: [] } });
        parentOf.set(n.id, parent.id);
        return;
      }
      if (parentOf.get(n.id) !== parent.id || cur.order !== n.order)
        ops.push({ type: "moveNode", nodeId: n.id, newParentId: parent.id, newOrder: n.order });
      if (!same(cur.title, n.title))
        ops.push({ type: "setTitle", nodeId: n.id, title: n.title ?? null });
      if (cur.role !== n.role) ops.push({ type: "setRole", nodeId: n.id, role: n.role ?? null });
      return;
    }
    if (n.kind !== "semantic" || cur.kind !== "semantic") return;
    // Order is meaningful in a flow container (document order), not in a grid (placement is).
    const intoFlow = targetDirection.get(parent.id) !== "grid";
    const moves = parentOf.get(n.id) !== parent.id || (intoFlow && cur.order !== n.order);
    const placement = placementOp(cur, n);
    // A placed node cannot enter a flow container: clear its placement BEFORE the move; a node
    // entering a grid is placed AFTER it.
    if (placement !== undefined && moves && intoFlow) ops.push(placement);
    if (moves)
      ops.push({ type: "moveNode", nodeId: n.id, newParentId: parent.id, newOrder: n.order });
    if (placement !== undefined && !(moves && intoFlow)) ops.push(placement);
    if (!same(cur.label, n.label) && n.label !== undefined)
      ops.push({ type: "setLabel", nodeId: n.id, label: n.label });
    if (!same(cur.props, n.props)) {
      const dropped = Object.keys(cur.props).filter((k) => !(k in n.props));
      if (dropped.length > 0)
        findings.push({
          code: "props-not-removed",
          severity: "warn",
          message: `node "${n.id}": setProps merges, so ${dropped.join(", ")} remain`,
          nodeId: n.id,
        });
      ops.push({ type: "setProps", nodeId: n.id, patch: n.props });
    }
    if (!same(cur.binding, n.binding) && n.binding !== undefined)
      ops.push({
        type: "bindProvider",
        nodeId: n.id,
        handle: n.binding.handle,
        priority: n.binding.priority,
      });
  });
  // Removals: base nodes absent from the target (children of a removed container go with it).
  walk(base.root, (n, parent) => {
    if (parent && !seen.has(n.id) && (parent.id === base.root.id || seen.has(parent.id)))
      ops.push({ type: "removeNode", nodeId: n.id });
  });
  // Retire what nothing binds any more (declared in base, unbound after the ops), sorted.
  const after = replay(base, ops);
  if (after.ok) {
    const bound = new Set<string>();
    walk(after.value.root, (n) => {
      if (n.kind === "semantic" && n.binding) bound.add(n.binding.handle);
    });
    for (const handle of Object.keys(after.value.providers).sort())
      if (!bound.has(handle) && !(handle in providers))
        ops.push({ type: "removeProvider", handle });
  } else {
    findings.push(after.finding);
  }
  return { ops, findings, scripts };
}

export function artifactsToExperience(
  input: ConvertInput & { intent: Intent; meta: Experience["meta"] }
): ConvertResult & { experience: Experience; fields: DashboardFields } {
  const g = genesis({ experienceId: input.dashboardId, intent: input.intent, meta: input.meta });
  const d = diffArtifacts(g, input);
  const r = replay(g, d.ops);
  if (!r.ok) {
    return {
      ...d,
      findings: [...d.findings, r.finding],
      experience: seal(g),
      fields: fieldsOf(input.layout),
    };
  }
  return { ...d, experience: seal(r.value), fields: fieldsOf(input.layout) };
}
