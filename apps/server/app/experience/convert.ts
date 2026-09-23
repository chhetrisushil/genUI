// apps/server/app/experience/convert.ts
import type { MessageLike } from "@genui/i18n";
import { isLocalizedValue } from "@genui/i18n";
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
// dependency closure (Decision 6).
//
// CONTRACT — findings, never throws. Every entry point returns findings instead of throwing:
// a malformed row is a per-row `error` finding, and anything unforeseen is caught as ONE
// `convert-failed` error, because one bad row must not abort a migration batch. Callers GATE ON
// ERROR FINDINGS: a result with any `error` is not converted, whether or not `experience` is
// present (an `experience` is still returned when the ops replay, so a dry run can inspect it).
// `experience` is absent iff the ops did not replay or the conversion failed outright.
// A result with ANY error finding (incl. `unresolved-template`/`dangling-dependency`) may still carry an experience; callers must not run it without gating.
//
// Dropped on purpose: `UIComponent.actions` (no genUI surface reads it; nothing to carry).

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

/**
 * The argument names a load may override on this step: its own non-templated arguments plus the
 * tool's `filterable` params — minus any param this node feeds from a template (overriding an
 * argument fed by another node breaks the graph; legacy excludes such nodes when it captures
 * `filterable`, so the filter is applied consistently here) and never `__user`.
 */
function overridableOf(node: ManifestNode): string[] {
  const names = new Set<string>();
  const templated = new Set<string>();
  for (const [k, v] of Object.entries(node.params)) {
    if (isTemplated(v)) templated.add(k);
    else if (k !== "__user") names.add(k);
  }
  for (const k of node.filterable ?? []) if (k !== "__user" && !templated.has(k)) names.add(k);
  return [...names].sort();
}

const err = (code: string, message: string, nodeId?: string): Finding => ({
  code,
  severity: "error",
  message,
  ...(nodeId !== undefined && { nodeId }),
});
const warn = (code: string, message: string, nodeId?: string): Finding => ({
  code,
  severity: "warn",
  message,
  ...(nodeId !== undefined && { nodeId }),
});

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isMessage = (v: unknown): boolean => isStr(v) || isLocalizedValue(v);

/** Why a stored manifest node cannot be read, or undefined when it can. */
function nodeProblem(n: unknown): string | undefined {
  if (!isRecord(n)) return "not an object";
  for (const k of [
    "id",
    "componentId",
    "componentType",
    "outputHandle",
    "tool",
    "expectedSchemaHash",
  ])
    if (!isStr(n[k])) return `"${k}" is not a string`;
  if (!isRecord(n.params)) return `"params" is not an object`;
  if (!isStrArray(n.dependsOn)) return `"dependsOn" is not a string array`;
  if (!isRecord(n.reshape)) return `"reshape" is not an object`;
  if (n.reshape.script !== undefined && !isStr(n.reshape.script))
    return `"reshape.script" is not a string`;
  if (n.filterable !== undefined && !isStrArray(n.filterable))
    return `"filterable" is not a string array`;
  return undefined;
}

/** Why a stored component cannot be read, or undefined when it can. */
function componentProblem(c: unknown): string | undefined {
  if (!isRecord(c)) return "not an object";
  if (!isStr(c.id) || c.id === "") return `"id" is not a non-empty string`;
  // The tree's own ids: the root, and `view:<id>` containers (`:` never appears in a generated id).
  if (c.id === "root" || c.id.startsWith(VIEW_PREFIX)) return `id "${c.id}" is reserved`;
  if (!isStr(c.type)) return `"type" is not a string`;
  const p = c.position;
  if (!isRecord(p)) return `"position" is not an object`;
  for (const k of ["x", "y", "w", "h"])
    if (typeof p[k] !== "number" || !Number.isFinite(p[k]))
      return `"position.${k}" is not a finite number`;
  if (c.config !== undefined && c.config !== null && !isRecord(c.config))
    return `"config" is not an object`;
  if (c.title !== undefined && !isMessage(c.title)) return `"title" is not a message`;
  for (const k of ["viewId", "opaqueHandle"])
    if (c[k] !== undefined && !isStr(c[k])) return `"${k}" is not a string`;
  return undefined;
}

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
 * `spec` is absent when a step in the closure has no schema pin (`expectedSchemaHash: ""`):
 * loom-ui requires one (`toolSchemaHash` min 1) and a pin is never invented — a
 * `schema-unpinned` finding the migration's dry run counts — or when the closure is cyclic
 * (`dependency-cycle`: the graph cannot run). `reported` de-duplicates findings across the
 * providers of one dashboard (one per unpinned tool, one per cycle).
 */
export function providerFor(
  node: ManifestNode,
  byId: Map<string, ManifestNode>,
  reported: Set<string> = new Set()
): { spec?: ProviderSpec; findings: Finding[]; script?: string } {
  const findings: Finding[] = [];
  const report = (key: string, f: Finding): void => {
    if (reported.has(key)) return;
    reported.add(key);
    findings.push(f);
  };
  const steps = new Map<string, MCPToolNode>();
  const visiting = new Set<string>();
  const path: string[] = [];
  let refused = false;
  const visit = (n: ManifestNode): void => {
    if (steps.has(n.id)) return;
    if (visiting.has(n.id)) {
      // A back edge: the cycle is the path from `n` to here. Rotate it to start at its least
      // id so every provider that meets the same cycle reports the same key and message.
      refused = true;
      const cycle = path.slice(path.indexOf(n.id));
      const least = cycle.indexOf([...cycle].sort()[0] as string);
      const canon = [...cycle.slice(least), ...cycle.slice(0, least)];
      report(
        `dependency-cycle|${canon.join("|")}`,
        err(
          "dependency-cycle",
          `nodes ${[...canon, canon[0]].map((id) => `"${id}"`).join(" → ")} depend on each other; the graph cannot run`,
          node.componentId
        )
      );
      return;
    }
    visiting.add(n.id);
    path.push(n.id);
    if (n.expectedSchemaHash === "") {
      refused = true;
      report(
        `schema-unpinned|${n.tool}`,
        err(
          "schema-unpinned",
          `tool ${n.tool} (node "${n.id}") has no schema pin, and a pin is never invented`,
          n.componentId
        )
      );
    }
    const deps: string[] = [];
    const wanted = new Set(n.dependsOn);
    templateTargets(n.params, wanted);
    for (const dep of [...wanted].sort()) {
      const d = byId.get(dep);
      if (d === undefined) {
        report(
          `unresolved-template|${n.id}|${dep}`,
          err(
            "unresolved-template",
            `node "${n.id}" depends on "${dep}", which is not a data node of this dashboard; its template cannot resolve`,
            n.componentId
          )
        );
        continue;
      }
      deps.push(dep);
      visit(d);
    }
    path.pop();
    visiting.delete(n.id);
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
  if (refused) return { findings };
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

const ROLES: ReadonlySet<string> = new Set(["what", "why"]);
const PRIORITIES: ReadonlySet<string> = new Set(["P0", "P1", "P2"]);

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
      findings.push(
        warn(
          "undeclared-prop",
          `component "${c.id}": config "${key}" is not a prop of ${c.type}; dropped`,
          c.id
        )
      );
      continue;
    }
    if (k === "text") {
      // A text prop is a LocalizedText; the stored value is a MessageLike. Anything else would
      // fail loom-ui's text-prop shape, so it is refused here, named, rather than downstream.
      if (!isMessage(v)) {
        findings.push(
          err(
            "invalid-text",
            `component "${c.id}": config "text" is not a message (a string or a localized value)`,
            c.id
          )
        );
        continue;
      }
      props[k] = toLocalizedText(v as MessageLike);
      continue;
    }
    props[k] = v;
  }
  if (c.role !== undefined) {
    if (ROLES.has(c.role as string)) props.role = c.role;
    else
      findings.push(
        warn(
          "invalid-role",
          `component "${c.id}": role ${JSON.stringify(c.role)} is not "what" or "why"; dropped`,
          c.id
        )
      );
  }
  return props;
}

const GRID_COLUMNS = 12;

/** The stored position inside the 12-column grid: integers, `0 ≤ x < 12`, `1 ≤ w ≤ 12 − x`, `y ≥ 0`, `h ≥ 1`; a warn when that changed anything. */
function geometryOf(
  c: UIComponent,
  findings: Finding[]
): { x: number; y: number; w: number; h: number } {
  const p = c.position;
  const x = Math.min(GRID_COLUMNS - 1, Math.max(0, Math.round(p.x)));
  const y = Math.max(0, Math.round(p.y));
  const w = Math.min(GRID_COLUMNS - x, Math.max(1, Math.round(p.w)));
  const h = Math.max(1, Math.round(p.h));
  if (x !== p.x || y !== p.y || w !== p.w || h !== p.h)
    findings.push(
      warn(
        "geometry-clamped",
        `component "${c.id}": position ${JSON.stringify(p)} is outside the ${GRID_COLUMNS}-column grid; drawn at ${JSON.stringify({ x, y, w, h })}`,
        c.id
      )
    );
  return { x, y, w, h };
}

/**
 * The component's binding. A priority that is not P0–P2 is normalised to P1 with a row warn —
 * never a failed replay. P1 is what legacy's HydrationController did with it (not P0, not P2 ⇒
 * batched).
 */
function bindingOf(c: UIComponent, findings: Finding[]): NonNullable<SemanticNode["binding"]> {
  const handle = c.opaqueHandle as string;
  if (PRIORITIES.has(c.priority as string)) return { handle, priority: c.priority };
  findings.push(
    warn(
      "invalid-priority",
      `component "${c.id}": priority ${JSON.stringify(c.priority)} is not P0, P1 or P2; loaded as P1 (batched), as legacy did`,
      c.id
    )
  );
  return { handle, priority: "P1" };
}

function semanticNode(
  c: UIComponent,
  order: string,
  placed: boolean,
  allowed: ReadonlySet<string>,
  findings: Finding[]
): SemanticNode {
  const g = geometryOf(c, findings);
  return {
    id: c.id,
    order,
    kind: "semantic",
    type: c.type,
    typeVersion: TYPE_VERSION,
    span: g.w,
    ...(placed && { row: g.y + 1, rowSpan: g.h, column: g.x + 1 }),
    ...(c.title !== undefined && { label: toLocalizedText(c.title) }),
    props: propsOf(c, allowed, findings),
    ...(c.opaqueHandle !== undefined && { binding: bindingOf(c, findings) }),
  };
}

/** The readable components and manifest nodes of the input; everything else is a per-row error. */
function readInput(
  input: ConvertInput,
  findings: Finding[]
): { components: UIComponent[]; nodes: ManifestNode[]; views: View[]; handles: Set<string> } {
  const rawComponents: unknown = (input.layout as { components?: unknown }).components;
  const rawNodes: unknown = (input.manifest as { nodes?: unknown } | undefined)?.nodes;
  const rawViews: unknown = (input.layout as { views?: unknown }).views;
  if (!Array.isArray(rawComponents))
    findings.push(err("malformed-layout", `layout "components" is not an array`));
  if (!Array.isArray(rawNodes))
    findings.push(err("malformed-manifest", `manifest "nodes" is not an array`));
  if (rawViews !== undefined && !Array.isArray(rawViews))
    findings.push(err("malformed-layout", `layout "views" is not an array`));
  const components: UIComponent[] = [];
  for (const c of Array.isArray(rawComponents) ? rawComponents : []) {
    const why = componentProblem(c);
    if (why === undefined) components.push(c as UIComponent);
    else
      findings.push(
        err(
          "malformed-component",
          `component ${JSON.stringify((c as { id?: unknown })?.id ?? null)}: ${why}`,
          isStr((c as { id?: unknown })?.id) ? (c as { id: string }).id : undefined
        )
      );
  }
  const nodes: ManifestNode[] = [];
  // Every handle a stored node names, readable or not: a malformed node is reported once, as
  // itself, not again as an unbound handle on its component.
  const handles = new Set<string>();
  for (const n of Array.isArray(rawNodes) ? rawNodes : []) {
    if (isRecord(n) && isStr(n.outputHandle)) handles.add(n.outputHandle);
    const why = nodeProblem(n);
    if (why === undefined) nodes.push(n as ManifestNode);
    else
      findings.push(
        err(
          "malformed-node",
          `manifest node ${JSON.stringify((n as { id?: unknown })?.id ?? null)}: ${why}`
        )
      );
  }
  const views: View[] = [];
  for (const v of Array.isArray(rawViews) ? rawViews : []) {
    if (
      isRecord(v) &&
      isStr(v.id) &&
      isStr(v.kind) &&
      (v.title === undefined || isMessage(v.title))
    )
      views.push(v as unknown as View);
    else
      findings.push(
        err(
          "malformed-view",
          `view ${JSON.stringify((v as { id?: unknown })?.id ?? null)} is not a readable view`
        )
      );
  }
  return { components, nodes, views, handles };
}

/**
 * The tree the artifacts describe: a container per view; a grid view's children placed where
 * they are stored (no normalisation — stored rows were normalised by `planToArtifacts`, and later
 * edits are what the legacy web drew) in reading (y, x) order; a flow view's children unplaced,
 * in the ARRAY order `renderStack` draws them. A component whose `viewId` names no declared view
 * is never dropped: it is appended, unplaced, to the first view (`orphan-view-component` warn).
 * With no views every component sits on the root grid, whatever its `viewId` says (as legacy draws it).
 */
function treeOf(
  input: ConvertInput,
  components: UIComponent[],
  views: View[],
  findings: Finding[]
): ContainerNode {
  const catalog = catalogFor(input.ownerId);
  const byName = new Map(catalog.entries.map((e) => [e.name, e]));
  const allowedFor = (type: string): ReadonlySet<string> => new Set(byName.get(type)?.props ?? []);
  const byReading = (a: UIComponent, b: UIComponent) =>
    a.position.y - b.position.y || a.position.x - b.position.x;
  const children = (
    cs: UIComponent[],
    placed: boolean,
    siblings: { order: string }[] = []
  ): SemanticNode[] =>
    (placed ? [...cs].sort(byReading) : cs).map((c) => {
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
  const root: ContainerNode = {
    id: "root",
    order: "V",
    kind: "container",
    direction: "grid",
    span: 12,
    children: [],
  };
  if (views.length === 0) {
    root.children = children(components, true);
    return root;
  }
  const firstId = (views[0] as View).id;
  const declared = new Set(views.map((v) => v.id));
  const orphans = components.filter((c) => c.viewId !== undefined && !declared.has(c.viewId));
  for (const c of orphans)
    findings.push(
      warn(
        "orphan-view-component",
        `component "${c.id}" names view "${c.viewId}", which is not declared; kept, unplaced, in the first view "${firstId}"`,
        c.id
      )
    );
  const siblings: { order: string }[] = [];
  for (const view of views) {
    const own = components.filter((c) => (c.viewId ?? firstId) === view.id);
    const grid = view.kind === "grid";
    const kids: { order: string }[] = [];
    const nodes = children(own, grid, kids);
    if (view.id === firstId) nodes.push(...children(orphans, false, kids));
    const container: ContainerNode = {
      id: viewContainerId(view.id),
      order: orderKeyAfterAll(siblings),
      kind: "container",
      direction: grid ? "grid" : "column",
      span: 12,
      ...(view.title !== undefined && { title: toLocalizedText(view.title) }),
      ...(view.kind === "wizard" && { role: WIZARD_ROLE }),
      children: nodes,
    };
    siblings.push(container);
    root.children.push(container);
  }
  return root;
}

/**
 * One provider per BOUND node (a node whose handle some component binds). A node no component
 * binds is never declared as a provider — an orphan provider fails presubmit pin freshness,
 * which is what `removeProvider` exists to avoid: it lives on only as a step another provider
 * inlines (no finding), or else is skipped with an `unbound-node` warn.
 */
function providersOf(
  nodes: ManifestNode[],
  bound: ReadonlySet<string>,
  findings: Finding[],
  scripts: Map<string, string>
): Record<string, ProviderSpec> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const providers: Record<string, ProviderSpec> = {};
  const handles = new Map<string, string>();
  const reported = new Set<string>();
  const unbound: ManifestNode[] = [];
  for (const node of nodes) {
    // Legacy resolves a handle with `nodeByHandle` = the FIRST node carrying it; later ones
    // were never served. Keep that, and say so.
    const first = handles.get(node.outputHandle);
    if (first !== undefined) {
      findings.push(
        warn(
          "duplicate-output-handle",
          `node "${node.id}" repeats handle ${node.outputHandle} of node "${first}"; the first is kept (what legacy served)`,
          node.componentId
        )
      );
      continue;
    }
    handles.set(node.outputHandle, node.id);
    if (!bound.has(node.outputHandle)) {
      unbound.push(node);
      continue;
    }
    const p = providerFor(node, byId, reported);
    findings.push(...p.findings);
    if (p.spec === undefined) continue;
    if (p.script !== undefined) scripts.set(p.spec.reshaping.scriptRef, p.script);
    providers[node.outputHandle] = p.spec;
  }
  // Reachability from the BOUND nodes (whether or not their provider was refused): a node an
  // unrunnable provider would inline is that provider's problem, already reported, not unbound.
  const reached = new Set<string>();
  const stack = nodes.filter((n) => bound.has(n.outputHandle));
  while (stack.length > 0) {
    const n = stack.pop() as ManifestNode;
    if (reached.has(n.id)) continue;
    reached.add(n.id);
    const next = new Set(n.dependsOn);
    templateTargets(n.params, next);
    for (const id of next) {
      const d = byId.get(id);
      if (d !== undefined && !reached.has(id)) stack.push(d);
    }
  }
  for (const node of unbound)
    if (!reached.has(node.id))
      findings.push(
        warn(
          "unbound-node",
          `manifest node "${node.id}" (handle ${node.outputHandle}) is bound by no component and inlined by no provider; not declared`,
          node.componentId
        )
      );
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

type Replayed = ReturnType<typeof replay>;

const failed = (e: unknown): Finding =>
  err("convert-failed", `conversion failed: ${e instanceof Error ? e.message : String(e)}`);

/** The diff plus the replay of `base` under it (so a caller never replays twice). */
function diffCore(base: Experience, input: ConvertInput): ConvertResult & { after: Replayed } {
  const findings: Finding[] = [];
  const scripts = new Map<string, string>();
  const { components, nodes, views, handles: produced } = readInput(input, findings);
  const target = treeOf(input, components, views, findings);
  const bound = new Set<string>();
  for (const c of components) if (c.opaqueHandle !== undefined) bound.add(c.opaqueHandle);
  const providers = providersOf(nodes, bound, findings, scripts);
  // A bound component whose handle no manifest node produces can never load.
  for (const c of components)
    if (c.opaqueHandle !== undefined && !produced.has(c.opaqueHandle))
      findings.push(
        err(
          "unbound-handle",
          `component "${c.id}" is bound to ${c.opaqueHandle}, which no manifest node produces`,
          c.id
        )
      );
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
    if (!same(cur.label, n.label)) {
      if (n.label !== undefined) ops.push({ type: "setLabel", nodeId: n.id, label: n.label });
      // loom-ui's setLabel has no clear (its label is required), so a vanished title stays.
      else
        findings.push(
          warn(
            "label-not-cleared",
            `node "${n.id}": its title was removed, but loom-ui has no op to clear a label; the old one remains`,
            n.id
          )
        );
    }
    if (!same(cur.props, n.props)) {
      const dropped = Object.keys(cur.props).filter((k) => !(k in n.props));
      if (dropped.length > 0)
        findings.push(
          warn(
            "props-not-removed",
            `node "${n.id}": setProps merges, so ${dropped.join(", ")} remain`,
            n.id
          )
        );
      ops.push({ type: "setProps", nodeId: n.id, patch: n.props });
    }
    if (!same(cur.binding, n.binding)) {
      if (n.binding !== undefined)
        ops.push({
          type: "bindProvider",
          nodeId: n.id,
          handle: n.binding.handle,
          priority: n.binding.priority,
        });
      // loom-ui has no unbind op, so a component that lost its handle keeps the old binding.
      else
        findings.push(
          warn(
            "binding-not-cleared",
            `node "${n.id}": its data handle was removed, but loom-ui has no op to unbind; the old binding remains`,
            n.id
          )
        );
    }
  });
  // Removals: base nodes absent from the target (children of a removed container go with it).
  walk(base.root, (n, parent) => {
    if (parent && !seen.has(n.id) && (parent.id === base.root.id || seen.has(parent.id)))
      ops.push({ type: "removeNode", nodeId: n.id });
  });
  // Retire what nothing binds any more (declared in base, unbound after the ops), sorted.
  let after = replay(base, ops);
  if (after.ok) {
    const bound = new Set<string>();
    walk(after.value.root, (n) => {
      if (n.kind === "semantic" && n.binding) bound.add(n.binding.handle);
    });
    const retire: Operation[] = [];
    for (const handle of Object.keys(after.value.providers).sort())
      if (!bound.has(handle) && !(handle in providers))
        retire.push({ type: "removeProvider", handle });
    if (retire.length > 0) {
      ops.push(...retire);
      after = replay(after.value, retire);
    }
  }
  if (!after.ok) findings.push(after.finding);
  return { ops, findings, scripts, after };
}

/**
 * The ops that take `base` to the tree + providers the artifacts describe. Node ids are the join
 * key. O(n): one index of the base, one walk of the target. Never throws (see the CONTRACT above).
 */
export function diffArtifacts(base: Experience, input: ConvertInput): ConvertResult {
  try {
    const { after: _after, ...d } = diffCore(base, input);
    return d;
  } catch (e) {
    return { ops: [], findings: [failed(e)], scripts: new Map() };
  }
}

/**
 * The sealed Experience the artifacts describe, built from genesis. `experience` is absent iff
 * the ops did not replay or the conversion failed. A replay failure is reported exactly once (any
 * per-row errors found earlier precede it); an outright failure is the single `convert-failed`. Callers gate on error findings (see the CONTRACT above), never on the presence of
 * an experience alone.
 */
export function artifactsToExperience(
  input: ConvertInput & { intent: Intent; meta: Experience["meta"] }
): ConvertResult & { experience: Experience | undefined; fields: DashboardFields } {
  let fields: DashboardFields;
  try {
    fields = fieldsOf(input.layout);
  } catch {
    fields = { title: "" };
  }
  try {
    const g = genesis({ experienceId: input.dashboardId, intent: input.intent, meta: input.meta });
    const { after, ...d } = diffCore(g, input);
    if (!after.ok) return { ...d, experience: undefined, fields };
    return { ...d, experience: seal(after.value), fields };
  } catch (e) {
    return { ops: [], findings: [failed(e)], scripts: new Map(), experience: undefined, fields };
  }
}
